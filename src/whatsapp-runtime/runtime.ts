import { randomUUID } from 'node:crypto'
import {
  accountSchema,
  type BundleRegistry,
  type LinkAnswer,
  type LinkReason,
  type RuntimePhase
} from '../whatsapp/protocol.js'
import { type Bridge, type BridgeMode, type DrawnCode, drawCode, startBridge } from './bridge.js'
import type { LinkClient } from './client.js'
import { bundleMatches, checkSession, deleteSession, markSession, sessionAttempt, treeMatches } from './files.js'

// The runtime does what the core asks and nothing on its own (docs/trd/whatsapp-runtime.md#link-protocol).

/** Without a valid answer for this long, the bridge is told to stop, and forced if it has not gone this much later. */
export const STOP_AFTER_MS = 5000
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
  key: string
  mode: BridgeMode
  bridge?: Bridge
  account?: string
  connected: boolean
  codes: number
  error?: LinkReason
}

type Outgoing = Attempt & Record<string, unknown> & { type: string }

const keyOf = (answer: LinkAnswer): string => `${answer.desired}:${answer.attemptId}:${answer.generation}`

/** WhatsApp gives `<number>:<device>@<server>`. The owner compares the number. */
function accountOf(user: unknown): string | undefined {
  const id = (user as { id?: unknown } | null)?.id
  if (typeof id !== 'string') return undefined
  return accountSchema.safeParse(id.split(/[:@]/, 1)[0]).data
}

