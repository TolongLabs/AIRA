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

async function serve(link: () => WhatsAppLink, before: (url: string) => void = () => {}) {
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    try {
      before(request.url!)
    } catch {
      // A core that is down answers nothing.
      request.socket.destroy()
      return
    }
    try {
      const input = JSON.parse(body)
      const answer = request.url === LINK_EVENT_PATH ? link().event(input) : link().sync(input)
      response.end(JSON.stringify(answer ?? { accepted: true }))
    } catch (error) {
      const known = error instanceof LinkError ? error : { status: 500, code: 'failed' }
      response.writeHead(known.status).end(JSON.stringify({ error: { code: known.code } }))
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
          const { account } = body as { account: { id: string } | null }
          reports.push({ account: account?.id ?? null, answered: answer !== undefined })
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
        gate: bundle.gate,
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
    // It starts several real processes, and each wait above may take eight seconds.
  }, 30_000)

  it.each(['inside', 'after'])(
    'keeps the failure of a bridge that died during a core restart, its event %s the start window',
    async (boundary) => {
      let skew = 0
      const root = tmpDir('aira-wa-crash-')
      const bundle = fakeBundle()
      const home = tmpDir('aira-wa-crash-home-')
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
      // The window closes between the synchronization that got `idle` and the event that follows it.
      let crossAtEvent = false
      let down = false
      const url = await serve(
        () => link,
        (path) => {
          if (down) throw new Error('down')
          if (path === LINK_EVENT_PATH && crossAtEvent) {
            crossAtEvent = false
            skew += 10_000
          }
        }
      )
      const token = readFileSync(join(root, 'standalone', 'whatsapp-link.token'), 'utf8').trim()
      const events: string[] = []
      const runtime = createRuntime({
        client: createLinkClient(url, token),
        bridgeDir: bundle.dir,
        sessionDir: session,
        bundleId: bundle.registry.id,
        buildSha: 'unknown',
        registry: bundle.registry,
        treeId: bundle.tree,
        gate: bundle.gate,
        log: (event) => events.push(event),
        syncMs: 20
      })
      runtimes.push(runtime)
      runtime.start()
      await until(() => expect(link.view().state).toBe('prepared'))
      const { attemptId } = link.pair({ expectedGeneration: 0 })
      await until(() => expect(link.code({ attemptId }).size).toBe(21))
      writeFileSync(join(control, 'trigger'), 'scan')
      await until(() => expect(link.view().state).toBe('linked_unapproved'))
      link.confirm({ attemptId })
      await until(() => expect(link.view().online).toBe(true))

      // The bridge dies while the core is down, so the new core first hears an idle runtime.
      down = true
      writeFileSync(join(control, 'trigger'), 'crash')
      await until(() => expect(events).toContain('bridge.failed'))
      link = open()
      crossAtEvent = boundary === 'after'
      down = false
      await new Promise((resolve) => setTimeout(resolve, 200))
      if (boundary === 'inside') skew += 10_000
      await until(() => expect(link.view()).toMatchObject({ state: 'failed', reason: 'bridge_exited' }))
    }
  )

  it('keeps an event that a lease conflict or the start window refused, and drops any other refusal', async () => {
    for (const [status, code, judged] of [
      [409, 'runtime_conflict', false],
      [503, 'starting', false],
      [409, 'stale_event', true],
      [409, 'bundle_mismatch', true],
      [400, 'invalid_body', true],
      [503, 'whatsapp_unavailable', true],
      [401, 'gateway_auth_required', true],
      [400, 'gateway_malformed', true],
      [503, 'service_unavailable', false],
      [500, 'gateway_failed', false],
      [409, 'some_other_code', false]
    ] as const) {
      const server = createServer((_request, response) =>
        response.writeHead(status).end(JSON.stringify({ error: { code } }))
      )
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const client = createLinkClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'a'.repeat(64))
      expect(await client.event({}), code).toBe(judged)
    }
  })

  it('takes only a positive answer as an acceptance', async () => {
    for (const [status, body] of [
      [200, '{}'],
      [200, '{"accepted":false}'],
      [200, '{"error":{"code":"gateway_failed"}}'],
      [204, ''],
      [202, '{"accepted":true}'],
      [200, 'not json']
    ] as const) {
      const server = createServer((_request, response) => response.writeHead(status).end(body))
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const client = createLinkClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'a'.repeat(64))
      expect(await client.event({}), `${status} ${body}`).toBe(false)
    }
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
