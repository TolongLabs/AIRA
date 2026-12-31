/* The operation state of the standalone model editor (docs/trd/dashboard-state.md#shared-model-editor). One pure
   reducer: the page feeds it events and renders. It holds which readback is shown, the one write in hand, what is in
   doubt and the target each typed key was typed for. It never holds a key. */
import type { StandaloneConfigState } from '../lib/core.js'
import {
  capabilities,
  editMedia,
  editRole,
  followDraft,
  formMedia,
  formRole,
  isComplete,
  lostCapability,
  rebaseDraft,
  conflicts,
  sameEndpoint,
  saveProblem,
  saveState,
  seedDraft,
  type Capabilities,
  type Keys,
  type MediaValues,
  type ModelDraft,
  type ReplyRole,
  type RoleValues,
  type SaveStateView,
  type Typed
} from './standalone-model-adapter.js'

export type KeyRole = ReplyRole | 'media'
type KeyTarget = { provider: string; baseUrl: string }

/** One Save or Apply: its request and every read that recovers from it share the deadline. */
export interface Operation {
  id: number
  kind: 'save' | 'apply'
  deadline: number
  revision: string | null
  /** The request is out: a read that is answered meanwhile may be older than what it does. */
  writing: boolean
  /** An answer or a readback showed the activation accepted. */
  accepted: boolean
  /** The answer was lost: the first settled readback ends the operation. */
  recovering: boolean
  /** Another tab replaced the credential under the request. */
  replaced: boolean
}

export interface EditorState {
  /** The newest readback, and the draft over the last complete one. */
  snapshot: StandaloneConfigState | null
  draft: ModelDraft | null
  offered: Capabilities
  offline: boolean
  refused: boolean
  /** The newest request started, and the one up to which reads are too old. */
  issued: number
  floor: number
  operation: Operation | null
  written: number
  /** Why the shown state is not to be trusted until a later readback. */
  doubt: 'unconfirmed' | 'timeout' | null
  /** The write that the doubt is about, if any. */
  about: 'save' | 'apply' | null
  error: string
  /** `inBar`: the save bar says the same, so the toast is not announced too. */
  notice: { id: number; text: string; failed?: boolean; inBar?: boolean } | null
  typed: Partial<Record<KeyRole, KeyTarget>>
  cleared: Typed
}

export type WriteFailure = 'unsent' | 'invalid' | 'stale' | 'lost'
export type EditorInput =
  | { type: 'read'; id: number }
  | { type: 'save'; id: number }
  /** `revision` is the saved revision that the pressed button was shown with. */
  | { type: 'apply'; id: number; revision: string | null }
  | { type: 'answered'; id: number; answer: StandaloneConfigState; replaced?: boolean }
  | { type: 'failed'; id: number; error: WriteFailure; text?: string }
  | { type: 'tick' }
  | { type: 'refused' | 'renewed' | 'replaced' }
  | { type: 'discard' }
  /** `revision` is the saved revision that the pressed button was shown with. */
  | { type: 'rebase'; revision: string | null }
  | { type: 'edit'; role: ReplyRole; patch: Partial<RoleValues> }
  | { type: 'media'; patch: Partial<MediaValues> }
  | { type: 'key'; role: KeyRole; entered: boolean }
/** Every event says when it is handled, so a deadline that has passed is always seen first. */
export type EditorEvent = EditorInput & { now: number }

export const initialEditor: EditorState = {
  snapshot: null,
  draft: null,
  offered: { media: false, images: false },
  offline: false,
  refused: false,
  issued: 0,
  floor: 0,
  operation: null,
  written: 0,
  doubt: null,
  about: null,
  error: '',
  notice: null,
  typed: {},
  cleared: {}
}

const LIMIT = 60_000
const notSent = 'The change was not sent. Sign in and try again.'
const replacedMidway = 'The owner token changed before the answer. Check the saved state before trying again.'
const failures: Record<WriteFailure, string> = {
  unsent: notSent,
  invalid: 'The core refused the model setup (model_config_invalid). Check the fields and save again.',
  stale: '',
  lost: ''
}

export const typedPresence = (state: EditorState): Typed =>
  Object.fromEntries(Object.keys(state.typed).map((role) => [role, true]))

