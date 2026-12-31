import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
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

// The next removal of a session file but the first fails, as a disk would.
const faults = vi.hoisted(() => ({
  removals: undefined as number | undefined,
  /** Where the next pairing start stands still, and what happens meanwhile. */
  pause: undefined as { at: 'deleted' | 'writing'; during: () => void } | undefined,
  /**
   * Who acts on the session directory: a runtime by its number, or the test itself. A fault of this kind and every
   * freshness check are a runtime's only.
   */
  actor: (): number | 'test' | undefined => undefined,
  /** A change to the session directory by that actor: a marker or a removal. */
  changed: undefined as ((actor: number | undefined) => void) | undefined,
  /** How many of the next reads of a session file fail as a disk would. */
  sessionReads: 0,
  /** One read of the record fails, after this many more. `failed` says that it did. */
  record: undefined as { skip: number } | undefined,
  failed: false
}))
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  const sessions = new Set<number>()
  const marker = (path: unknown) => String(path).endsWith('/session/aira-attempt.json')
  const stand = (at: 'deleted' | 'writing') => {
    if (faults.pause?.at !== at) return
    const { during } = faults.pause
    faults.pause = undefined
    during()
  }
  const changed = () => {
    const actor = faults.actor()
    if (actor !== 'test') faults.changed?.(actor)
  }
  const failure = () => Object.assign(new Error('EIO'), { code: 'EIO' })
  const read = (path: unknown) => {
    if (faults.sessionReads > 0 && /\/session\/(creds|aira-attempt)\.json$/.test(String(path))) {
      faults.sessionReads--
      throw failure()
    }
  }
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    read(args[0])
    return fs.readFileSync(...args)
  }) as typeof fs.readFileSync
  const openSync = ((path: string, ...rest: [number, number?]) => {
    const reads = typeof rest[0] === 'number' && (rest[0] & fs.constants.O_CREAT) === 0
    if (reads) read(path)
    if (reads && faults.record && String(path).endsWith('/whatsapp.json') && faults.record.skip-- === 0) {
      faults.record = undefined
      faults.failed = true
      throw failure()
    }
    const creates = marker(path) && typeof rest[0] === 'number' && (rest[0] & fs.constants.O_CREAT) !== 0
    if (creates) stand('writing')
    const fd = fs.openSync(path, ...rest)
    if (creates) changed()
    if (String(path).endsWith('/session')) sessions.add(fd)
    else sessions.delete(fd)
    return fd
  }) as typeof fs.openSync
  const fsyncSync = (fd: number) => {
    fs.fsyncSync(fd)
    if (sessions.has(fd)) stand('deleted')
  }
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (marker(to)) stand('writing')
    fs.renameSync(from, to)
    if (marker(to)) changed()
  }
  const rmSync: typeof fs.rmSync = (path, options) => {
    const armed = faults.actor() !== 'test' && faults.removals !== undefined
    if (armed && String(path).includes('/session/') && faults.removals!-- === 0) {
      faults.removals = undefined
      throw Object.assign(new Error('EIO'), { code: 'EIO' })
    }
    fs.rmSync(path, options)
    if (String(path).includes('/session/') && String(path).endsWith('.json')) changed()
  }
  return { ...fs, openSync, readFileSync, fsyncSync, renameSync, rmSync }
})

const actors = new AsyncLocalStorage<number | 'test'>()
faults.actor = () => actors.getStore()
/** A change that the test makes on purpose, such as a lost session. */
const asTest = (change: () => void): void => actors.run('test', change)

// Seeded random faults over the real link, the real runtime loop and the real client. Time and the network are
// simulated, and so is the bridge process. A failure names its seed: AIRA_SIM_SEED=<seed> replays it alone, and
// AIRA_SIM_RUNS=<n> runs more of them, from AIRA_SIM_FROM on.

const STEPS = 45
const ONLY = process.env['AIRA_SIM_SEED']
const RUNS = Number(process.env['AIRA_SIM_RUNS'] ?? 30)
const FROM = Number(process.env['AIRA_SIM_FROM'] ?? 1)
/**
 * Seeds that once failed because the simulation was wrong: about the actor, the observation that counts, or a
 * synchronization that a held request had kept back. 21146 found a run that a forgetting core never got started again.
 */
const PINNED = [3085, 4192, 8636, 14045, 20061, 21146, 26101]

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
  attemptId: string
  generation: number
  diedAt: number | undefined
  stopping: boolean
  scannedAt?: number
  /** The account this bridge is connected as now. */
  account?: string
  /** An account it showed that no delivered synchronization has carried yet. */
  unanswered?: string
  /** A fault: this one ignores the request to end and has to be forced. */
  stubborn?: boolean
  /** The newest code of this bridge that the core took, by its count. */
  latestCode?: number
  /** Shows the next code, as the library does from time to time. */
  show(): void
  /** When the core last accepted a synchronization that reported this pairing bridge, and when that one left. */
  reportedAt?: number
  reportedSentAt?: number
  /** When the latest accepted report that says something about this pairing bridge left its runtime. */
  observedSentAt?: number
  emit(event: Record<string, unknown>): void
  /** The library reconnects by itself. */
  reconnect(): void
  die(code: number | null): void
}

interface Identity {
  installationId: string
  account: string
  generation: number
}
const keyOf = (binding: Identity | null | undefined): string =>
  binding ? `${binding.installationId}:${binding.account}:${binding.generation}` : ''

interface Stored {
  reason: string | null
  state: string
  installationId: string
  binding?: Identity | null
  attemptId: string | null
  generation: number
  cleanup: boolean
}

interface Report {
  runtimeId: string
  phase: string
  session: string | null
  /** A bare number, or the observation with the attempt and generation of the bridge that saw it. */
  account: string | { id: string; attemptId: string; generation: number } | null
  connected: boolean
  attemptId: string | null
  generation: number | null
}

/** A binding reported as linked that nothing has seen stored: one call may store it and end it. */
interface Reported {
  binding: Identity
  attemptId: string
  generation: number
  causes: Set<string>
}

/** A binding the core stored as linked, under its full identity. */
interface Grant {
  binding: Identity
  generations: Set<number>
  /** What happened to this binding that may end it. */
  causes: Set<string>
  ended?: boolean
}

const boundTo = (record: Stored | undefined) => record?.binding ?? null

