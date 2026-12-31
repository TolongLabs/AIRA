import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createCommandChannel } from '../../src/access/commands.js'
import { isManagedAddress } from '../../src/access/managed.js'
import { setSetting } from '../../src/settings/settings.js'
import { harness, OTHER_PHONE, PHONE } from '../support/access.js'

// The core's authority over group mentions (docs/trd/access-requests.md#group-requests). Invented values only.

const GROUP = '123456789012@g.us'
const OTHER_GROUP = '1234567890123@g.us'
const code = (value: string) => expect.objectContaining({ code: value })

function groups(overrides: Parameters<typeof harness>[0] = {}) {
  const h = harness(overrides)
  h.bind({ groups: true })
  let events = 0
  const event = (
    name: 'join' | 'mention' | 'removed' | 'unverified',
    over: { address?: string; mid?: string; name?: string } = {}
  ) =>
    h.access.report({
      kind: 'group',
      address: GROUP,
      event: name,
      mid: `event-${++events}`,
      sentAt: Math.floor(h.time() / 1000),
      ...over
    })
  const ask = (over: Partial<Parameters<typeof h.access.admit>[0]> = {}) => {
    h.advance(5000)
    return h.turn({ kind: 'group', chat: GROUP, sender: PHONE, ...over })
  }
  const scopes = () =>
    h.rows<{ state: string; membership: number; chat_id: string | null }>(
      "SELECT state, membership, chat_id FROM access_scope WHERE kind = 'group'"
    )
  return { ...h, event, ask, scopes }
}

async function approved(overrides: Parameters<typeof harness>[0] = {}) {
  const h = groups(overrides)
  h.event('join', { name: 'Sample Group' })
  await h.approve()
  return h
}

describe('group requests', () => {
  it('makes one silent request from a join, a mention after it and duplicates', () => {
    const h = groups()
    expect(h.event('join', { mid: 'a', name: 'Sample Group' })).toBe('stored')
    h.event('join', { mid: 'a' })
    h.advance(20_000)
    h.event('mention', { mid: 'b' })
    expect(h.access.list().requests).toEqual([
      expect.objectContaining({
        kind: 'group',
        state: 'requested',
        identity: { name: 'Sample Group', address: GROUP, verified: true }
      })
    ])
    expect(h.scopes()).toEqual([{ state: 'requested', membership: 1, chat_id: null }])
    expect(h.rows('SELECT * FROM chat')).toEqual([])
    expect(h.rows('SELECT * FROM identity')).toEqual([])
  })

  it('makes one request from a mention whose join was missed', () => {
    const h = groups()
    h.event('mention')
    expect(h.scopes()).toEqual([{ state: 'requested', membership: 1, chat_id: null }])
  })

  it('keeps the group name to 80 characters', () => {
    const h = groups()
    h.event('join', { name: 'n'.repeat(200) })
    expect(h.scope().identity.name).toBe('n'.repeat(80))
  })

  it('requests, lists and grants no group for a runtime without the capability', async () => {
    const h = harness()
    const send = () =>
      h.access.report({ kind: 'group', address: GROUP, event: 'join', mid: 'a', sentAt: Math.floor(h.time() / 1000) })
    expect(send()).toBe('dropped')
    expect(h.access.list().requests).toEqual([])
    h.bind({ groups: true })
    send()
    const shown = h.decision()
    const id = h.scope().requestId
    h.bind({ groups: false })
    expect(h.scope()).toMatchObject({ unavailable: true })
    await expect(h.access.approve(id, { ...shown, character: 'sample', characterRevision: 'r1' })).rejects.toEqual(
      code('group_unavailable')
    )
    h.bind({ groups: true })
    await h.approve()
    expect(h.access.grants()).toHaveLength(1)
    h.bind({ groups: false })
    expect(h.access.grants()).toEqual([])
    expect(
      h.turn({ kind: 'group', chat: GROUP, sender: PHONE, sentAt: Math.floor(h.time() / 1000) + 5 })
    ).toMatchObject({ ok: false })
  })

  it('answers any member of the approved group, and nobody elsewhere', async () => {
    const h = await approved()
    expect(h.ask()).toMatchObject({ ok: true, chat: GROUP, sender: PHONE })
    expect(h.ask({ sender: OTHER_PHONE })).toMatchObject({ ok: true, sender: OTHER_PHONE })
    // No private chat, no other group, and never the account itself.
    expect(h.ask({ kind: 'dm', chat: PHONE, sender: PHONE })).toMatchObject({ ok: false })
    expect(h.ask({ chat: OTHER_GROUP })).toMatchObject({ ok: false })
    expect(h.ask({ sender: '12345678901@s.whatsapp.net' })).toMatchObject({ ok: false })
    expect(h.ask({ sender: GROUP })).toMatchObject({ ok: false })
    expect(h.rows('SELECT type FROM chat')).toEqual([{ type: 'group' }])
  })

  it('keeps an allowedSenders restriction and applies it before anything is stored', async () => {
    const h = await approved()
    const chatId = h.scopes()[0]!.chat_id!
    h.storage.tx((db) => {
      db.prepare("INSERT INTO identity (wa_id, subject_id, created_at) VALUES (?, 's_fixture', ?)").run(
        OTHER_PHONE,
        new Date().toISOString()
      )
    })
    setSetting(h.storage, {
      level: 'chat',
      scope: chatId,
      key: 'allowedSenders',
      value: ['s_fixture'],
      actor: 'site'
    })
    const marks = () => h.rows('SELECT * FROM access_seen WHERE accepted = 1')
    expect(h.ask()).toEqual({ ok: false, code: 'sender_not_allowed' })
    expect(marks()).toEqual([])
    // Either form of the sender may be the one the restriction knows.
    expect(h.ask({ sender: '12345678@lid', twin: OTHER_PHONE })).toMatchObject({ ok: true, sender: OTHER_PHONE })
    expect(marks()).toHaveLength(1)
  })
})

