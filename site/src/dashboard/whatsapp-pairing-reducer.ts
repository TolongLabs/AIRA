import { CoreError, type WhatsAppCode, type WhatsAppView } from '../lib/core.js'
import { failureKind, failureText } from './card-state.js'
import { secondsLeft, supersedes } from './whatsapp-pairing-state.js'

// The pairing pane's whole state, without React (docs/trd/site.md#whatsapp-connection). Answers arrive in any order,
// so every rule about their order is here.

export type ActionKind = 'pair' | 'cancel' | 'confirm' | 'unlink'
export const changedElsewhere = 'This changed elsewhere. The current state is shown.'
export const actionNotSent = 'The action was not sent. Sign in and try again.'

/** What the owner saw when they chose an action. */
export type Seen = Pick<WhatsAppView, 'state' | 'attemptId' | 'generation' | 'account'>

interface Outcome {
  kind: 'refused' | 'unknown' | 'overtaken'
  reason: string
  /** Only a read that started after this request number settles it. */
  since: number
  /* An overtaken one without an `answer` is a Cancel that met another attempt: it is owed until it has been shown. */
  read: boolean
  /** The state and attempt the notice was first shown with. */
  key?: string
  /** What an overtaken action answered. A later read that shows the same has nothing to report. */
  answer?: string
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
  /** The last state taken, kept across a failed read: its generation, the latest request then started, and whether it
   *  was an action's answer, which a read out with it has to prove older. */
  accepted?: { generation: number; at: number; answered: boolean }
  /** The last good state, kept across an ordinary failed read, for how often to look. */
  last?: WhatsAppView
  /** The credential count that the latest refusal made. */
  refusedAt?: number
  failure?: unknown
  damage?: { error: unknown; seq: number }
  action?: { id: number; kind: ActionKind; seen: Seen }
  /** The request number of the latest action that was accepted. */
  lastAction: number
  outcome?: Outcome
  code?: WhatsAppCode & { attemptId: string }
  asking?: { id: number; attemptId: string }
  /** A code request that failed for a reason the owner has to see. Nothing is asked again until they retry. */
  codeError?: { attemptId: string; error: unknown }
  /** The last action was refused with a 401, so it was never carried out. `key` as in an outcome. */
  unsent?: { key?: string }
  /** The open attempt and the earliest estimate of its end, kept across a failed read. */
  end?: { attemptId: string; at: number }
  now: number
}