export function createRuntime(options: RuntimeOptions) {
  const runtimeId = randomUUID()
  const syncMs = options.syncMs ?? 1000
  const lossMs = options.lossMs ?? STOP_AFTER_MS
  const monotonic = options.monotonic ?? (() => performance.now())
  const encode = options.encode ?? ((payload: string) => drawCode(options.bridgeDir, payload))
  const outbox: Outgoing[] = []
  const spawnBridge = options.startBridge ?? startBridge
  /** Accounts a bridge showed that the core has not answered yet. */
  const unreported: string[] = []
  let running: Running | undefined
  /** Settles when the last stopped child has gone, so that two bridges never overlap. */
  let stopping: Promise<void> = Promise.resolve()
  let isStopping = false
  /** The request already carried out or failed. The same one never starts the bridge again. */
  let finished: (Attempt & { key: string; phase: RuntimePhase }) | undefined
  let stopped = false
  /** Since when a session that a bridge may be rewriting has not been complete. */
  let unreadableSince: number | undefined
  /** When the last answered request was sent. The core saw it no earlier than that. */
  let lastContact = 0
  let loop: Promise<void> | undefined
  let watchdog: NodeJS.Timeout | undefined
  let wake: (() => void) | undefined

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

  function stopBridge(): Promise<void> {
    const bridge = running?.bridge
    running = undefined
    dropCodes()
    if (bridge) {
      isStopping = true
      stopping = bridge.stop().then(() => {
        isStopping = false
        options.log('bridge.stopped')
      })
    }
    return stopping
  }

  /** The bridge ran into something it cannot continue from. */
  function abandon(current: Running, reason: LinkReason): void {
    if (running !== current) return
    // The account report carries this one: the core decides which account is wrong.
    if (reason === 'wrong_account') {
      finished = { ...current, phase: 'idle' }
      options.log('bridge.failed', reason)
    } else fail(current, reason)
    void stopBridge()
  }

  function onEvent(current: Running, event: Record<string, unknown>): void {
    if (running !== current) return
    if (event['event'] === 'qr') {
      if (current.mode === 'run') {
        abandon(current, 'logged_out')
        return
      }
      if (typeof event['qr'] !== 'string') return
      try {
        // WhatsApp keeps the first code for a minute and each later one for twenty seconds.
        const until = monotonic() + (current.codes++ === 0 ? 60_000 : 20_000)
        send(current, 'code', { ...encode(event['qr']), until })
      } catch {
        abandon(current, 'bridge_exited')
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
      if (current.mode !== 'run') return
      if (!unreported.includes(account)) unreported.push(account)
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
    if (
      !bundleMatches(options.bridgeDir, options.bundleId, options.registry) ||
      !treeMatches(options.bridgeDir, options.treeId)
    )
      return fail(attempt, 'bundle_mismatch')
    options.afterBundleCheck?.()
    // Hashing takes time. An answer that went stale meanwhile starts nothing and touches no session.
    if (!fresh()) {
      options.log('link.stale')
      return
    }
    try {
      // A new pairing starts from nothing, or the bridge would reuse an earlier login without a code.
      if (mode === 'pair') deleteSession(options.sessionDir)
      checkSession(options.sessionDir)
      if (mode === 'pair') markSession(options.sessionDir, answer.attemptId!)
    } catch {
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
    const current: Running = { ...attempt, mode, connected: false, codes: 0 }
    running = current
    try {
      current.bridge = await spawnBridge(
        { ...options, mode, killMs: options.killMs ?? KILL_AFTER_MS, mayStart },
        { event: (event) => onEvent(current, event), exit: (code) => onExit(current, code) }
      )
      if (!current.bridge) {
        if (running === current) running = undefined
        return
      }
      options.log('bridge.started')
    } catch {
      running = undefined
      return fail(attempt, 'bridge_exited')
    }
    // Stopped or failed while the process was starting.
    if (running !== current || stopped) {
      stopping = current.bridge.stop()
      await stopping
    }
  }

  async function apply(answer: LinkAnswer): Promise<void> {
    const key = keyOf(answer)
    const { desired } = answer
    if (desired === 'pair' || desired === 'run') {
      if (running?.key === key || finished?.key === key) return
      await stopBridge()
      await start(desired, answer)
      return
    }
    await stopBridge()
    if (desired !== 'unlink' || outbox.some((event) => event.type === 'unlinked')) return
    // Deleting cannot be undone, and stopping the bridge took time.
    if (!fresh()) {
      options.log('link.stale')
      return
    }
    try {
      // The pinned bridge has no logout route: the device stays listed on the phone until the owner removes it.
      deleteSession(options.sessionDir)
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

  /** The attempt of the stored session. While a bridge may be writing it, a short unreadable spell is no loss. */
  function session(): string | null {
    const complete = sessionAttempt(options.sessionDir, false)
    if (complete !== null || (running === undefined && !isStopping)) {
      unreadableSince = undefined
      return complete
    }
    unreadableSince ??= monotonic()
    return monotonic() - unreadableSince < REWRITE_TOLERANCE_MS ? sessionAttempt(options.sessionDir, true) : null
  }

  async function tick(): Promise<void> {
    const about = running ?? finished
    const sentAt = monotonic()
    const seen = unreported[0]
    const answer = await options.client.sync({
      schemaVersion: 3,
      runtimeId,
      bundleId: options.bundleId,
      buildSha: options.buildSha,
      phase: phase(),
      session: session(),
      // What a `run` bridge has shown stays reported, connected or not.
      account: seen ?? (running?.mode === 'run' ? (running.account ?? null) : null),
      connected: running?.mode === 'run' && running.connected,
      attemptId: about?.attemptId ?? null,
      generation: about?.generation ?? null
    })
    if (stopped || !answer) return
    lastContact = sentAt
    if (seen !== undefined && unreported[0] === seen) unreported.shift()
    // Events about an earlier generation would only be refused.
    for (let i = outbox.length - 1; i >= 0; i--) if (outbox[i]!.generation !== answer.generation) outbox.splice(i, 1)
    await apply(answer)
    await flush()
  }

  async function flush(): Promise<void> {
    while (outbox.length && !stopped) {
      const next = outbox[0]!
      const { until, ...body } = next
      // A code is sent with what is left of it at this moment, and not at all once nothing is.
      const left = typeof until === 'number' ? Math.floor(until - monotonic()) : undefined
      if (left === undefined || left > 0) {
        const expiry = left === undefined ? {} : { expiresInMs: left }
        if (!(await options.client.event({ schemaVersion: 3, runtimeId, ...body, ...expiry }))) return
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
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, syncMs)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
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