describe('group membership', () => {
  it('closes the grant on removal, and a rejoin needs a new approval', async () => {
    const h = await approved()
    const older = h.decision()
    const id = h.scope().requestId
    const chatId = h.scopes()[0]!.chat_id!
    h.event('removed')
    expect(h.scopes()).toMatchObject([{ state: 'revoked', membership: 1 }])
    expect(h.cancelled).toEqual([chatId])
    expect(h.access.grants()).toEqual([])
    expect(h.ask()).toMatchObject({ ok: false })
    expect(h.rows('SELECT status FROM chat')).toEqual([{ status: 'pending' }])

    h.event('join')
    expect(h.scopes()).toMatchObject([{ state: 'requested', membership: 2 }])
    expect(h.access.grants()).toEqual([])
    await expect(h.access.approve(id, { ...older, character: 'sample', characterRevision: 'r1' })).rejects.toEqual(
      code('stale_decision')
    )
    await h.approve()
    expect(h.ask()).toMatchObject({ ok: true })
  })

  it('closes an open grant on a new join, and makes a new request', async () => {
    const h = await approved()
    h.event('join')
    expect(h.scopes()).toMatchObject([{ state: 'requested', membership: 2 }])
    expect(h.access.grants()).toEqual([])
    expect(h.cancelled).toHaveLength(1)
  })

  it('refuses a decision on the row of an earlier membership', () => {
    const h = groups()
    h.event('join')
    const older = h.decision()
    const id = h.scope().requestId
    h.event('join')
    expect(() => h.access.decline(id, older)).toThrow(code('stale_decision'))
  })

  it('ends a waiting request on removal', () => {
    const h = groups()
    h.event('join')
    h.event('removed')
    expect(h.access.list().requests.map((row) => row.state)).toEqual(['revoked'])
  })

  it('lets a replayed event close and never open', async () => {
    const h = await approved()
    h.event('mention', { mid: 'seen-mention' })
    h.event('removed', { mid: 'seen-removal' })
    for (const name of ['join', 'mention'] as const) expect(h.event(name, { mid: 'seen-mention' })).toBe('ignored')
    expect(h.scopes()).toMatchObject([{ state: 'revoked' }])
    expect(h.event('join', { mid: 'seen-removal' })).toBe('ignored')
    expect(h.scopes()).toMatchObject([{ state: 'revoked' }])
  })

  it('ends an approval that a redelivered notice has closed in the gate', async () => {
    for (const name of ['removed', 'join'] as const) {
      const h = groups()
      h.event('join', { mid: 'first' })
      await h.approve()
      expect(h.event(name, { mid: 'first' })).toBe('stored')
      expect(h.scopes()).toMatchObject([{ state: 'revoked', membership: 1 }])
      expect(h.access.grants()).toEqual([])
      expect(h.cancelled).toHaveLength(1)
      expect(h.event(name, { mid: 'first' })).toBe('ignored')
    }
  })

  it('leaves a declined group silent and a blocked one blocked', () => {
    const h = groups()
    h.event('join')
    h.access.decline(h.scope().requestId, h.decision())
    expect(h.event('join')).toBe('ignored')
    expect(h.scope().state).toBe('declined')
    h.advance(86_400_001)
    h.event('join')
    h.access.block(h.scope().requestId, h.decision())
    h.event('removed')
    expect(h.event('join')).toBe('ignored')
    expect(h.access.list().requests.map((row) => row.state)).toEqual(['blocked'])
  })

  it('keeps the chat of a group closed to every other route', async () => {
    const h = await approved()
    expect(h.storage.read((db) => isManagedAddress(db, GROUP))).toBe(true)
    h.event('removed')
    expect(h.storage.read((db) => isManagedAddress(db, GROUP))).toBe(true)
  })
})

