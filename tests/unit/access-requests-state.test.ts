import { describe, expect, it, vi } from 'vitest'
import {
  allowed,
  confirmable,
  countText,
  displayName,
  headingText,
  initial,
  managedRuntime,
  numberText,
  type RequestsEvent,
  type RequestsState,
  readIsOut,
  reduce,
  referenceText,
  refusalText,
  relativeText,
  type Shown,
  sections,
  stateText,
  unreadText
} from '../../site/src/dashboard/access-requests-state.js'
import type { AccessAction, AccessList, AccessRow, AccessState } from '../../site/src/lib/access-answers.js'
import { accessAnswer, accessList } from '../../site/src/lib/access-answers.js'
import { core, useCoreTransport } from '../../site/src/lib/core.js'

// Invented values only.
const NOW = Date.parse('2026-03-01T12:00:00.000Z')
const day = 86_400_000
const at = (ms: number) => new Date(ms).toISOString()
const row = (id: string, change: Partial<AccessRow> = {}): AccessRow => ({
  requestId: id,
  kind: 'dm',
  identity: { name: 'Sample', address: '1234567890@s.whatsapp.net', verified: true },
  firstSeen: at(NOW - 1000),
  lastSeen: at(NOW - 1000),
  expiresAt: at(NOW + day),
  state: 'requested',
  nonce: 'n1-' + id,
  ...change
})
const list = (...requests: AccessRow[]): AccessList => ({ policyRevision: 'p1', requests })
const pack = { id: 'sample', displayName: 'Sample', languages: ['en'], source: 'data' as const, revision: 'r1' }

const other = { ...pack, id: 'other', displayName: 'Other' }
const PHONE = '1234567890@s.whatsapp.net'

const run = (state: RequestsState, ...events: RequestsEvent[]) => events.reduce(reduce, state)
const loaded = (...rows: AccessRow[]) =>
  run(initial, { type: 'readStarted', seq: 1 }, { type: 'readDone', seq: 1, list: list(...rows) })
const send = (action: AccessAction, seq: number, id = 'a', nonce = 'n1-' + id): RequestsEvent => ({
  type: 'send',
  seq,
  shown: { id, action, address: PHONE, nonce, policyRevision: 'p1', choice: action === 'approve' ? pack : undefined },
  now: NOW
})
/** The whole way of one decision: its dialog, a character where one is needed, and the button. */
const out = (action: AccessAction, seq: number, id = 'a', nonce = 'n1-' + id): RequestsEvent[] => [
  { type: 'open', id, action },
  ...(action === 'approve' ? [{ type: 'choose', choice: pack } as const] : []),
  send(action, seq, id, nonce)
]
const last = (state: RequestsState) => state.said.at(-1)?.text ?? ''
const reading = (seq: number, ...rows: AccessRow[]): RequestsEvent[] => [
  { type: 'readStarted', seq },
  { type: 'readDone', seq, list: list(...rows) }
]
const actions = (state: RequestsState, id = 'a') => {
  const found = state.list?.requests.find((candidate) => candidate.requestId === id)
  return found ? [...allowed(state, found, NOW)].sort() : []
}

