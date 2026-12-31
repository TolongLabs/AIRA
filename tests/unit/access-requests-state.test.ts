import { describe, expect, it } from 'vitest'
import {
  allowed,
  confirmable,
  countText,
  displayName,
  headingText,
  initial,
  managedRuntime,
  numberText,
  overtaken,
  type RequestsEvent,
  type RequestsState,
  readIsOut,
  reduce,
  refusalText,
  sections,
  stateText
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

const run = (state: RequestsState, ...events: RequestsEvent[]) => events.reduce(reduce, state)
const loaded = (...rows: AccessRow[]) =>
  run(initial, { type: 'readStarted', seq: 1 }, { type: 'readDone', seq: 1, list: list(...rows) })
const send = (action: AccessAction, seq: number, id = 'a', nonce = 'n1-' + id): RequestsEvent => ({
  type: 'send',
  id,
  action,
  seq,
  shown: { nonce, policyRevision: 'p1' },
  now: NOW
})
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
    state = reduce(state, { type: 'choose', id: 'a', choice: pack })
    expect(confirmable(state, state.list!.requests[0]!, NOW, [pack])).toBe(true)
    expect(confirmable(state, state.list!.requests[0]!, NOW, [{ ...pack, revision: 'r2' }])).toBe(false)
    expect(confirmable(state, state.list!.requests[0]!, NOW, undefined)).toBe(false)
    state = reduce(state, send('approve', 2))
    expect(state.cards.a?.sending).toBe(2)
    expect(reduce(state, send('approve', 3))).toBe(state)
    expect(actions(state)).toEqual([])
  })

  it('does not confirm a review whose number changed under it', () => {
    let state = run(
      loaded(row('a')),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', id: 'a', choice: pack }
    )
    const changed = row('a', { identity: { name: 'Sample', address: '123456789012@s.whatsapp.net', verified: true } })
    state = run(state, ...reading(2, changed))
    expect(confirmable(state, changed, NOW, [pack])).toBe(false)
    expect(reduce(state, send('approve', 3))).toBe(state)
  })

  it('sends no approval for a version of the request that the review was not opened for', () => {
    const open = run(
      loaded(row('a')),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', id: 'a', choice: pack }
    )
    for (const [fresh, policyRevision, nonce] of [
      [row('a', { nonce: 'n2' }), 'p1', 'n2'],
      [row('a'), 'p2', 'n1-a']
    ] as const) {
      let state = run(
        open,
        { type: 'readStarted', seq: 2 },
        { type: 'readDone', seq: 2, list: { policyRevision, requests: [fresh] } }
      )
      const click = { ...send('approve', 3), shown: { nonce, policyRevision } } as RequestsEvent
      expect(overtaken(state, fresh)).toBe(true)
      expect(confirmable(state, fresh, NOW, [pack])).toBe(false)
      expect(reduce(state, click)).toBe(state)
      // The choice stays, and only a new review makes it sendable.
      expect(state.cards.a).toMatchObject({ open: true, choice: pack })
      state = reduce(state, { type: 'review', id: 'a' })
      expect(overtaken(state, fresh)).toBe(false)
      expect(confirmable(state, fresh, NOW, [pack])).toBe(true)
      expect(reduce(state, click).cards.a?.sending).toBe(3)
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
      { type: 'choose', id: 'a', choice: pack },
      ...policy(2, 'p2'),
      ...policy(3, 'p1')
    )
    expect(confirmable(state, state.list!.requests[0]!, NOW, [pack])).toBe(false)
    expect(reduce(state, send('approve', 4))).toBe(state)
    expect(state.said.map((each) => each.text)).toEqual(['The request changed. Review it again before you approve it.'])
  })

  it('sends nothing for a click on a button of an earlier review', () => {
    const state = run(
      loaded(row('a')),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', id: 'a', choice: pack },
      ...reading(2, row('a', { nonce: 'n2' })),
      { type: 'review', id: 'a' }
    )
    expect(reduce(state, send('approve', 3))).toBe(state)
    const policy = { ...send('approve', 3), shown: { nonce: 'n2', policyRevision: 'p0' } } as RequestsEvent
    expect(reduce(state, policy)).toBe(state)
    expect(reduce(state, send('approve', 3, 'a', 'n2')).cards.a?.sending).toBe(3)
  })

  it('keeps two equal results that arrive together as two announcements', () => {
    const state = run(
      loaded(row('a'), row('b')),
      send('decline', 2),
      send('decline', 3, 'b'),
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
      ...ids.map((id, n) => send('decline', n + 2, id)),
      ...ids.map((id, n): RequestsEvent => ({ type: 'answered', id, seq: n + 2, result: 'ok' }))
    )
    expect(state.said).toHaveLength(12)
  })

  it('keeps the news of a refused decision through a further refusal, and reads again', () => {
    const state = run(
      loaded(row('a')),
      send('decline', 2),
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
    const signedOut = run(loaded(row('a')), send('decline', 2), { type: 'refused' })
    // Nothing is read until the sign-in.
    expect(readIsOut(signedOut)).toBe(false)
    const other = reduce(signedOut, { type: 'readStarted', seq: 3 })
    expect(readIsOut(other)).toBe(true)
    expect(readIsOut(reduce(other, { type: 'answered', id: 'a', seq: 2, result: 'unknown' }))).toBe(false)
  })

  it('names a mention for a group whose row is gone before the answer', () => {
    const state = run(
      loaded(row('a', { kind: 'group' })),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', id: 'a', choice: pack },
      send('approve', 2),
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

  it('never holds back what ends access when the request changed', () => {
    for (const [action, change] of [
      ['block', {}],
      ['revoke', { state: 'active' as const }]
    ] as const) {
      const state = run(
        loaded(row('a', change)),
        { type: 'open', id: 'a', action },
        ...reading(2, row('a', { ...change, nonce: 'n2' }))
      )
      expect(confirmable(state, state.list!.requests[0]!, NOW)).toBe(true)
      expect(reduce(state, send(action, 3, 'a', 'n2')).cards.a?.sending).toBe(3)
    }
  })

  it('closes the review of a group that became unavailable while its approval is out', () => {
    const group = { kind: 'group' as const, identity: { name: null, address: '123456789012@g.us', verified: true } }
    const state = run(
      loaded(row('a', group)),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', id: 'a', choice: pack },
      send('approve', 2),
      ...reading(3, row('a', { ...group, unavailable: true }))
    )
    expect(state.cards.a).toMatchObject({ sending: 2, open: false })
  })

  it('says that a decision was not sent when its sign-in was refused', () => {
    const state = run(
      loaded(row('a')),
      send('decline', 2),
      { type: 'refused' },
      { type: 'answered', id: 'a', seq: 2, result: { refused: 'owner_token_required' } }
    )
    expect(last(state)).toContain('the decision was not sent')
    expect(state.cards.a).toEqual({ action: 'decline', waiting: 'unknown' })
  })

  it('keeps a refusal and the choice until a fresh row, then asks for a new decision', () => {
    let state = run(
      loaded(row('a')),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', id: 'a', choice: pack },
      { type: 'readStarted', seq: 2 },
      send('approve', 3),
      { type: 'answered', id: 'a', seq: 3, result: { refused: 'stale_decision' } }
    )
    expect(state.cards.a).toMatchObject({ refusal: 'stale_decision', open: true, choice: pack })
    expect(last(state)).toContain('decide again')
    // The read that started before the answer shows nothing and settles nothing.
    state = run(state, { type: 'readDone', seq: 2, list: list(row('a', { nonce: 'old' })) })
    expect(state.list!.requests[0]!.nonce).toBe('n1-a')
    expect(actions(state)).toEqual([])
    state = run(state, ...reading(4, row('a', { nonce: 'n2' })))
    expect(state.cards.a?.refusal).toBe('stale_decision')
    expect(confirmable(state, state.list!.requests[0]!, NOW, [pack])).toBe(true)
    state = reduce(state, send('approve', 5, 'a', 'n2'))
    expect(state.cards.a?.refusal).toBeUndefined()
  })

  it('asks for the character again after a character refusal', () => {
    let state = run(
      loaded(row('a')),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', id: 'a', choice: pack },
      send('approve', 2),
      { type: 'answered', id: 'a', seq: 2, result: { refused: 'pack_lines_missing' } },
      ...reading(3, row('a'))
    )
    expect(confirmable(state, state.list!.requests[0]!, NOW, [pack])).toBe(false)
    state = reduce(state, { type: 'choose', id: 'a', choice: pack })
    expect(state.cards.a?.refusal).toBeUndefined()
    expect(confirmable(state, state.list!.requests[0]!, NOW, [pack])).toBe(true)
  })

  it('allows nothing after a lost answer until a later read succeeds', () => {
    let state = run(
      loaded(row('a')),
      { type: 'readStarted', seq: 2 },
      send('decline', 3),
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
      { type: 'choose', id: 'a', choice: pack },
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
    let state = run(
      loaded(row('a')),
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', id: 'a', choice: pack },
      send('approve', 2),
      { type: 'answered', id: 'a', seq: 2, result: 'ok' }
    )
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
      { type: 'open', id: 'a', action: 'approve' },
      { type: 'choose', id: 'a', choice: pack },
      send('approve', 2),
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

      for (let move = 0; move < 60; move++) {
        const id = pick(['a', 'b'])
        const found = state.list?.requests.find((each) => each.requestId === id)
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
                : { type: 'readFailed', seq: read!.seq, denied: false }
            const before = step(event)
            if (state === before) break
            // Never an older read over a newer one.
            expect(read!.seq).toBeGreaterThan(applied)
            applied = read!.seq
            if (event.type === 'readDone')
              for (const [row, after] of unread) {
                expect(read!.seq).toBeGreaterThan(after)
                unread.delete(row)
                refusals.delete(row)
              }
            break
          }
          case 2: {
            const action = pick<'approve' | 'block' | 'revoke'>(['approve', 'block', 'revoke'])
            step({ type: 'open', id, action })
            if (state.cards[id]?.open) step({ type: 'choose', id, choice: pack })
            break
          }
          case 3: {
            if (!found) break
            const action = state.cards[id]?.open ? state.cards[id]!.action : pick<AccessAction>(['decline', 'unblock'])
            const click: RequestsEvent = {
              type: 'send',
              id,
              action,
              seq: ++seq,
              shown: { nonce: found.nonce, policyRevision: 'p1' },
              now: NOW
            }
            const before = step(click)
            if (state === before) break
            // Never while a decision for this row is unanswered or unread.
            expect([...out.values()]).not.toContain(id)
            expect(unread.has(id)).toBe(false)
            expect(state.cards[id]?.sending).toBe(seq)
            out.set(seq, id)
            refusals.delete(id)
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
            step({ type: 'answered', id: row, seq: token, result })
            unread.set(row, started)
            if (typeof result === 'object' && state.cards[row]?.refusal) refusals.set(row, result.refused)
            break
          }
          case 5:
            // Another tab decides, or the request expires.
            moved(id, next() % 4 ? { state: pick(states) } : { expiresAt: at(NOW - 1) })
            break
          case 6:
            step({ type: 'close', id })
            break
          case 7:
            if (next() % 10) break
            step({ type: 'refused' })
            expect(JSON.stringify(state)).not.toContain('1234567890')
            applied = started
            refusals.clear()
            break
          default:
            break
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
    const said = (each: AccessRow) =>
      run(
        loaded(each),
        { type: 'open', id: 'a', action: 'approve' },
        { type: 'choose', id: 'a', choice: pack },
        send('approve', 2),
        { type: 'answered', id: 'a', seq: 2, result: 'ok' }
      ).said.at(-1)?.text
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
      expect(opened.cards['a']?.open).toBe(true)
      expect(run(opened, ...reading(2, group({ state, unavailable: true }))).cards['a']?.open ?? false).toBe(stays)
    }
  })

  it('words a failed membership check', () => {
    expect(refusalText('membership_unverified')).toMatch(/could not confirm that the account is in this group/)
  })
})