const targetOf = (draft: ModelDraft, role: KeyRole): KeyTarget => {
  if (role === 'media') return { provider: 'gemini', baseUrl: '' }
  const { provider, baseUrl } = formRole(draft, role)
  return { provider, baseUrl }
}
const boundTo = (state: EditorState, role: KeyRole): boolean => {
  const target = state.typed[role]
  return Boolean(state.draft && target && sameEndpoint(targetOf(state.draft, role), target))
}

/** The typed keys that may be sent: each only to the target it was typed for. */
export const boundKeys = (state: EditorState, keys: Keys): Keys =>
  Object.fromEntries(Object.entries(keys).filter(([role]) => boundTo(state, role as KeyRole)))

export const editable = (state: EditorState): boolean => {
  const { snapshot, draft, operation } = state
  if (!snapshot || !draft || !isComplete(snapshot)) return false
  // An accepted activation leaves the draft open, also while a poll of it fails.
  if (operation) return operation.kind === 'apply' && operation.accepted
  return !state.offline
}

export const submittable = (state: EditorState): boolean =>
  editable(state) && !state.operation && state.snapshot!.activation === 'idle'

/** Whether the page reads the core again and again for the operation in hand. */
export const polls = (state: EditorState): boolean =>
  Boolean(state.operation && (!state.operation.writing || state.operation.replaced))

export function editorView(state: EditorState, runs = false): SaveStateView | null {
  if (!state.snapshot) return null
  // While an accepted activation is followed, a poll that fails is no news: the core restarts.
  const following = state.operation?.kind === 'apply' && state.operation.accepted
  return saveState(state.snapshot, {
    applying: following,
    timedOut: state.doubt === 'timeout',
    lateSave: state.about === 'save',
    unconfirmed: state.doubt === 'unconfirmed' || (state.offline && !following),
    offline: state.offline,
    runs
  })
}

/** What an Unknown state does not know, in words. */
export const unknownText = (state: EditorState): string =>
  state.doubt && state.about
    ? state.about === 'save'
      ? 'The last save is not confirmed.'
      : 'The activation is not confirmed.'
    : 'The saved settings could not be read.'

const announce = (state: EditorState, id: number, text: string, failed?: boolean, inBar?: boolean): EditorState => ({
  ...state,
  notice: { id, text, failed, inBar }
})

/** Doubt that a new failure adds. The doubt of a timeout outlasts it, because that activation can still be on its way. */
const doubtOf = (state: EditorState): EditorState['doubt'] => (state.doubt === 'timeout' ? 'timeout' : 'unconfirmed')

/** What a doubt is about once a write of this kind adds to it. An activation can still be on its way, so it stays. */
const aboutOf = (state: EditorState, kind?: Operation['kind']): EditorState['about'] => {
  if (state.doubt && state.about === 'apply') return 'apply'
  return kind ?? (state.doubt ? state.about : null)
}

/** A deadline that has passed ends its operation before anything else is looked at, also when no timer ran yet. */
function expire(state: EditorState, now: number): EditorState {
  if (!state.operation || now < state.operation.deadline) return state
  const about = aboutOf(state, state.operation.kind)
  return { ...state, operation: null, doubt: 'timeout', about, floor: state.issued }
}

/** What this page has seen the core offer, which a later answer never takes back. */
function everOffered(before: Capabilities, answer: StandaloneConfigState): Capabilities {
  const now = capabilities(answer)
  return { media: before.media || now.media, images: before.images || now.images }
}

/** Show a readback. `written` means it answers a write, so it is newer than any doubt. */
function accept(state: EditorState, next: StandaloneConfigState, written: boolean): EditorState {
  const offered = everOffered(state.offered, next)
  const seeded = isComplete(next) && !lostCapability(offered, next) ? seedDraft(next) : null
  // After a timeout only a readback without an activation settles the question.
  const settles = written || state.doubt === 'unconfirmed' || next.activation === 'idle'
  return {
    ...state,
    snapshot: next,
    offline: false,
    offered,
    doubt: settles ? null : state.doubt,
    draft: state.draft ? followDraft(state.draft, next, offered) : seeded
  }
}

/** An activation that the shown readback reports, with no doubt over it, is never shown unfollowed. */
function follow(state: EditorState, id: number, deadline: number): EditorState {
  const { activation, savedRevision } = state.snapshot!
  if (activation === 'idle' || state.doubt === 'timeout' || !savedRevision) return { ...state, operation: null }
  const followed = { id, kind: 'apply' as const, deadline, revision: savedRevision }
  return { ...state, operation: { ...followed, writing: false, accepted: true, recovering: false, replaced: false } }
}