describe('Requests page state', () => {
  it('offers the actions of each state, none for an expired request, and no approval for an unavailable group', () => {
    const of = (change: Partial<AccessRow>) => actions(loaded(row('a', change)))
    expect(of({})).toEqual(['approve', 'block', 'decline'])
    expect(of({ identity: { name: null, address: '1234567890@lid', verified: false } })).toEqual(['block', 'decline'])
    const group = { kind: 'group' as const, identity: { name: null, address: '123456789012@g.us', verified: true } }
    expect(of(group)).toEqual(['approve', 'block', 'decline'])
    // What closes a group never waits for the runtime.
    expect(of({ ...group, unavailable: true })).toEqual(['block', 'decline'])
    expect(of({ ...group, state: 'active', unavailable: true })).toEqual(['revoke'])
    expect(of({ ...group, state: 'blocked', unavailable: true })).toEqual(['unblock'])
    expect(of({ expiresAt: at(NOW - 1) })).toEqual([])
    expect(of({ state: 'activating' })).toEqual([])
    expect(of({ state: 'active' })).toEqual(['revoke'])
    expect(of({ state: 'blocked' })).toEqual(['unblock'])
    expect(of({ state: 'declined' })).toEqual([])
    expect(of({ state: 'unblocked' })).toEqual([])
  })

  it('files each state in its section and leaves revoked and expired out', () => {
    const states: AccessState[] = [
      'requested',
      'activating',
      'active',
      'declined',
      'blocked',
      'unblocked',
      'revoked',
      'expired'
    ]
    const found = sections(states.map((state) => row(state, { state })))
    expect(found.map((section) => section.title)).toEqual([
      'Waiting for Your Decision',
      'Approved Chats',
      'Declined and Blocked'
    ])
    expect(found.map((section) => section.rows.map((each) => each.requestId))).toEqual([
      ['requested', 'activating'],
      ['active'],
      ['declined', 'blocked', 'unblocked']
    ])
  })

  it('approves only a reviewed row with a chosen character, once', () => {
    let state = loaded(row('a'))
    expect(reduce(state, send('approve', 2))).toBe(state)
    state = reduce(state, { type: 'open', id: 'a', action: 'approve' })
    expect(reduce(state, send('approve', 2))).toBe(state)
    expect(reduce(state, send('decline', 2))).toBe(state)
    expect(reduce(state, { type: 'open', id: 'a', action: 'block' })).toBe(state)
    state = reduce(state, { type: 'choose', choice: pack })
    expect(confirmable(state, NOW, [pack])).toBe(true)
    expect(confirmable(state, NOW, [{ ...pack, revision: 'r2' }])).toBe(false)
    expect(confirmable(state, NOW, undefined)).toBe(false)
    state = reduce(state, send('approve', 2))
    expect(state.cards.a?.sending).toBe(2)
    expect(state.dialog).toBeUndefined()
    expect(reduce(state, send('approve', 3))).toBe(state)
    expect(actions(state)).toEqual([])
  })

  it('does not confirm a review whose number changed under it', () => {
    let state = run(loaded(row('a')), { type: 'open', id: 'a', action: 'approve' }, { type: 'choose', choice: pack })
    const changed = row('a', { identity: { name: 'Sample', address: '123456789012@s.whatsapp.net', verified: true } })
    state = run(state, ...reading(2, changed))
    expect(confirmable(state, NOW, [pack])).toBe(false)
    expect(reduce(state, send('approve', 3))).toBe(state)
  })

  it('sends no decision for a version of the request that the dialog was not opened for', () => {
    const states = {
      approve: 'requested',
      decline: 'requested',
      block: 'requested',
      revoke: 'active',
      unblock: 'blocked'
    }
    for (const action of Object.keys(states) as (keyof typeof states)[]) {
      const change = { state: states[action] as AccessState }
      const open = run(loaded(row('a', change)), { type: 'open', id: 'a', action }, { type: 'choose', choice: pack })
      for (const [fresh, policyRevision, nonce] of [
        [row('a', { ...change, nonce: 'n2' }), 'p1', 'n2'],
        [row('a', change), 'p2', 'n1-a']
      ] as const) {
        let state = run(
          open,
          { type: 'readStarted', seq: 2 },
          { type: 'readDone', seq: 2, list: { policyRevision, requests: [fresh] } }
        )
        const click = { ...send(action, 3), shown: { ...state.dialog, nonce, policyRevision } } as RequestsEvent
        expect(state.dialog?.stale).toBe(true)
        expect(confirmable(state, NOW, [pack])).toBe(false)
        expect(reduce(state, click)).toBe(state)
        expect(reduce(state, send(action, 3))).toBe(state)
        // The choice stays, and only a new review makes it sendable.
        if (action === 'approve') expect(state.dialog?.choice).toBe(pack)
        state = reduce(state, { type: 'review' })
        expect(confirmable(state, NOW, [pack])).toBe(true)
        expect(reduce(state, send(action, 3, 'a', nonce === 'n2' ? 'n1-a' : 'n2'))).toBe(state)
        expect(reduce(state, click).cards.a?.sending).toBe(3)
      }
    }
  })

  it('sends only the character and the number that were on the screen', () => {
    const open = run(loaded(row('a')), { type: 'open', id: 'a', action: 'approve' }, { type: 'choose', choice: pack })
    for (const choice of [other, { ...pack, revision: 'r2' }]) {
      const state = reduce(open, { type: 'choose', choice })
      expect(reduce(state, send('approve', 3))).toBe(state)
      const shown = { ...state.dialog! }
      expect(reduce(state, { type: 'send', seq: 3, shown, now: NOW }).cards.a?.choice).toBe(choice)
    }
    const shown = { ...open.dialog!, address: '123456789012@s.whatsapp.net' }
    expect(reduce(open, { type: 'send', seq: 3, shown, now: NOW })).toBe(open)
  })

  it('keeps the character of a refused approval while another dialog is only looked at', () => {
    let state = run(
      loaded(row('a')),
      ...out('approve', 2),
      { type: 'answered', id: 'a', seq: 2, result: { refused: 'load_failed' } },
      ...reading(3, row('a'))
    )
    state = run(state, { type: 'open', id: 'a', action: 'block' }, { type: 'close' })
    expect(state.cards.a?.refusal).toBe('load_failed')
    state = reduce(state, { type: 'open', id: 'a', action: 'approve' })
    expect(state.dialog).toMatchObject({ choice: pack, refusal: 'load_failed' })
    expect(state.cards.a).toBeUndefined()
  })

  it('closes the dialog of a request that has expired, and says so', () => {
    const state = run(loaded(row('a')), { type: 'open', id: 'a', action: 'decline' })
    expect(reduce(state, { type: 'expire', now: NOW + day - 1 })).toBe(state)
    const gone = reduce(state, { type: 'expire', now: NOW + day })
    expect(gone.dialog).toBeUndefined()
    expect(last(gone)).toBe('The request expired. Nothing was decided.')
  })

  it('tells chats without a number apart by a reference that gives nothing away', () => {
    const unnamed = { name: null, address: null, verified: false }
    const [one, two] = ['a_0123456789abcdef01234567', 'a_0123456789abcdef0189abcd'].map((id) =>
      referenceText(row(id, { identity: unnamed, state: 'blocked' }))
    )
    expect([one, two]).toEqual(['234567', '89abcd'])
    expect(referenceText(row('a_0123456789abcdef01234567', { kind: 'group', identity: unnamed }))).toBe('234567')
    const lid = { name: 'Sample', address: '1234567890@lid', verified: false }
    expect(referenceText(row('a_0123456789abcdef01234567', { identity: lid }))).toBe('234567')
    expect(referenceText(row('a_0123456789abcdef01234567'))).toBeUndefined()
  })

  it('has one dialog, and sends for no other row', () => {
    const state = run(loaded(row('a'), row('b')), { type: 'open', id: 'a', action: 'decline' })
    expect(reduce(state, { type: 'open', id: 'b', action: 'decline' })).toBe(state)
    expect(reduce(state, send('decline', 2, 'b'))).toBe(state)
    const sent = reduce(state, send('decline', 2))
    // The dialog is gone with its decision, so a second click has none to send.
    expect(reduce(sent, send('decline', 3))).toBe(sent)
    expect(reduce(sent, send('decline', 3, 'b'))).toBe(sent)
  })

  it('keeps the same dialog through a list that changed nothing about it', () => {
    const open = run(loaded(row('a'), row('b')), { type: 'open', id: 'a', action: 'block' })
    const state = run(open, ...reading(2, row('b', { nonce: 'n2' }), row('a', { lastSeen: at(NOW) })))
    expect(state.dialog).toBe(open.dialog)
    expect(state.said).toEqual([])
  })

  it('closes the dialog with the decision it was for, and says so', () => {
    for (const rows of [[], [row('a', { state: 'declined' })]]) {
      const state = run(loaded(row('a')), { type: 'open', id: 'a', action: 'block' }, ...reading(2, ...rows))
      expect(state.dialog).toBeUndefined()
      expect(last(state)).toBe('The request changed. Nothing was decided.')
    }
  })

  it('keeps a review overtaken when the earlier version returns, and says so once', () => {
    const policy = (seq: number, policyRevision: string): RequestsEvent[] => [
      { type: 'readStarted', seq },
      { type: 'readDone', seq, list: { policyRevision, requests: [row('a')] } }
    ]
    const state = run(
      loaded(row('a')),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', choice: pack },
      ...policy(2, 'p2'),
      ...policy(3, 'p1')
    )
    expect(confirmable(state, NOW, [pack])).toBe(false)
    expect(reduce(state, send('approve', 4))).toBe(state)
    expect(state.said.map((each) => each.text)).toEqual(['The request changed. Review it again before you decide.'])
  })

  it('sends nothing for a click on a button of an earlier review', () => {
    const state = run(
      loaded(row('a')),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', choice: pack },
      ...reading(2, row('a', { nonce: 'n2' })),
      { type: 'review' }
    )
    expect(reduce(state, send('approve', 3))).toBe(state)
    const policy = {
      ...send('approve', 3),
      shown: { id: 'a', action: 'approve', address: PHONE, nonce: 'n2', policyRevision: 'p0', choice: pack }
    } as RequestsEvent
    expect(reduce(state, policy)).toBe(state)
    expect(reduce(state, send('approve', 3, 'a', 'n2')).cards.a?.sending).toBe(3)
  })

  it('keeps two equal results that arrive together as two announcements', () => {
    const state = run(
      loaded(row('a'), row('b')),
      ...out('decline', 2),
      ...out('decline', 3, 'b'),
      { type: 'answered', id: 'a', seq: 2, result: 'ok' },
      { type: 'answered', id: 'b', seq: 3, result: 'ok' }
    )
    expect(state.said).toHaveLength(2)
    expect(new Set(state.said.map((each) => each.n)).size).toBe(2)
    expect(new Set(state.said.map((each) => each.text)).size).toBe(1)
  })

  it('keeps every result that arrives before the page draws', () => {
    const ids = Array.from({ length: 12 }, (_, n) => 'r' + n)
    const state = run(
      loaded(...ids.map((id) => row(id))),
      ...ids.flatMap((id, n) => out('decline', n + 2, id)),
      ...ids.map((id, n): RequestsEvent => ({ type: 'answered', id, seq: n + 2, result: 'ok' }))
    )
    expect(state.said).toHaveLength(12)
  })

  it('keeps the news of a refused decision through a further refusal, and reads again', () => {
    const state = run(
      loaded(row('a')),
      ...out('decline', 2),
      { type: 'refused' },
      // Another sign-in has started its read when the old decision is refused.
      { type: 'readStarted', seq: 3 },
      { type: 'answered', id: 'a', seq: 2, result: { refused: 'owner_token_required' } },
      { type: 'refused' }
    )
    expect(last(state)).toContain('the decision was not sent')
    const next = reduce(state, { type: 'readStarted', seq: 4 })
    const read = reduce(next, { type: 'readDone', seq: 4, list: { policyRevision: 'p1', requests: [row('a')] } })
    expect(read.denied).toBe(false)
    expect([...allowed(read, read.list!.requests[0]!, NOW)]).toContain('decline')
  })

  it('knows that an answer overtakes the read of another sign-in', () => {
    const signedOut = run(loaded(row('a')), ...out('decline', 2), { type: 'refused' })
    // Nothing is read until the sign-in.
    expect(readIsOut(signedOut)).toBe(false)
    const other = reduce(signedOut, { type: 'readStarted', seq: 3 })
    expect(readIsOut(other)).toBe(true)
    expect(readIsOut(reduce(other, { type: 'answered', id: 'a', seq: 2, result: 'unknown' }))).toBe(false)
  })

  it('names a mention for a group whose row is gone before the answer', () => {
    const state = run(
      loaded(row('a', { kind: 'group' })),
      ...out('approve', 2),
      { type: 'readStarted', seq: 3 },
      { type: 'readDone', seq: 3, list: { policyRevision: 'p1', requests: [] } },
      { type: 'answered', id: 'a', seq: 2, result: 'ok' }
    )
    expect(last(state)).toContain('mention AIRA')
  })

  it('tells a refused address from a refused credential', () => {
    const address = run(loaded(row('a')), { type: 'refused', address: true })
    expect(address).toMatchObject({ denied: true, address: true })
    expect(reduce(address, { type: 'refused' })).toMatchObject({ denied: true, address: false })
  })

  it('lets a late refusal of a withdrawn decision take nothing from a newer sign-in', () => {
    for (const address of [false, true]) {
      const refusal: RequestsEvent = {
        type: 'answered',
        id: 'a',
        seq: 2,
        result: { refused: address ? 'host_not_allowed' : 'owner_token_required' },
        address
      }
      const out2 = run(loaded(row('a')), ...out('decline', 2), { type: 'refused' }, { type: 'readStarted', seq: 3 })
      const done: RequestsEvent = { type: 'readDone', seq: 3, list: list(row('a')) }
      for (const state of [run(out2, refusal, done), run(out2, done, refusal)]) {
        expect(state).toMatchObject({ denied: false, floor: 3 })
        expect(actions(state)).toContain('decline')
        expect(state.said).toHaveLength(1)
      }
    }
  })

  it('withdraws the page for a decision whose address was refused, and says that it was not sent', () => {
    const state = run(loaded(row('a')), ...out('decline', 2), {
      type: 'answered',
      id: 'a',
      seq: 2,
      result: { refused: 'host_not_allowed' },
      address: true
    })
    expect(state).toMatchObject({ denied: true, address: true, cards: {} })
    expect(state.list).toBeUndefined()
    expect(state.said).toHaveLength(1)
  })

  it('counts a newer read although an older one was refused', () => {
    for (const address of [false, true]) {
      const state = run(
        loaded(row('a')),
        { type: 'readStarted', seq: 2 },
        { type: 'readStarted', seq: 3 },
        { type: 'readFailed', seq: 2, denied: true, address }
      )
      expect(state).toMatchObject({ denied: true, address })
      expect(run(state, { type: 'readDone', seq: 3, list: list(row('a')) })).toMatchObject({ denied: false })
    }
  })

  it('says that a decision was not sent when its sign-in was refused', () => {
    const state = run(
      loaded(row('a')),
      ...out('decline', 2),
      { type: 'refused' },
      { type: 'answered', id: 'a', seq: 2, result: { refused: 'owner_token_required' } }
    )
    expect(last(state)).toContain('the decision was not sent')
    expect(state.cards.a).toBeUndefined()
  })

  it('keeps a refusal in the row and the choice for the next review', () => {
    let state = run(loaded(row('a')), { type: 'readStarted', seq: 2 }, ...out('approve', 3), {
      type: 'answered',
      id: 'a',
      seq: 3,
      result: { refused: 'stale_decision' }
    })
    expect(state.dialog).toBeUndefined()
    expect(state.cards.a).toMatchObject({ refusal: 'stale_decision', choice: pack })
    expect(last(state)).toContain('decide again')
    // The read that started before the answer shows nothing and settles nothing.
    state = run(state, { type: 'readDone', seq: 2, list: list(row('a', { nonce: 'old' })) })
    expect(state.list!.requests[0]!.nonce).toBe('n1-a')
    expect(actions(state)).toEqual([])
    expect(reduce(state, { type: 'open', id: 'a', action: 'approve' })).toBe(state)
    state = run(state, ...reading(4, row('a', { nonce: 'n2' })))
    expect(state.cards.a?.refusal).toBe('stale_decision')
    expect(reduce(state, { type: 'open', id: 'a', action: 'block' }).dialog?.choice).toBeUndefined()
    state = reduce(state, { type: 'open', id: 'a', action: 'approve' })
    expect(state.dialog).toMatchObject({ nonce: 'n2', choice: pack, refusal: 'stale_decision' })
    expect(confirmable(state, NOW, [pack])).toBe(true)
    state = reduce(state, send('approve', 5, 'a', 'n2'))
    expect(state.cards.a?.refusal).toBeUndefined()
  })

  it('asks for the character again after a character refusal', () => {
    let state = run(
      loaded(row('a')),
      ...out('approve', 2),
      { type: 'answered', id: 'a', seq: 2, result: { refused: 'pack_lines_missing' } },
      ...reading(3, row('a')),
      { type: 'open', id: 'a', action: 'approve' }
    )
    expect(confirmable(state, NOW, [pack])).toBe(false)
    expect(reduce(state, send('approve', 4))).toBe(state)
    state = reduce(state, { type: 'choose', choice: pack })
    expect(state.dialog?.refusal).toBeUndefined()
    expect(confirmable(state, NOW, [pack])).toBe(true)
  })

  it('allows nothing after a lost answer until a later read succeeds', () => {
    let state = run(
      loaded(row('a')),
      { type: 'readStarted', seq: 2 },
      ...out('decline', 3),
      { type: 'answered', id: 'a', seq: 3, result: 'unknown' },
      { type: 'readDone', seq: 2, list: list(row('a')) },
      { type: 'readStarted', seq: 4 },
      { type: 'readFailed', seq: 4, denied: false }
    )
    expect(state.cards.a?.waiting).toBe('unknown')
    expect(last(state)).toBe('The result is not confirmed.')
    expect(actions(state)).toEqual([])
    state = run(state, ...reading(5, row('a')))
    expect(state.cards.a).toBeUndefined()
    expect(actions(state)).toEqual(['approve', 'block', 'decline'])
  })

  it('keeps the rows of the last good read after a failed one, with every action off', () => {
    const state = run(loaded(row('a')), { type: 'readStarted', seq: 2 }, { type: 'readFailed', seq: 2, denied: false })
    expect(state.list?.requests).toHaveLength(1)
    expect(state.failed).toBe(true)
    expect(actions(state)).toEqual([])
  })

  it('withdraws every number and name on a refused credential, and restores none from a pending answer', () => {
    let state = run(
      loaded(row('a'), row('b')),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', choice: pack },
      { type: 'readStarted', seq: 2 },
      send('approve', 3),
      { type: 'refused' }
    )
    expect(JSON.stringify(state)).not.toContain('1234567890')
    expect(JSON.stringify(state)).not.toContain('Sample')
    state = run(state, { type: 'readDone', seq: 2, list: list(row('a')) })
    expect(state.list).toBeUndefined()
    state = run(state, ...reading(4, row('a')))
    // The decision is still out.
    expect(actions(state)).toEqual([])
    state = run(state, { type: 'answered', id: 'a', seq: 3, result: 'ok' })
    expect(last(state)).toBe('')
    expect(actions(state)).toEqual([])
    state = run(state, ...reading(5, row('a')))
    expect(actions(state)).toEqual(['approve', 'block', 'decline'])
  })

  it('asks for a new message only for a chat approved here and still active', () => {
    let state = run(loaded(row('a')), ...out('approve', 2), { type: 'answered', id: 'a', seq: 2, result: 'ok' })
    expect(last(state)).toBe('Approved. Ask the contact to send a new message.')
    state = run(state, ...reading(3, row('a', { state: 'active' })))
    expect(state.cards.a).toEqual({ action: 'approve', approved: true })
    expect(actions(state)).toEqual(['revoke'])
    state = run(state, ...reading(4, row('a', { state: 'revoked' })))
    expect(state.cards.a).toBeUndefined()
  })

  it('asks for a new message when an approval with a lost answer turns out to have landed', () => {
    let state = run(
      loaded(row('a')),
      ...out('approve', 2),
      { type: 'answered', id: 'a', seq: 2, result: 'unknown' },
      ...reading(3, row('a', { state: 'activating' })),
      ...reading(4, row('a', { state: 'active' }))
    )
    expect(state.cards.a).toEqual({ action: 'approve', approved: true })
    state = run(state, ...reading(5, row('a', { state: 'requested' })))
    expect(state.cards.a).toBeUndefined()
  })
})

