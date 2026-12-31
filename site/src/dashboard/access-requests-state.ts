import type { AccessAction, AccessList, AccessRow, AccessState } from '../lib/access-answers.js'
import { CoreError, type CoreCharacter, type CoreHealth, reasonText } from '../lib/core.js'

/* Every visible state and enabled action of the Requests page derives from this reducer
   (docs/trd/access-requests.md#requests-page). Reads and decisions share one sequence of numbers. */

export interface Card {
  action: AccessAction
  /** Of the request that a decision went out for: the row can be gone before its answer. */
  kind?: AccessRow['kind']
  /** The review or the confirmation is open. */
  open?: boolean
  /** The number, and the version of the request, the review was opened for. */
  address?: string | null
  nonce?: string
  policyRevision?: string
  /** The list has brought another version since. Only a new review clears it, also when the old version returns. */
  stale?: boolean
  choice?: CoreCharacter
  /** The number of the decision that is out. */
  sending?: number
  /** Answered, and no read that started afterwards has succeeded. */
  waiting?: 'done' | 'refused' | 'unknown'
  refusal?: string
  rechoose?: boolean
  /** Approved on this page. */
  approved?: boolean
  /** The credential was refused while the decision was out: its answer restores nothing. */
  void?: boolean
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
  /** The latest results for a screen reader, each its own entry, so that two at once are both announced. */
  said: { n: number; text: string }[]
  spoken: number
}

export type RequestsEvent =
  | { type: 'readStarted'; seq: number }
  | { type: 'readDone'; seq: number; list: AccessList }
  | { type: 'readFailed'; seq: number; denied: boolean; address?: boolean }
  | { type: 'refused'; address?: boolean }
  | { type: 'open'; id: string; action: 'approve' | 'block' | 'revoke' }
  /** The owner reviews the row again as it is now. The choice stays. */
  | { type: 'review'; id: string }
  | { type: 'close'; id: string }
  | { type: 'choose'; id: string; choice: CoreCharacter }
  | {
      type: 'send'
      id: string
      action: AccessAction
      seq: number
      /** The row as it was on screen when the owner clicked. */
      shown: { nonce: string; policyRevision: string }
      now: number
    }
  | { type: 'answered'; id: string; seq: number; result: 'ok' | 'unknown' | { refused: string } }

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

export function allowed(state: RequestsState, row: AccessRow, now: number): ReadonlySet<AccessAction> {
  const card = state.cards[row.requestId]
  if (!state.list || state.failed || card?.sending !== undefined || card?.waiting) return none
  if (expired(row, now)) return none
  if (row.state === 'requested')
    return new Set<AccessAction>(
      row.identity.verified && !row.unavailable ? ['approve', 'decline', 'block'] : ['decline', 'block']
    )
  if (row.state === 'active') return new Set<AccessAction>(['revoke'])
  if (row.state === 'blocked') return new Set<AccessAction>(['unblock'])
  return none
}

/** Whether a review's character is still the one that is loaded. */
export function loaded(choice: CoreCharacter, characters: readonly CoreCharacter[]): boolean {
  return characters.some((pack) => pack.id === choice.id && pack.revision === choice.revision)
}

/** What a review belongs to: the row and the policy as the list shows them. */
const versionOf = (row: AccessRow, policyRevision: string) => ({
  address: row.identity.address,
  nonce: row.nonce,
  policyRevision
})

/** The open approval review belongs to an earlier version of the request, such as an earlier group membership. */
export const overtaken = (state: RequestsState, row: AccessRow): boolean =>
  state.cards[row.requestId]?.open === true && state.cards[row.requestId]!.stale === true

const reviewed = (state: RequestsState, row: AccessRow) => {
  const card = state.cards[row.requestId]
  return Boolean(card?.choice?.revision) && !card!.rechoose && !overtaken(state, row)
}

/** A read is on its way that an answer to a decision would overtake. */
export const readIsOut = (state: RequestsState): boolean => state.started > state.floor

