import { randomUUID } from 'node:crypto'
import { CAPABILITIES } from '../access/wire.js'
import {
  type BundleRegistry,
  type LinkAnswer,
  type LinkReason,
  parseIdentity,
  type RuntimePhase,
  STOP_AFTER_MS
} from '../whatsapp/protocol.js'
import { type AccessRelay, type Closing, createAccessRelay } from './access.js'
import { type Bridge, type BridgeMode, type DrawnCode, drawCode, GATE_PATH, startBridge } from './bridge.js'
import type { LinkClient } from './client.js'
import { createClosures } from './closures.js'
import {
  bundleMatches,
  checkSession,
  deleteSession,
  gateMatches,
  markSession,
  sessionAttempt,
  sessionSelf,
  treeMatches
} from './files.js'

// The runtime does what the core asks and nothing on its own (docs/trd/whatsapp-runtime.md#link-protocol).

/** Without a valid answer for this long, the bridge is told to stop, and forced if it has not gone this much later. */
export { STOP_AFTER_MS }
export const KILL_AFTER_MS = 3000
/** A running bridge rewrites its credentials in place. Unreadable for this long, they are missing. */
const REWRITE_TOLERANCE_MS = 5000
/** Events that wait for the core. There are only a few kinds, and the oldest goes first. */
const MAX_OUTBOX = 16

export interface RuntimeOptions {
  client: LinkClient
  bridgeDir: string
  sessionDir: string
  bundleId: string
  buildSha: string
  registry: BundleRegistry
  /** The expected `treeId` of the whole bridge directory. */
  treeId: string
  /** The gate of a `run` bridge. Tests give one that reviews their stand-in bridge. */
  gate?: string
  /** Runs between the bundle check and the freshness check. Tests make the check slow with it. */
  afterBundleCheck?: () => void
  /** Fixed event names and reason codes only. */
  log: (event: string, reason?: LinkReason) => void
  encode?: (payload: string) => DrawnCode
  /** The bridge process. A simulation replaces it. */
  startBridge?: typeof startBridge
  /** Runs between the session check and the last freshness check. Tests make the check slow with it. */
  afterSessionCheck?: () => void
  syncMs?: number
  lossMs?: number
  killMs?: number
  monotonic?: () => number
}

interface Attempt {
  attemptId: string | null
  generation: number
}

interface Running extends Attempt {
  /** Its own id: what one bridge showed says nothing about the next. */
  run: number
  key: string
  mode: BridgeMode
  bridge?: Bridge
  /** A `run` bridge only. */
  access?: AccessRelay
  account?: string
  connected: boolean
  codes: number
  error?: LinkReason
  /** The core has answered a synchronization that showed this bridge. */
  reported: boolean
}

/** An account a bridge showed, with the attempt and generation of that bridge. */
interface Observation {
  run: number
  id: string
  attemptId: string | null
  generation: number
}

type Outgoing = Attempt & Record<string, unknown> & { type: string }

const keyOf = (answer: LinkAnswer): string => `${answer.desired}:${answer.attemptId}:${answer.generation}`

/** The owner compares a phone number, so no other kind of identity is an account. */
function accountOf(user: unknown): string | undefined {
  const id = (user as { id?: unknown } | null)?.id
  const identity = typeof id === 'string' ? parseIdentity(id) : undefined
  return identity?.server === 's.whatsapp.net' ? identity.number : undefined
}

