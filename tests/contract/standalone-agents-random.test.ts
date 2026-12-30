import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createStandaloneGateway } from '../../src/gateway/standalone.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

// Random connects, disconnects, polls, sweeps, restarts and failing writes against the Agents route state.
// CI runs a fixed set. For a longer local run: AIRA_FUZZ_SEEDS=0:20000 bunx vitest run <this file>.

const helper = vi.hoisted(() => 'a'.repeat(64))
const disk = vi.hoisted(() => ({ broken: new Set<string>() }))
// Nothing here survives a crash on purpose, and thousands of runs must not wait for the disk.
vi.mock('node:fs', async (original) => ({ ...(await original<typeof import('node:fs')>()), fsyncSync: () => {} }))
vi.mock('../../src/config/private-store.js', async (original) => {
  const real = await original<typeof import('../../src/config/private-store.js')>()
  return {
    ...real,
    writePrivateText(path: string, content: string, replace?: boolean) {
      if (disk.broken.has(path.slice(path.lastIndexOf('/') + 1))) throw new Error('fixture disk')
      return real.writePrivateText(path, content, replace)
    }
  }
})
vi.mock('../../src/gateway/standalone-agents-pin.js', () => ({ VERIFIED_STANDALONE_AGENTS_HELPERS: [helper] }))

const profile = 'fixture'
const adapterVersion = 'hermes-v0.23.4'
/** Each fault is one write that fails: a private file, a database statement or the cancellation of work. */
const FILES = ['hermes-agents-activation.json', 'hermes-agents.json']
const TRIGGERS = {
  'row delete': 'BEFORE DELETE ON agent_route',
  'row insert': 'BEFORE INSERT ON agent_route'
}
const FAULTS = [...FILES, ...Object.keys(TRIGGERS), 'cancel']

const OPS = [
  ...['connect', 'connect', 'connect', 'disconnect', 'disconnect', 'disconnect', 'retry', 'poll', 'poll'],
  ...['sweep', 'restart', 'fault', 'fault', 'fault', 'mend']
]

function random(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), state | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
  return <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!
}

/** How often the runs got where the rules can break. A harness that reaches nothing passes them all. */
const reached = { connected: 0, disconnected: 0, failedDisconnect: 0, polled: 0 }

function run(seed: number, root: string, storage: ReturnType<typeof tmpStorage>): string[] {
  const pick = random(seed)
  const broken: string[] = []
  const faults = new Set<string>()
  /** Routes that still have work, such as a queued card. */
  const work = new Set<string>()
  const ended = new Set<string>()
  let live: { routeId: string; parentRouteId: string } | undefined
  let failed: { routeId: string; parentRouteId: string } | undefined
  let at = Date.parse('2026-01-01T00:00:00Z')
  storage.tx((db) => db.exec('DELETE FROM agent_route'))

  let gateway!: ReturnType<typeof createStandaloneGateway>
  const boot = () => {
    gateway = createStandaloneGateway(root, storage, () => new Date(at), [], [helper])
    gateway.onAgents({
      changed: () => {},
      revoked: () => {
        if (faults.has('cancel')) throw new Error('fixture cancel')
        work.clear()
      }
    })
    gateway.healAgents() // as the service does once it has subscribed
  }
  const setFault = (name: string, on: boolean) => {
    if (on === faults.has(name)) return
    on ? faults.add(name) : faults.delete(name)
    if (FILES.includes(name)) on ? disk.broken.add(name) : disk.broken.delete(name)
    const trigger = TRIGGERS[name as keyof typeof TRIGGERS]
    if (trigger)
      storage.tx((db) =>
        db.exec(
          on
            ? `CREATE TRIGGER "${name}" ${trigger} BEGIN SELECT RAISE(ABORT, 'fixture'); END`
            : `DROP TRIGGER "${name}"`
        )
      )
  }
  const request = { adapterVersion, profile, deadlineMs: 0 }
  const parent = (): string => {
    const current = gateway.attachTyped({
      ...request,
      schemaVersion: 2,
      action: 'connect',
      capabilities: ['text'],
      deadlineMs: at + 9000
    })
    if (current.state !== 'connected' || current.protocolVersion !== 2) throw new Error('no parent')
    return current.routeId
  }
  const attach = (more: Record<string, unknown>) =>
    gateway.attachAgents({ ...request, schemaVersion: 1, helperSha256: helper, deadlineMs: at + 9000, ...more })
  const connect = () => {
    const parentRouteId = parent()
    const route = attach({ action: 'connect', parentRouteId })
    if (!route) return
    if (live && live.routeId !== route.routeId) broken.push('a working route was replaced by a connect')
    live = { routeId: route.routeId, parentRouteId }
    failed = undefined
    reached.connected++
    work.add(route.routeId)
  }
  const disconnect = (route: { routeId: string; parentRouteId: string }) => {
    if (live?.routeId === route.routeId) live = undefined // asked to end: it may or may not, but must not return
    failed = route
    reached.failedDisconnect++
    attach({ action: 'disconnect', parentRouteId: route.parentRouteId, routeId: route.routeId })
    reached.failedDisconnect--
    reached.disconnected++
    failed = undefined
    ended.add(route.routeId)
  }
  const poll = () => {
    const current = gateway.agentsStatus()
    if (!current) return
    if (gateway.agentsDoor('Bearer ' + gateway.gatewayToken, current.routeId, false) !== 'open') return
    gateway.agentsPolled(current.routeId)
    reached.polled++
    work.add(current.routeId)
  }
  const check = () => {
    const current = gateway.agentsStatus()?.routeId
    if (live && current !== live.routeId) broken.push('a working route was deleted')
    if (current && ended.has(current)) broken.push('a revoked route authorizes again')
    // Once seen as not authorizing, a route that was asked to end stays ended.
    if (failed && current !== failed.routeId) ended.add(failed.routeId)
  }
  const attempt = (action: () => void) => {
    try {
      action()
    } catch {
      // A failed call is what the faults are for.
    }
  }

  boot()
  const steps: string[] = []
  for (let step = pick([4, 6, 9, 14]); step > 0; step--) {
    const op = pick(OPS)
    steps.push(op)
    at += pick([10, 1000, 31_000])
    attempt(() => {
      if (op === 'connect') connect()
      else if (op === 'disconnect' && live) disconnect(live)
      else if (op === 'retry' && failed) disconnect(failed)
      else if (op === 'poll') poll()
      else if (op === 'sweep') gateway.healAgents()
      else if (op === 'restart') boot()
      else if (op === 'fault') setFault(pick(FAULTS), true)
      else if (op === 'mend') for (const name of [...faults]) setFault(name, false)
    })
    check()
  }

  for (const name of [...faults]) setFault(name, false)
  // The adapter retries its failed disconnect, before or after the next sweep.
  if (failed && pick([true, false])) {
    const route = failed
    try {
      disconnect(route)
    } catch {
      if (work.has(route.routeId)) broken.push('a retried disconnect cannot finish the cleanup')
    }
  }
  attempt(() => gateway.healAgents())
  attempt(() => gateway.healAgents())
  check()
  const current = gateway.agentsStatus()?.routeId
  if ([...work].some((routeId) => routeId !== current)) broken.push('owed cleanup was not finished')
  return broken.map((rule) => `${rule} (${steps.join(' ')})`)
}