describe('a refused approval', () => {
  it('says how to recover while the connection has not seen the time of WhatsApp', () => {
    expect(refusalText('clock_unverified')).toBe(
      'The connection has not seen WhatsApp’s time yet, or the clocks differ. Nothing was approved. ' +
        'Ask the contact to send another message, then approve again.'
    )
  })
})

describe('small points of the Requests page', () => {
  const answered = (action: AccessAction, result: 'ok' | { refused: string }, before: AccessRow) =>
    run(loaded(before), ...out(action, 2), { type: 'answered', id: 'a', seq: 2, result })

  it('shows the result of a confirmed decision until the list is read again', () => {
    const active = row('a', { state: 'active' })
    const state = run(answered('revoke', 'ok', active), { type: 'readStarted', seq: 3 })
    const failed = reduce(state, { type: 'readFailed', seq: 3, denied: false })
    expect(stateText(active, NOW, failed.cards.a)).toBe('Revoked')
    expect(actions(failed)).toEqual([])
  })

  it('asks for a mention after a group approval that no read has shown yet', () => {
    const state = answered('approve', 'ok', row('a', { kind: 'group' }))
    expect(unreadText(state.cards.a!)).toMatch(/^Approved\. Ask a member to mention AIRA in a new message\./)
  })

  it('does not ask to decide again on a row that offers no such decision, and keeps the choice', () => {
    const declined = row('a', { state: 'declined' })
    let state = answered('approve', { refused: 'stale_decision' }, row('a'))
    state = run(state, ...reading(3, declined))
    expect(state.cards.a?.choice).toEqual(pack)
    expect(refusalText('stale_decision', false)).not.toContain('decide again')
    expect(refusalText('clock_unverified', false)).not.toContain('approve again')
    expect(last(state)).toBe(refusalText('stale_decision', false))
  })

  it('keeps the choice of a refused approval when the list closes its review', () => {
    let state = answered('approve', { refused: 'stale_decision' }, row('a'))
    state = run(state, ...reading(3, row('a', { nonce: 'n2' })), { type: 'open', id: 'a', action: 'approve' })
    state = run(state, ...reading(4, row('a', { state: 'declined' })))
    expect(state.dialog).toBeUndefined()
    expect(state.cards.a).toMatchObject({ choice: pack, refusal: 'stale_decision' })
    state = run(state, ...reading(5, row('a', { nonce: 'n3' })), { type: 'open', id: 'a', action: 'approve' })
    expect(state.dialog?.choice).toEqual(pack)
  })

  it('says how far a time is in whole units, and never promises more time than is left', () => {
    const at = (ms: number) => relativeText(new Date(NOW + ms).toISOString(), NOW)
    expect([-1, -59_999, -60_000, -7_199_999, -26 * 3_600_000].map(at)).toEqual([
      'just now',
      'just now',
      '1 minute ago',
      '1 hour ago',
      '1 day ago'
    ])
    expect([30_000, 119_999, 86_399_999, 7 * 86_400_000 - 1].map(at)).toEqual([
      'in under a minute',
      'in 1 minute',
      'in 23 hours',
      'in 6 days'
    ])
    // The browser's clock can run behind the core's.
    expect(relativeText(new Date(NOW + 150_000).toISOString(), NOW, true)).toBe('just now')
  })

  it('lengthens a reference and a group id until two rows differ', () => {
    const unnamed = { name: null, address: null, verified: false }
    const chats = ['a_01230abcdef', 'a_01231abcdef'].map((id) => row(id, { identity: unnamed, state: 'blocked' }))
    expect(chats.map((each) => referenceText(each, chats))).toEqual(['0abcdef', '1abcdef'])
    const groups = ['111110', '111112'].map((head, index) =>
      row(`g${index}`, { kind: 'group', identity: { name: null, address: `${head}123456@g.us`, verified: false } })
    )
    expect(groups.map((each) => headingText(each, groups))).toEqual(['Group …0123456', 'Group …2123456'])
    expect(headingText(groups[0]!, [groups[0]!])).toBe('Group …123456')
  })

  it('gives up on a decision that is never answered after 45 seconds, and sends it once', async () => {
    vi.useFakeTimers()
    try {
      let sent = 0
      useCoreTransport((_path, init) => {
        sent++
        return new Promise((_done, fail) => init.signal?.addEventListener('abort', () => fail(init.signal!.reason)))
      })
      let settled: string | undefined
      void core.decideAccess('a', 'decline', { nonce: 'n', policyRevision: 'p' }).then(
        () => (settled = 'ok'),
        () => (settled = 'failed')
      )
      await vi.advanceTimersByTimeAsync(44_999)
      expect(settled).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe('failed')
      expect(sent).toBe(1)
    } finally {
      vi.useRealTimers()
      useCoreTransport((path, init) => fetch(path, init))
    }
  })
})

