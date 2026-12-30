// The findings of review 1 of the host deploy that live below the transaction.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createHostOps } from '../../scripts/updater/host-ops.js'
import { createSpawnRun, type RunFn } from '../../scripts/updater/ops.js'
import { isolate } from '../../scripts/updater/rehearsal.js'
import type * as appModule from '../../src/app.js'
import { main } from '../../src/index.js'
import { createFake } from '../support/host-fake.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const entry = vi.hoisted(() => ({ logged: '', beforeListen: '' }))
vi.mock('../../src/app.js', async (original) => ({
  ...(await original<typeof appModule>()),
  createApp: async () => ({
    listen: async () => {
      entry.beforeListen = entry.logged
      throw new Error('stop here')
    },
    failStartup: () => {},
    close: async () => {}
  })
}))

const IMAGE_ID = `sha256:${'1'.repeat(64)}`
const at = (minutesAgo = 0) => new Date(Date.now() - minutesAgo * 60_000).toISOString()

async function hostOps(run: RunFn) {
  const dir = tmpDir()
  writeFileSync(join(dir, 'compose.yml'), '')
  const ops = await createHostOps({
    image: 'ghcr.io/tolonglabs/aira',
    repository: 'TolongLabs/AIRA',
    installDir: dir,
    env: {},
    hostFiles: createFake().ops.hostFiles,
    run
  })
  return { ops, dir }
}

function database(sql: string) {
  const root = tmpDir()
  const storage = tmpStorage({ dir: root })
  const db = new DatabaseSync(storage.file, { enableForeignKeyConstraints: false })
  db.exec('PRAGMA ignore_check_constraints = ON')
  db.exec(sql)
  db.close()
  return root
}

const count = async (sql: string) => (await hostOps(createSpawnRun())).ops.openWork(database(sql))

const autofetch = (minutesAgo: number, outcome?: string) =>
  `INSERT INTO job_run (kind, chat_id, started_at, ended_at, outcome)
    VALUES ('autofetch', 'c', '${at(minutesAgo)}', ${outcome ? `'${at(minutesAgo)}', '${outcome}'` : 'NULL, NULL'});`
const key = (expiresIn: number) =>
  `INSERT INTO autofetch_delivery_key (job_run_id, digest, expires_at) VALUES (1, 'd', '${at(-expiresIn)}');`
const dispatch = (minutesAgo: number, outcome: string) =>
  `INSERT INTO owner_message (submission_id, chat_id, fingerprint, outcome, created_at, updated_at)
    VALUES ('s', 'c', 'f', '${outcome}', '${at(minutesAgo)}', '${at(minutesAgo)}');`
const checkpoint = (expiresIn: number) =>
  `INSERT INTO web_photo_checkpoint (turn_id, chat_id, inbound_mid, created_at, dispatch_deadline, confirmed_reply,
    unsent_reply, uncertain_reply, close_metadata)
    VALUES ('t', 'c', 'm', '${at()}', '${at(-expiresIn)}', '', '', '', '{}');`
const interrupted = (minutesAgo: number) =>
  `INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at, ended_at)
    VALUES ('t', 'c', 's', 'reply', 'interrupted', 'x', '${at(minutesAgo)}', '${at(minutesAgo)}');
   INSERT INTO inbound_message (chat_id, mid, sender_id, state, received_at, turn_id)
    VALUES ('c', 'm', 's', 'received', '${at(minutesAgo)}', 't');`

describe('open work that a core start would drop', () => {
  it.each([
    ['an unfinished autofetch run', autofetch(0)],
    ['an autofetch run whose notice may follow', autofetch(0, 'nothing')],
    ['a live delivery key', key(5)],
    ['an owner dispatch with no outcome', dispatch(0, 'unknown')],
    ['a photo reply checkpoint', checkpoint(1)],
    ['a message an interrupted turn gave back', interrupted(1)]
  ])('counts %s', async (_name, sql) => {
    expect(await count(sql)).toBeGreaterThan(0)
  })

  it('counts none of them past its limit', async () => {
    const turn = `INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at)
      VALUES ('old', 'c', 's', 'reply', 'running', 'x', '${at(11)}');`
    const sql = [
      turn,
      autofetch(3),
      autofetch(2, 'nothing'),
      autofetch(0, 'ready'),
      key(-1),
      dispatch(2, 'unknown'),
      dispatch(0, 'acknowledged').replace("('s'", "('s2'"),
      checkpoint(-1),
      interrupted(11),
      `INSERT INTO memory_job (job_id, chat_id, state, payload, run_after, lease_owner, lease_expires_at, created_at,
        updated_at) VALUES ('j', 'c', 'leased', '{}', '${at()}', 'w', '${at(1)}', '${at()}', '${at()}');`,
      `INSERT INTO agent_message (message_id, session_id, kind, state, created_at, expires_at, text_expires_at)
        VALUES ('a', 's', 'instruction', 'reserved', '${at()}', '${at(1)}', '${at(1)}');`
    ].join('\n')
    expect(await count(sql)).toBe(0)
  })
})

