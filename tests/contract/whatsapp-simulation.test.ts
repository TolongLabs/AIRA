import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWhatsAppLink, LinkError, type WhatsAppLink } from '../../src/whatsapp/link.js'
import { LINK_EVENT_PATH } from '../../src/whatsapp/protocol.js'
import type { startBridge } from '../../src/whatsapp-runtime/bridge.js'
import { createLinkClient } from '../../src/whatsapp-runtime/client.js'
import { createRuntime } from '../../src/whatsapp-runtime/runtime.js'
import { fakeBundle } from '../fixtures/whatsapp-runtime/bundle.js'
import { syntheticCreds } from '../fixtures/whatsapp-runtime/creds.mjs'
import { tmpDir } from '../support/tmp.js'

// Seeded random faults over the real link, the real runtime loop and the real client. Time and the network are
// simulated, and so is the bridge process. A failure names its seed: AIRA_SIM_SEED=<seed> replays it alone, and
// AIRA_SIM_RUNS=<n> runs more of them.

const STEPS = 45
const ONLY = process.env['AIRA_SIM_SEED']
const RUNS = Number(process.env['AIRA_SIM_RUNS'] ?? 40)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function random(seed: number) {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
  return { next, below: (limit: number) => Math.floor(next() * limit), chance: (p: number) => next() < p }
}

interface FakeBridge {
  id: number
  mode: 'pair' | 'run'
  runtime: number
  diedAt: number | undefined
  emit(event: Record<string, unknown>): void
  /** The library reconnects by itself. */
  reconnect(): void
  die(code: number | null): void
}

interface Stored {
  state: string
  account: string | null
  attemptId: string | null
  generation: number
  cleanup: boolean
}

interface Report {
  runtimeId: string
  phase: string
  session: string | null
  account: string | null
  connected: boolean
}

