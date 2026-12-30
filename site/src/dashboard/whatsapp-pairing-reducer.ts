import { CoreError, reasonText, type WhatsAppCode, type WhatsAppView } from '../lib/core.js'
import { supersedes } from './whatsapp-pairing-state.js'

// The pairing pane's whole state, without React (docs/trd/site.md#whatsapp-connection). Answers arrive in any order,
// so every rule about their order is here.

export type ActionKind = 'pair' | 'cancel' | 'confirm' | 'unlink'
export const changedElsewhere = 'This changed elsewhere. The current state is shown.'

/** What the owner saw when they chose an action. */
export type Seen = Pick<WhatsAppView, 'state' | 'attemptId' | 'generation'>

interface Outcome {
  kind: 'refused' | 'unknown' | 'overtaken'
  reason: string
  /** Only a read that started after this request number settles it. */
  since: number
  read: boolean
  /** The state and attempt the notice was first shown with. */
  key?: string
}

export interface PairingState {
  mounted: boolean
  hidden: boolean
  /** Counts refused and replaced credentials: an answer from an earlier count says nothing. */
  credential: number
  /** Numbers every request in the order it started. */
  issued: number
  /** A read numbered up to this one no longer counts. */
  floor: number
  view?: WhatsAppView
  failure?: unknown
  damage?: { error: unknown; seq: number }
  action?: { id: number; kind: ActionKind; seen: Seen }
  outcome?: Outcome
  code?: WhatsAppCode & { attemptId: string }
  asking?: { id: number; attemptId: string }
  /** The earliest estimate of the open attempt's end. */
  end?: { attemptId: string; at: number }
  now: number
}

export const initialPairing: PairingState = {
  mounted: false,
  hidden: false,
  credential: 0,
  issued: 0,
  floor: 0,
  now: 0
}

export type PairingEvent =
  | { type: 'mount'; hidden: boolean; now: number }
  | { type: 'unmount'; now: number }
  | { type: 'visibility'; hidden: boolean; now: number }
  | { type: 'tick'; now: number }
  | { type: 'readStarted'; now: number }
  | { type: 'readAnswered'; seq: number; credential: number; view: WhatsAppView; now: number }
  | { type: 'readFailed'; seq: number; credential: number; error: unknown; now: number }
  | { type: 'damage'; credential: number; error: unknown; now: number }
  | { type: 'actionStarted'; kind: ActionKind; seen: Seen; now: number }
  | { type: 'actionAnswered'; id: number; credential: number; view: WhatsAppView; now: number }
  | { type: 'actionFailed'; id: number; credential: number; error: unknown; now: number }
  | { type: 'codeStarted'; now: number }
  | { type: 'codeAnswered'; id: number; credential: number; code: WhatsAppCode; now: number }
  | { type: 'codeFailed'; id: number; credential: number; error: unknown; now: number }
  | { type: 'credential'; refused: boolean; now: number }

export const isDamage = (error: unknown): boolean => error instanceof CoreError && error.code === 'whatsapp_unavailable'
const keyOf = (view: WhatsAppView) => `${view.state}:${view.attemptId}`

/** An action is out, or its result still waits for a read. */
export const isLocked = (state: PairingState): boolean =>
  Boolean(state.action || (state.outcome && !state.outcome.read))

export function wantsCode(state: PairingState): boolean {
  const { view, end, now } = state
  if (!state.mounted || state.hidden || state.asking || state.code) return false
  return view?.state === 'awaiting_scan' && end !== undefined && now < end.at
}

/** A code, and a request for one, exist only for the open attempt of a shown pane, before both of their ends. */
function bounded(state: PairingState): PairingState {
  const { view, end, code, asking, now } = state
  const open =
    state.mounted && !state.hidden && view?.state === 'awaiting_scan' && end && now < end.at ? view.attemptId : null
  const keptCode = code && code.attemptId === open && now < code.deadline ? code : undefined
  const keptAsking = asking && asking.attemptId === open ? asking : undefined
  return keptCode === code && keptAsking === asking ? state : { ...state, code: keptCode, asking: keptAsking }
}

/** Takes a state from a read or an action. */
function show(state: PairingState, view: WhatsAppView): PairingState {
  const open = view.state === 'awaiting_scan' ? view.attemptId! : undefined
  const end = !open
    ? undefined
    : {
        attemptId: open,
        at: state.end?.attemptId === open ? Math.min(state.end.at, view.deadline!) : view.deadline!
      }
  return { ...state, view, failure: undefined, end }
}

/** A read that started after an action settled lifts its lock; the notice then stays with that state. */
function acknowledge(state: PairingState, seq: number): PairingState {
  const { outcome, view } = state
  if (!outcome || !view) return state
  if (!outcome.read)
    return seq > outcome.since ? { ...state, outcome: { ...outcome, read: true, key: keyOf(view) } } : state
  return outcome.key === keyOf(view) ? state : { ...state, outcome: undefined }
}