describe('partial backups', () => {
  it('are removed after a backup that was killed, and by the next backup', async () => {
    const root = database('')
    const folder = join(root, 'deploy-recovery')
    mkdirSync(folder)
    const leave = () => {
      for (const name of ['deploy-backup-a.partial', 'deploy-backup-a.partial-journal', 'other.partial'])
        writeFileSync(join(folder, name), 'x')
    }
    leave()
    const killed = await hostOps(async () => ({ code: 1, stdout: '', stderr: '' }))
    await expect(killed.ops.backup(root, 100)).rejects.toThrow()
    expect(readdirSync(folder)).toEqual(['other.partial'])

    leave()
    await (await hostOps(createSpawnRun())).ops.backup(root, 20_000)
    const left = readdirSync(folder)
    expect(left.filter((name) => name.endsWith('.db'))).toHaveLength(1)
    expect(left.filter((name) => name.startsWith('deploy-backup-'))).toEqual([])
  })
})

/** A rehearsal whose new version never becomes ready, over a scripted docker. */
async function rehearse(source: (install: string) => string, prepare: (folder: string) => void = () => {}) {
  const dataRoot = database('')
  const made: string[] = []
  const real = createSpawnRun()
  let install = ''
  const run: RunFn = async (command, args, env, options) => {
    if (command === 'python3') return real(command, args, env, options)
    made.push(args.join(' '))
    const out = (stdout: string) => ({ code: 0, stdout, stderr: '' })
    if (args.includes('config'))
      return out(
        JSON.stringify({
          services: { aira: { volumes: [{ type: 'bind', source: source(install), target: '/owner/config' }] } }
        })
      )
    if (args[0] === 'port') return out('127.0.0.1:1\n')
    if (args[0] === 'inspect') return out('exited\n')
    return out('')
  }
  const { ops, dir } = await hostOps(run)
  install = dir
  const folder = join(dir, 'deploy-rehearsal')
  prepare(folder)
  const files = { 'compose.yml': '', 'config.yml': '', '.env': '' }
  const message = await ops.rehearse({ installDir: dir, dataRoot, imageId: IMAGE_ID, files }).then(
    () => 'passed',
    (err: Error) => err.message
  )
  return { message, made, folder }
}

describe('the rehearsal folder', () => {
  it.each([
    ['is inside it', (install: string) => join(install, 'deploy-rehearsal', 'data')],
    ['holds it', (install: string) => install]
  ])('is refused when a configured host path %s', async (_name, source) => {
    const { message, made, folder } = await rehearse(source, (path) => {
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, '.aira-rehearsal'), 'x')
      writeFileSync(join(path, 'keep'), 'x')
    })
    expect(message).toContain('overlaps')
    expect(existsSync(join(folder, 'keep'))).toBe(true)
    expect(made.filter((call) => !call.startsWith('compose'))).toEqual([])
  })

  it('removes no folder that lacks its marker', async () => {
    const { message, folder } = await rehearse(
      () => '/srv/owner',
      (path) => {
        mkdirSync(path, { recursive: true })
        writeFileSync(join(path, 'keep'), 'x')
      }
    )
    expect(message).toContain('not one of a rehearsal')
    expect(readFileSync(join(folder, 'keep'), 'utf8')).toBe('x')
  })

  it('is removed after a run of its own', async () => {
    const { message, folder } = await rehearse(() => '/srv/owner')
    expect(message).toContain('ready')
    expect(existsSync(folder)).toBe(false)
  })
})

describe('standby reach', () => {
  it('mounts an empty folder for every host path but its copies, and no owner service', () => {
    const service = {
      environment: { AIRA_OWNER_API_SOCKET: '/gateway/directory/owner-api.sock', AIRA_OWNER_API_ORIGIN: 'http://o' },
      devices: ['/dev/x'],
      network_mode: 'host',
      volumes: [
        { type: 'bind', source: '/srv/data', target: '/data' },
        { type: 'bind', source: '/srv/config.yml', target: '/app/config.yml', read_only: true },
        { type: 'bind', source: '/srv/directory', target: '/gateway/directory', read_only: true },
        { type: 'bind', source: '/srv/cache', target: '/gateway/cache', read_only: true }
      ]
    }
    const { services } = isolate({ services: { aira: service } }, 'p', '/private', IMAGE_ID)
    const made = services.aira as Record<string, unknown>
    const volumes = made['volumes'] as { source: string }[]
    expect(volumes.map((volume) => volume.source)).toEqual([
      '/private/data',
      '/private/config.yml',
      '/private/empty',
      '/private/empty'
    ])
    expect(made['environment']).toEqual({ AIRA_STANDBY: '1', AIRA_OWNER_API_SOCKET: '/tmp/owner-stub.sock' })
    expect(made).not.toHaveProperty('devices')
    expect(made).not.toHaveProperty('network_mode')
  })
})

describe('the start log', () => {
  it('says that it accepts before the port opens', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      entry.logged += String(chunk)
      return true
    })
    const config = join(tmpDir(), 'config.yml')
    writeFileSync(config, readFileSync('config.yml', 'utf8').replace("hostDataDir: ''", "hostDataDir: '/srv/data'"))
    vi.stubEnv('AIRA_CONFIG', config)
    await main()
    process.exitCode = 0
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    expect(entry.beforeListen).toContain('core.accepting')
  })
})
