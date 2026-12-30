import type { CoreCharacter, CoreChat } from '../lib/core.js'

export { isRefusal } from '../lib/core.js'

/* One chat's standalone activation as a state machine (docs/trd/site.md#starter-selection). Every answer and every
   read is an event, and what the page shows and allows derives from the state alone. No React, so a test can run
   the events in every order. */

export type ChatFacts = Pick<CoreChat, 'status' | 'activationRevision'> & {
  /** The chat's effective character. */
  character?: string
}

/** The reads of one kind, as their numbers: the latest started, succeeded and settled either way, and whether any
 *  is still out. */
export interface Source {
  out: boolean
  started: number
  read: number
  settled: number
  error?: string
}

export type SourceName = 'chats' | 'characters'

/** What the owner reviewed: the pack as shown, and the chat as it stood then. It is also what gets sent. */
export interface Preview {
  pack: CoreCharacter
  revision: string | undefined
}

type Marks = Record<SourceName, number>

export type Phase =
  | { name: 'choosing' }
  /** `draft`: the drafts that had been made when the activation was sent. */
  | { name: 'sending'; draft?: number }
  /** `after`: the reads that had started when the owner asked for Reload. */
  | { name: 'refused'; text: string; after?: Marks }
  /** Not read back since the answer. Unconfirmed: the answer does not say whether it was written. */
  | { name: 'unread'; confirmed: boolean; after: number; packsAfter: number; draft?: number }
  | { name: 'done' }

export interface Activation {
  chat: ChatFacts
  packs: CoreCharacter[]
  chats: Source
  characters: Source
  preview: Preview | null
  phase: Phase
  /** The number of the latest character action: a choice, a clear, a draft applied or discarded, or a Reload. */
  actions: number
  /** An unknown result was verified as a success: the character drafts made up to here are settled. */
  settles?: number
}

export type Answer = { kind: 'accepted' } | { kind: 'refused'; text: string } | { kind: 'unknown' }

export type ActivationEvent =
  | { type: 'started'; source: SourceName; n: number }
  | { type: 'succeeded'; source: 'chats'; n: number; chat: ChatFacts }
  | { type: 'succeeded'; source: 'characters'; n: number; packs: CoreCharacter[] }
  | { type: 'failed'; source: SourceName; n: number; error: string }
  | { type: 'out'; source: SourceName; out: boolean }
  /** The block is on screen: preview the chat's own character, unless something is previewed already. */
  | { type: 'preselect' }
  /** A character action begins, and overtakes every earlier one. */
  | { type: 'action' }
  | { type: 'choose'; id: string; action: number }
  | { type: 'activate'; draft?: number }
  /** The owner has seen that another session turned replies on. */
  | { type: 'acknowledge' }
  | { type: 'answered'; answer: Answer }
  | { type: 'reload' }

const idle: Source = { started: 0, read: 0, settled: 0, out: false }

export function initialActivation(chat: ChatFacts): Activation {
  return { chat, packs: [], chats: idle, characters: idle, preview: null, phase: { name: 'choosing' }, actions: 0 }
}

const open = (phase: Phase) => phase.name === 'choosing' || phase.name === 'done'

/** The one test of whether a standalone chat's character and replies go through the block. */
export const gated = (state: Activation) => state.chat.status === 'pending' || !open(state.phase)

/** Another session turned replies on over a preview that was never sent. */
export const overtaken = (state: Activation) =>
  open(state.phase) && state.chat.status === 'active' && state.preview !== null

/** Whether the block is on screen. */
export const shown = (state: Activation) => gated(state) || overtaken(state)

export const reading = (state: Activation) => state.chats.out || state.characters.out

export const readError = (state: Activation) => state.chats.error ?? state.characters.error

export const unread = (state: Activation) => state.phase.name === 'unread'

/** Both reads that Reload asked for have succeeded. */
export function reconciled(state: Activation) {
  const after = state.phase.name === 'refused' ? state.phase.after : undefined
  return after !== undefined && state.chats.read > after.chats && state.characters.read > after.characters
}