describe('a group grant whose record does not fit', () => {
  it.each([
    ['another group address', `UPDATE access_scope SET address = '${OTHER_GROUP}'`],
    ['no history floor', 'UPDATE access_chat SET history_floor = NULL'],
    ['no managed chat row', 'DELETE FROM access_chat']
  ])('is neither published nor admitted with %s', async (_name, damage) => {
    const h = await approved()
    h.advance(5000)
    expect(h.access.grants()).toHaveLength(1)
    h.storage.tx((db) => db.exec(damage))
    expect(h.access.grants()).toEqual([])
    expect(h.ask()).toEqual({ ok: false, code: 'not_granted' })
  })
})

describe('a closure the core applies', () => {
  it('says that it could not, while the key cannot be read', async () => {
    const h = await approved()
    const key = join(h.dir, 'standalone', 'access.key')
    renameSync(key, key + '.away')
    for (const name of ['removed', 'join', 'unverified'] as const) expect(h.event(name)).toBe('unapplied')
    expect(h.event('mention')).toBe('unapplied')
    renameSync(key + '.away', key)
    expect(h.event('removed')).toBe('stored')
    expect(h.access.grants()).toEqual([])
  })

  it('closes a grant also while the runtime names no group support', async () => {
    const h = await approved()
    h.bind({ groups: false })
    expect(h.event('join')).toBe('dropped')
    h.bind({ groups: true })
    expect(h.access.grants()).toEqual([])
    expect(h.scopes()).toMatchObject([{ state: 'revoked', membership: 1 }])
  })

  it('names the reason of an approval that a membership check ended', async () => {
    const h = await approved()
    h.event('unverified')
    expect(h.scope()).toMatchObject({ state: 'revoked', reason: 'membership_unverified' })
    // A new mention asks again, and the reason is gone.
    h.advance(20_000)
    h.event('mention')
    expect(h.scope()).toMatchObject({ state: 'requested' })
    expect(h.scope()).not.toHaveProperty('reason')
    // A waiting request had no approval to end.
    h.event('unverified')
    expect(h.scope()).not.toHaveProperty('reason')
  })

  it('ends an approval and makes no request past the request limit', async () => {
    const h = await approved({ limits: { newPerHour: 1 } })
    expect(h.event('join', { mid: 'again' })).toBe('dropped')
    expect(h.scopes()).toMatchObject([{ state: 'revoked', membership: 1 }])
    expect(h.access.grants()).toEqual([])
    // It ended the approval, so it is marked, and its repeat opens nothing.
    expect(h.event('join', { mid: 'again' })).toBe('ignored')
    expect(h.scopes()).toMatchObject([{ state: 'revoked', membership: 1 }])
  })

  it('makes no request and counts no membership without room for its mark', async () => {
    const h = await approved({ limits: { marks: 1 } })
    expect(h.event('join', { mid: 'full' })).toBe('dropped')
    expect(h.event('join', { mid: 'full' })).toBe('ignored')
    expect(h.scopes()).toMatchObject([{ state: 'revoked', membership: 1 }])
    const waiting = groups({ limits: { marks: 1 } })
    waiting.event('join', { mid: 'first' })
    for (let i = 0; i < 2; i++) expect(waiting.event('join', { mid: 'second' })).toBe('dropped')
    expect(waiting.scopes()).toMatchObject([{ state: 'requested', membership: 1 }])
  })

  it('takes a turn under the phone when the restriction knows the LID', async () => {
    const h = await approved()
    const chatId = h.scopes()[0]!.chat_id!
    h.storage.tx((db) => {
      db.prepare("INSERT INTO identity (wa_id, subject_id, created_at) VALUES ('12345678@lid', 's_lid', ?)").run(
        new Date().toISOString()
      )
    })
    setSetting(h.storage, { level: 'chat', scope: chatId, key: 'allowedSenders', value: ['s_lid'], actor: 'site' })
    expect(h.ask({ sender: '12345678@lid', twin: OTHER_PHONE })).toMatchObject({
      ok: true,
      sender: OTHER_PHONE,
      allowedAs: '12345678@lid'
    })
  })
})