/** Whether the button of the open review or confirmation may send. */
export function confirmable(
  state: RequestsState,
  row: AccessRow,
  now: number,
  characters?: readonly CoreCharacter[]
): boolean {
  const card = state.cards[row.requestId]
  if (!card?.open || !allowed(state, row, now).has(card.action)) return false
  if (card.action !== 'approve') return true
  return reviewed(state, row) && loaded(card.choice!, characters ?? [])
}

const fits = (action: AccessAction, row: AccessRow) =>
  !(action === 'approve' && row.unavailable) && row.state === (action === 'revoke' ? 'active' : 'requested')

/** What a card becomes once a read that started after everything it waited for has arrived. */
function settle(card: Card, row: AccessRow | undefined, policyRevision: string): Card | undefined {
  if (card.sending !== undefined) return card.action === 'approve' && row?.unavailable ? { ...card, open: false } : card
  if (!row) return undefined
  // An approval that was sent from here and reads as landed, whether or not its answer arrived.
  if (card.approved || (card.action === 'approve' && (card.waiting === 'done' || card.waiting === 'unknown')))
    return row.state === 'active' || row.state === 'activating' ? { action: 'approve', approved: true } : undefined
  if (card.waiting === 'done' || card.waiting === 'unknown') return undefined
  const open = card.open === true && fits(card.action, row)
  if (!open && !card.refusal) return undefined
  const version = versionOf(row, policyRevision)
  // The owner was told of the refusal and decides again on the row that this read brought.
  if (card.waiting === 'refused') return { ...card, ...version, stale: undefined, waiting: undefined, open }
  const changed = (['address', 'nonce', 'policyRevision'] as const).some((part) => card[part] !== version[part])
  return { ...card, stale: card.stale || (card.action === 'approve' && changed) || undefined, waiting: undefined, open }
}

function settled(cards: Record<string, Card>, list: AccessList): Record<string, Card> {
  const next: Record<string, Card> = {}
  for (const [id, card] of Object.entries(cards)) {
    const kept = settle(
      card,
      list.requests.find((row) => row.requestId === id),
      list.policyRevision
    )
    if (kept) next[id] = kept
  }
  return next
}