/** Why the preview can no longer be sent. */
export function outdated({ preview, packs, chat }: Activation) {
  if (!preview) return undefined
  if (!packs.some((pack) => pack.id === preview.pack.id && pack.revision === preview.pack.revision))
    return 'This character changed or is no longer loaded. Choose a character again.'
  if (preview.revision !== chat.activationRevision)
    return 'This chat changed since the preview. Choose a character again.'
  if (!preview.pack.revision) return 'This character’s files could not be read in full, so it cannot be activated.'
  return undefined
}

/** A refusal keeps its preview until both reads that Reload asked for have succeeded. */
export const canChoose = (state: Activation) => open(state.phase) || reconciled(state)

/** Whether a character choice is accepted: by the picker, and by a draft applied. */
export const acceptsChoice = (state: Activation) => canChoose(state) && !overtaken(state)

/** What the chat header may claim. */
export function replies(state: Activation): 'on' | 'off' | 'unconfirmed' {
  const { name } = state.phase
  if (name === 'sending' || name === 'unread' || (name === 'refused' && !reconciled(state))) return 'unconfirmed'
  return state.chat.status === 'active' ? 'on' : 'off'
}

export const canActivate = (state: Activation) =>
  open(state.phase) &&
  state.chat.status === 'pending' &&
  !reading(state) &&
  readError(state) === undefined &&
  state.preview?.pack.revision !== undefined &&
  state.preview.revision !== undefined &&
  outdated(state) === undefined

export interface Notice {
  text: string
  action?: 'Reload' | 'Retry' | 'Dismiss'
}

export function notice(state: Activation): Notice | undefined {
  const { phase } = state
  const error = readError(state)
  const failed = error === undefined ? '' : ' This page could not refresh. ' + error
  if (phase.name === 'sending') return undefined
  if (phase.name === 'unread') {
    const retry = error === undefined ? undefined : 'Retry'
    if (!phase.confirmed)
      return {
        text: 'The activation result is not confirmed.' + (failed || ' Reading the chat again…'),
        action: retry
      }
    return retry ? { text: 'Activation was accepted, but the chat is unread.' + failed, action: retry } : undefined
  }
  if (phase.name === 'refused') {
    const done = reconciled(state)
    return {
      text: phase.text + (done ? ' Choose a character again.' : '') + failed,
      action: done ? undefined : 'Reload'
    }
  }
  if (overtaken(state)) {
    const id = state.chat.character
    const named = state.packs.find((pack) => pack.id === id)?.displayName
    // Two packs can share a display name, so the id says which one it is.
    const name = id === undefined ? 'no character' : named === undefined ? id : `${named} (${id})`
    return {
      text: `This chat turned replies on since your preview. It answers as ${name} now.` + failed,
      action: 'Dismiss'
    }
  }
  if (error !== undefined) return { text: failed.trim(), action: 'Reload' }
  const stale = outdated(state)
  return stale === undefined ? undefined : { text: stale }
}

/** What a successful read settles: a finished activation and its preview, or a refusal the owner asked about. */
function settle(state: Activation): Activation {
  const { phase, chat } = state
  const active = chat.status === 'active'
  if (phase.name === 'unread') {
    if (state.chats.read <= phase.after) return state
    // An accepted activation is finished, whatever happened to the chat since.
    if (phase.confirmed) return { ...state, phase: { name: active ? 'done' : 'choosing' }, preview: null }
    const choosing: Activation = { ...state, phase: { name: 'choosing' } }
    if (!active) return choosing
    // An unknown one is finished only by the previewed pack as a characters read made since shows it. Anything else
    // leaves the preview for the takeover notice.
    if (state.characters.read <= phase.packsAfter) return state
    const sent = state.preview!.pack
    const same =
      chat.character === sent.id &&
      state.packs.some((p) => p.id === sent.id && p.source === sent.source && p.revision === sent.revision)
    return same ? { ...choosing, preview: null, settles: phase.draft } : choosing
  }
  if (phase.name === 'refused')
    return reconciled(state) && active ? { ...state, phase: { name: 'choosing' }, preview: null } : state
  return state
}