/** What a readback means for the operation in hand. */
function settle(state: EditorState, id: number, now: number): EditorState {
  const { operation } = state
  const next = state.snapshot!
  // An activation that another tab or an earlier visit started is followed too.
  if (!operation) return follow(state, id, now + LIMIT)
  if (operation.writing) return state
  // A Save that finds an activation follows it in what is left of its own time.
  if (operation.kind === 'save') return follow(state, operation.id, operation.deadline)
  if (next.activation !== 'idle') return { ...state, operation: { ...operation, accepted: true } }
  // A newer save replaced what was being activated: the readback speaks for itself.
  if ((next.savedRevision || isComplete(next)) && next.savedRevision !== operation.revision)
    return { ...state, operation: null }
  // A store that cannot be read names what was recorded, which credits nothing.
  if (next.configuration === 'invalid') return { ...state, operation: null }
  const applied = next.appliedRevision === operation.revision
  if (!applied && !next.lastFailure && !operation.recovering) return state
  const done = { ...state, operation: null }
  if (next.lastFailure)
    return announce(done, id, 'Activation failed. The previous applied revision is unchanged.', true, !applied)
  if (!applied) return done
  return announce(done, id, next.configuration === 'configured' ? 'Model revision applied.' : 'Setup still required.')
}

/** A read counts only while nothing newer is shown and no write is out. */
const counts = (state: EditorState, id: number) =>
  id > state.floor && !(state.operation?.writing && !state.operation.replaced)

function answered(state: EditorState, event: Extract<EditorEvent, { type: 'answered' }>): EditorState {
  const { id, answer, now } = event
  const { operation } = state
  if (operation?.id === id && operation.writing) {
    const after = { ...operation, writing: false }
    if (event.replaced || operation.replaced) {
      const about = aboutOf(state, operation.kind)
      const doubted = { ...state, doubt: doubtOf(state), about, floor: state.issued, error: replacedMidway }
      return { ...doubted, operation: { ...after, recovering: true } }
    }
    // An answer that names the revision as applied already is no readback: what the last one confirmed stays shown.
    if (operation.kind === 'apply' && answer.activation === 'idle') {
      const offered = everOffered(state.offered, answer)
      return { ...state, offered, floor: state.issued, operation: { ...after, accepted: true } }
    }
    const shown = { ...accept(state, answer, true), floor: state.issued }
    if (operation.kind === 'apply') return { ...shown, operation: { ...after, accepted: true } }
    // A core that lost an offered role does not become the baseline.
    const draft = lostCapability(shown.offered, answer) ? shown.draft : seedDraft(answer)
    const saved = { ...shown, draft, operation: null, typed: {}, cleared: {} }
    return announce(saved, id, 'Saved. Apply to activate it.', false, true)
  }
  if (!counts(state, id) || id === state.written) return state
  return settle({ ...accept(state, answer, false), floor: id }, id, now)
}

function failed(state: EditorState, event: Extract<EditorEvent, { type: 'failed' }>): EditorState {
  const { id, error } = event
  const { operation } = state
  if (operation?.id === id && operation.writing) {
    // The refusal answers the credential before: what it says may no longer hold.
    const said = operation.replaced && error === 'invalid' ? replacedMidway : failures[error]
    const about = aboutOf(state, operation.kind)
    const doubted = { ...state, doubt: doubtOf(state), about, floor: state.issued, error: said }
    const told = error === 'lost' && event.text ? announce(doubted, id, event.text, true) : doubted
    if (error === 'unsent' && operation.kind === 'apply') return { ...told, operation: null }
    return { ...told, operation: { ...operation, writing: false, recovering: true } }
  }
  if (id === state.written) return error === 'unsent' ? { ...state, error: notSent } : state
  if (!counts(state, id)) return state
  const ends = operation?.kind === 'save' && !operation.writing
  return { ...state, offline: true, floor: id, operation: ends ? null : operation }
}