/** The account a synchronization shows about this attempt, or null. */
const shownAbout = (report: Report, attemptId: string | null): string | null =>
  report.account === null || typeof report.account === 'string'
    ? report.account
    : report.account.attemptId === attemptId
      ? report.account.id
      : null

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
  const grants: Grant[] = []
  let restarts = 0
  const open = () => grants.filter((grant) => !grant.ended)
  const openFor = (binding: Identity | null) => open().find((grant) => keyOf(grant.binding) === keyOf(binding))
  /** Faults after which a write is uncertain, so that the core may have to ask for the same ending again. */
  let doubts = 0
  /** Notes why exactly this binding may end. Returns how to take the note back. */
  function blame(cause: string, binding: Identity | null | undefined): () => void {
    const hit = [...open(), ...reported.values()].filter(
      (g) => !g.causes.has(cause) && keyOf(g.binding) === keyOf(binding)
    )
    for (const grant of hit) grant.causes.add(cause)
    return () => {
      for (const grant of hit) grant.causes.delete(cause)
    }
  }
  /** A fault: the grant store fails once, before it has ended anything. */
  let failGrants = false
  /** Bindings reported as linked: one call may store such a binding and end it before anything sees it. */
  const reported = new Map<string, Reported>()
  /** Generations whose bridge showed another account, and those that runtime 0 saw with the restart count. */
  const wrong = new Set<number>()
  const keptWrong = new Map<number, number>()
  /** Other accounts whose report the core has answered. */
  const heardAccounts = new Set<string>()
  /** Generations whose report reached the core while they were current. A newer pairing voids the others. */
  const heardWrong = new Set<number>()
  /** The bindings whose grants have ended, with the faults so far. */
  const completed = new Map<string, number>()
  const observe = () => {
    const record = stored()
    for (const generation of keptWrong.keys())
      if (record && record.generation > generation && !heardWrong.has(generation)) keptWrong.delete(generation)
    if (record?.state !== 'ready' && record?.state !== 'linked_unapproved') return
    const binding = boundTo(record)!
    const key = keyOf(binding)
    if (grants.some((g) => keyOf(g.binding) === key && g.ended && g.generations.has(record.generation))) return
    // Once its grants have ended, a binding never comes back.
    if (completed.has(key)) return violate('an ended binding is live again: ' + key)
    const causes = reported.get(key)?.causes ?? new Set<string>()
    reported.delete(key)
    const live = openFor(binding)
    if (live) live.generations.add(record.generation)
    else grants.push({ binding, generations: new Set([record.generation]), causes })
  }
  function invalidated(binding: Identity): void {
    if (failGrants) {
      failGrants = false
      throw new Error('the grant store is gone')
    }
    const key = keyOf(binding)
    const live = openFor(binding)
    const unseen = reported.get(key)
    reported.delete(key)
    if (!live && !unseen) {
      // Only exactly the same binding again, and only when a write may not have held.
      const before = completed.get(key)
      if (before === undefined) violate('grants ended without a binding: ' + key)
      else if (before === doubts + restarts && !readOnly && !unreadable && !damaged) violate('grants ended twice')
      return
    }
    completed.set(key, doubts + restarts)
    if (live) live.ended = true
    if (!(live ?? unseen)!.causes.size) violate('grants ended without cause')
  }
  // Contradictions the core was told about, by attempt. A restart forgets them (an accepted limit).
  const contradicted = new Set<string>()
  /** The runtime that was told to pair, by attempt. */
  const pairedBy = new Map<string, string>()

  let link: WhatsAppLink | undefined
  let coreUp = true
  let openedAt = 0
  /** The highest `seq` that reached this core from each runtime. */
  const topSeq = new Map<string, number>()
  function openCore(): void {
    openedAt = Date.now()
    topSeq.clear()
    try {
      link = createWhatsAppLink({
        dataRoot: root,
        bundleId: bundle.registry.id,
        buildSha: 'sim',
        monotonic: () => Date.now(),
        onBindingInvalidated: invalidated
      })
    } catch {
      link = undefined
    }
  }
  openCore()
  const token = readFileSync(tokenPath, 'utf8')

  /** The last record that could be read: what the core still holds while the file is damaged or unreadable. */
  let lastRead: Stored | undefined
  const stored = (): Stored | undefined => {
    try {
      const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Stored
      lastRead = record
      return record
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

  /** The attempt of the session that is really on disk, whatever a read would say now. */
  function onDisk(): string | null {
    const failing = faults.sessionReads
    faults.sessionReads = 0
    try {
      const creds = JSON.parse(readFileSync(join(session, 'creds.json'), 'utf8'))
      return creds.me ? JSON.parse(readFileSync(join(session, 'aira-attempt.json'), 'utf8')).attemptId : null
    } catch {
      return null
    } finally {
      faults.sessionReads = failing
    }
  }
  /** Since when the core has answered a report without a session. */
  let heardNoSession = false

  /** The last synchronization the core answered, and when. */
  let accepted: (Report & { at: number }) | undefined
  const bridges: FakeBridge[] = []
  const alive = () => bridges.filter((bridge) => bridge.diedAt === undefined)
  let accounts = 1000000
  let pairAccount = ''
  let loseAnswer = 0
  let slow = 0
  /** Requests that are held up on their way: the runtime gives up on them, and they arrive all the same. */
  let holdSyncs = 0
  let holdEvent: string | undefined
  /** When a request was last held up. Its runtime waits three seconds for it and sends nothing meanwhile. */
  let heldAt = 0
  let lastPairing: (Report & Record<string, unknown>) | undefined
  /** A runtime that stands still: its clock does not move, so its timers find nothing to do. */
  const frozen: (number | undefined)[] = []
  /** When runtime 0 sent the last request whose answer reached it: its stall is measured from there. */
  let lastContact = 0
  /** When each code was shown, how long it may live, and how long the copy that the core took was on its way. */
  const shownCodes = new Map<string, { at: number; ttl: number; transit?: number; core?: number }>()
  /** How many of the next bridge starts create no process. */
  let spawnFails = 0
  /** The next answer to a runtime names no attempt, and whether the runtime has had such an answer only since. */
  let empty: 'pair' | 'run' | undefined
  const emptied: boolean[] = []
  /** The next link is delivered while the record cannot be read before its write. */
  let refuseLink = false
  /** The runtime that stood still: until its next answer, it must leave the session directory alone. */
  let stalled: number | undefined
  /** The latest synchronization of runtime 0 from a connected bridge in `run`. */
  let lastRunning: (Report & Record<string, unknown>) | undefined
  /** A fixed delay for the next answer, and whether the next answer to an event is a 200 that says nothing. */
  let slowBy: number | undefined
  let garble = false
  /** Whether the core judged the latest event. */
  let judgedEvent = false
  /** The answer each runtime acts on: a bridge it starts belongs to that attempt. */
  const answered: { attemptId: string; generation: number }[] = []
  /** The code of the latest refusal of an event that the contract calls final. */
  let finalRefusal: string | undefined

  /** Only what the client reads. A real `Response` streams its body, which does not follow the simulated clock. */
  const respond = (status: number, body: unknown) =>
    ({ ok: status < 300, status, text: () => Promise.resolve(JSON.stringify(body)) }) as Response

  const nets: { down: boolean }[] = []
  /** What one synchronization shows about the pairing bridge and the stored binding. */
  function heard(body: Report, desired: string, before: Stored | undefined, sentAt: number, own: number): void {
    // In its first ten seconds the core takes nothing from a runtime that has no bridge.
    if (Date.now() - openedAt >= 10_000 || ['pairing', 'running', 'stopping'].includes(body.phase)) {
      accepted = { ...body, at: Date.now() }
      for (const bridge of bridges) {
        if (bridge.mode !== 'pair') continue
        // A `pairing` report speaks of this bridge only with its runtime, attempt and generation. Any other report says
        // that no pairing bridge runs.
        if (body.phase === 'pairing') {
          const same = bridge.attemptId === body.attemptId && bridge.generation === body.generation
          if (bridge.runtime !== own || !same) continue
          // It counts from its arrival, also when the bridge it speaks of has ended since.
          bridge.reportedAt = Date.now()
          bridge.reportedSentAt = Math.max(bridge.reportedSentAt ?? 0, sentAt)
        }
        bridge.observedSentAt = Math.max(bridge.observedSentAt ?? 0, sentAt)
      }
    }
    const linked = before && (before.state === 'ready' || before.state === 'linked_unapproved')
    if (linked) {
      const account = shownAbout(body, before.attemptId)
      const bound = boundTo(before)!.account
      const lost = body.session !== 'unknown' && body.session !== before.attemptId
      if (lost || (account !== null && account !== bound)) contradicted.add(before.attemptId!)
    }
    const after = stored()
    if (desired === 'pair' && after?.attemptId) {
      const owner = pairedBy.get(after.attemptId) ?? body.runtimeId
      if (owner !== body.runtimeId) violate('a pairing attempt went to a second runtime')
      pairedBy.set(after.attemptId, owner)
    }
    if (desired !== 'run') return
    if (!intact()) violate('run over damaged files')
    if (after?.state !== 'ready') violate('run in state ' + after?.state)
    if (!after) return
    if (body.session !== after.attemptId) violate('run with another session')
    const account = shownAbout(body, after.attemptId)
    if (account !== null && account !== boundTo(after)!.account) violate('run with another account')
    if (after.attemptId && contradicted.has(after.attemptId)) violate('run over a contradiction')
  }

  /** What reaches the core, at whatever moment it arrives. */
  function deliver(body: Report & Record<string, unknown>, event: boolean, own: 0 | 1, sentAt = Date.now()) {
    const before = stored()
    let response: Response
    let refusal: string | undefined
    let undo = () => {}
    if (!link) return { response: respond(500, {}), refusal }
    try {
      if (event) {
        if (body['type'] === 'linked') {
          const kept = boundTo(before ?? lastRead)
          const same = kept?.account === body.account
          const made = same
            ? kept
            : {
                installationId: (before ?? lastRead)!.installationId,
                account: body.account as string,
                generation: body['generation'] as number
              }
          const added = !reported.has(keyOf(made)) && !openFor(made!) && !completed.has(keyOf(made))
          if (added)
            reported.set(keyOf(made), {
              binding: made!,
              attemptId: body.attemptId!,
              generation: body['generation'] as number,
              causes: new Set()
            })
          const unblame = kept && !same ? blame('account', kept) : () => {}
          undo = () => {
            unblame()
            if (added) reported.delete(keyOf(made))
          }
        }
        judgedEvent = false
        link.event(body)
        judgedEvent = true
        if (body['type'] === 'code') {
          const [id, count] = [0, 20].map((from) =>
            Number.parseInt((body['modules'] as string).slice(from, from + 20), 2)
          )
          const bridge = bridges[id! - 1]!
          bridge.latestCode = Math.max(bridge.latestCode ?? 0, count!)
          // A code that the core has from this start already is not taken again.
          const shown = shownCodes.get(`${id}:${count}`)!
          if (shown.core !== restarts) Object.assign(shown, { core: restarts, transit: Date.now() - sentAt })
        }
        if (body['type'] === 'unlinked')
          if (bridges.some((b) => b.runtime === own && b.attemptId === body.attemptId && b.unanswered))
            violate('unlinked overtook an observation')
        if (body['type'] === 'failed' && body['reason'] === 'bridge_exited') {
          const mode = before?.state === 'awaiting_scan' ? 'pair' : 'run'
          const ran = bridges.some(
            (b) => b.attemptId === body.attemptId && b.generation === body['generation'] && b.mode === mode
          )
          if (!ran) violate('an attempt failed without a bridge')
        }
        // The runtime that saw another account reports it before it ends that run.
        if (own === 0 && body['type'] === 'failed' && keptWrong.get(body['generation'] as number) === restarts)
          if (stored()?.reason !== 'wrong_account') violate('a failure overtook a wrong account')
        response = respond(200, { accepted: true })
      } else {
        const undos: (() => void)[] = []
        // The core judges against what it holds, also while the file cannot be read.
        const held = before ?? lastRead
        const linked = held?.state === 'ready' || held?.state === 'linked_unapproved'
        const kept = boundTo(held)
        // The core ignores a report without a bridge in its start window, and one that does not hold the lease.
        const windowed = Date.now() - openedAt < 10_000 && !['pairing', 'running', 'stopping'].includes(body.phase)
        const other = accepted && accepted.runtimeId !== body.runtimeId && Date.now() - accepted.at < 10_000
        const ignored = windowed || other === true || body['schemaVersion'] !== 3
        if (!ignored && linked && body.session !== 'unknown' && body.session !== held.attemptId)
          undos.push(blame('session', kept))
        // Another account counts against the binding that its bridge ran for, and no other.
        const shows = typeof body.account === 'object' ? body.account : null
        if (!ignored && held && kept && shows && shows.id !== kept.account) {
          const current = shows.attemptId === held.attemptId && shows.generation === held.generation
          const earlier = !linked && shows.generation >= kept.generation && shows.generation < held.generation
          if (current || earlier) undos.push(blame('wrong account', kept))
        }
        // The same for a binding that is still to be stored, which the core judges as well.
        for (const entry of ignored ? [] : reported.values()) {
          const missing = body.session !== 'unknown' && body.session !== entry.attemptId
          if (missing) undos.push(blame('session', entry.binding))
          const own = shows?.attemptId === entry.attemptId && shows.generation === entry.generation
          if (shows && own && shows.id !== entry.binding.account) undos.push(blame('wrong account', entry.binding))
        }
        undo = () => {
          for (const each of undos) each()
        }
        const top = topSeq.get(body.runtimeId) ?? 0
        topSeq.set(body.runtimeId, Math.max(top, body['seq'] as number))
        const answer = link.sync(body)
        if ((body['seq'] as number) <= top) violate('an overtaken report was judged')
        const seen = typeof body.account === 'object' ? body.account : null
        const current = seen && seen.generation === before?.generation && seen.id !== boundTo(before)?.account
        if (!ignored && current && own === 0) heardWrong.add(seen.generation)
        if (!ignored && seen) heardAccounts.add(seen.id)
        if (!ignored && body.session === null) heardNoSession = true
        response = respond(200, answer)
        heard(body, answer.desired, before, sentAt, own)
      }
      observe()
    } catch (error) {
      observe()
      if (event) judgedEvent = false
      if (!(error instanceof LinkError)) return { response: respond(500, {}), refusal }
      // What was refused gives no reason to end anything: every refused event, and a report that was not looked at.
      if (event || ['invalid_body', 'stale_event', 'runtime_conflict', 'starting'].includes(error.code)) undo()
      if (event && error.code !== 'starting' && error.code !== 'runtime_conflict') refusal = error.code
      if (refusal) judgedEvent = true
      response = respond(error.status, { error: { code: error.code } })
    }
    return { response: response!, refusal }
  }

  /**
   * Runs `operation` with the record unreadable at the last check before a write. A refused one must leave the attempt
   * without the state that it asked for.
   */
  function refused<T extends { response: Response }>(operation: () => T, state: string, attemptId: string): T {
    faults.record = { skip: 1 }
    faults.failed = false
    const result = operation()
    faults.record = undefined
    if (faults.failed && result.response.status === 503) {
      owner((core) => core.view())
      const after = stored()
      if (after?.attemptId === attemptId && after.state === state) violate('a refused operation was committed')
    }
    return result
  }

  function transport(net: { down: boolean }): typeof fetch {
    return (async (input: URL, init: RequestInit) => {
      if (net.down || !coreUp || !link) throw new Error('unreachable')
      const body = JSON.parse(init.body as string) as Report & Record<string, unknown>
      const event = input.pathname === LINK_EVENT_PATH
      const own = owners.get(body.runtimeId) === nets[0] ? 0 : 1
      if (event && garble) {
        // Something between the two answers 200, and the core never saw the event.
        garble = false
        judgedEvent = false
        return respond(200, {})
      }
      // What a synchronization says about a connection is about the bridge that runs now.
      const live = alive().find((b) => b.mode === 'run' && b.runtime === own && !b.stopping)
      const said = typeof body.account === 'object' ? body.account : null
      if (!event && body.connected && said && body.phase === 'running' && live && live.account !== said.id)
        violate('connected said of another bridge')
      if (!event && body.session === null && onDisk() !== null) violate('a session reported missing that is there')
      if (!event && body.phase === 'pairing' && own === 0) lastPairing = body
      if (!event && body.phase === 'running' && body.connected && own === 0) lastRunning = body
      if (own === 0 && (event ? holdEvent === body['type'] : holdSyncs > 0)) {
        if (event) holdEvent = undefined
        else holdSyncs--
        const core = restarts
        const sentAt = Date.now()
        heldAt = sentAt
        // A core that has restarted never gets it: the connection went with the old one.
        setTimeout(
          () => {
            if (coreUp && restarts === core) deliver(body, event, own, sentAt)
          },
          4_000 + rng.below(6_000)
        )
        await new Promise((resolve) => setTimeout(resolve, 3_000))
        if (event) judgedEvent = false
        throw new Error('timed out')
      }
      const leftAt = Date.now()
      let delivered: ReturnType<typeof deliver>
      if (event && refuseLink && body['type'] === 'linked' && own === 0) {
        refuseLink = false
        delivered = refused(() => deliver(body, event, own), 'linked_unapproved', body.attemptId!)
      } else delivered = deliver(body, event, own)
      let { response } = delivered
      const { refusal } = delivered
      // Read now: a held up request can arrive while this answer is on its way.
      const judged = judgedEvent
      if (!event && response.ok) {
        const answer = JSON.parse(await response.text()) as { desired: string }
        emptied[own] = empty !== undefined && answer.desired !== 'unlink'
        response = respond(200, emptied[own] ? { desired: empty, attemptId: null, generation: 0 } : answer)
        if (emptied[own]) empty = undefined
      }
      // The answer is on its way while the bridge and the owner carry on.
      if (slow > 0) {
        slow--
        const delay = slowBy ?? 500 + rng.below(2_500)
        slowBy = undefined
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      if (loseAnswer > 0) {
        loseAnswer--
        throw new Error('answer lost')
      }
      if (event) {
        finalRefusal = refusal
        judgedEvent = judged
      } else if (response.ok) {
        if (own === 0) lastContact = leftAt
        if (stalled === own) stalled = undefined
        const shown = typeof body.account === 'object' ? body.account : null
        for (const bridge of bridges)
          if (shown && bridge.runtime === own && bridge.attemptId === shown.attemptId && bridge.unanswered === shown.id)
            bridge.unanswered = undefined
      }
      return response
    }) as unknown as typeof fetch
  }

  const spawn = (runtime: number): typeof startBridge =>
    (async (options, handlers) => {
      await Promise.resolve()
      if (emptied[runtime]) violate('a bridge started on an instruction without an attempt')
      if (!options.mayStart()) return undefined
      if (spawnFails > 0) {
        spawnFails--
        throw new Error('EAGAIN')
      }
      const id = bridges.length + 1
      const user = () => {
        const creds = JSON.parse(readFileSync(join(options.sessionDir, 'creds.json'), 'utf8'))
        return { id: creds.me.id as string }
      }
      const at = answered[runtime]!
      let firstCode = true
      const bridge: FakeBridge = {
        id,
        mode: options.mode,
        runtime,
        attemptId: at.attemptId,
        generation: at.generation,
        diedAt: undefined,
        stopping: false,
        show: () => {},
        emit: (event) => {
          if (bridge.diedAt !== undefined || bridge.stopping) return
          if (event['event'] === 'connected') {
            const id = String((event['user'] as { id: string }).id.split(/[:@]/)[0])
            bridge.account = id
            if (bridge.mode === 'run') bridge.unanswered = id
          }
          if (event['event'] === 'disconnected') {
            bridge.account = undefined
            // The next code is a first one again, for as long as the runtime counts it.
            firstCode = true
          }
          handlers.event(event)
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
        bridge.show = () => {
          if (bridge.diedAt !== undefined || bridge.stopping) return
          const count = codes++
          shownCodes.set(`${id}:${count}`, { at: Date.now(), ttl: firstCode ? 60_000 : 20_000 })
          firstCode = false
          bridge.emit({ event: 'qr', qr: `${id}:${count}` })
        }
        const next = () => {
          if (bridge.diedAt !== undefined) return
          bridge.show()
          setTimeout(next, codes === 1 ? 60_000 : 20_000)
        }
        setTimeout(next, 200)
      } else {
        setTimeout(() => (wrongStart ? startsWrong(bridge) : bridge.reconnect()), 200)
      }
      return {
        stop: (forceAfter = options.killMs) =>
          new Promise<void>((resolve) => {
            bridge.stopping = true
            setTimeout(
              () => {
                bridge.diedAt ??= Date.now()
                resolve()
              },
              bridge.stubborn ? forceAfter : Math.min(forceAfter, rng.below(300))
            )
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
      gate: bundle.gate,
      monotonic: () => frozen[index] ?? Date.now(),
      startBridge: spawn(index),
      encode: draw,
      log: (name, reason) => trace.push(`  ${index} ${name}${reason ? ' ' + reason : ''}`)
    })
    runtimes[index] = runtime
    actors.run(index, () => runtime.start())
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
      sync: (body: unknown) =>
        over(async () => {
          const answer = await real.sync(body)
          const index = net === nets[0] ? 0 : 1
          if (answer?.attemptId) answered[index] = { attemptId: answer.attemptId, generation: answer.generation }
          return answer
        }, body),
      event: (body: unknown, refused?: () => void) =>
        over(async () => {
          finalRefusal = undefined
          const done = await real.event(body, refused)
          if (done && !judgedEvent) violate('an unjudged event was dropped')
          if (!done && finalRefusal) violate('a finally refused event is kept: ' + finalRefusal)
          return done
        }, body)
    }
  }

  /** Faults are transient: each one heals a few steps later, so that sequences get somewhere to break. */
  const healing: { at: number; heal: () => void }[] = []
  let step = 0
  const later = (heal: () => void, least = 1, spread = 4) =>
    healing.push({ at: step + least + rng.below(spread), heal })
  function partition(index: number, least?: number, spread?: number): void {
    const net = nets[index]!
    net.down = true
    later(
      () => {
        net.down = false
      },
      least,
      spread
    )
  }
  let unreadable = false
  function readable(): void {
    if (unreadable && existsSync(recordPath)) chmodSync(recordPath, 0o600)
    unreadable = false
  }
  /** The next bridge in `run` logs in as another number, and may die at once. */
  let wrongStart = false
  function startsWrong(bridge: FakeBridge): void {
    wrongStart = false
    const dies = rng.chance(0.7)
    if (dies) slow = 1
    // Once the slow request has left, its answer arrives after the crash.
    const show = (waited: number) => {
      if (dies && slow > 0 && waited < 2_000) return void setTimeout(() => show(waited + 50), 50)
      showOther(bridge)
      if (dies) bridge.die(1)
    }
    show(0)
  }
  /** A bridge in `run` shows a number that is not the bound one. */
  function showOther(bridge: FakeBridge): void {
    if (bridge.stopping || bridge.diedAt !== undefined) return
    wrong.add(bridge.generation)
    if (bridge.runtime === 0) keptWrong.set(bridge.generation, restarts)
    bridge.emit({ event: 'connected', user: { id: String(++accounts) + ':2@s.whatsapp.net' } })
  }

  const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const marker = join(session, 'aira-attempt.json')
  faults.changed = (actor) => {
    if (actor === undefined) return violate('a change to the session directory by no known actor')
    if (stalled === actor) violate('a stale runtime changed the session directory')
    if (emptied[actor]) violate('an instruction without an attempt changed the session directory')
  }
  /** The next pairing start stands still, long enough for a successor to take over, which may be at work already. */
  function standStill(): void {
    const successor = rng.chance(0.5)
    const at = successor && rng.chance(0.5) ? 'writing' : 'deleted'
    faults.pause = {
      at,
      during: () => {
        trace.push(`  stands still after ${at}`)
        vi.setSystemTime(Date.now() + 12_000)
        if (successor) writeFileSync(marker, '{"attemptId":"successor"}\n', { mode: 0o600 })
        stalled = actors.getStore() as number
      }
    }
  }
  async function stopRuntime(index: number): Promise<void> {
    const runtime = runtimes[index]
    if (!runtime) return
    runtimes[index] = undefined
    const done = runtime.stop()
    // Longer than the slowest answer.
    await settle(5_000)
    await done
  }

  /** An owner's unlink: it may end the binding that the record holds, unless it is refused. */
  function unlinkNow(): void {
    owner((core) => {
      const expectedGeneration = core.view().generation
      const undo = blame('unlink', boundTo(stored()))
      try {
        core.unlink({ expectedGeneration })
      } catch (error) {
        if (error instanceof LinkError) undo()
        throw error
      }
    })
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
    if (!value) doubts++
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

  /** Whether the owner can see a code of this bridge: without one there is nothing to scan. */
  function obtained(bridge: FakeBridge): boolean {
    const view = owner((core) => core.view())
    const code = view?.attemptId ? owner((core) => core.code({ attemptId: view.attemptId })) : undefined
    return code !== undefined && Number.parseInt(code.modules.slice(0, 20), 2) === bridge.id
  }

  const actions: [number, string, () => void | Promise<void>][] = [
    [14, 'wait', () => settle(rng.below(4_000))],
    [3, 'wait long', () => settle(9_000 + rng.below(16_000))],
    [
      8,
      'pair',
      async () => {
        // Only one runtime, so that no other one writes while it stands still.
        if (!runtimes[1] && rng.chance(0.3)) standStill()
        owner((core) => core.pair({ expectedGeneration: core.view().generation }))
        if (faults.pause) await settle(2_500)
        faults.pause = undefined
      }
    ],
    [
      10,
      'scan',
      async () => {
        const bridge = alive().find((b) => b.mode === 'pair')
        if (!bridge || bridge.stopping || !obtained(bridge)) return
        // The owner often links the same phone again.
        if (!pairAccount || rng.chance(0.6)) pairAccount = String(++accounts)
        const creds = { ...syntheticCreds(), me: { id: pairAccount + ':1@s.whatsapp.net' } }
        writeFileSync(join(session, 'creds.json'), JSON.stringify(creds), { mode: 0o600 })
        bridge.scannedAt = Date.now()
        bridge.emit({ event: 'connected', user: creds.me })
        // The pairing process takes a moment to end.
        await settle(rng.below(2_000))
        bridge.die(0)
      }
    ],
    [9, 'confirm', () => void owner((core) => core.confirm({ attemptId: core.view().attemptId }))],
    [3, 'cancel', () => void owner((core) => core.cancel({ attemptId: core.view().attemptId }))],
    [3, 'unlink', unlinkNow],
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
      () => {
        const bridge = alive().find((b) => b.mode === 'run')
        if (!bridge) return
        showOther(bridge)
        if (rng.chance(0.5)) bridge.die(1)
      }
    ],
    [
      3,
      'other account at the next start',
      () => {
        wrongStart = true
      }
    ],
    [
      5,
      'partition',
      () => {
        const index = runtimes[1] && rng.chance(0.4) ? 1 : 0
        if (rng.chance(0.3)) partition(index, 8, 12)
        else partition(index)
      }
    ],
    [
      3,
      'cut off mid-work',
      async () => {
        const bridge = alive().find((b) => b.runtime === 0)
        if (!bridge || nets[0]!.down) return
        partition(0, 8, 12)
        bridge.reconnect()
        if (!runtimes[1]) await startRuntime(1)
        if (bridge.mode !== 'pair' || damaged || unreadable || !existsSync(recordPath)) return
        // The record cannot be read at about the time the other runtime may take over.
        await settle(9_000 + rng.below(1_000))
        doubts++
        unreadable = true
        chmodSync(recordPath, 0)
        await settle(rng.below(2_000))
        readable()
      }
    ],
    [
      3,
      'reconnect under the watchdog',
      async () => {
        const bridge = alive().find((b) => b.mode === 'run' && b.runtime === 0 && !b.stopping)
        if (!bridge || nets[0]!.down) return
        bridge.emit({ event: 'disconnected' })
        nets[0]!.down = true
        await settle(3_600 + rng.below(500))
        // A synchronization leaves now and its answer is slow. The bridge is back before the watchdog stops it.
        nets[0]!.down = false
        slow = 1
        slowBy = 1_000 + rng.below(600)
        for (let waited = 0; slow > 0 && waited < 30; waited++) await settle(50)
        bridge.reconnect()
        wrongStart = true
      }
    ],
    [
      3,
      'another account while an unlink is on its way',
      async () => {
        const bridge = alive().find((b) => b.mode === 'run' && b.runtime === 0 && !b.stopping)
        if (!bridge || nets[0]!.down) return
        unlinkNow()
        slow = 1
        for (let waited = 0; slow > 0 && waited < 30; waited++) await settle(50)
        showOther(bridge)
      }
    ],
    [
      3,
      'connect and disconnect at once',
      async () => {
        const bridge = alive().find((b) => !b.stopping)
        if (!bridge) return
        slow = 1
        for (let waited = 0; slow > 0 && waited < 30; waited++) await settle(50)
        if (bridge.mode === 'run') {
          bridge.reconnect()
        } else {
          // Scanned, and the connection is gone again while the pairing process lives on.
          if (bridge.stopping || bridge.diedAt !== undefined || !obtained(bridge)) return
          bridge.scannedAt = Date.now()
          bridge.emit({ event: 'connected', user: { id: String(++accounts) + ':1@s.whatsapp.net' } })
        }
        bridge.emit({ event: 'disconnected' })
      }
    ],
    [
      3,
      'deletion fails half-way',
      () => {
        faults.removals = 1
      }
    ],
    [
      3,
      'a 200 that says nothing',
      () => {
        garble = true
      }
    ],
    [
      3,
      'a report held up on its way',
      async () => {
        if (!runtimes[1] && rng.chance(0.7)) await startRuntime(1)
        holdSyncs = 1
      }
    ],
    [
      3,
      'an event held up on its way',
      () => {
        holdEvent = rng.chance(0.5) ? 'linked' : 'failed'
      }
    ],
    [
      4,
      'a code overtaken by the next one',
      async () => {
        const bridge = alive().find((b) => b.mode === 'pair' && b.runtime === 0 && !b.stopping)
        if (!bridge) return
        holdEvent = 'code'
        bridge.show()
        await settle(1_500)
        bridge.show()
        await settle(9_000)
      }
    ],
    [
      4,
      'a heartbeat of another generation',
      async () => {
        const bridge = alive().find((b) => b.mode === 'pair' && b.runtime === 0 && !b.stopping)
        const last = lastPairing
        if (!bridge || nets[0]!.down || last?.attemptId !== bridge.attemptId || !obtained(bridge)) return
        partition(0)
        await settle(5_500)
        if (!coreUp) return
        const late = { ...last, seq: (last['seq'] as number) + 1, generation: bridge.generation - 1 }
        deliver(late, false, 0)
        check()
      }
    ],
    [
      4,
      'a runtime stands still with a bridge that will not end',
      async () => {
        const bridge = alive().find((b) => b.mode === 'run' && b.runtime === 0 && !b.stopping)
        if (!bridge || nets[0]!.down) return
        bridge.stubborn = true
        if (!runtimes[1]) await startRuntime(1)
        nets[0]!.down = true
        frozen[0] = Date.now()
        // Its watchdog next runs up to nine seconds after the last contact: within the accepted limit.
        await settle(Math.max(0, lastContact + 7_300 + rng.below(1_700) - Date.now()))
        frozen[0] = undefined
        await settle(5_000)
        nets[0]!.down = false
      }
    ],
    [
      4,
      'the core dies while grants end',
      async () => {
        if (!coreUp || !open().length) return
        doubts++
        failGrants = true
        unlinkNow()
        failGrants = false
        restarts++
        contradicted.clear()
        accepted = undefined
        openCore()
        await settle(1_000)
      }
    ],
    [
      3,
      'slow answers',
      () => {
        slow = 1 + rng.below(4)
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
        if (unreadable) return
        if (damaged) return repair()
        later(repair)
        const path = rng.chance(0.5) ? recordPath : tokenPath
        if (!existsSync(path)) return
        doubts++
        damaged = { path, text: readFileSync(path, 'utf8') }
        const restore = readOnly
        if (restore) writable(true)
        writeFileSync(path, 'damaged\n')
        if (restore) writable(false)
      }
    ],
    [
      2,
      'unreadable record',
      () => {
        if (damaged || unreadable || !existsSync(recordPath)) return
        doubts++
        unreadable = true
        chmodSync(recordPath, 0)
        later(readable)
      }
    ],
    [
      1,
      'lose session',
      () => {
        asTest(() => rmSync(join(session, 'creds.json'), { force: true }))
      }
    ],
    [4, 'second runtime', () => (runtimes[1] ? stopRuntime(1) : startRuntime(1))],
    [
      3,
      'a bridge process that is never created',
      () => {
        spawnFails = 1 + rng.below(2)
      }
    ],
    [
      4,
      'a heartbeat that matches one identifier',
      async () => {
        const bridge = alive().find((b) => b.mode === 'pair' && b.runtime === 0 && !b.stopping)
        const last = lastPairing
        if (!bridge || nets[0]!.down || last?.attemptId !== bridge.attemptId || !obtained(bridge)) return
        // The injected report takes the next `seq`, so the runtime's own next one is refused. After a held up request
        // that is too long without an answer for the bridge to live.
        const undisturbed = !holdSyncs && Date.now() - heldAt >= 3_000
        const other = rng.chance(0.5) ? { generation: bridge.generation - 1 } : { attemptId: randomUUID() }
        deliver({ ...last, seq: (last['seq'] as number) + 1, ...other }, false, 0)
        await settle(2_500)
        bridge.show()
        await settle(1_500)
        const whole =
          undisturbed && !damaged && !unreadable && !readOnly && !nets[0]!.down && !loseAnswer && !slow && !garble
        const open = bridge.diedAt === undefined && !bridge.stopping && bridge.scannedAt === undefined
        const view = owner((core) => core.view())
        if (whole && open && !holdEvent && view?.attemptId === bridge.attemptId && view?.state === 'awaiting_scan')
          if (!obtained(bridge)) violate('a heartbeat of another pairing ended this one')
      }
    ],
    [
      4,
      'a running heartbeat of another generation',
      () => {
        const last = lastRunning
        if (!last || !coreUp || last.attemptId !== stored()?.attemptId) return
        deliver({ ...last, seq: (last['seq'] as number) + 1, generation: (last.generation as number) - 1 }, false, 0)
        check()
      }
    ],
    [
      4,
      'a failed write and then no session',
      async () => {
        const bridge = alive().find((b) => b.mode === 'run' && b.runtime === 0 && !b.stopping)
        const held = stored()
        if (!bridge || nets[0]!.down || runtimes[1] || damaged || unreadable || readOnly || loseAnswer || slow) return
        // A request held up on its way keeps the runtime from sending the synchronization that this expects.
        if (holdSyncs || holdEvent === 'failed') return
        if (held?.state !== 'ready') return
        const core = restarts
        writable(false)
        bridge.die(1)
        await settle(1_500)
        // No owner request from here on: it would finish the write first.
        heardNoSession = false
        faults.sessionReads = 0
        asTest(() => rmSync(join(session, 'creds.json'), { force: true }))
        await settle(2_500)
        writable(true)
        await settle(2_500)
        if (core === restarts && heardNoSession && openFor(boundTo(held))) violate('a missing session left the grants')
      }
    ],
    [
      4,
      'a session read that fails',
      () => {
        faults.sessionReads = 1 + rng.below(4)
      }
    ],
    [
      4,
      'a recovery that cannot read',
      () => {
        if (!coreUp || !link || damaged || unreadable || readOnly) return
        const state = owner((core) => core.view())?.state
        writable(false)
        if (state === 'ready') unlinkNow()
        else owner((core) => core.cancel({ attemptId: core.view().attemptId }))
        writable(true)
        // The integrity check reads the record once. The next read is the recovery's.
        faults.record = { skip: 1 }
        faults.failed = false
        const answer = owner((core) => core.view())
        faults.record = undefined
        if (faults.failed && answer) violate('an answer over a recovery that could not read')
      }
    ],
    [
      4,
      'a garbled report of another runtime',
      () => {
        if (!lastRunning || !owner((core) => core.view())?.online) return
        deliver({ ...lastRunning, runtimeId: randomUUID(), schemaVersion: 2 }, false, 1)
        if (owner((core) => core.view())?.online === false)
          violate('a garbled report of another runtime closed the link')
      }
    ],
    [
      3,
      'a link that is refused',
      () => {
        refuseLink = true
      }
    ],
    [
      4,
      'an owner change that is refused',
      () => {
        if (!coreUp || !link || damaged || unreadable || readOnly) return
        const view = owner((core) => core.view())
        const attemptId = view?.attemptId
        if (!attemptId) return
        const confirm = view.state === 'linked_unapproved'
        if (!confirm && view.state !== 'ready') return
        const undo = confirm ? () => {} : blame('unlink', boundTo(stored()))
        refused(
          () => {
            let status = 200
            try {
              if (confirm) link!.confirm({ attemptId })
              else link!.unlink({ expectedGeneration: view.generation })
            } catch (error) {
              status = error instanceof LinkError ? error.status : 500
              if (error instanceof LinkError) undo()
            }
            return { response: respond(status, {}) }
          },
          confirm ? 'ready' : 'unlinked',
          attemptId
        )
        observe()
      }
    ],
    [
      5,
      'a garbled report overtakes an earlier one',
      () => {
        const last = lastRunning
        const holder = accepted
        if (!last || !coreUp || holder?.runtimeId !== last.runtimeId || Date.now() - holder.at >= 4_000) return
        if (Date.now() - openedAt < 10_000 || damaged || unreadable) return
        const seq = (last['seq'] as number) + 1
        deliver({ ...last, seq: seq + 1, schemaVersion: 2 }, false, 0)
        const { response } = deliver({ ...last, seq, session: null }, false, 0)
        if (response.ok) violate('a report that a garbled one had overtaken was judged')
      }
    ],
    [
      3,
      'a report that is not JSON',
      () => {
        if (!link || !owner((core) => core.view())?.online) return
        // What the gateway does with such a body.
        link.unreadable()
        if (owner((core) => core.view())?.online) violate('a report that nobody can read left the judgement standing')
      }
    ],
    [
      4,
      'an instruction without an attempt',
      () => {
        empty = rng.chance(0.5) ? 'pair' : 'run'
      }
    ],
    [
      5,
      'two handoffs around a failed pairing',
      async () => {
        const bridge = alive().find((b) => b.mode === 'run' && b.runtime === 0 && !b.stopping)
        const held = stored()
        if (!bridge || nets[0]!.down || damaged || unreadable || readOnly || held?.state !== 'ready') return
        const binding = boundTo(held)!
        const core = restarts
        // Runtime 0 sees another account and cannot say so.
        nets[0]!.down = true
        showOther(bridge)
        const other = String(accounts)
        if (!runtimes[1]) await startRuntime(1)
        await settle(12_000)
        alive()
          .find((b) => b.runtime === 1 && b.mode === 'run')
          ?.die(1)
        await settle(2_000)
        if (stored()?.state !== 'failed') {
          nets[0]!.down = false
          return
        }
        const fails = rng.chance(0.6)
        if (fails) writable(false)
        owner((core) => core.pair({ expectedGeneration: core.view().generation }))
        await stopRuntime(1)
        await settle(6_000)
        nets[0]!.down = false
        await settle(2_500)
        if (fails) writable(true)
        await settle(2_500)
        const survived = openFor(binding) !== undefined
        if (core === restarts && heardAccounts.has(other) && survived) violate('a late report left the grants')
      }
    ]
  ]
  const total = actions.reduce((sum, [weight]) => sum + weight, 0)

  /** What must hold after every step. */
  function check(): void {
    if (alive().length > 1) violate('two bridges')
    const record = stored()
    if (record?.reason === 'wrong_account' && !wrong.has(record.generation)) violate('wrong account without cause')
    const view = owner((core) => core.view())
    if (view?.online) {
      const report = accepted
      if (!intact()) violate('online over damaged files')
      if (view.state !== 'ready') violate('online in state ' + view.state)
      if (!report || Date.now() - report.at >= 10_000) violate('online without a recent report')
      else if (report.phase !== 'running' || !report.connected || shownAbout(report, view.attemptId) !== view.account)
        violate('online against the report')
      else if (report.attemptId !== view.attemptId || report.generation !== view.generation)
        violate('online for another pairing')
    }
    if (view?.state === 'awaiting_scan') {
      const code = owner((core) => core.code({ attemptId: view.attemptId }))
      if (code) {
        const bridge = bridges[Number.parseInt(code.modules.slice(0, 20), 2) - 1]!
        if (Date.now() - (bridge.reportedAt ?? 0) >= 5_000) violate('a code of a bridge unheard for five seconds')
        if (bridge.diedAt !== undefined && (bridge.observedSentAt ?? 0) > bridge.diedAt)
          violate(`code of dead bridge ${bridge.id}`)
        const count = Number.parseInt(code.modules.slice(20, 40), 2)
        if (count < (bridge.latestCode ?? 0)) violate('an earlier code replaced a later one')
        // The core's end follows its receipt, so this code ends as much later as it was on its way.
        const shown = shownCodes.get(`${bridge.id}:${count}`)!
        if (Date.now() - shown.at >= shown.ttl + shown.transit!) violate('a code past its lifetime')
        if (bridge.scannedAt !== undefined && (bridge.reportedSentAt ?? 0) > bridge.scannedAt)
          violate('code after scan')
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
    readable()
    for (const bridge of alive()) bridge.reconnect()
    if (nets[0]) nets[0].down = false
    loseAnswer = 0
    slow = 0
    wrongStart = false
    faults.removals = undefined
    garble = false
    holdSyncs = 0
    holdEvent = undefined
    frozen.length = 0
    spawnFails = 0
    empty = undefined
    refuseLink = false
    faults.pause = undefined
    faults.sessionReads = 0
    faults.record = undefined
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
    for (const grant of open()) {
      // Grants stay only with exactly the binding that the record still holds.
      if (keyOf(grant.binding) !== keyOf(boundTo(record))) violate('grants never ended: ' + keyOf(grant.binding))
      // Unless the core restarted and could not have stored it, a wrong account that was seen ends them.
      if ([...grant.generations].some((generation) => keptWrong.get(generation) === restarts))
        violate('grants survived a wrong account')
    }
    if (violations.length) fail('after the faults')
  } finally {
    faults.removals = undefined
    faults.pause = undefined
    faults.changed = undefined
    faults.sessionReads = 0
    faults.record = undefined
    readable()
    if (readOnly) writable(true)
    await stopRuntime(0)
    await stopRuntime(1)
    vi.useRealTimers()
  }
}

describe('seeded faults over the link, the runtime and the client', () => {
  it('holds every invariant and settles by itself', async () => {
    const seeds = ONLY ? [Number(ONLY)] : [...PINNED, ...Array.from({ length: RUNS }, (_, index) => FROM + index)]
    for (const seed of seeds) await simulate(seed)
    expect(seeds.length).toBeGreaterThan(0)
  }, 3_000_000)
})