export const initialPairing: PairingState = {
  mounted: false,
  hidden: false,
  credential: 0,
  issued: 0,
  floor: 0,
  lastAction: 0,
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
  | { type: 'actionUnsent'; id: number; sent: number; now: number }
  | { type: 'codeRetry'; now: number }
  | { type: 'codeStarted'; now: number }
  | { type: 'codeAnswered'; id: number; credential: number; code: WhatsAppCode; now: number }
  | { type: 'codeFailed'; id: number; credential: number; error: unknown; now: number }
  | { type: 'credential'; refused: boolean; now: number }
  | { type: 'renewed'; now: number }

export const isDamage = (error: unknown): boolean => failureKind(error) === 'damage'
const keyOf = (view: WhatsAppView) => `${view.state}:${view.attemptId}`
const signature = (view: WhatsAppView) => `${keyOf(view)}:${view.generation}`

/** An action is out, or its result is not known and still waits for a read. An overtaken one did answer. */
export const isLocked = (state: PairingState): boolean => {
  const { action, outcome } = state
  return Boolean(action || (outcome && !outcome.read && (outcome.kind !== 'overtaken' || !outcome.answer)))
}

export function wantsCode(state: PairingState): boolean {
  const { view, end, now } = state
  if (!state.mounted || state.hidden || state.asking || state.code || state.codeError) return false
  return view?.state === 'awaiting_scan' && end !== undefined && now < end.at
}

/** A code, and a request for one, exist only for the open attempt of a shown pane, before both of their ends. */
function bounded(state: PairingState): PairingState {
  const { view, end, code, asking, now } = state
  const open =
    state.mounted && !state.hidden && view?.state === 'awaiting_scan' && end && now < end.at ? view.attemptId : null
  const keptCode = code && code.attemptId === open && now < code.deadline ? code : undefined
  // A request that is out belongs to the attempt, not to what is shown: its failure is still to be said.
  const running = state.mounted && end && now < end.at ? end.attemptId : null
  const keptAsking = asking && asking.attemptId === running ? asking : undefined
  const { codeError } = state
  const stillOpen = !view || (view.state === 'awaiting_scan' && view.attemptId === codeError?.attemptId)
  const keptError = stillOpen ? codeError : undefined
  if (keptCode === code && keptAsking === asking && keptError === codeError) return state
  return { ...state, code: keptCode, asking: keptAsking, codeError: keptError }
}

/** How often the pane looks by itself, if at all. */
export function lookEvery(state: PairingState, now: number): 1000 | 5000 | undefined {
  const { view, last, end, action } = state
  if (!state.mounted || state.hidden || state.damage) return undefined
  if (isLocked(state) && !action) return 1000
  if (last?.state === 'awaiting_scan') {
    if (end && now < end.at) return 1000
    // Past its expiry, and the core has not said so yet.
    return view ? 5000 : undefined
  }
  return last?.state === 'ready' && !last.online ? 5000 : undefined
}

/** The open attempt and the whole seconds left to scan it. */
export function countdown(state: PairingState, now: number): { attemptId: string; seconds: number } | undefined {
  const { end } = state
  return end && { attemptId: end.attemptId, seconds: secondsLeft(end.at, now) }
}

/** Takes a state from a read or an action. */
function show(state: PairingState, view: WhatsAppView, answered = false): PairingState {
  const open = view.state === 'awaiting_scan' ? view.attemptId! : undefined
  const end = !open
    ? undefined
    : {
        attemptId: open,
        at: state.end?.attemptId === open ? Math.min(state.end.at, view.deadline!) : view.deadline!
      }
  const accepted = { generation: view.generation, at: state.issued, answered }
  // The not-sent notice stays with the state it is first shown with.
  const { unsent } = state
  const notSent = unsent && (unsent.key ?? keyOf(view)) === keyOf(view) ? { key: keyOf(view) } : undefined
  return { ...state, view, last: view, accepted, failure: undefined, end, unsent: notSent }
}

/** A read that started after an action settled lifts its lock; the notice then stays with that state. */
function acknowledge(state: PairingState, seq: number): PairingState {
  const { outcome, view } = state
  if (!outcome || !view) return state
  if (!outcome.read) {
    if (seq <= outcome.since) return state
    if (outcome.answer === signature(view)) return { ...state, outcome: undefined }
    return { ...state, outcome: { ...outcome, read: true, key: keyOf(view) } }
  }
  return outcome.key === keyOf(view) ? state : { ...state, outcome: undefined }
}

/** Damage outranks every answer that is out. Only a read that starts from now on lifts it. */
const damaged = (state: PairingState, error: unknown): PairingState => ({
  ...state,
  damage: { error, seq: state.issued },
  view: undefined,
  failure: undefined,
  last: undefined,
  accepted: undefined,
  end: undefined,
  codeError: undefined
})

function step(state: PairingState, event: PairingEvent): PairingState {
  if ('credential' in event && event.credential !== state.credential) return state
  switch (event.type) {
    case 'mount':
      return {
        ...state,
        mounted: true,
        hidden: event.hidden,
        view: undefined,
        failure: undefined,
        accepted: undefined,
        end: undefined,
        codeError: undefined
      }
    case 'unmount':
      // Reads that are out belong to the pane that left. An action, and what it has not settled, stays.
      return {
        ...state,
        mounted: false,
        view: undefined,
        failure: undefined,
        last: undefined,
        accepted: undefined,
        end: undefined,
        codeError: undefined,
        floor: state.issued,
        outcome: state.outcome?.read ? undefined : state.outcome,
        unsent: state.unsent?.key ? undefined : state.unsent
      }
    case 'visibility':
      return { ...state, hidden: event.hidden, last: event.hidden ? undefined : state.last }
    case 'tick':
      return state
    case 'readStarted':
      return { ...state, issued: state.issued + 1 }
    case 'readAnswered': {
      const { seq, view } = event
      if (seq <= state.floor || (state.damage && seq <= state.damage.seq)) return state
      // Generations are compared only between requests that were out together. A read that started after the shown
      // state arrived is newer whatever it says, as after a restored or replaced record.
      const { accepted } = state
      const together =
        accepted && seq <= accepted.at ? { seq: state.floor, generation: accepted.generation } : undefined
      if (!supersedes(together, { seq, generation: view.generation })) return state
      // Out together with an action's answer, the same generation does not say which of the two is the older.
      if (together && accepted!.answered && view.generation === together.generation) return state
      return acknowledge(show({ ...state, floor: seq, damage: undefined }, view), seq)
    }
    case 'readFailed':
      if (isDamage(event.error)) return damaged(state, event.error)
      if (event.seq <= state.floor || (state.damage && event.seq <= state.damage.seq)) return state
      return { ...state, floor: event.seq, failure: event.error, view: undefined }
    case 'damage':
      return damaged(state, event.error)
    case 'actionStarted': {
      const { view } = state
      if (!state.mounted || isLocked(state) || !view) return state
      const { state: name, attemptId, generation, account } = event.seen
      if (view.state !== name || view.attemptId !== attemptId || view.generation !== generation) return state
      if (view.account !== account) return state
      const id = state.issued + 1
      const action = { id, kind: event.kind, seen: event.seen }
      return { ...state, issued: id, lastAction: id, action, outcome: undefined, unsent: undefined }
    }
    case 'actionAnswered': {
      const { action } = state
      if (action?.id !== event.id) return state
      const { view } = event
      // A cancel that answers with anything but its own attempt cancelled met another one: it is always said.
      const elsewhere =
        action.kind === 'cancel' && (view.state !== 'cancelled' || view.attemptId !== action.seen.attemptId)
      // An action counts from when it was asked for: after the answer to a later request, its state is history.
      const { accepted } = state
      const older = accepted && view.generation < accepted.generation && action.id <= accepted.at
      if (action.id <= state.floor || state.damage || !state.mounted || older) {
        const outcome: Outcome = {
          kind: 'overtaken',
          reason: '',
          since: state.issued,
          read: false,
          answer: elsewhere ? undefined : signature(view)
        }
        return { ...state, action: undefined, outcome }
      }
      // The answer is the answer to the action's own request: reads sent before it are older.
      const next = show({ ...state, floor: action.id, action: undefined }, view, true)
      if (!elsewhere) return next
      const outcome: Outcome = { kind: 'overtaken', reason: '', since: state.issued, read: true, key: keyOf(view) }
      return { ...next, outcome }
    }
    case 'actionUnsent': {
      // The notice belongs to the refusal that caused it: not after a newer action or another credential.
      const changes = state.credential - event.sent
      if (event.id !== state.lastAction || changes > 1 || (changes === 1 && state.refusedAt !== state.credential))
        return state
      return { ...state, action: undefined, outcome: undefined, unsent: {} }
    }
    case 'renewed':
      // A 401 that comes back from now on is history: the owner has signed in since that refusal.
      return { ...state, refusedAt: undefined }
    case 'codeRetry':
      return { ...state, codeError: undefined }
    case 'actionFailed': {
      if (state.action?.id !== event.id) return state
      // Only reads sent before the action are older than its refusal or loss.
      const settled = { ...state, floor: Math.max(state.floor, state.action.id), action: undefined }
      const { error } = event
      if (isDamage(error)) return damaged(settled, error)
      const refused = error instanceof CoreError && error.status < 500
      const outcome: Outcome = {
        kind: refused ? 'refused' : 'unknown',
        reason: refused ? failureText(error) : 'The result of that action is unknown.',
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
      if (state.asking?.id !== event.id) return state
      // A code that is not ready or has run out is asked for again. Anything else is the owner's to see.
      if (failureKind(event.error) === 'waiting') return { ...state, asking: undefined }
      return { ...state, asking: undefined, codeError: { attemptId: state.asking.attemptId, error: event.error } }
    case 'credential':
      return {
        ...state,
        credential: state.credential + 1,
        refusedAt: event.refused ? state.credential + 1 : undefined,
        unsent: undefined,
        last: undefined,
        accepted: undefined,
        floor: state.issued,
        view: undefined,
        failure: event.refused ? new CoreError(401, 'owner_token_required') : undefined,
        action: undefined,
        outcome: undefined,
        code: undefined,
        asking: undefined,
        codeError: undefined,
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
  if (state.unsent) return [actionNotSent]
  if (!outcome) return []
  const read = outcome.read && view !== undefined
  if (outcome.kind === 'refused') return read ? [outcome.reason, changedElsewhere] : [outcome.reason]
  if (outcome.kind === 'overtaken') return read ? [changedElsewhere] : []
  if (read) return [`${outcome.reason} This is the state now.`]
  return [outcome.read ? outcome.reason : `${outcome.reason} Actions wait until the state is read.`]
}