describe('Requests page under any order of events', () => {
  function random(seed: number) {
    return () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return Math.floor((seed / 2_147_483_648) * 1_000_000)
    }
  }
  const states: AccessState[] = ['requested', 'activating', 'active', 'declined', 'blocked', 'revoked', 'expired']
  const codes = ['stale_decision', 'stale_policy', 'invalid_state', 'missing_character', 'load_failed']

  it('holds its promises over 3 000 generated histories', () => {
    let sent = 0
    for (let seed = 1; seed <= 3000; seed++) {
      const next = random(seed)
      const pick = <T>(values: T[]) => values[next() % values.length]!
      let state = initial
      let seq = 0
      let version = 0
      const server = new Map(['a', 'b'].map((id) => [id, row(id)]))
      const snapshot = () => list(...[...server.values()].map((each) => ({ ...each })))
      const reads: { seq: number; list: AccessList }[] = []
      const out = new Map<number, string>()
      /** The newest read that had started when each row's decision was answered. */
      const unread = new Map<string, number>()
      const refusals = new Map<string, string>()
      /** The dialog as the owner opened or last reviewed it. */
      let opened: Shown | undefined
      let started = 0
      let applied = 0
      const trace: string[] = []
      const step = (event: RequestsEvent) => {
        trace.push(event.type)
        const before = state
        state = reduce(state, event)
        return before
      }
      const moved = (id: string, change: Partial<AccessRow>) =>
        server.set(id, { ...server.get(id)!, ...change, nonce: `n${++version}-${id}` })

      for (let move = 0; move < 120; move++) {
        const id = pick(['a', 'b'])
        switch (next() % 9) {
          case 0:
            step({ type: 'readStarted', seq: ++seq })
            started = seq
            reads.push({ seq, list: snapshot() })
            break
          case 1: {
            if (!reads.length) break
            const [read] = reads.splice(next() % reads.length, 1)
            const event: RequestsEvent =
              next() % 4
                ? { type: 'readDone', seq: read!.seq, list: read!.list }
                : { type: 'readFailed', seq: read!.seq, denied: next() % 4 === 0 }
            const before = step(event)
            if (state === before) break
            // Never an older read over a newer one.
            expect(read!.seq).toBeGreaterThan(applied)
            applied = read!.seq
            if (event.type === 'readFailed' && event.denied) refusals.clear()
            if (event.type === 'readDone')
              for (const [row, after] of unread) {
                expect(read!.seq).toBeGreaterThan(after)
                unread.delete(row)
                refusals.delete(row)
              }
            break
          }
          case 2: {
            const action = pick<AccessAction>(['approve', 'decline', 'block', 'unblock', 'revoke'])
            const before = step({ type: 'open', id, action })
            if (state === before) break
            const row = state.list!.requests.find((each) => each.requestId === id)!
            const choice = action === 'approve' ? pick([pack, other]) : undefined
            opened = {
              id,
              action,
              address: row.identity.address,
              nonce: row.nonce,
              policyRevision: 'p1',
              ...(choice && { choice })
            }
            refusals.delete(id)
            if (choice) step({ type: 'choose', choice })
            break
          }
          case 3: {
            // The button of the dialog on the screen, or one of an earlier dialog or version.
            const { dialog } = state
            const shown = next() % 4 && dialog ? dialog : opened && { ...opened, id: pick(['a', 'b']) }
            if (!shown) break
            const click: RequestsEvent = { type: 'send', seq: ++seq, shown, now: NOW }
            const before = step(click)
            if (state === before) break
            // Only what the owner opened, on the version that the list still shows, and once.
            const shownRow = before.list!.requests.find((each) => each.requestId === shown.id)!
            expect(shown).toMatchObject(opened!)
            expect(shownRow.nonce).toBe(opened!.nonce)
            expect(shown.choice).toBe(before.dialog!.choice)
            opened = undefined
            sent++
            // Never while a decision for this row is unanswered or unread.
            expect([...out.values()]).not.toContain(shown.id)
            expect(unread.has(shown.id)).toBe(false)
            expect(state.cards[shown.id]?.sending).toBe(seq)
            out.set(seq, shown.id)
            // The same click again sends nothing.
            const once = state
            step({ ...click, seq: ++seq } as RequestsEvent)
            expect(state).toBe(once)
            break
          }
          case 4: {
            if (!out.size) break
            const [token, row] = pick([...out])
            out.delete(token)
            const kind = next() % 3
            const result = kind === 0 ? 'ok' : kind === 1 ? 'unknown' : { refused: pick(codes) }
            if (kind !== 2 && next() % 2) moved(row, { state: pick(states) })
            // Nothing was decided and the page was withdrawn since: no read has to come after it.
            const settled = kind === 2 && state.cards[row]?.void
            step({ type: 'answered', id: row, seq: token, result })
            if (settled) break
            unread.set(row, started)
            if (typeof result === 'object' && state.cards[row]?.refusal) refusals.set(row, result.refused)
            break
          }
          case 5:
            // Another tab decides, or the request expires.
            moved(id, next() % 4 ? { state: pick(states) } : { expiresAt: at(NOW - 1) })
            break
          case 6:
            step(next() % 2 ? { type: 'close' } : { type: 'review' })
            if (!state.dialog) opened = undefined
            else opened = { ...opened!, nonce: state.dialog.nonce }
            break
          case 7:
            if (next() % 10) break
            step({ type: 'refused' })
            expect(JSON.stringify(state)).not.toContain('1234567890')
            applied = started
            refusals.clear()
            break
          default: {
            // Another character, while a click on the button of the last one may be on its way.
            const choice = pick([pack, other])
            if (next() % 3 || state.dialog?.action !== 'approve') break
            const late = state.dialog
            step({ type: 'choose', choice })
            opened = { ...opened!, choice }
            if (choice === late.choice) break
            const chosen = state
            step({ type: 'send', seq: ++seq, shown: late, now: NOW })
            expect(state).toBe(chosen)
            break
          }
        }
        // Never an action on a row whose result is unknown or unread.
        for (const row of [...out.values(), ...unread.keys()])
          expect(actions(state, row), `${seed} ${trace.join(' ')}`).toEqual([])
        // A refusal stays until a fresh row, unless the row itself has left the list.
        for (const [row, code] of refusals)
          if (state.list?.requests.some((each) => each.requestId === row))
            expect(state.cards[row]?.refusal, `${seed} ${trace.join(' ')}`).toBe(code)
      }
    }
    expect(sent).toBeGreaterThan(1000)
  })
})