export function createRuntime(options: RuntimeOptions) {
  const runtimeId = randomUUID()
  const syncMs = options.syncMs ?? 1000
  const lossMs = options.lossMs ?? STOP_AFTER_MS
  const killMs = options.killMs ?? KILL_AFTER_MS
  const monotonic = options.monotonic ?? (() => performance.now())
  const encode = options.encode ?? ((payload: string) => drawCode(options.bridgeDir, payload))
  const outbox: Outgoing[] = []
  const spawnBridge = options.startBridge ?? startBridge
  /** What was closed outlives the bridge that saw the evidence. */
  const closures = createClosures<Closing>()
  /** Observations that the core has not answered yet. */
  const unreported: Observation[] = []
  let running: Running | undefined
  let runs = 0
  let syncs = 0
  let codeOrdinal = 0
  /** The attempt whose code was scanned. A lost connection does not take that back. */
  let scanned: string | null = null
  /** Settles when the last stopped child has gone, so that two bridges never overlap. */
  let stopping: Promise<void> = Promise.resolve()
  let isStopping = false
  /** The request already carried out or failed. The same one never starts the bridge again. */
  let finished: (Attempt & { key: string; phase: RuntimePhase }) | undefined
  let stopped = false
  /** Since when a session that a bridge may be rewriting has not been complete. */
  let unreadableSince: number | undefined
  /** The attempt of the session as it was last really read, since this runtime last changed the directory. */
  let known: { attemptId: string; at: number } | undefined
  /** When the last answered request was sent. The core saw it no earlier than that. */
  let lastContact = 0
  let loop: Promise<void> | undefined
  let watchdog: NodeJS.Timeout | undefined
  let wake: (() => void) | undefined
  /** The next synchronization does not wait for its turn. */
  let urgent = false

  function reportNow(): void {
    if (wake) wake()
    else urgent = true
  }

  /** A code is worth nothing once its bridge is gone, or once a newer one exists. */
  function dropCodes(): void {
    for (let i = outbox.length - 1; i >= 0; i--) if (outbox[i]!.type === 'code') outbox.splice(i, 1)
  }

  function send(attempt: Attempt, type: string, extra: Record<string, unknown> = {}): void {
    if (type === 'code') dropCodes()
    const { attemptId, generation } = attempt
    outbox.push({ type, attemptId, generation, ...extra })
    if (outbox.length > MAX_OUTBOX) outbox.shift()
  }

  function fail(attempt: Attempt & { key: string }, reason: LinkReason): void {
    finished = { ...attempt, phase: 'idle' }
    options.log('bridge.failed', reason)
    send(attempt, 'failed', { reason })
  }

  /** The core saw this runtime recently enough to act on what it said. */
  const fresh = (): boolean => !stopped && monotonic() - lastContact < lossMs

  /**
   * What is left before a bridge must be gone. It counts from the last contact, not from now, so that a timer that ran
   * late never keeps one past the moment at which the core may admit a successor.
   */
  const forceAfter = (): number => Math.max(0, Math.min(killMs, lastContact + lossMs + killMs - monotonic()))

  function stopBridge(): Promise<void> {
    const bridge = running?.bridge
    running?.access?.close()
    running = undefined
    dropCodes()
    if (bridge) {
      isStopping = true
      stopping = bridge.stop(forceAfter()).then(() => {
        isStopping = false
        options.log('bridge.stopped')
      })
    }
    return stopping
  }

  /** The bridge ran into something it cannot continue from. */
  function abandon(current: Running, reason: LinkReason): void {
    if (running !== current) return
    // The account report carries this one: the core decides which account is wrong. No key holds the run back: the
    // unanswered report does, and a core that forgets it in a restart and asks again gets a new bridge.
    if (reason === 'wrong_account') {
      finished = { ...current, key: '', phase: 'idle' }
      options.log('bridge.failed', reason)
    } else fail(current, reason)
    void stopBridge()
  }

  function onEvent(current: Running, event: Record<string, unknown>): void {
    if (running !== current) return
    if (event['event'] === 'qr') {
      if (current.mode === 'pair' && scanned === current.attemptId) return
      if (current.mode === 'run') {
        abandon(current, 'logged_out')
        return
      }
      if (typeof event['qr'] !== 'string') return
      try {
        // WhatsApp keeps the first code for a minute and each later one for twenty seconds.
        const until = monotonic() + (current.codes++ === 0 ? 60_000 : 20_000)
        send(current, 'code', { ...encode(event['qr']), ordinal: ++codeOrdinal, until })
      } catch (error) {
        // A disk that does not answer proves nothing about the bridge: its next code is tried.
        const { code } = error as NodeJS.ErrnoException
        if (/^E[A-Z]+$/.test(code ?? '')) options.log('bundle.unreadable')
        else abandon(current, 'bridge_exited')
      }
    } else if (event['event'] === 'connected') {
      const account = accountOf(event['user'])
      if (!account) {
        abandon(current, 'bridge_exited')
        return
      }
      const second = current.account !== undefined && current.account !== account
      current.account = account
      current.connected = true
      if (current.mode !== 'run') {
        // The code was scanned: the core takes it back at once.
        scanned = current.attemptId
        dropCodes()
        reportNow()
        return
      }
      // Grants come only once the core has this account.
      reportNow()
      const { run, attemptId, generation } = current
      if (!unreported.some((seen) => seen.id === account && seen.run === run)) {
        unreported.push({ run, id: account, attemptId, generation })
        if (unreported.length > MAX_OUTBOX) unreported.shift()
      }
      // A second account is never the bound one: stop without waiting for the core.
      if (second) abandon(current, 'wrong_account')
    } else if (event['event'] === 'disconnected') {
      current.connected = false
      current.codes = 0
    } else if (event['event'] === 'error') {
      if (event['error'] === 'logged_out' || event['error'] === 'passkey_required') current.error = event['error']
    }
  }

  function onExit(current: Running, code: number | null): void {
    current.access?.close()
    if (running !== current) return
    running = undefined
    dropCodes()
    if (current.mode === 'pair' && code === 0 && current.account) {
      finished = { ...current, phase: 'paired' }
      options.log('bridge.linked')
      send(current, 'linked', { account: current.account })
      return
    }
    fail(current, current.error ?? (code === 78 ? 'passkey_required' : 'bridge_exited'))
  }

  async function start(mode: BridgeMode, answer: LinkAnswer): Promise<void> {
    const attempt = { key: keyOf(answer), attemptId: answer.attemptId, generation: answer.generation }
    let same: boolean
    try {
      same =
        bundleMatches(options.bridgeDir, options.bundleId, options.registry) &&
        treeMatches(options.bridgeDir, options.treeId) &&
        (mode === 'pair' || gateMatches(options.gate ?? GATE_PATH, options.registry))
    } catch {
      // Nothing is proven: the bridge stays stopped, and the next fresh answer reads again.
      options.log('bundle.unreadable')
      return
    }
    if (!same) return fail(attempt, 'bundle_mismatch')
    options.afterBundleCheck?.()
    // Hashing takes time. An answer that went stale meanwhile starts nothing and touches no session.
    if (!fresh()) {
      options.log('link.stale')
      return
    }
    if (mode === 'pair') known = undefined
    try {
      // A new pairing starts from nothing, or the bridge would reuse an earlier login without a code.
      if (mode === 'pair' && !deleteSession(options.sessionDir, fresh)) {
        options.log('link.stale')
        return
      }
      checkSession(options.sessionDir)
      if (mode === 'pair' && !markSession(options.sessionDir, answer.attemptId!, fresh)) {
        options.log(fresh() ? 'session.busy' : 'link.stale')
        return
      }
    } catch (error) {
      // A disk that fails ends nothing: it is tried again on the next answer. Only what the directory holds does.
      if (typeof (error as NodeJS.ErrnoException).code === 'string') {
        options.log('session.busy')
        return
      }
      options.log('session.refused')
      return fail(attempt, 'bridge_exited')
    }
    /** Asked right before the child exists. A `run` needs the complete session of exactly this attempt. */
    const mayStart = (): boolean => {
      if (!fresh()) options.log('link.stale')
      else if (mode === 'run' && sessionAttempt(options.sessionDir, false) !== answer.attemptId)
        options.log('session.unusable')
      else {
        options.afterSessionCheck?.()
        // Reading the session takes time too.
        if (fresh()) return true
        options.log('link.stale')
      }
      return false
    }
    const current: Running = { ...attempt, run: ++runs, mode, connected: false, codes: 0, reported: false }
    running = current
    if (mode === 'run')
      current.access = createAccessRelay({
        runtimeId,
        request: async (action, body, timeoutMs) => options.client.access?.(action, body, timeoutMs),
        post: (message) => current.bridge?.post?.(message),
        send: async (chat, text) => (await current.bridge?.send?.(chat, text)) ?? 'failed',
        fresh: () => running === current && fresh(),
        group: async (address) => current.bridge?.group?.(address),
        self: () => sessionSelf(options.sessionDir),
        monotonic,
        closures
      })
    try {
      current.bridge = await spawnBridge(
        { ...options, mode, killMs, mayStart },
        {
          event: (event) => onEvent(current, event),
          message: (value) => current.access?.receive(value),
          exit: (code) => onExit(current, code)
        }
      )
      if (!current.bridge) {
        if (running === current) running = undefined
        return
      }
      options.log('bridge.started')
    } catch {
      // No process ever existed, so nothing ended: the next fresh answer tries again, until the attempt expires.
      if (running === current) running = undefined
      options.log('bridge.not_started')
      return
    }
    // Stopped or failed while the process was starting.
    if (running !== current || stopped) {
      stopping = current.bridge.stop(forceAfter())
      await stopping
    }
  }

  async function apply(answer: LinkAnswer): Promise<void> {
    const key = keyOf(answer)
    const { desired } = answer
    if (desired === 'pair' || desired === 'run') {
      if (running?.key === key || finished?.key === key) return
      await stopBridge()
      // What an earlier bridge saw is judged before the next one starts.
      if (unreported.length) return reportNow()
      await start(desired, answer)
      return
    }
    // A pairing bridge that has to stop is over, and its attempt with it.
    if (desired === 'idle' && running?.mode === 'pair') fail(running, 'interrupted')
    await stopBridge()
    if (desired !== 'unlink' || outbox.some((event) => event.type === 'unlinked')) return
    // Deleting cannot be undone, and stopping the bridge took time.
    if (!fresh()) {
      options.log('link.stale')
      return
    }
    known = undefined
    try {
      // The pinned bridge has no logout route: the device stays listed on the phone until the owner removes it.
      if (!deleteSession(options.sessionDir, fresh)) {
        options.log('link.stale')
        return
      }
    } catch {
      options.log('session.delete_failed')
      return
    }
    finished = undefined
    options.log('session.deleted')
    send(answer, 'unlinked')
  }

  function phase(): RuntimePhase {
    // `pairing` and `running` mean that a bridge process exists.
    if (running) return running.mode === 'pair' ? 'pairing' : 'running'
    return isStopping ? 'stopping' : (finished?.phase ?? 'idle')
  }

  /** What the directory holds. While a bridge may be writing it, a short incomplete spell is no loss. */
  function readSession(): string | null {
    // The tolerance counts from before the read, however long that takes.
    const readAt = monotonic()
    const complete = sessionAttempt(options.sessionDir, false)
    if (complete === 'unknown') return complete
    if (complete !== null || (running === undefined && !isStopping)) {
      unreadableSince = undefined
      return complete
    }
    unreadableSince ??= readAt
    return monotonic() - unreadableSince < REWRITE_TOLERANCE_MS ? sessionAttempt(options.sessionDir, true) : null
  }

  /** What to report. A read that fails for a moment repeats what was read before, and never longer than this. */
  function session(): string | null {
    const readAt = monotonic()
    const read = readSession()
    if (read !== 'unknown') {
      known = read === null ? undefined : { attemptId: read, at: readAt }
      return read
    }
    return known && monotonic() - known.at < REWRITE_TOLERANCE_MS ? known.attemptId : read
  }

  async function tick(): Promise<void> {
    const about = running ?? finished
    const bridge = running
    const sentAt = monotonic()
    const seen = unreported[0]
    // What a `run` bridge has shown stays reported, connected or not.
    const shown =
      running?.mode === 'run' && running.account
        ? { run: running.run, id: running.account, attemptId: running.attemptId, generation: running.generation }
        : null
    const sending = seen ?? shown
    // `connected` speaks of the bridge that the account came from, and in a pairing of the scan.
    const connected =
      running?.mode === 'pair'
        ? scanned === running.attemptId
        : (running?.connected ?? false) && (!sending || sending.run === running!.run)
    const answer = await options.client.sync({
      schemaVersion: 3,
      runtimeId,
      seq: ++syncs,
      bundleId: options.bundleId,
      buildSha: options.buildSha,
      phase: phase(),
      session: session(),
      account: sending && { id: sending.id, attemptId: sending.attemptId, generation: sending.generation },
      connected,
      attemptId: about?.attemptId ?? null,
      generation: about?.generation ?? null,
      capabilities: CAPABILITIES
    })
    if (stopped || !answer) return
    lastContact = sentAt
    if (bridge) bridge.reported = true
    if (seen !== undefined && unreported[0] === seen) unreported.shift()
    // Events about an earlier generation would only be refused.
    for (let i = outbox.length - 1; i >= 0; i--) if (outbox[i]!.generation !== answer.generation) outbox.splice(i, 1)
    await apply(answer)
    // What an answer grants is for the bridge that its synchronization showed. A replacement has shown nothing yet.
    if (answer.desired === 'run' && running?.key === keyOf(answer))
      running.access?.apply(running === bridge && bridge.connected ? answer.access : undefined)
    await flush()
  }

  async function flush(): Promise<void> {
    while (outbox.length && !stopped) {
      const next = outbox[0]!
      // The core takes a code only of a bridge it has heard of.
      if (next.type === 'code' && !running?.reported) return
      // What a bridge of this attempt saw is judged before the attempt ends.
      // An unlink deletes the whole attempt, so every observation of it goes first.
      const unjudged = (seen: Observation) =>
        seen.attemptId === next.attemptId && (next.type === 'unlinked' || seen.generation === next.generation)
      if (next.type !== 'code' && unreported.some(unjudged)) return
      const { until, ...body } = next
      // A code is sent with what is left of it at this moment, and not at all once nothing is.
      const left = typeof until === 'number' ? Math.floor(until - monotonic()) : undefined
      if (left === undefined || left > 0) {
        const expiry = left === undefined ? {} : { expiresInMs: left }
        // A run whose failure was refused for good may be started again, or the core would wait for it for ever.
        const refused = () => {
          if (next.type === 'failed' && finished?.key === `run:${next.attemptId}:${next.generation}`)
            finished = undefined
        }
        if (!(await options.client.event({ schemaVersion: 3, runtimeId, ...body, ...expiry }, refused))) return
      }
      const index = outbox.indexOf(next)
      if (index !== -1) outbox.splice(index, 1)
    }
  }

  async function run(): Promise<void> {
    while (!stopped) {
      try {
        await tick()
      } catch {
        options.log('runtime.tick_failed')
      }
      if (stopped) return
      if (urgent) {
        urgent = false
        continue
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, syncMs)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      wake = undefined
    }
  }

  return {
    start(): void {
      // Apart from the sync loop, which can hang on a request.
      watchdog = setInterval(
        () => {
          if (!running || monotonic() - lastContact < lossMs) return
          options.log('link.lost')
          // The attempt of a pairing bridge ends with it: the same one never starts another.
          if (running.mode === 'pair') fail(running, 'runtime_lost')
          void stopBridge()
        },
        Math.min(lossMs / 10, 500)
      )
      loop = run()
    },
    async stop(): Promise<void> {
      stopped = true
      clearInterval(watchdog)
      wake?.()
      await stopBridge()
      await loop
    }
  }
}
