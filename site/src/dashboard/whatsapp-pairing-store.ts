import { core, type WhatsAppView } from '../lib/core.js'
import { failureKind } from './card-state.js'
import { credentialFeed } from './credential.js'
import {
  type ActionKind,
  initialPairing,
  type PairingEvent,
  type PairingState,
  reducePairing,
  type Seen,
  wantsCode
} from './whatsapp-pairing-reducer.js'

// The one place that asks the core about pairing. It belongs to the page and its credential, not to the pane, so
// that an action and its unresolved result are still here when the owner comes back.

type Unstamped<T> = T extends unknown ? Omit<T, 'now'> : never

const requests: Record<ActionKind, (seen: Seen) => Promise<WhatsAppView>> = {
  pair: (seen) => core.pairWhatsApp(seen.generation),
  cancel: (seen) => core.cancelWhatsApp(seen.attemptId!),
  confirm: (seen) => core.confirmWhatsApp(seen.attemptId!, seen.account!),
  unlink: (seen) => core.unlinkWhatsApp(seen.generation)
}

let state: PairingState = initialPairing
const listeners = new Set<() => void>()
/** The last state the pane saw, kept across failed reads and damage. */
let known: WhatsAppView['state'] | undefined
/** A read has failed and no good one has followed it. */
let failed = false

function dispatch(event: Unstamped<PairingEvent>) {
  const before = state
  state = reducePairing(before, { ...event, now: performance.now() } as PairingEvent)
  // Setup progress follows a state that moved, the first good read after a failed one, and damage.
  const name = state.view?.state
  const moved = Boolean(name && (failed || (known && name !== known)))
  known = name ?? known
  failed = !name && (failed || state.failure !== undefined)
  if (moved || Boolean(state.damage) !== Boolean(before.damage)) credentialFeed.written(core.setup)
  for (const listener of listeners) listener()
}

function read() {
  dispatch({ type: 'readStarted' })
  const { issued: seq, credential } = state
  core.whatsapp().then(
    (view) => {
      dispatch({ type: 'readAnswered', seq, credential, view })
      requestCode()
    },
    (error: unknown) => dispatch({ type: 'readFailed', seq, credential, error })
  )
}

function requestCode() {
  if (!wantsCode(state)) return
  dispatch({ type: 'codeStarted' })
  const { asking, credential } = state
  if (!asking) return
  const { id, attemptId } = asking
  core.whatsAppCode(attemptId).then(
    (code) => dispatch({ type: 'codeAnswered', id, credential, code }),
    (error: unknown) => dispatch({ type: 'codeFailed', id, credential, error })
  )
}

async function act(kind: ActionKind, seen: WhatsAppView) {
  const { state: name, attemptId, generation, account } = seen
  const before = state.action
  dispatch({ type: 'actionStarted', kind, seen: { state: name, attemptId, generation, account } })
  const { action, credential } = state
  if (!action || action === before) return
  try {
    const view = await requests[kind](action.seen)
    dispatch({ type: 'actionAnswered', id: action.id, credential, view })
  } catch (error) {
    // Refused with a 401: nothing was carried out and nothing is read here. The sign-in brings the next read.
    if (failureKind(error) === 'credential') return dispatch({ type: 'actionUnsent', id: action.id, sent: credential })
    dispatch({ type: 'actionFailed', id: action.id, credential, error })
  }
  // Every view of the pairing and of setup progress reads again, wherever the owner is by now.
  credentialFeed.written(core.whatsapp)
  credentialFeed.written(core.setup)
  if (state.mounted) read()
}

credentialFeed.subscribe({
  refused: () => dispatch({ type: 'credential', refused: true }),
  replaced() {
    dispatch({ type: 'credential', refused: false })
    if (state.mounted) read()
  },
  renewed() {
    dispatch({ type: 'renewed' })
    if (state.mounted) read()
  },
  written() {}
})

export const pairingStore = {
  get: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  },
  mount(hidden: boolean) {
    dispatch({ type: 'mount', hidden })
    read()
    return () => dispatch({ type: 'unmount' })
  },
  visibility(hidden: boolean) {
    dispatch({ type: 'visibility', hidden })
    if (!hidden) read()
  },
  read,
  retryCode() {
    dispatch({ type: 'codeRetry' })
    requestCode()
  },
  /** Time has passed: an expired code and an ended attempt leave the state. */
  tick() {
    dispatch({ type: 'tick' })
    requestCode()
  },
  act
}