describe('standalone agents random route state', () => {
  it('owes an unfinished cleanup again after a restart', () => {
    const root = tmpDir('aira-agents-random-')
    const storage = tmpStorage()
    const at = Date.now()
    const boot = (revoked: () => void) => {
      const gateway = createStandaloneGateway(root, storage, () => new Date(at), [], [helper])
      gateway.onAgents({ changed: () => {}, revoked })
      gateway.healAgents()
      return gateway
    }
    const first = boot(() => {})
    const request = { adapterVersion, profile, deadlineMs: at + 9000 }
    const parent = first.attachTyped({ ...request, schemaVersion: 2, action: 'connect', capabilities: ['text'] })
    if (parent.state !== 'connected' || parent.protocolVersion !== 2) throw new Error('no parent')
    const attachment = { ...request, schemaVersion: 1, helperSha256: helper, parentRouteId: parent.routeId }
    const route = first.attachAgents({ ...attachment, action: 'connect' })!
    first.onAgents({
      changed: () => {},
      revoked: () => {
        throw new Error('fixture cancel')
      }
    })
    expect(() => first.attachAgents({ ...attachment, action: 'disconnect', routeId: route.routeId })).toThrow()
    const revoked = vi.fn()
    boot(revoked)
    expect(revoked).toHaveBeenCalledOnce()
  })

  it('keeps the rules over seeded runs', () => {
    const [first, count] = (process.env['AIRA_FUZZ_SEEDS'] ?? '0:150').split(':').map(Number) as [number, number]
    const found = new Map<string, number[]>()
    const storage = tmpStorage()
    storage.read((db) => db.pragma('synchronous = OFF'))
    for (let seed = first; seed < first + count; seed++) {
      disk.broken.clear()
      storage.tx((db) => db.exec('DROP TRIGGER IF EXISTS "row delete"; DROP TRIGGER IF EXISTS "row insert"'))
      for (const rule of run(seed, tmpDir('aira-agents-random-'), storage)) {
        const name = rule.slice(0, rule.indexOf(' ('))
        found.set(name, [...(found.get(name) ?? []), seed])
      }
    }
    const report = [...found].map(([rule, seeds]) => `${rule}: ${seeds.length} runs, seeds ${seeds.slice(0, 5)}`)
    expect(report, `${count} runs from seed ${first}`).toEqual([])
    if (count >= 100)
      for (const total of Object.values(reached)) expect(total, JSON.stringify(reached)).toBeGreaterThan(count / 20)
  }, 120_000)
})