describe('a superseded or ended group decision', () => {
  it('voids the nonce of a waiting request on a rejoin that a full mark table drops', async () => {
    const h = groups({ limits: { marks: 1 } })
    h.event('join', { mid: 'first' })
    const older = h.decision()
    const id = h.scope().requestId
    expect(h.event('join', { mid: 'second' })).toBe('dropped')
    await expect(h.access.approve(id, { ...older, character: 'sample', characterRevision: 'r1' })).rejects.toEqual(
      code('stale_decision')
    )
    expect(h.access.grants()).toEqual([])
  })

  it('names the reason also when the check reports a message that was already answered', async () => {
    const h = await approved()
    expect(h.ask({ mid: 'answered' })).toMatchObject({ ok: true })
    expect(h.event('unverified', { mid: 'answered' })).toBe('stored')
    expect(h.scope()).toMatchObject({ state: 'revoked', reason: 'membership_unverified' })
  })

  it('cancels the activation command of a group that is removed while it activates', async () => {
    for (const step of ['load', 'open']) {
      const channel = createCommandChannel()
      const h = groups({ runtime: channel.runtime })
      h.event('join')
      h.event('join', { address: OTHER_GROUP })
      const answer = (type: 'loaded' | 'opened') => {
        const [{ requestId, epoch } = { requestId: '', epoch: 0 }] = channel.pending()
        const clock = h.time()
        const seen = { serverTime: Math.floor(clock / 1000), localAt: clock }
        return channel.answer({ type, requestId, epoch, clock, seen } as Parameters<typeof channel.answer>[0])
      }
      const first = h.approve(0)
      const refused = expect(first).rejects.toEqual(code('stale_decision'))
      const second = h.approve(1)
      if (step === 'open') {
        answer('loaded')
        await vi.waitFor(() => expect(channel.pending()).toMatchObject([{ type: 'open' }]))
      }
      h.event('removed')
      await refused
      expect(channel.pending()).toMatchObject([{ type: 'load', address: OTHER_GROUP }])
      answer('loaded')
      await vi.waitFor(() => expect(channel.pending()).toMatchObject([{ type: 'open' }]))
      answer('opened')
      await expect(second).resolves.toMatchObject({ state: 'active' })
    }
  })

  it('refuses a turn whose twin is of the sender form', async () => {
    const h = await approved()
    expect(h.ask({ sender: OTHER_PHONE, twin: PHONE })).toMatchObject({ ok: false, code: 'not_granted' })
    expect(h.rows('SELECT * FROM access_seen WHERE accepted = 1')).toEqual([])
  })

  it('shows a group Unavailable without a serving runtime, and keeps its approval and the policy', async () => {
    const h = await approved()
    const { policyRevision } = h.access.list()
    h.bind({ groups: false, supportsGroups: true })
    expect(h.scope()).toMatchObject({ state: 'active', unavailable: true })
    expect(h.access.list().policyRevision).toBe(policyRevision)
    expect(h.access.grants()).toEqual([])
    h.bind({ groups: true })
    expect(h.access.grants()).toHaveLength(1)
  })

  it('lets the owner end access to a group while no runtime serves it', async () => {
    const active = await approved()
    active.bind({ groups: false, supportsGroups: true })
    const id = active.scope().requestId
    expect(active.access.revoke(id, active.decision())).toEqual({ state: 'revoked' })
    active.bind({ groups: true })
    expect(active.access.grants()).toEqual([])
    for (const [act, state] of [
      ['decline', 'declined'],
      ['block', 'blocked']
    ] as const) {
      const waiting = groups()
      waiting.event('join')
      waiting.bind({ groups: false, supportsGroups: true })
      expect(waiting.access[act](waiting.scope().requestId, waiting.decision())).toEqual({ state })
    }
  })
})

describe('the mark of a notice that ended an approval', () => {
  const taken = 'SELECT count(*) AS n FROM access_seen WHERE sent_at <> 0'

  it.each(['removed', 'unverified', 'join'] as const)('takes no room of a full group: %s', async (name) => {
    const h = await approved({ limits: { marks: 2 } })
    h.ask()
    h.ask()
    const before = h.rows(taken)
    h.event(name, { mid: 'ends' })
    expect(h.access.grants()).toEqual([])
    expect(h.rows(taken)).toEqual(before)
    // Its repeat finds the mark and reopens nothing.
    h.advance(11_000)
    expect(h.event(name, { mid: 'ends' })).toBe('ignored')
  })
})
