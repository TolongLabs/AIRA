import { randomUUID } from 'node:crypto'
import {
  accountSchema,
  type BundleRegistry,
  LINK_LOSS_MS,
  type LinkAnswer,
  type LinkReason,
  type RuntimePhase
} from '../whatsapp/protocol.js'
import { type Bridge, type BridgeMode, type DrawnCode, drawCode, startBridge } from './bridge.js'
import type { LinkClient } from './client.js'
import { bundleMatches, checkSession, deleteSession, hasCredentials } from './files.js'

// The runtime does what the core asks and nothing on its own (docs/trd/whatsapp-runtime.md#link-protocol).

export interface RuntimeOptions {
  client: LinkClient
  bridgeDir: string
  sessionDir: string
  bundleId: string
  buildSha: string
  registry: BundleRegistry
  /** Fixed event names and reason codes only. */
  log: (event: string, reason?: LinkReason) => void
  encode?: (payload: string) => DrawnCode
  syncMs?: number
  lossMs?: number
  killMs?: number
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
  const lossMs = options.lossMs ?? LINK_LOSS_MS
  const encode = options.encode ?? ((payload: string) => drawCode(options.bridgeDir, payload))
  const outbox: Outgoing[] = []
  let running: Running | undefined
  /** Settles when the last stopped child has gone, so that two bridges never overlap. */
  let stopping: Promise<void> = Promise.resolve()
  /** The request already carried out or failed. The same one never starts the bridge again. */
  let finished: (Attempt & { key: string; phase: RuntimePhase }) | undefined
  let stopped = false
  let lastAnswer = 0
  let missed = false
  let loop: Promise<void> | undefined
  let watchdog: NodeJS.Timeout | undefined
  let wake: (() => void) | undefined

  function send(attempt: Attempt, type: string, extra: Record<string, unknown> = {}): void {
    // Only the newest code is worth sending.
    for (let i = outbox.length - 1; i >= 0; i--) if (type === 'code' && outbox[i]!.type === 'code') outbox.splice(i, 1)
    const { attemptId, generation } = attempt
    outbox.push({ type, attemptId, generation, ...extra })
  }

  function fail(attempt: Attempt & { key: string }, reason: LinkReason): void {
    finished = { ...attempt, phase: 'idle' }
    options.log('bridge.failed', reason)
    send(attempt, 'failed', { reason })
  }

  function stopBridge(): Promise<void> {
    const bridge = running?.bridge
    running = undefined
    if (bridge) stopping = bridge.stop().then(() => options.log('bridge.stopped'))
    return stopping
  }

  /** The bridge ran into something it cannot continue from. */
  function abandon(current: Running, reason: LinkReason): void {
    if (running !== current) return
    fail(current, reason)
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
        send(current, 'code', { ...encode(event['qr']), ttlMs: current.codes++ === 0 ? 60_000 : 20_000 })
      } catch {
        abandon(current, 'bridge_exited')
      }
    } else if (event['event'] === 'connected') {
      const account = accountOf(event['user'])
      if (!account) {
        abandon(current, 'bridge_exited')
        return
      }
      current.account = account
      current.connected = true
      if (current.mode === 'run') send(current, 'connected', { account })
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
    if (!bundleMatches(options.bridgeDir, options.bundleId, options.registry)) return fail(attempt, 'bundle_mismatch')
    try {
      // A new pairing starts from nothing, or the bridge would reuse an earlier login without a code.
      if (mode === 'pair') deleteSession(options.sessionDir)
      checkSession(options.sessionDir)
    } catch {
      options.log('session.refused')
      return fail(attempt, 'bridge_exited')
    }
    const current: Running = { ...attempt, mode, connected: false, codes: 0 }
    running = current
    try {
      current.bridge = await startBridge(
        { ...options, mode, killMs: options.killMs ?? 3000 },
        { event: (event) => onEvent(current, event), exit: (code) => onExit(current, code) }
      )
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
    if (!running) return finished?.phase ?? 'idle'
    if (running.mode === 'pair') return 'pairing'
    return running.connected ? 'running' : 'paired'
  }

  async function tick(): Promise<void> {
    const about = running ?? finished
    const answer = await options.client.sync({
      schemaVersion: 3,
      runtimeId,
      bundleId: options.bundleId,
      buildSha: options.buildSha,
      phase: phase(),
      hasSession: hasCredentials(options.sessionDir, running !== undefined),
      attemptId: about?.attemptId ?? null,
      generation: about?.generation ?? null
    })
    if (stopped) return
    if (!answer) {
      missed = true
      return
    }
    lastAnswer = performance.now()
    // The core may have restarted and forgotten that the bridge is connected.
    if (missed && running?.mode === 'run' && running.connected) send(running, 'connected', { account: running.account })
    missed = false
    // Events about an earlier generation would only be refused.
    for (let i = outbox.length - 1; i >= 0; i--) if (outbox[i]!.generation !== answer.generation) outbox.splice(i, 1)
    await apply(answer)
    await flush()
  }

  async function flush(): Promise<void> {
    while (outbox.length && !stopped) {
      const next = outbox[0]!
      if (!(await options.client.event({ schemaVersion: 3, runtimeId, ...next }))) return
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
          if (!running || performance.now() - lastAnswer < lossMs) return
          options.log('link.lost')
          missed = true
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