describe('Requests page text', () => {
  it('shows a verified number first and never takes a name or a LID for one', () => {
    expect(numberText(row('a'))).toBe('+1234567890')
    expect(numberText(row('a', { identity: { name: null, address: '1234567890@lid', verified: false } }))).toBe(
      'Number Not Verified'
    )
    expect(
      numberText(row('a', { identity: { name: null, address: '1234567890@s.whatsapp.net', verified: false } }))
    ).toBe('+1234567890 (Not Verified)')
    expect(numberText(row('a', { identity: { name: 'x', address: null, verified: false } }))).toBe(
      'Number No Longer Stored'
    )
  })

  it('flattens a name to one line without direction controls', () => {
    expect(displayName('  Sample\r\n\u2028Name\u202e\u2069\u200f\u061c\u0007 ')).toBe('Sample Name')
    expect(displayName('\u202e\n')).toBe('')
    expect(displayName(null)).toBe('')
  })

  it('caps the count and knows the managed runtime', () => {
    expect([0, 99, 100].map(countText)).toEqual(['0', '99', '99+'])
    expect(managedRuntime({})).toBe(true)
    expect(managedRuntime({ hermes: { state: 'disconnected' } })).toBe(true)
    for (const state of ['connected', 'invalid', 'unsupported'] as const)
      expect(managedRuntime({ hermes: { state } })).toBe(false)
  })
})

