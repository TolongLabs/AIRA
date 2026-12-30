import { existsSync, readdirSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, createApp } from '../../src/app.js'
import type { Config } from '../../src/config/schema.js'
import { gatewayToken } from '../../src/gateway/token.js'
import { createLogger } from '../../src/records/logger.js'
import { enqueueJob } from '../../src/storage/leases.js'
import { msg, queueModel, startApp } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

// A candidate core serves requests and starts nothing that works on its own
// (docs/trd/deployment.md#candidate-standby).

const HOUR = 3_600_000
const STANDBY = { AIRA_STANDBY: '1' }

afterEach(() => {
  vi.useRealTimers()
})

// With no restic password every off-host attempt records a failed backup_run row and runs no program.
const offsite = (config: Config) => {
  config.backup.everyMin = 30
  config.backup.offsite = {
    kind: 'rest',
    repository: 'rest:https://backup.invalid',
    checkEveryHours: 1,
    staleAlertMin: 60
  }
}
const jobs = (app: App, table: 'research_job' | 'memory_job') =>
  app.storage.read((db) => db.prepare(`SELECT state, attempts FROM ${table} ORDER BY rowid`).all()) as {
    state: string
    attempts: number
  }[]
const count = (app: App, table: 'backup_run' | 'job_run') =>
  app.storage.read((db) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()) as number
const gatewayFiles = (dataDir: string) =>
  existsSync(join(dataDir, 'gateway'))
    ? readdirSync(join(dataDir, 'gateway')).filter((name) =>
        /^(schedule\.json|chats\.json|unavailable\.txt)$/.test(name)
      )
    : []
const health = async (baseUrl: string) => (await fetch(`${baseUrl}/health`)).json() as Promise<Record<string, unknown>>
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
const fakeClock = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })

describe('a candidate core in standby', () => {
  it('leaves due jobs queued, and a normal core on the same data takes them', async () => {
    fakeClock()
    const model = queueModel([{ text: 'hello' }])
    const standby = await startApp(model, { env: STANDBY })
    await standby.gateway.send(msg('standby-research', '/research an invented topic'))
    standby.app.storage.tx((db) =>
      enqueueJob(db, 'memory_job', {
        jobId: 'standby-memory',
        chatId: standby.chatId,
        payload: JSON.stringify({ kind: 'episode', fromId: 1, throughId: 1 })
      })
    )
    await vi.advanceTimersByTimeAsync(HOUR)
    const queued = [{ state: 'queued', attempts: 0 }]
    expect(jobs(standby.app, 'research_job')).toEqual(queued)
    expect(jobs(standby.app, 'memory_job')).toEqual(queued)
    await standby.app.close()

    const normal = await startApp(model, { dataDir: standby.dataDir })
    expect(jobs(normal.app, 'research_job')).toEqual(queued)
    expect(jobs(normal.app, 'memory_job')).toEqual(queued)
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.waitFor(() => {
      expect(jobs(normal.app, 'research_job')[0]?.attempts).toBe(1)
      expect(jobs(normal.app, 'memory_job')[0]?.attempts).toBe(1)
    })
  })

  it('takes no snapshot, copies nothing off the host, runs no retention or sweep and writes no gateway file', async () => {
    fakeClock()
    const standby = await startApp(queueModel([{ text: 'hello' }]), { env: STANDBY, config: offsite })
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    standby.app.refreshUnavailableLine()
    expect(count(standby.app, 'backup_run')).toBe(0)
    expect(count(standby.app, 'job_run')).toBe(0)
    expect(readdirSync(join(standby.dataDir, 'snapshots'))).toEqual([])
    expect(gatewayFiles(standby.dataDir)).toEqual([])
    expect(standby.logs.map((entry) => entry['event'])).not.toContain('agents.sweep')
    await standby.app.close()

    // The same clock moves a normal core, so the zeros above are not an idle test.
    const normal = await startApp(queueModel([{ text: 'hello' }]), { dataDir: standby.dataDir, config: offsite })
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    await vi.waitFor(() => expect(count(normal.app, 'backup_run')).toBeGreaterThan(0))
    expect(count(normal.app, 'job_run')).toBeGreaterThan(0)
    expect(gatewayFiles(normal.dataDir).sort()).toEqual(['chats.json', 'schedule.json', 'unavailable.txt'])
    expect(normal.logs.map((entry) => entry['event'])).toContain('agents.sweep')
  })

  it('answers and records a chat turn, and says so on the health endpoint', async () => {
    const standby = await startApp(queueModel([{ text: 'hello there' }]), { env: STANDBY })
    const reply = await standby.gateway.send(msg('standby-turn', 'hi'))
    expect(reply.content).toContain('Hello there')
    expect(standby.app.storage.read((db) => db.prepare('SELECT state FROM turn').pluck().all())).toEqual(['delivered'])
    expect(await health(standby.baseUrl)).toEqual({ standby: true, status: 'ready', activeTurns: 0 })
    expect(gatewayFiles(standby.dataDir)).toEqual([])
  })

  it('does not listen for agents, whose proxy finds the service by name', async () => {
    const dataDir = tmpDir('aira-standby-')
    gatewayToken(dataDir, 'warn')
    const port = await freePort()
    const agents = (config: Config) => {
      config.gateway.requireToken = 'on'
      config.agents.enabled = 'on'
      config.agents.publicUrl = 'https://agents.invalid'
      config.agents.port = port
    }
    const probe = () => fetch(`http://127.0.0.1:${port}/healthz`).then((response) => response.status)
    const standby = await startApp(queueModel([]), { env: STANDBY, dataDir, config: agents })
    await expect(probe()).rejects.toThrow()
    await standby.app.close()

    await startApp(queueModel([]), { dataDir, config: agents })
    // Fetch cannot send the public host name, and any answer shows that the port is open.
    expect(await probe()).toBe(403)
  })

  it.each(['0', 'true', ''])('is off for AIRA_STANDBY=%j', async (value) => {
    const app = await startApp(queueModel([{ text: 'hello' }]), { env: { AIRA_STANDBY: value } })
    expect(await health(app.baseUrl)).toEqual({ status: 'ready', activeTurns: 0 })
    expect(count(app.app, 'job_run')).toBeGreaterThan(0)
  })

  it('is ignored with a warning by a standalone core', async () => {
    const dataDir = tmpDir('aira-standby-')
    const logs: Record<string, unknown>[] = []
    const app = await createApp({
      config: testConfig((config) => {
        config.storage.path = dataDir
        config.storage.minFreeMb = 2
        config.storage.criticalFreeMb = 1
        config.gateway.hostDataDir = '/host/aira-data'
      }),
      env: { AIRA_INSTALL_MODE: 'standalone', ...STANDBY },
      logger: createLogger({ level: 'info', module: 'core', sink: (line) => logs.push(JSON.parse(line)) })
    })
    try {
      const address = await app.listen(0, '127.0.0.1')
      expect(await health(`http://127.0.0.1:${address.port}`)).not.toHaveProperty('standby')
      expect(logs.map((entry) => entry['event'])).toContain('core.standby_ignored')
    } finally {
      await app.close()
    }
  })
})
