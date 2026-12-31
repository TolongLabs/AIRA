import type { AccessAction, AccessList, AccessRow, AccessState } from '../lib/access-answers.js'
import { CoreError, type CoreCharacter, type CoreHealth, reasonText } from '../lib/core.js'

/* Every visible state and enabled action of the Requests page derives from this reducer
   (docs/trd/access-requests.md#requests-page). Reads and decisions share one sequence of numbers. */

/** What this page knows of a row beyond the list. */
export interface Card {
  action: AccessAction
  /** Of the request that a decision went out for: the row can be gone before its answer. */
  kind?: AccessRow['kind']
  /** The number of the decision that is out. */
  sending?: number
  /** Answered, and no read that started afterwards has succeeded. */
  waiting?: 'done' | 'refused' | 'unknown'
  refusal?: string
  /** The character of a refused approval, for the next review. */
  choice?: CoreCharacter
  rechoose?: boolean
  /** Approved on this page. */
  approved?: boolean
  /** The credential was refused while the decision was out: its answer restores nothing. */
  void?: boolean
}

/** The one place a decision is sent from. It belongs to the version of the request that it was opened with. */
export interface Decision {
  id: string
  action: AccessAction
  address: string | null
  nonce: string
  policyRevision: string
  /** The list has brought another version since. Only a new review clears it, also when the old version returns. */
  stale?: boolean
  choice?: CoreCharacter
  /** Why the last approval was refused, until a character is chosen again where that is needed. */
  refusal?: string
  rechoose?: boolean
}

export interface RequestsState {
  list?: AccessList
  /** The latest read that settled failed, so the rows are old. */
  failed: boolean
  denied: boolean
  /** The core refused the address of this page, and not the owner credential. */
  address?: boolean
  /** The newest read that has started. */
  started: number
  /** No read up to this number counts any more. */
  floor: number
  cards: Record<string, Card>
  /** The open dialog. There is never more than one. */
  dialog?: Decision
  /** The results for a screen reader, each its own entry, so that two at once are both announced. */
  said: { n: number; text: string }[]
  spoken: number
}

export type RequestsEvent =
  | { type: 'readStarted'; seq: number }
  | { type: 'readDone'; seq: number; list: AccessList }
  | { type: 'readFailed'; seq: number; denied: boolean; address?: boolean }
  | { type: 'refused'; address?: boolean }
  | { type: 'open'; id: string; action: AccessAction }
  /** The owner reviews the row again as it is now. The choice stays. */
  | { type: 'review' }
  | { type: 'close' }
  | { type: 'expire'; now: number }
  | { type: 'choose'; choice: CoreCharacter }
  | { type: 'send'; seq: number; shown: Shown; now: number }
  | { type: 'answered'; id: string; seq: number; result: 'ok' | 'unknown' | { refused: string }; address?: boolean }

/** The dialog as it was on screen when the owner clicked. */
export type Shown = Pick<Decision, (typeof parts)[number]>

/** All that a decision consists of. The core checks what is sent, and this page that it is what was on screen. */
const parts = ['id', 'action', 'address', 'nonce', 'policyRevision', 'choice'] as const

export const initial: RequestsState = {
  failed: false,
  denied: false,
  started: 0,
  floor: 0,
  cards: {},
  said: [],
  spoken: 0
}

const none: ReadonlySet<AccessAction> = new Set()

export function expired(row: AccessRow, now: number): boolean {
  return row.state === 'requested' && row.expiresAt !== null && Date.parse(row.expiresAt) <= now
}

/** What the state of a row allows, whatever this page waits for. */
function possible(row: AccessRow): ReadonlySet<AccessAction> {
  if (row.state === 'requested')
    return new Set<AccessAction>(
      row.identity.verified && !row.unavailable ? ['approve', 'decline', 'block'] : ['decline', 'block']
    )
  if (row.state === 'active') return new Set<AccessAction>(['revoke'])
  if (row.state === 'blocked') return new Set<AccessAction>(['unblock'])
  return none
}