describe('Requests page answers', () => {
  const good = list(row('a'), row('b', { state: 'blocked', identity: { name: null, address: null, verified: false } }))

  it('takes a whole list and nothing less', () => {
    expect(accessList(good)).toEqual(good)
    expect(accessList(list())).toEqual(list())
    const bad: unknown[] = [
      {},
      null,
      [],
      { requests: [] },
      { policyRevision: 'p1' },
      { policyRevision: 'p1', requests: [null] },
      list(row('a'), row('a')),
      list(row('a/../b')),
      list(row('a', { nonce: '' })),
      list(row('a', { state: 'pending' as AccessState })),
      list(row('a', { kind: 'channel' as 'dm' })),
      list(row('a', { firstSeen: 'soon' })),
      list(row('a', { expiresAt: 5 as unknown as string })),
      list(row('a', { identity: { name: 7 as unknown as string, address: null, verified: false } })),
      list(row('a', { identity: { name: null, address: '1234567890', verified: false } })),
      list(row('a', { identity: { name: null, address: '1234567890@lid', verified: true } }))
    ]
    for (const value of bad) expect(accessList(value), JSON.stringify(value)).toBeUndefined()
  })

  it('takes only the answer of the decision that was sent', () => {
    expect(accessAnswer('approve', { state: 'active', chatId: 'c_1' })).toBeDefined()
    expect(accessAnswer('approve', { state: 'active' })).toBeUndefined()
    expect(accessAnswer('decline', { state: 'declined' })).toBeDefined()
    expect(accessAnswer('block', { state: 'blocked' })).toBeDefined()
    expect(accessAnswer('unblock', { state: 'unblocked' })).toBeDefined()
    expect(accessAnswer('revoke', { state: 'revoked' })).toBeDefined()
    expect(accessAnswer('revoke', { state: 'active' })).toBeUndefined()
    expect(accessAnswer('decline', {})).toBeUndefined()
  })

  it('sends each decision once: a sign-in does not repeat it', async () => {
    const sent: { path: string; once?: boolean }[] = []
    useCoreTransport(async (path, { once }) => {
      sent.push({ path, once })
      return Response.json({ error: 'owner_token_required' }, { status: 401 })
    })
    for (const action of ['approve', 'decline', 'block', 'unblock', 'revoke'] as const)
      await expect(core.decideAccess('a', action, { nonce: 'n' })).rejects.toMatchObject({ status: 401 })
    expect(sent.map((request) => request.once)).toEqual([true, true, true, true, true])
    expect(refusalText('owner_token_required')).toContain('was not sent')
  })
})