/** Damage outranks every answer that is out. Only a read that starts from now on lifts it. */
const damaged = (state: PairingState, error: unknown): PairingState => ({
  ...state,
  damage: { error, seq: state.issued },
  view: undefined,
  failure: undefined,
  end: undefined
})

function step(state: PairingState, event: PairingEvent): PairingState {
  if ('credential' in event && event.credential !== state.credential) return state
  switch (event.type) {
    case 'mount':
      return { ...state, mounted: true, hidden: event.hidden, view: undefined, failure: undefined }
    case 'unmount':
      // Reads that are out belong to the pane that left. An action, and what it has not settled, stays.
      return {
        ...state,
        mounted: false,
        view: undefined,
        failure: undefined,
        floor: state.issued,
        outcome: state.outcome?.read ? undefined : state.outcome
      }
    case 'visibility':
      return { ...state, hidden: event.hidden }
    case 'tick':
      return state
    case 'readStarted':
      return { ...state, issued: state.issued + 1 }
    case 'readAnswered': {
      const { seq, view } = event
      if (seq <= state.floor || (state.damage && seq <= state.damage.seq)) return state
      const shown = state.view && { seq: state.floor, generation: state.view.generation }
      if (!supersedes(shown, { seq, generation: view.generation })) return state
      return acknowledge(show({ ...state, floor: seq, damage: undefined }, view), seq)
    }
    case 'readFailed':
      if (isDamage(event.error)) return damaged(state, event.error)
      if (event.seq <= state.floor) return state
      return { ...state, floor: event.seq, failure: event.error, view: undefined, end: undefined }
    case 'damage':
      return damaged(state, event.error)
    case 'actionStarted': {
      const { view } = state
      if (!state.mounted || isLocked(state) || !view) return state
      const { state: name, attemptId, generation } = event.seen
      if (view.state !== name || view.attemptId !== attemptId || view.generation !== generation) return state
      const id = state.issued + 1
      return { ...state, issued: id, action: { id, kind: event.kind, seen: event.seen }, outcome: undefined }
    }
    case 'actionAnswered': {
      const { action } = state
      if (action?.id !== event.id) return state
      // Reads sent before the answer are older than it.
      const seq = state.issued + 1
      const settled = { ...state, issued: seq, floor: seq, action: undefined }
      const { view } = event
      if (state.damage || !state.mounted || (state.view && view.generation < state.view.generation)) return settled
      const next = show(settled, view)
      // A cancel that another attempt overtook is answered, not refused.
      const overtaken =
        action.kind === 'cancel' && (view.state !== 'cancelled' || view.attemptId !== action.seen.attemptId)
      if (!overtaken) return next
      return { ...next, outcome: { kind: 'overtaken', reason: '', since: seq, read: true, key: keyOf(view) } }
    }
    case 'actionFailed': {
      if (state.action?.id !== event.id) return state
      const settled = { ...state, floor: state.issued, action: undefined }
      const { error } = event
      if (isDamage(error)) return damaged(settled, error)
      const refused = error instanceof CoreError && error.status < 500
      const outcome: Outcome = {
        kind: refused ? 'refused' : 'unknown',
        reason: refused ? reasonText(error) : 'The result of that action is unknown.',
        since: state.issued,
        read: false
      }
      return { ...settled, outcome }
    }
    case 'codeStarted': {
      if (!wantsCode(state)) return state
      const id = state.issued + 1
      return { ...state, issued: id, asking: { id, attemptId: state.view!.attemptId! } }
    }
    case 'codeAnswered':
      if (state.asking?.id !== event.id) return state
      return { ...state, asking: undefined, code: { ...event.code, attemptId: state.asking.attemptId } }
    case 'codeFailed':
      if (isDamage(event.error)) return damaged(state, event.error)
      // Pending, expired, ended or unreadable. It is never worded; the next read settles the state.
      return state.asking?.id === event.id ? { ...state, asking: undefined } : state
    case 'credential':
      return {
        ...state,
        credential: state.credential + 1,
        floor: state.issued,
        view: undefined,
        failure: event.refused ? new CoreError(401, 'owner_token_required') : undefined,
        action: undefined,
        outcome: undefined,
        code: undefined,
        asking: undefined,
        end: undefined
      }
  }
}

export function reducePairing(state: PairingState, event: PairingEvent): PairingState {
  const next = step({ ...state, now: event.now }, event)
  return bounded(next)
}

/** The lines below the pane. A refusal says that the current state is shown only once it has been read. */
export function noticeLines(state: PairingState): string[] {
  const { outcome, view } = state
  if (!outcome) return []
  const read = outcome.read && view !== undefined
  if (outcome.kind === 'refused') return read ? [outcome.reason, changedElsewhere] : [outcome.reason]
  if (outcome.kind === 'overtaken') return read ? [changedElsewhere] : []
  if (read) return [`${outcome.reason} This is the state now.`]
  return [outcome.read ? outcome.reason : `${outcome.reason} Actions wait until the state is read.`]
}