function read(state: Activation, event: ActivationEvent & { type: 'started' | 'succeeded' | 'failed' }): Activation {
  const source = state[event.source]
  if (event.type === 'started')
    return event.n > source.started ? { ...state, [event.source]: { ...source, started: event.n, out: true } } : state
  const started = Math.max(source.started, event.n)
  if (event.type === 'failed')
    return event.n <= source.settled
      ? state
      : { ...state, [event.source]: { ...source, started, settled: event.n, error: event.error } }
  // A success newer than the last one counts, and a failure newer than it stays.
  if (event.n <= source.read) return state
  const latest = event.n > source.settled
  const { out } = source
  const updated: Source = latest
    ? { started, read: event.n, settled: event.n, out }
    : { ...source, started, read: event.n }
  const next: Activation = { ...state, [event.source]: updated }
  if (event.source === 'chats') next.chat = event.chat
  else next.packs = event.packs
  return settle(next)
}

function preview(state: Activation, id: string | undefined): Preview | null {
  const pack = state.packs.find((item) => item.id === id)
  return pack ? { pack, revision: state.chat.activationRevision } : null
}

export function reduce(state: Activation, event: ActivationEvent): Activation {
  const { phase } = state
  switch (event.type) {
    case 'started':
    case 'succeeded':
    case 'failed':
      return read(state, event)
    case 'out': {
      const source = state[event.source]
      return source.out === event.out ? state : { ...state, [event.source]: { ...source, out: event.out } }
    }
    case 'action':
      return { ...state, actions: state.actions + 1 }
    case 'preselect': {
      if (!open(phase) || state.chat.status !== 'pending' || state.preview) return state
      const chosen = preview(state, state.chat.character)
      return chosen ? { ...state, preview: chosen } : state
    }
    case 'choose': {
      if (event.action !== state.actions || !acceptsChoice(state)) return state
      const chosen = preview(state, event.id)
      return chosen ? { ...state, preview: chosen, phase: { name: 'choosing' } } : state
    }
    case 'activate':
      return canActivate(state) ? { ...state, phase: { name: 'sending', draft: event.draft } } : state
    case 'answered': {
      if (phase.name !== 'sending') return state
      const { answer } = event
      if (answer.kind === 'refused') return { ...state, phase: { name: 'refused', text: answer.text } }
      return {
        ...state,
        phase: {
          name: 'unread',
          confirmed: answer.kind === 'accepted',
          after: state.chats.started,
          packsAfter: state.characters.started,
          draft: phase.draft
        }
      }
    }
    case 'acknowledge':
      return overtaken(state) ? { ...state, preview: null } : state
    case 'reload': {
      const actions = state.actions + 1
      const after = { chats: state.chats.started, characters: state.characters.started }
      return phase.name === 'refused' ? { ...state, actions, phase: { ...phase, after } } : { ...state, actions }
    }
  }
}

/** One page read as a render sees it. */
export interface Seen {
  started: () => number
  read: number
  settled: number
  loading: boolean
  error?: string
}

/** What the page has read, as the events the state has not seen yet leave it. */
export function observe(
  state: Activation,
  chat: ChatFacts,
  chats: Seen,
  characters: Seen & { packs?: CoreCharacter[] }
): Activation {
  const events: ActivationEvent[] = [
    { type: 'started', source: 'chats', n: chats.started() },
    { type: 'started', source: 'characters', n: characters.started() }
  ]
  if (chats.read) events.push({ type: 'succeeded', source: 'chats', n: chats.read, chat })
  if (chats.error) events.push({ type: 'failed', source: 'chats', n: chats.settled, error: chats.error })
  if (characters.packs)
    events.push({ type: 'succeeded', source: 'characters', n: characters.read, packs: characters.packs })
  if (characters.error)
    events.push({ type: 'failed', source: 'characters', n: characters.settled, error: characters.error })
  events.push({ type: 'out', source: 'chats', out: chats.loading })
  events.push({ type: 'out', source: 'characters', out: characters.loading })
  return events.reduce(reduce, state)
}
