import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWhatsAppLink, LinkError, type WhatsAppLink } from '../../src/whatsapp/link.js'
import { LINK_EVENT_PATH } from '../../src/whatsapp/protocol.js'
import { createLinkClient, type LinkClient } from '../../src/whatsapp-runtime/client.js'
import { createRuntime } from '../../src/whatsapp-runtime/runtime.js'
import { fakeBundle } from '../fixtures/whatsapp-runtime/bundle.js'
import { tmpDir } from '../support/tmp.js'

// The real link state machine, replaceable as a restarted core is, under two real runtime loops.

const ACCOUNT = '1234567890'
const runtimes: ReturnType<typeof createRuntime>[] = []
const servers: Server[] = []
const timers: NodeJS.Timeout[] = []
afterEach(async () => {
  for (const timer of timers.splice(0)) clearInterval(timer)
  for (const runtime of runtimes.splice(0)) await runtime.stop()
  for (const server of servers.splice(0)) server.close()
})

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 8000, interval: 10 })

async function serve(link: () => WhatsAppLink) {
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    try {
      const input = JSON.parse(body)
      const answer = request.url === LINK_EVENT_PATH ? link().event(input) : link().sync(input)
      response.end(JSON.stringify(answer ?? { accepted: true }))
    } catch (error) {
      response.writeHead(error instanceof LinkError ? error.status : 500).end('{}')
    }
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('two runtimes and a restarted core', () => {
  it('never runs two bridges, and judges the kept account report later', async () => {
    let skew = 0
    const root = tmpDir('aira-wa-two-')
    const bundle = fakeBundle()
    const home = tmpDir('aira-wa-two-home-')
    const session = join(home, 'session')
    const control = join(home, 'control')
    mkdirSync(session, { mode: 0o700 })
    mkdirSync(control)
    const open = () =>
      createWhatsAppLink({
        dataRoot: root,
        bundleId: bundle.registry.id,
        buildSha: 'unknown',
        monotonic: () => performance.now() + skew
      })
    let link = open()
    skew += 10_000
    const url = await serve(() => link)
    const token = readFileSync(join(root, 'standalone', 'whatsapp-link.token'), 'utf8').trim()

    function start(lossMs: number) {
      const net = { down: false }
      const reports: { account: string | null; answered: boolean }[] = []
      const events: string[] = []
      const real = createLinkClient(url, token)
      const client: LinkClient = {
        async sync(body) {
          if (net.down) return undefined
          const answer = await real.sync(body)
          reports.push({ account: (body as { account: string | null }).account, answered: answer !== undefined })
          return answer
        },
        event: async (body) => !net.down && real.event(body)
      }
      const runtime = createRuntime({
        client,
        bridgeDir: bundle.dir,
        sessionDir: session,
        bundleId: bundle.registry.id,
        buildSha: 'unknown',
        registry: bundle.registry,
        treeId: bundle.tree,
        log: (event) => events.push(event),
        syncMs: 20,
        lossMs,
        killMs: 300
      })
      runtimes.push(runtime)
      runtime.start()
      return { net, reports, events, runtime }
    }

    // Every bridge process that ever starts is watched.
    const pids = new Set<number>()
    let most = 0
    timers.push(
      setInterval(() => {
        const path = join(control, 'started.json')
        if (existsSync(path)) pids.add(JSON.parse(readFileSync(path, 'utf8')).pid)
        most = Math.max(most, [...pids].filter(alive).length)
      }, 2)
    )
    const trigger = (name: string) => writeFileSync(join(control, 'trigger'), name)
    const running = () => [...pids].filter(alive)

    // A links the account, then loses the core right after its bridge shows that account again.
    const a = start(500)
    await until(() => expect(link.view().state).toBe('prepared'))
    const { attemptId } = link.pair({ expectedGeneration: 0 })
    await until(() => expect(link.code({ attemptId }).size).toBe(21))
    trigger('scan')
    await until(() => expect(link.view().state).toBe('linked_unapproved'))
    link.confirm({ attemptId })
    await until(() => expect(link.view().online).toBe(true))
    a.net.down = true
    trigger('reconnect')
    await until(() => expect(a.events).toContain('link.lost'))
    await until(() => expect(running()).toEqual([]))

    // B takes over.
    skew += 10_000
    const b = start(5000)
    await until(() => expect(link.view().online).toBe(true))
    expect(running()).toHaveLength(1)

    // The core restarts, and A is heard first.
    b.net.down = true
    link = open()
    const heard = a.reports.length
    a.net.down = false
    await until(() => expect(a.reports.length).toBeGreaterThan(heard + 5))
    expect(a.reports.slice(heard).every((report) => !report.answered && report.account === ACCOUNT)).toBe(true)
    b.net.down = false
    await until(() => expect(link.view().online).toBe(true))
    skew += 9_000
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(most).toBe(1)

    // B goes away. A is admitted, and only now is its kept report answered.
    const before = a.reports.length
    await b.runtime.stop()
    skew += 10_000
    await until(() => expect(a.reports.slice(before).some((r) => r.answered && r.account === ACCOUNT)).toBe(true))
    expect(most).toBe(1)
  })

  it('takes a 503 as no answer', async () => {
    const server = createServer((_request, response) => response.writeHead(503).end('{}'))
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const client = createLinkClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'a'.repeat(64))
    expect(await client.sync({ runtimeId: randomUUID() })).toBeUndefined()
    expect(await client.event({})).toBe(false)
  })
})