export function allowed(state: RequestsState, row: AccessRow, now: number): ReadonlySet<AccessAction> {
  const card = state.cards[row.requestId]
  if (!state.list || state.failed || card?.sending !== undefined || card?.waiting) return none
  return expired(row, now) ? none : possible(row)
}

/** Whether a review's character is still the one that is loaded. */
export function loaded(choice: CoreCharacter, characters: readonly CoreCharacter[]): boolean {
  return characters.some((pack) => pack.id === choice.id && pack.revision === choice.revision)
}

/** What a dialog belongs to: the row and the policy as the list shows them. */
const versionOf = (row: AccessRow, policyRevision: string) => ({
  address: row.identity.address,
  nonce: row.nonce,
  policyRevision
})

const rowOf = (list: AccessList | undefined, id: string) => list?.requests.find((row) => row.requestId === id)

/** A read is on its way that an answer to a decision would overtake. */
export const readIsOut = (state: RequestsState): boolean => state.started > state.floor

/** Whether the decision button of the dialog may send. */
export function confirmable(state: RequestsState, now: number, characters?: readonly CoreCharacter[]): boolean {
  const { dialog } = state
  const row = dialog && rowOf(state.list, dialog.id)
  if (!row || dialog.stale || !allowed(state, row, now).has(dialog.action)) return false
  if (dialog.action !== 'approve') return true
  return Boolean(dialog.choice?.revision) && !dialog.rechoose && loaded(dialog.choice!, characters ?? [])
}

/** What a card becomes once a read that started after everything it waited for has arrived. */
function settle(card: Card, row: AccessRow | undefined): Card | undefined {
  if (card.sending !== undefined) return card
  if (!row) return undefined
  // An approval that was sent from here and reads as landed, whether or not its answer arrived.
  if (card.approved || (card.action === 'approve' && (card.waiting === 'done' || card.waiting === 'unknown')))
    return row.state === 'active' || row.state === 'activating' ? { action: 'approve', approved: true } : undefined
  return card.refusal ? { ...card, waiting: undefined } : undefined
}

/** The dialog after a new list: as it was, overtaken, or gone with the decision it was for. */
function followed(dialog: Decision, list: AccessList): Decision | undefined {
  const row = rowOf(list, dialog.id)
  if (!row || !possible(row).has(dialog.action)) return undefined
  const version = versionOf(row, list.policyRevision)
  const changed = (['address', 'nonce', 'policyRevision'] as const).some((part) => dialog[part] !== version[part])
  return changed && !dialog.stale ? { ...dialog, stale: true } : dialog
}

function settled(cards: Record<string, Card>, list: AccessList): Record<string, Card> {
  const next: Record<string, Card> = {}
  for (const [id, card] of Object.entries(cards)) {
    const kept = settle(card, rowOf(list, id))
    if (kept) next[id] = kept
  }
  return next
}

/**
 * A refused credential or address: every number and name goes, and only the locks of decisions that are out stay. No
 * read up to `upTo` counts any more.
 */
function withdrawn(state: RequestsState, address = false, upTo = state.started): RequestsState {
  const cards: Record<string, Card> = {}
  for (const [id, card] of Object.entries(state.cards))
    if (card.sending !== undefined) cards[id] = { action: card.action, sending: card.sending, void: true }
  return {
    failed: false,
    denied: true,
    address,
    started: state.started,
    floor: Math.max(state.floor, upTo),
    cards,
    // The news name nobody, and the page may not have drawn them yet.
    said: state.said,
    spoken: state.spoken
  }
}

const done: Record<AccessAction, string> = {
  approve: 'Approved. Ask the contact to send a new message.',
  decline: 'Declined. This chat is paused for 24 hours.',
  block: 'Blocked.',
  unblock: 'Unblocked. Nothing is approved.',
  revoke: 'Approval revoked.'
}

const doneText = ({ action, kind }: Card) =>
  action === 'approve' && kind === 'group' ? 'Approved. Ask a member to mention AIRA in a new message.' : done[action]