async function simulate(seed: number): Promise<void> {
  const rng = random(seed)
  const trace: string[] = []
  vi.useFakeTimers({ now: Date.parse('2030-01-01T00:00:00.000Z') })
  const root = tmpDir('aira-wa-sim-')
  const bundle = fakeBundle()
  const session = join(tmpDir('aira-wa-sim-session-'), 'session')
  const directory = join(root, 'standalone')
  const recordPath = join(directory, 'whatsapp.json')
  const tokenPath = join(directory, 'whatsapp-link.token')

  const violations: string[] = []
  const violate = (what: string) => violations.push(what)
  // Grants: how often each account was invalidated, and whether a core restart may have repeated it.
  const invalidations = new Map<string, number>()
  const bound = new Set<string>()
  /** Accounts that reached `ready` and whose grants have not ended since. */
  const granted = new Set<string>()
  /** Accounts whose binding was stored since their grants last ended. Only those can be ended again. */
  const rebound = new Set<string>()
  /** Each attempt gets grants once: the stored record can stay `ready` a while after they ended. */
  const confirmed = new Set<string>()
  const observe = () => {
    const record = stored()
    if (record?.state === 'ready' || record?.state === 'linked_unapproved') rebound.add(record.account!)
    if (record?.state === 'ready' && !confirmed.has(record.attemptId!)) {
      confirmed.add(record.attemptId!)
      granted.add(record.account!)
    }
  }
  let restarts = 0
  const restartsAt = new Map<string, number>()
  // Contradictions the core was told about, by attempt. A restart forgets them (an accepted limit).
  const contradicted = new Set<string>()

  let link: WhatsAppLink | undefined
  let coreUp = true
  let openedAt = 0
  function openCore(): void {
    openedAt = Date.now()
    try {
      link = createWhatsAppLink({
        dataRoot: root,
        bundleId: bundle.registry.id,
        buildSha: 'sim',
        monotonic: () => Date.now(),
        onBindingInvalidated: ({ account }) => {
          const repeated = invalidations.get(account) ?? 0
          if (repeated > 0 && !rebound.delete(account) && restartsAt.get(account) === restarts)
            violate('invalidated twice: ' + account)
          invalidations.set(account, repeated + 1)
          granted.delete(account)
          restartsAt.set(account, restarts)
        }
      })
    } catch {
      link = undefined
    }
  }
  openCore()
  const token = readFileSync(tokenPath, 'utf8')

  const stored = (): Stored | undefined => {
    try {
      return JSON.parse(readFileSync(recordPath, 'utf8')) as Stored
    } catch {
      return undefined
    }
  }
  const intact = () => {
    try {
      return readFileSync(tokenPath, 'utf8') === token && stored()?.state !== undefined
    } catch {
      return false
    }
  }

  /** The last synchronization the core answered, and when. */
  let accepted: (Report & { at: number }) | undefined
  const bridges: FakeBridge[] = []
  const alive = () => bridges.filter((bridge) => bridge.diedAt === undefined)
  let accounts = 1000000
  let pairAccount = ''
  let loseAnswer = 0

  /** Only what the client reads. A real `Response` streams its body, which does not follow the simulated clock. */
  const respond = (status: number, body: unknown) =>
    ({ ok: status < 300, status, text: () => Promise.resolve(JSON.stringify(body)) }) as Response

  const nets: { down: boolean }[] = []
  function transport(net: { down: boolean }): typeof fetch {
    return (async (input: URL, init: RequestInit) => {
      if (net.down || !coreUp || !link) throw new Error('unreachable')
      const body = JSON.parse(init.body as string) as Report & Record<string, unknown>
      const event = input.pathname === LINK_EVENT_PATH
      const before = stored()
      let response: Response
      try {
        if (event) {
          link.event(body)
          response = respond(200, { accepted: true })
        } else {
          const answer = link.sync(body)
          response = respond(200, answer)
          // In its first ten seconds the core takes nothing from a runtime that has no bridge.
          if (Date.now() - openedAt >= 10_000 || ['pairing', 'running', 'stopping'].includes(body.phase))
            accepted = { ...body, at: Date.now() }
          const linked = before && (before.state === 'ready' || before.state === 'linked_unapproved')
          const wrong = linked && body.account !== null && body.account !== before.account
          if (linked && (wrong || body.session !== before.attemptId)) contradicted.add(before.attemptId!)
          if (answer.desired === 'run') {
            const after = stored()
            if (!intact()) violate('run over damaged files')
            if (after?.state !== 'ready') violate('run in state ' + after?.state)
            if (after && body.session !== after.attemptId) violate('run with another session')
            if (after && body.account !== null && body.account !== after.account) violate('run with another account')
            if (after?.attemptId && contradicted.has(after.attemptId)) violate('run over a contradiction')
          }
        }
        observe()
      } catch (error) {
        observe()
        if (!(error instanceof LinkError)) return respond(500, {})
        response = respond(error.status, { error: { code: error.code } })
      }
      if (loseAnswer > 0) {
        loseAnswer--
        throw new Error('answer lost')
      }
      return response
    }) as unknown as typeof fetch
  }

  const spawn = (runtime: number): typeof startBridge =>
    (async (options, handlers) => {
      await Promise.resolve()
      if (!options.mayStart()) return undefined
      const id = bridges.length + 1
      const user = () => {
        const creds = JSON.parse(readFileSync(join(options.sessionDir, 'creds.json'), 'utf8'))
        return { id: creds.me.id as string }
      }
      const bridge: FakeBridge = {
        id,
        mode: options.mode,
        runtime,
        diedAt: undefined,
        emit: (event) => {
          if (bridge.diedAt === undefined) handlers.event(event)
        },
        reconnect: () => {
          try {
            if (options.mode === 'run') bridge.emit({ event: 'connected', user: user() })
          } catch {
            bridge.die(1)
          }
        },
        die: (code) => {
          if (bridge.diedAt !== undefined) return
          bridge.diedAt = Date.now()
          handlers.exit(code)
        }
      }
      bridges.push(bridge)
      trace.push(`bridge ${id} ${options.mode} by ${runtime}`)
      if (alive().length > 1) violate('two bridges')
      if (options.mode === 'pair') {
        let codes = 0
        const show = () => {
          if (bridge.diedAt !== undefined) return
          bridge.emit({ event: 'qr', qr: `${id}:${codes++}` })
          setTimeout(show, codes === 1 ? 60_000 : 20_000)
        }
        setTimeout(show, 200)
      } else {
        setTimeout(() => bridge.reconnect(), 200)
      }
      return {
        stop: () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              bridge.diedAt ??= Date.now()
              resolve()
            }, rng.below(300))
          })
      }
    }) as typeof startBridge

  // A code names its bridge in its first bits, so that an owner answer can be traced to it.
  const draw = (payload: string) => {
    const [id, count] = payload.split(':').map(Number) as [number, number]
    const bits = id.toString(2).padStart(20, '0') + count.toString(2).padStart(20, '0')
    return { size: 21, modules: bits.padEnd(441, '0') }
  }

  const runtimes: (ReturnType<typeof createRuntime> | undefined)[] = []
  async function startRuntime(index: number): Promise<void> {
    const net = { down: false }
    nets[index] = net
    vi.stubGlobal('fetch', (input: URL, init: RequestInit) => {
      const who = JSON.parse(init.body as string).runtimeId as string
      return transport(owners.get(who) ?? net)(input, init)
    })
    const runtime = createRuntime({
      client: {
        ...createLinkClient('http://core.invalid', token.trim()),
        ...wrap(net)
      },
      bridgeDir: bundle.dir,
      sessionDir: session,
      bundleId: bundle.registry.id,
      buildSha: 'sim',
      registry: bundle.registry,
      treeId: bundle.tree,
      monotonic: () => Date.now(),
      startBridge: spawn(index),
      encode: draw,
      log: (name, reason) => trace.push(`  ${index} ${name}${reason ? ' ' + reason : ''}`)
    })
    runtimes[index] = runtime
    runtime.start()
  }
  const owners = new Map<string, { down: boolean }>()
  /** The real client, over this runtime's own network. */
  function wrap(net: { down: boolean }) {
    const real = createLinkClient('http://core.invalid', token.trim())
    const over = <T>(send: () => Promise<T>, body: unknown): Promise<T> => {
      owners.set((body as Report).runtimeId, net)
      return send()
    }
    return {
      sync: (body: unknown) => over(() => real.sync(body), body),
      event: (body: unknown) => over(() => real.event(body), body)
    }
  }

  /** Faults are transient: each one heals a few steps later, so that sequences get somewhere to break. */
  const healing: { at: number; heal: () => void }[] = []
  let step = 0
  const later = (heal: () => void) => healing.push({ at: step + 1 + rng.below(4), heal })

  const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  async function stopRuntime(index: number): Promise<void> {
    const runtime = runtimes[index]
    if (!runtime) return
    runtimes[index] = undefined
    const done = runtime.stop()
    await settle(1000)
    await done
  }

  const owner = <T>(action: (core: WhatsAppLink) => T): T | undefined => {
    if (!coreUp || !link) return undefined
    try {
      return action(link)
    } catch {
      return undefined
    } finally {
      observe()
    }
  }

  let readOnly = false
  const writable = (value: boolean) => {
    readOnly = !value
    chmodSync(directory, value ? 0o700 : 0o500)
  }
  let damaged: { path: string; text: string } | undefined
  function repair(): void {
    if (!damaged) return
    const restore = readOnly
    if (restore) writable(true)
    writeFileSync(damaged.path, damaged.text, { mode: 0o600 })
    if (restore) writable(false)
    damaged = undefined
  }

  const actions: [number, string, () => void | Promise<void>][] = [
    [14, 'wait', () => settle(rng.below(4_000))],
    [3, 'wait long', () => settle(9_000 + rng.below(16_000))],
    [8, 'pair', () => void owner((core) => core.pair({ expectedGeneration: core.view().generation }))],
    [
      10,
      'scan',
      () => {
        const bridge = alive().find((b) => b.mode === 'pair')
        if (!bridge) return
        // The owner often links the same phone again.
        if (!pairAccount || rng.chance(0.6)) pairAccount = String(++accounts)
        const creds = { ...syntheticCreds(), me: { id: pairAccount + ':1@s.whatsapp.net' } }
        writeFileSync(join(session, 'creds.json'), JSON.stringify(creds), { mode: 0o600 })
        bridge.emit({ event: 'connected', user: creds.me })
        bridge.die(0)
      }
    ],
    [9, 'confirm', () => void owner((core) => core.confirm({ attemptId: core.view().attemptId }))],
    [3, 'cancel', () => void owner((core) => core.cancel({ attemptId: core.view().attemptId }))],
    [3, 'unlink', () => void owner((core) => core.unlink({ expectedGeneration: core.view().generation }))],
    [3, 'crash', () => alive()[0]?.die(rng.chance(0.2) ? 78 : 1)],
    [
      2,
      'disconnect',
      () => {
        const bridge = alive()[0]
        bridge?.emit({ event: 'disconnected' })
        if (bridge) later(() => bridge.reconnect())
      }
    ],
    [
      3,
      'other account',
      () =>
        alive()
          .find((b) => b.mode === 'run')
          ?.emit({ event: 'connected', user: { id: String(++accounts) + ':2@x' } })
    ],
    [
      5,
      'partition',
      () => {
        const net = nets[0]!
        net.down = true
        later(() => {
          net.down = false
        })
      }
    ],
    [
      2,
      'lose answers',
      () => {
        loseAnswer = 1 + rng.below(3)
      }
    ],
    [
      3,
      'core restart',
      async () => {
        coreUp = false
        await settle(rng.below(3_000))
        // A bridge that dies now has nobody to tell until the new core listens.
        if (rng.chance(0.5)) alive()[0]?.die(1)
        await settle(rng.below(9_000))
        restarts++
        contradicted.clear()
        accepted = undefined
        openCore()
        coreUp = true
      }
    ],
    [
      6,
      'write failure',
      () => {
        writable(false)
        later(() => writable(true))
      }
    ],
    [
      2,
      'damage',
      () => {
        if (damaged) return repair()
        later(repair)
        const path = rng.chance(0.5) ? recordPath : tokenPath
        if (!existsSync(path)) return
        damaged = { path, text: readFileSync(path, 'utf8') }
        const restore = readOnly
        if (restore) writable(true)
        writeFileSync(path, 'damaged\n')
        if (restore) writable(false)
      }
    ],
    [1, 'lose session', () => rmSync(join(session, 'creds.json'), { force: true })],
    [2, 'second runtime', () => (runtimes[1] ? stopRuntime(1) : startRuntime(1))]
  ]
  const total = actions.reduce((sum, [weight]) => sum + weight, 0)

  /** What must hold after every step. */
  function check(): void {
    if (alive().length > 1) violate('two bridges')
    const record = stored()
    if (record?.state === 'ready' || record?.state === 'linked_unapproved') bound.add(record.account!)
    const over = record as (Stored & { reason: string | null }) | undefined
    if ((over?.state === 'unlinked' || over?.reason === 'wrong_account') && granted.size)
      violate('binding ended, grants left: ' + over.reason)
    const view = owner((core) => core.view())
    if (view?.online) {
      const report = accepted
      if (!intact()) violate('online over damaged files')
      if (view.state !== 'ready') violate('online in state ' + view.state)
      if (!report || Date.now() - report.at >= 10_000) violate('online without a recent report')
      else if (report.phase !== 'running' || !report.connected || report.account !== view.account)
        violate('online against the report')
    }
    if (view?.state === 'awaiting_scan') {
      const code = owner((core) => core.code({ attemptId: view.attemptId }))
      if (code) {
        const bridge = bridges[Number.parseInt(code.modules.slice(0, 20), 2) - 1]!
        if (bridge.diedAt !== undefined && accepted && accepted.at > bridge.diedAt)
          violate(`code of dead bridge ${bridge.id}`)
      }
    }
  }

  const fail = (stage: string): never => {
    throw new Error(`seed ${seed} ${stage}: ${violations.join('; ')}\n${trace.slice(-60).join('\n')}`)
  }

  /** The next legitimate move from the state on disk. */
  const progress: Record<string, string> = {
    prepared: 'pair',
    awaiting_scan: 'scan',
    linked_unapproved: 'confirm',
    ready: 'wait',
    expired: 'pair',
    failed: 'pair',
    cancelled: 'pair',
    unlinked: 'pair'
  }

  try {
    await startRuntime(0)
    await settle(11_000)
    for (step = 0; step < STEPS; step++) {
      for (let i = healing.length - 1; i >= 0; i--) if (healing[i]!.at <= step) healing.splice(i, 1)[0]!.heal()
      let pick = rng.below(total)
      const wanted = rng.chance(0.55) ? progress[stored()?.state ?? ''] : undefined
      const [, name, action] =
        actions.find(([, name]) => name === wanted) ??
        actions.find(([weight]) => {
          pick -= weight
          return pick < 0
        })!
      trace.push(`${step} ${name} [${stored()?.state}]`)
      await action()
      await settle(rng.below(1_500))
      check()
      if (violations.length) fail(`step ${step}`)
    }

    // Every fault is removed. Nothing else is done: the link must settle by itself.
    trace.push('faults removed')
    await stopRuntime(1)
    if (readOnly) writable(true)
    repair()
    for (const bridge of alive()) bridge.reconnect()
    if (nets[0]) nets[0].down = false
    loseAnswer = 0
    if (!link) {
      restarts++
      openCore()
    }
    coreUp = true
    await settle(400_000)
    check()
    const view = owner((core) => core.view())
    const record = stored()
    if (!view) violate('no owner answer')
    else {
      if (view.state === 'awaiting_scan' || view.state === 'absent') violate('not settled: ' + view.state)
      if (view.state === 'ready' && !view.online) violate('ready but offline')
      if (view.state !== 'ready' && alive().length) violate('a bridge runs in state ' + view.state)
    }
    if (record?.cleanup) violate('session cleanup never confirmed')
    for (const account of bound)
      if (account !== record?.account && !invalidations.has(account)) violate('never invalidated: ' + account)
    if (violations.length) fail('after the faults')
  } finally {
    if (readOnly) writable(true)
    await stopRuntime(0)
    await stopRuntime(1)
    vi.useRealTimers()
  }
}

describe('seeded faults over the link, the runtime and the client', () => {
  it('holds every invariant and settles by itself', async () => {
    const seeds = ONLY ? [Number(ONLY)] : Array.from({ length: RUNS }, (_, index) => index + 1)
    for (const seed of seeds) await simulate(seed)
    expect(seeds.length).toBeGreaterThan(0)
  }, 3_000_000)
})