describe('group rows', () => {
  const group = (change: Partial<AccessRow> = {}) =>
    row('a', {
      kind: 'group',
      identity: { name: 'Sample Group', address: '123456789012@g.us', verified: true },
      ...change
    })

  it('names a group by the end of its id and never as a number', () => {
    expect(headingText(group())).toBe('Group …789012')
    expect(headingText(group({ identity: { name: null, address: '1234567890-1234567@g.us', verified: true } }))).toBe(
      'Group …234567'
    )
    expect(headingText(group({ identity: { name: null, address: null, verified: false } }))).toBe(
      'Group No Longer Stored'
    )
    expect(headingText(row('a'))).toBe('+1234567890')
  })

  it('asks for a mention after the approval of a group, and a new message after that of a chat', () => {
    const said = (each: AccessRow) => {
      const open = run(loaded(each), { type: 'open', id: 'a', action: 'approve' }, { type: 'choose', choice: pack })
      const sent = reduce(open, { type: 'send', seq: 2, shown: open.dialog!, now: NOW })
      return last(reduce(sent, { type: 'answered', id: 'a', seq: 2, result: 'ok' }))
    }
    expect(said(group())).toBe('Approved. Ask a member to mention AIRA in a new message.')
    expect(said(row('a'))).toBe('Approved. Ask the contact to send a new message.')
  })

  it('takes a group only with a group address', () => {
    expect(accessList(list(group()))).toBeDefined()
    expect(accessList(list(group({ unavailable: true })))).toBeDefined()
    const bad = { name: null, address: '1234567890@s.whatsapp.net', verified: true }
    expect(accessList(list(group({ identity: bad })))).toBeUndefined()
    expect(accessList(list(group({ unavailable: 'yes' as unknown as boolean })))).toBeUndefined()
  })

  it('calls a group Unavailable while groups are unsupported, whatever its state', () => {
    for (const state of ['active', 'requested', 'blocked'] as const)
      expect(stateText(group({ state, unavailable: true }), NOW)).toBe('Unavailable')
    expect(stateText(group({ state: 'active' }), NOW)).toBe('Active')
  })

  it('lists an approval that a membership check ended under Approved Chats, with nothing to decide', () => {
    const ended = group({ state: 'revoked', reason: 'membership_unverified' })
    expect(accessList(list(ended))).toBeDefined()
    expect(accessList(list(group({ reason: 'other' as 'membership_unverified' })))).toBeUndefined()
    expect(sections([ended])[1]!.rows).toEqual([ended])
    expect(stateText(ended, NOW)).toBe('Revoked')
    expect(actions(loaded(ended))).toEqual([])
  })

  it('closes an open review when the row becomes unavailable, and keeps what ends access', () => {
    for (const [action, state, stays] of [
      ['approve', 'requested', false],
      ['block', 'requested', true],
      ['revoke', 'active', true]
    ] as const) {
      const opened = run(loaded(group({ state })), { type: 'open', id: 'a', action })
      const after = run(opened, ...reading(2, group({ state, unavailable: true })))
      expect(after.dialog).toBe(stays ? opened.dialog : undefined)
    }
  })

  it('words a failed membership check', () => {
    expect(refusalText('membership_unverified')).toMatch(/could not confirm that the account is in this group/)
  })
})