const characterRefusals = [
  'missing_character',
  'unknown_character',
  'stale_character',
  'unverifiable_character',
  'invalid_character_id',
  'pack_lines_missing'
]

/** `offered`: the row still allows the refused decision. */
export function refusalText(code: string, offered = true): string {
  // A bridge that just started has seen no time until a message arrives: a second try then succeeds.
  if (code === 'clock_unverified' && offered)
    return (
      'The connection has not seen WhatsApp’s time yet, or the clocks differ. Nothing was approved. ' +
      'Ask the contact to send another message, then approve again.'
    )
  const late = 'The WhatsApp runtime did not confirm the approval. Nothing was approved.'
  const words: Record<string, string> = {
    clock_unverified: 'The connection had not seen WhatsApp’s time yet. Nothing was approved.',
    stale_decision: 'This request changed elsewhere, or the review took too long.',
    stale_policy: 'The access rules or the linked account changed.',
    invalid_state: 'This request is no longer in that state.',
    ambiguous_identity: 'WhatsApp has not confirmed which number this chat belongs to.',
    grant_limit: 'The limit of approved chats is reached.',
    group_unavailable: 'The WhatsApp runtime does not support groups now.',
    membership_unverified: 'The runtime could not confirm that the account is in this group. Nothing was approved.',
    binding_unavailable: 'The WhatsApp account is not connected.',
    owner_token_required: 'The owner sign-in was refused, so the decision was not sent.',
    changed: 'Something changed during the approval. Nothing was approved.',
    load_failed: late,
    open_failed: late,
    activation_timeout: late
  }
  const next = offered ? ' Check the row, then decide again.' : ' The row does not offer that decision now.'
  return (words[code] ?? reasonText(new CoreError(409, code))) + next
}

/** What a row says of a refused decision. */
export function rowRefusal(card: Card, row: AccessRow): string {
  return refusalText(card.refusal!, Boolean(card.waiting) || possible(row).has(card.action))
}

/** What a row says of a confirmed decision that no read has shown yet. */
export const unreadText = (card: Card) => `${doneText(card)} The list has not been read again.`

const say = (state: RequestsState, text: string) => ({
  said: [...state.said, { n: state.spoken + 1, text }],
  spoken: state.spoken + 1
})

const put = (state: RequestsState, id: string, card: Card | undefined): RequestsState => {
  const cards = { ...state.cards }
  if (card) cards[id] = card
  else delete cards[id]
  return { ...state, cards }
}