function start(state: EditorState, event: Extract<EditorEvent, { type: 'save' | 'apply' }>): EditorState {
  const { snapshot, draft, offline, operation, offered } = state
  if (operation || offline || !snapshot || snapshot.activation !== 'idle') return state
  if (event.type === 'save') {
    if (!draft || (isComplete(snapshot) && draft.revision !== snapshot.savedRevision)) return state
    const problem = saveProblem(draft, snapshot, { offered, typed: typedPresence(state) })
    // A lost capability is already said above the buttons.
    if (problem) return { ...state, error: lostCapability(offered, snapshot) ? '' : problem }
  } else {
    // The press counts for what its button showed, and never over a role that both sides changed.
    if (!snapshot.savedRevision || snapshot.savedRevision !== event.revision) return state
    if (lostCapability(offered, snapshot)) return state
    const stale = draft && isComplete(snapshot) && draft.revision !== snapshot.savedRevision
    if (stale && conflicts(draft, snapshot, typedPresence(state)).length) return state
  }
  const next = {
    id: event.id,
    kind: event.type,
    deadline: event.now + LIMIT,
    revision: snapshot.savedRevision,
    writing: true,
    accepted: false,
    recovering: false,
    replaced: false
  }
  return { ...state, issued: event.id, written: event.id, error: '', operation: next }
}

function step(state: EditorState, event: EditorEvent): EditorState {
  const { draft, snapshot, operation } = state
  switch (event.type) {
    case 'read':
      return { ...state, issued: event.id }
    case 'save':
    case 'apply':
      return start(state, event)
    case 'answered':
      return answered(state, event)
    case 'failed':
      return failed(state, event)
    case 'tick':
      return state
    case 'refused':
      // Nothing started under this credential counts any more. The draft stays in memory.
      return {
        ...state,
        snapshot: null,
        refused: true,
        offline: false,
        operation: null,
        floor: state.issued,
        doubt: operation || state.doubt ? doubtOf(state) : null,
        about: aboutOf(state, operation?.kind),
        error: operation ? 'The last change is unconfirmed. Check the saved state.' : ''
      }
    case 'renewed':
      return { ...state, refused: false }
    case 'replaced':
      return {
        ...state,
        refused: false,
        floor: state.issued,
        doubt: state.doubt ?? 'unconfirmed',
        about: aboutOf(state, operation?.kind),
        operation: operation && { ...operation, replaced: operation.writing }
      }
    case 'edit': {
      if (!draft) return state
      return { ...state, draft: editRole(draft, event.role, event.patch) }
    }
    case 'media':
      return draft ? { ...state, draft: editMedia(draft, event.patch) } : state
    case 'key': {
      const typed = { ...state.typed }
      if (!event.entered || !draft) delete typed[event.role]
      else typed[event.role] = targetOf(draft, event.role)
      return { ...state, typed, cleared: event.entered ? { ...state.cleared, [event.role]: false } : state.cleared }
    }
    case 'discard': {
      if (!snapshot) return state
      // While a role is unknown, only the owner's changes go: the kept baseline stays.
      const lost = lostCapability(state.offered, snapshot) || !isComplete(snapshot)
      const next = lost ? draft && { ...draft, main: {}, fallback: {}, media: {} } : seedDraft(snapshot)
      return { ...state, draft: next, typed: {}, cleared: {}, error: '' }
    }
    case 'rebase':
      if (!draft || !snapshot || !isComplete(snapshot) || lostCapability(state.offered, snapshot)) return state
      // The press counts for what its button showed, and never across a role that both sides changed.
      if (snapshot.savedRevision !== event.revision || conflicts(draft, snapshot, typedPresence(state)).length)
        return state
      return { ...state, draft: rebaseDraft(draft, snapshot, typedPresence(state)) }
  }
}

/** The one place that lets go of a typed key: whenever its role no longer points at what it was typed for, by any
 *  path, or its removal is asked for. */
function bindKeys(state: EditorState): EditorState {
  let next = state
  for (const role of Object.keys(state.typed) as KeyRole[]) {
    const draft = state.draft
    const removed = draft && (role === 'media' ? formMedia(draft) : formRole(draft, role)).clearKey
    if (boundTo(state, role) && !removed) continue
    const typed = { ...next.typed }
    delete typed[role]
    next = { ...next, typed, cleared: removed ? next.cleared : { ...next.cleared, [role]: true } }
  }
  return next
}

export const reduce = (state: EditorState, event: EditorEvent): EditorState =>
  bindKeys(step(expire(state, event.now), event))