/** A refused credential: every number and name goes, and only the locks of decisions that are out stay. */
function withdrawn(state: RequestsState, address = false): RequestsState {
  const cards: Record<string, Card> = {}
  for (const [id, card] of Object.entries(state.cards))
    if (card.sending !== undefined) cards[id] = { action: card.action, sending: card.sending, void: true }
  return {
    failed: false,
    denied: true,
    address,
    started: state.started,
    floor: state.started,
    cards,
    // A further refusal while the page is withdrawn takes no news away.
    said: state.denied ? state.said : [],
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

export function refusalText(code: string): string {
  // A bridge that just started has seen no time until a message arrives: a second try then succeeds.
  if (code === 'clock_unverified')
    return (
      'The connection has not seen WhatsApp’s time yet, or the clocks differ. Nothing was approved. ' +
      'Ask the contact to send another message, then approve again.'
    )
  const late = 'The WhatsApp runtime did not confirm the approval. Nothing was approved.'
  const words: Record<string, string> = {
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
  return (words[code] ?? reasonText(new CoreError(409, code))) + ' Check the row, then decide again.'
}

/** More than the decisions that can be out at once, so that none is lost before the page draws it. */
const SAID_KEPT = 200

const say = (state: RequestsState, text: string) => ({
  said: [...state.said, { n: state.spoken + 1, text }].slice(-SAID_KEPT),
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
    case 'readDone':
      if (event.seq <= state.floor) return state
      {
        const cards = settled(state.cards, event.list)
        const late = Object.entries(cards).some(([id, card]) => card.open && card.stale && !state.cards[id]!.stale)
        const next = {
          ...state,
          list: event.list,
          failed: false,
          denied: false,
          address: false,
          floor: event.seq,
          cards
        }
        return late ? { ...next, ...say(state, 'The request changed. Review it again before you approve it.') } : next
      }
    case 'readFailed':
      if (event.seq <= state.floor) return state
      return event.denied ? withdrawn(state, event.address) : { ...state, failed: true, floor: event.seq }
    case 'refused':
      return withdrawn(state, event.address)
    case 'answered': {
      const card = state.cards[event.id]
      if (card?.sending !== event.seq) return state
      // Every read already on its way may show the row as it was before the answer.
      const answered = { ...state, floor: Math.max(state.floor, state.started) }
      const { action, open, choice } = card
      if (card.void) {
        const next = put(answered, event.id, { action, waiting: 'unknown' })
        return typeof event.result === 'object' ? { ...next, ...say(state, refusalText(event.result.refused)) } : next
      }
      if (event.result === 'ok')
        return { ...put(answered, event.id, { action, waiting: 'done' }), ...say(state, doneText(card)) }
      if (event.result === 'unknown')
        return {
          ...put(answered, event.id, { action, waiting: 'unknown' }),
          ...say(state, 'The result is not confirmed.')
        }
      const code = event.result.refused
      return {
        ...put(answered, event.id, {
          action,
          open,
          choice,
          waiting: 'refused',
          refusal: code,
          rechoose: characterRefusals.includes(code)
        }),
        ...say(state, refusalText(code))
      }
    }
    default:
      break
  }
  const row = state.list?.requests.find((candidate) => candidate.requestId === event.id)
  const card = state.cards[event.id]
  switch (event.type) {
    case 'open':
      if (!row || card?.open || !allowed(state, row, Number.NEGATIVE_INFINITY).has(event.action)) return state
      return put(state, event.id, {
        action: event.action,
        open: true,
        ...versionOf(row, state.list!.policyRevision)
      })
    case 'review':
      if (!row || !overtaken(state, row)) return state
      return put(state, event.id, { ...card!, ...versionOf(row, state.list!.policyRevision), stale: undefined })
    case 'close':
      if (!card?.open) return state
      return put(state, event.id, card.sending !== undefined || card.waiting ? { ...card, open: false } : undefined)
    case 'choose':
      if (!row || !card?.open || !allowed(state, row, Number.NEGATIVE_INFINITY).has(card.action)) return state
      return put(state, event.id, { ...card, choice: event.choice, refusal: undefined, rechoose: false })
    case 'send': {
      if (!row || !allowed(state, row, event.now).has(event.action)) return state
      const direct = event.action === 'decline' || event.action === 'unblock'
      if (direct ? card?.open : !card?.open || card.action !== event.action) return state
      if (event.action === 'approve') {
        const { nonce, policyRevision } = event.shown
        if (!reviewed(state, row) || nonce !== card!.nonce || policyRevision !== card!.policyRevision) return state
      }
      return put(state, event.id, {
        action: event.action,
        kind: row.kind,
        sending: event.seq,
        ...(direct ? {} : { open: true, choice: card!.choice })
      })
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

/** The effective state: nothing about a group is Active while groups are unsupported. */
export function stateText(row: AccessRow, now: number): string {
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

/** What names a row: the number, or the end of a group's id. A name never stands in for either. */
export function headingText(row: AccessRow): string {
  if (row.kind !== 'group') return numberText(row)
  const id = row.identity.address?.split('@')[0]
  return id ? `Group …${id.slice(-6)}` : 'Group No Longer Stored'
}

/** Untrusted text on one line, without the characters that reorder what surrounds them. */
export function displayName(name: string | null): string {
  return (name ?? '')
    .replace(/\p{Bidi_Control}/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
}

export const countText = (count: number) => (count > 99 ? '99+' : String(count))

/** An attached Hermes profile keeps its own admission rules, as the pairing routes decide it. */
export function managedRuntime({ hermes }: { hermes?: Pick<NonNullable<CoreHealth['hermes']>, 'state'> }): boolean {
  return !hermes || hermes.state === 'disconnected'
}