export function reduce(state: RequestsState, event: RequestsEvent): RequestsState {
  switch (event.type) {
    case 'readStarted':
      return { ...state, started: Math.max(state.started, event.seq) }
    case 'readDone': {
      if (event.seq <= state.floor) return state
      const dialog = state.dialog && followed(state.dialog, event.list)
      const cards = settled(state.cards, event.list)
      // A review that the list closes keeps what its refusal had kept.
      const closed = !dialog && state.dialog?.refusal ? state.dialog : undefined
      if (closed && rowOf(event.list, closed.id)) {
        const { action, choice, refusal, rechoose } = closed
        cards[closed.id] = { action, choice, refusal, rechoose }
      }
      let next: RequestsState = {
        ...state,
        list: event.list,
        failed: false,
        denied: false,
        address: false,
        floor: event.seq,
        cards,
        dialog
      }
      // The news of a refusal asked to decide again before the row was read. Take that back where it cannot be done.
      for (const [id, card] of Object.entries(state.cards)) {
        const row = rowOf(event.list, id)
        if (card.waiting === 'refused' && row && !possible(row).has(card.action))
          next = { ...next, ...say(next, refusalText(card.refusal!, false)) }
      }
      if (dialog === state.dialog) return next
      const what = dialog ? 'Review it again before you decide.' : 'Nothing was decided.'
      return { ...next, ...say(next, 'The request changed. ' + what) }
    }
    case 'readFailed':
      if (event.seq <= state.floor) return state
      // A read that started later may have another credential, and still counts.
      if (event.denied) return withdrawn(state, event.address, event.seq)
      return { ...state, failed: true, floor: event.seq }
    case 'refused':
      return withdrawn(state, event.address)
    case 'answered': {
      const card = state.cards[event.id]
      if (card?.sending !== event.seq) return state
      const refused = typeof event.result === 'object' ? event.result.refused : undefined
      // Nothing was decided, and the page was withdrawn since: what a later sign-in has read stays.
      if (refused !== undefined && card.void)
        return { ...put(state, event.id, undefined), ...say(state, refusalText(refused)) }
      if (refused !== undefined && event.address)
        return { ...put(withdrawn(state, true), event.id, undefined), ...say(state, refusalText(refused)) }
      // Every read already on its way may show the row as it was before the answer.
      const answered = { ...state, floor: Math.max(state.floor, state.started) }
      const { action, choice } = card
      if (card.void) return put(answered, event.id, { action, waiting: 'unknown' })
      if (event.result === 'ok')
        return {
          ...put(answered, event.id, { action, kind: card.kind, waiting: 'done' }),
          ...say(state, doneText(card))
        }
      if (refused === undefined)
        return {
          ...put(answered, event.id, { action, waiting: 'unknown' }),
          ...say(state, 'The result is not confirmed.')
        }
      const rechoose = characterRefusals.includes(refused)
      return {
        ...put(answered, event.id, { action, choice, waiting: 'refused', refusal: refused, rechoose }),
        ...say(state, refusalText(refused))
      }
    }
    case 'open': {
      const row = rowOf(state.list, event.id)
      if (!row || state.dialog || !allowed(state, row, Number.NEGATIVE_INFINITY).has(event.action)) return state
      const card = state.cards[event.id]
      const last = event.action === 'approve' && card?.refusal ? card : undefined
      return {
        // The refusal moves into the review, and stays in the row while another dialog is only looked at.
        ...(last ? put(state, event.id, undefined) : state),
        dialog: {
          id: event.id,
          action: event.action,
          ...versionOf(row, state.list!.policyRevision),
          ...(last && { choice: last.choice, refusal: last.refusal, rechoose: last.rechoose })
        }
      }
    }
    case 'review': {
      const row = state.dialog?.stale && rowOf(state.list, state.dialog.id)
      if (!row) return state
      return {
        ...state,
        dialog: { ...state.dialog!, ...versionOf(row, state.list!.policyRevision), stale: undefined }
      }
    }
    case 'close':
      return state.dialog ? { ...state, dialog: undefined } : state
    case 'expire': {
      const row = state.dialog && rowOf(state.list, state.dialog.id)
      if (!row || !expired(row, event.now)) return state
      return { ...state, dialog: undefined, ...say(state, 'The request expired. Nothing was decided.') }
    }
    case 'choose':
      if (state.dialog?.action !== 'approve') return state
      return { ...state, dialog: { ...state.dialog, choice: event.choice, refusal: undefined, rechoose: undefined } }
    case 'send': {
      const { dialog } = state
      const row = dialog && rowOf(state.list, dialog.id)
      if (!row || dialog.stale || !allowed(state, row, event.now).has(dialog.action)) return state
      if (parts.some((part) => event.shown[part] !== dialog[part])) return state
      const { id, action, choice } = dialog
      if (action === 'approve' && (!choice?.revision || dialog.rechoose)) return state
      return {
        ...put(state, id, { action, kind: row.kind, sending: event.seq, ...(choice && { choice }) }),
        dialog: undefined
      }
    }
  }
}

export function sections(rows: readonly AccessRow[]): { title: string; empty: string; rows: AccessRow[] }[] {
  const of = (...states: AccessState[]) => rows.filter((row) => states.includes(row.state))
  return [
    { title: 'Waiting for Your Decision', empty: 'No Chat Is Waiting.', rows: of('requested', 'activating') },
    {
      title: 'Approved Chats',
      empty: 'No Chat Is Approved.',
      // A revoked row is listed only when the owner has to be told why its approval ended.
      rows: rows.filter((row) => row.state === 'active' || (row.state === 'revoked' && row.reason !== undefined))
    },
    {
      title: 'Declined and Blocked',
      empty: 'No Chat Is Declined or Blocked.',
      rows: of('declined', 'blocked', 'unblocked')
    }
  ]
}

const results: Record<AccessAction, string> = {
  approve: 'Active',
  decline: 'Declined',
  block: 'Blocked',
  unblock: 'Unblocked',
  revoke: 'Revoked'
}

/**
 * The effective state: nothing about a group is Active while groups are unsupported. A confirmed decision stands before
 * the next read shows it.
 */
export function stateText(row: AccessRow, now: number, card?: Card): string {
  if (card?.waiting === 'done' && !(row.unavailable && card.action === 'approve')) return results[card.action]
  if (row.unavailable) return 'Unavailable'
  if (expired(row, now)) return 'Expired'
  if (row.state === 'requested') return 'Waiting for Your Decision'
  return row.state[0]!.toUpperCase() + row.state.slice(1)
}

/** The number first. A LID is not a number and a name never stands in for one. */
export function numberText({ identity }: AccessRow): string {
  if (!identity.address) return 'Number No Longer Stored'
  const phone = /^(\d+)@s\.whatsapp\.net$/.exec(identity.address)
  if (!phone) return 'Number Not Verified'
  return '+' + phone[1] + (identity.verified ? '' : ' (Not Verified)')
}

/** The end of a value: six characters, and more while another of the values ends in the same ones. */
function ending(value: string, values: readonly string[]): string {
  let length = 6
  const same = (other: string) => other !== value && other.slice(-length) === value.slice(-length)
  while (length < value.length && values.some(same)) length++
  return value.slice(-length)
}

const groupId = (row: AccessRow) => (row.kind === 'group' ? row.identity.address?.split('@')[0] : undefined)

/** What names a row: the number, or the end of a group's id. A name never stands in for either. */
export function headingText(row: AccessRow, rows: readonly AccessRow[] = []): string {
  if (row.kind !== 'group') return numberText(row)
  const id = groupId(row)
  if (!id) return 'Group No Longer Stored'
  const ids = rows.flatMap((other) => groupId(other) ?? [])
  return `Group …${ending(id, ids)}`
}

const unnamed = ({ kind, identity: { address } }: AccessRow) =>
  !(kind === 'group' ? address : address?.endsWith('@s.whatsapp.net'))

/** Tells rows apart that no number or group id names. It is the end of the request's random id. */
export function referenceText(row: AccessRow, rows: readonly AccessRow[] = []): string | undefined {
  if (!unnamed(row)) return undefined
  return ending(
    row.requestId,
    rows.filter(unnamed).map((other) => other.requestId)
  )
}

/** Untrusted text on one line, without the characters that reorder what surrounds them. */
export function displayName(name: string | null): string {
  return (name ?? '')
    .replace(/\p{Bidi_Control}/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
}

const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000]
]
const relative = new Intl.RelativeTimeFormat('en', { numeric: 'always' })

/** How far a time is from now, in whole units and rounded towards now. A past time stays past on a slow clock. */
export function relativeText(iso: string, now: number, past = false): string {
  const distance = past ? Math.min(Date.parse(iso) - now, 0) : Date.parse(iso) - now
  for (const [unit, length] of units)
    if (Math.abs(distance) >= length) return relative.format(Math.trunc(distance / length), unit)
  return distance > 0 ? 'in under a minute' : 'just now'
}

export const countText = (count: number) => (count > 99 ? '99+' : String(count))

/** An attached Hermes profile keeps its own admission rules, as the pairing routes decide it. */
export function managedRuntime({ hermes }: { hermes?: Pick<NonNullable<CoreHealth['hermes']>, 'state'> }): boolean {
  return !hermes || hermes.state === 'disconnected'
}
