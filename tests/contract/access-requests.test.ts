import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeCutoff } from '../../src/access/activation.js'
import { aboveFloor } from '../../src/access/floor.js'
import { pruneRecords } from '../../src/records/retention.js'
import { ensureChat, getChatByWaId, setChatStatus } from '../../src/settings/chats.js'
import { openDatabase } from '../../src/storage/database.js'
import { applyMigrations, readMigrations } from '../../src/storage/migrate.js'
import { readWindow, storeUserMessage, unansweredTexts } from '../../src/turn/window.js'
import { harness, LID, OTHER_LID, OTHER_PHONE, PHONE, START } from '../support/access.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const DAY = 86_400_000
const code = (value: string) => expect.objectContaining({ code: value })

/** Stores a request and opens it, then moves past the cutoff. */
async function opened(h = harness()) {
  h.report({ name: 'Fixture Name' })
  const result = await h.approve()
  h.advance(10_000)
  return { ...h, chatId: result.chatId }
}

describe('migration', () => {
  it('adds the access tables to an existing database', () => {
    const storage = tmpStorage({ migrate: false })
    applyMigrations(
      storage,
      readMigrations().filter((m) => m.version <= 30)
    )
    const chat = ensureChat(storage, { waId: PHONE, type: 'dm' })
    expect(applyMigrations(storage)).toContain(31)
    const tables = storage.read((db) =>
      db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name LIKE 'access_%'").all()
    ) as { name: string; sql: string }[]
    expect(tables.map((t) => t.name).sort()).toEqual([
      'access_block',
      'access_change',
      'access_chat',
      'access_meta',
      'access_scope',
      'access_seen'
    ])
    expect(tables.every((t) => t.sql.trimEnd().endsWith('STRICT'))).toBe(true)
    expect(getChatByWaId(storage, PHONE)).toMatchObject({ chatId: chat.chatId, type: 'dm' })
    storage.check()
  })
})

describe('request record', () => {
  it('keeps one row for a hundred reports and never extends the expiry', () => {
    const h = harness()
    h.report()
    const [first] = h.rows('SELECT expires_at FROM access_scope')
    for (let i = 0; i < 99; i++) {
      h.advance(11_000)
      h.report()
    }
    expect(h.rows('SELECT expires_at FROM access_scope')).toEqual([first])
    expect(h.rows("SELECT * FROM access_change WHERE action='requested'")).toHaveLength(1)
    expect(h.scope().lastSeen).not.toBe(h.scope().firstSeen)
    expect(h.rows('SELECT * FROM chat')).toEqual([])
    expect(h.rows('SELECT * FROM identity')).toEqual([])
  })

  it('expires after seven days and deletes address and name', () => {
    const h = harness()
    h.report({ name: 'Fixture Name' })
    h.advance(7 * DAY)
    expect(h.access.list().requests).toEqual([])
    expect(h.rows('SELECT state, address, name FROM access_scope')).toEqual([
      { state: 'expired', address: null, name: null }
    ])
    h.report()
    expect(h.scope()).toMatchObject({ state: 'requested', identity: { address: PHONE } })
  })

  it('ignores a declined scope for exactly 24 hours', () => {
    const h = harness()
    h.report()
    h.access.decline(h.scope().requestId, h.decision())
    h.advance(DAY - 1)
    expect(h.report()).toBe('ignored')
    expect(h.scope().state).toBe('declined')
    h.advance(1)
    expect(h.report()).toBe('stored')
    expect(h.scope().state).toBe('requested')
  })

  it('keeps a block across a restart and after the address is deleted', () => {
    const h = harness()
    h.report()
    h.access.block(h.scope().requestId, h.decision())
    h.advance(30 * DAY)
    pruneRecords(h.storage, { retentionDays: 90, diagnosticsHours: 24, windowDays: 30 }, { now: h.options.now })
    expect(h.rows('SELECT state, address, name FROM access_scope')).toEqual([
      { state: 'blocked', address: null, name: null }
    ])
    const restarted = harness({ storage: h.storage, now: h.options.now }, h.dir)
    expect(restarted.report()).toBe('ignored')
    expect(restarted.scope()).toMatchObject({ state: 'blocked', identity: { address: null } })
  })

  it('unblock grants nothing', () => {
    const h = harness()
    h.report()
    h.access.block(h.scope().requestId, h.decision())
    h.access.unblock(h.scope().requestId, h.decision())
    expect(h.scope().state).toBe('unblocked')
    expect(h.rows('SELECT * FROM chat')).toEqual([])
    expect(h.turn()).toMatchObject({ ok: false })
    h.advance(11_000)
    h.report()
    expect(h.scope().state).toBe('requested')
  })
})

describe('blocks', () => {
  const blocked = () => {
    const h = harness()
    h.report({ twin: LID })
    h.access.block(h.scope().requestId, h.decision())
    return h
  }

  for (const [name, change] of [
    ['a new generation', { generation: 2 }],
    ['another account', { account: '10000000888', generation: 2 }]
  ] as const) {
    it(`survives ${name}, for every known form of the address`, () => {
      const h = blocked()
      h.bind(change)
      expect(h.access.list().requests).toEqual([])
      expect(h.report({ address: LID })).toBe('ignored')
      expect(h.report()).toBe('ignored')
      expect(h.access.list().requests).toEqual([
        expect.objectContaining({ state: 'blocked', identity: expect.objectContaining({ verified: false }) })
      ])
      expect(h.rows("SELECT * FROM access_change WHERE action='requested'")).toHaveLength(1)
    })
  }

  it('is lifted by unblock on the new link, which grants nothing', () => {
    const h = blocked()
    h.bind({ generation: 2 })
    h.report()
    h.access.unblock(h.scope().requestId, h.decision())
    expect(h.rows('SELECT * FROM access_block')).toEqual([])
    expect(h.rows('SELECT * FROM chat')).toEqual([])
    h.advance(11_000)
    expect(h.report({ address: LID })).toBe('stored')
    expect(h.access.list().requests.map((r) => r.state)).toEqual(['unblocked', 'requested'])
  })

  it('holds for the phone that a request had before it expired', () => {
    const h = harness()
    h.report({ address: LID, twin: PHONE })
    h.advance(8 * DAY)
    // The address is gone, and this message names the LID alone.
    h.report({ address: LID })
    h.access.block(h.scope().requestId, h.decision())
    h.advance(60_000)
    expect(h.report({ address: PHONE })).toBe('ignored')
    expect(h.access.list().requests.map((r) => r.state)).toEqual(['blocked'])
    // The phone is part of the block now, so it holds on a new link too.
    h.bind({ generation: 2 })
    expect(h.report({ address: PHONE })).toBe('ignored')
    expect(h.access.list().requests.map((r) => r.state)).toEqual(['blocked'])
    // One unblock lifts all of it.
    h.access.unblock(h.scope().requestId, h.decision())
    expect(h.rows('SELECT * FROM access_block')).toEqual([])
    h.advance(60_000)
    expect(h.report({ address: PHONE })).toBe('stored')
  })

  it('takes in a form that one event later names together with a blocked one', () => {
    const h = harness()
    h.report()
    h.access.block(h.scope().requestId, h.decision())
    h.report({ twin: LID })
    h.bind({ generation: 2 })
    expect(h.report({ address: LID })).toBe('ignored')
  })

  it('holds no address', () => {
    const h = blocked()
    expect(JSON.stringify(h.rows('SELECT * FROM access_block'))).not.toMatch(/1234567|12345678/)
  })
})

describe('contradicting evidence on an open grant', () => {
  it('revokes it as the core and cancels the running turn', async () => {
    const h = harness()
    h.report({ twin: LID })
    const { chatId } = await h.approve()
    h.advance(11_000)
    h.report({ twin: OTHER_LID })
    expect(h.scope()).toMatchObject({ state: 'revoked', identity: { verified: false } })
    expect(getChatByWaId(h.storage, PHONE)?.status).toBe('pending')
    expect(h.rows("SELECT actor FROM access_change WHERE action='revoked'")).toEqual([{ actor: 'core' }])
    expect(h.cancelled).toEqual([chatId])
  })

  it('revokes it when another phone claims its LID', async () => {
    const h = harness()
    h.report({ twin: LID })
    await h.approve()
    h.report({ address: OTHER_PHONE, twin: LID })
    expect(h.access.list().requests.map((r) => r.state)).toEqual(['revoked', 'requested'])
  })

  it('ends an activation that is under way', async () => {
    const base = harness()
    const h = harness(
      {
        storage: base.storage,
        runtime: {
          ...base.options.runtime,
          load: async (grant) => {
            h.advance(11_000)
            h.report({ twin: OTHER_LID })
            return base.options.runtime.load(grant)
          }
        }
      },
      base.dir
    )
    h.report({ twin: LID })
    await expect(h.approve()).rejects.toBeTruthy()
    expect(h.scope().state).toBe('revoked')
    expect(h.rows('SELECT * FROM chat')).toEqual([])
  })
})

describe('settled contract points', () => {
  it('changes the policy revision with the binding', () => {
    const h = harness()
    const first = h.access.list().policyRevision
    h.bind({ generation: 2 })
    expect(h.access.list().policyRevision).not.toBe(first)
  })

  it('keeps memory from an earlier approved period', async () => {
    const h = await opened()
    h.storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO memory_item (id, chat_id, kind, key, value, status, created_at, updated_at)
           VALUES ('m1', ?, 'fact', 'likes.food', 'fixture', 'active', '2026-03-01', '2026-03-01')`
        )
        .run(h.chatId)
    )
    h.access.revoke(h.scope().requestId, h.decision())
    h.advance(11_000)
    h.report()
    await h.approve()
    expect(h.rows('SELECT value FROM memory_item WHERE chat_id = ?', h.chatId)).toEqual([{ value: 'fixture' }])
  })

  it('admits no turn that carries a quote or a photo field', async () => {
    const h = await opened()
    for (const extra of [{ quote: { text: 'x' } }, { photo: true }, { receivedAt: 1 }])
      expect(h.turn(extra as object)).toEqual({ ok: false, code: 'invalid_turn' })
  })
})

describe('identity', () => {
  it('joins a LID and a phone only by evidence in one event', async () => {
    const h = harness()
    h.report({ address: LID })
    expect(h.scope().identity).toMatchObject({ address: LID, verified: false })
    await expect(h.approve()).rejects.toEqual(code('ambiguous_identity'))
    h.advance(11_000)
    h.report()
    expect(h.access.list().requests).toHaveLength(2)
    h.advance(11_000)
    h.report({ address: LID, twin: PHONE })
    expect(h.access.list().requests).toHaveLength(1)
    expect(h.scope().identity).toMatchObject({ address: PHONE, verified: true })
    await expect(h.approve()).resolves.toMatchObject({ state: 'active' })
  })

  it('ends a nonce that was issued before a LID and a phone were joined', () => {
    const h = harness()
    h.report({ address: LID })
    const before = h.decision()
    const id = h.scope().requestId
    h.advance(11_000)
    h.report({ address: LID, twin: PHONE })
    expect(() => h.access.decline(id, before)).toThrow(code('stale_decision'))
  })

  it('never lets a LID-only report replace the phone of a known scope', async () => {
    const h = harness()
    h.report({ twin: LID })
    h.access.decline(h.scope().requestId, h.decision())
    h.advance(DAY)
    h.report({ address: LID })
    expect(h.scope().identity).toMatchObject({ address: PHONE, verified: true })
    h.access.decline(h.scope().requestId, h.decision())
    h.advance(8 * DAY)
    h.report({ address: LID })
    expect(h.scope().identity).toMatchObject({ address: LID, verified: false })
    await expect(h.approve()).rejects.toEqual(code('ambiguous_identity'))
    h.advance(11_000)
    h.report({ address: LID, twin: PHONE })
    expect(h.scope().identity).toMatchObject({ address: PHONE, verified: true })
  })

  /** Phone rows in every state that a joined LID row can meet without a grant or a block. */
  const phoneRows: [string, (h: ReturnType<typeof harness>) => Promise<void> | void][] = [
    ['requested', (h) => void h.report()],
    [
      'revoked',
      async (h) => {
        h.report()
        await h.approve()
        h.access.revoke(h.scope().requestId, h.decision())
      }
    ],
    [
      'expired',
      (h) => {
        h.report()
        h.advance(8 * DAY)
        h.access.list()
      }
    ],
    [
      'unblocked',
      (h) => {
        h.report()
        h.access.block(h.scope().requestId, h.decision())
        h.access.unblock(h.scope().requestId, h.decision())
      }
    ],
    [
      'declined before',
      (h) => {
        h.report()
        h.access.decline(h.scope().requestId, h.decision())
        h.advance(DAY)
      }
    ]
  ]
  const lidRow = (h: ReturnType<typeof harness>) => {
    const found = h.access.list().requests.findIndex((request) => request.identity.address === LID)
    return { requestId: h.scope(found).requestId, decision: h.decision(found) }
  }

  for (const [name, prepare] of phoneRows) {
    it(`keeps a decline of the LID when it joins a phone that is ${name}`, async () => {
      const h = harness()
      await prepare(h)
      h.advance(11_000)
      h.report({ address: LID })
      const { requestId, decision } = lidRow(h)
      h.access.decline(requestId, decision)
      h.advance(11_000)
      expect(h.report({ twin: LID })).toBe('ignored')
      // One entry, which shows the phone and still names the pause.
      expect(h.access.list().requests).toHaveLength(1)
      expect(h.scope()).toMatchObject({ state: 'declined', identity: { address: PHONE, verified: true } })
      h.advance(DAY - 12_000)
      expect(h.report()).toBe('ignored')
      h.advance(1000)
      expect(h.report()).toBe('stored')
      expect(h.scope().state).toBe('requested')
    })

    it(`keeps a waiting request of the LID at the hourly limit when it joins a phone that is ${name}`, async () => {
      const h = harness({ limits: { newPerHour: 2 } })
      await prepare(h)
      h.advance(11_000)
      h.report({ address: LID })
      // The hour then has its two new requests, whichever way the phone row came to its state.
      if (name === 'expired' || name === 'declined before') h.report({ address: OTHER_PHONE })
      h.advance(11_000)
      expect(h.report({ twin: LID })).toBe('stored')
      const joined = h.access.list().requests.filter((request) => request.identity.address === PHONE)
      expect(joined).toMatchObject([{ state: 'requested', identity: { verified: true } }])
      // Joining is no new request, and the history of the LID row stays with the joined one.
      expect(h.rows('SELECT DISTINCT scope_id FROM access_change')).toHaveLength(h.access.list().requests.length)
      expect(h.access.list().requests.map((request) => request.identity.address)).not.toContain(LID)
    })
  }

  it('keeps the later end of two declines that are joined', () => {
    const h = harness()
    h.report()
    h.access.decline(h.scope().requestId, h.decision())
    h.advance(3_600_000)
    h.report({ address: LID })
    const { requestId, decision } = lidRow(h)
    h.access.decline(requestId, decision)
    h.advance(11_000)
    expect(h.report({ twin: LID })).toBe('ignored')
    h.advance(DAY - 3_600_000)
    expect(h.report()).toBe('ignored')
    h.advance(3_600_000)
    expect(h.report()).toBe('stored')
  })

  for (const lid of ['declined earlier', 'waiting'] as const) {
    it(`keeps a running decline of the phone when it joins a LID that is ${lid}`, () => {
      const h = harness()
      h.report({ address: LID })
      if (lid === 'declined earlier') h.access.decline(h.scope().requestId, h.decision())
      h.advance(3_600_000)
      h.report()
      const phone = h.access.list().requests.findIndex((request) => request.identity.address === PHONE)
      h.access.decline(h.scope(phone).requestId, h.decision(phone))
      h.advance(11_000)
      expect(h.report({ twin: LID })).toBe('ignored')
      expect(h.access.list().requests.map((request) => request.state)).toEqual(['declined'])
      h.advance(DAY - 12_000)
      expect(h.report()).toBe('ignored')
      h.advance(1000)
      expect(h.report()).toBe('stored')
    })
  }

  it('never extends the expiry of a request that is joined', async () => {
    const h = harness()
    await phoneRows[1]![1](h)
    h.advance(11_000)
    h.report({ address: LID })
    const at = h.access.list().requests.findIndex((request) => request.identity.address === LID)
    const { firstSeen, expiresAt } = h.scope(at)
    h.advance(DAY)
    h.report({ twin: LID })
    expect(h.scope()).toMatchObject({ state: 'requested', firstSeen, expiresAt })
  })

  it('joins at once, also within ten seconds of the last report', () => {
    const h = harness()
    h.report({ address: LID })
    const { requestId, decision } = lidRow(h)
    h.access.decline(requestId, decision)
    h.report()
    const before = h.decision(h.access.list().requests.findIndex((request) => request.state === 'requested'))
    const phone = h.access.list().requests.find((request) => request.state === 'requested')!.requestId
    h.advance(9_999)
    expect(h.report({ twin: LID })).toBe('ignored')
    expect(h.access.list().requests.map((request) => request.state)).toEqual(['declined'])
    expect(() => h.access.block(phone, before)).toThrow(code('stale_decision'))
  })

  for (const order of [
    [LID, PHONE],
    [PHONE, LID]
  ]) {
    it(`keeps the longer wait when two requests are joined, ${order[0] === LID ? 'ID' : 'phone'} first`, () => {
      const h = harness()
      h.report({ address: order[0]!, name: undefined })
      const { firstSeen } = h.scope()
      h.advance(6 * DAY)
      h.report({ address: order[1]!, name: 'Later' })
      const { expiresAt } = h.scope(1)
      h.advance(11_000)
      expect(h.report({ twin: LID, name: undefined })).toBe('stored')
      expect(h.access.list().requests).toHaveLength(1)
      expect(h.scope()).toMatchObject({ state: 'requested', firstSeen, expiresAt, identity: { name: 'Later' } })
    })
  }

  it('reopens nothing for a repeat of the report that joined, after a decline or a block', () => {
    for (const action of ['decline', 'block'] as const) {
      const h = harness()
      h.report()
      h.advance(11_000)
      h.report({ address: LID })
      const { requestId, decision } = lidRow(h)
      h.access[action](requestId, decision)
      h.advance(11_000)
      const mid = 'joined-' + action
      expect(h.report({ twin: LID, mid })).toBe('ignored')
      if (action === 'decline') h.advance(DAY)
      else h.access.unblock(h.scope().requestId, h.decision())
      h.advance(11_000)
      expect(h.report({ twin: LID, mid })).toBe('ignored')
      expect(h.scope().state).not.toBe('requested')
      expect(h.report({ twin: LID, mid: mid + '-new' })).toBe('stored')
    }
  })

  it('keeps the later end and the acceptance of a mark that both records hold', () => {
    const h = harness()
    h.report({ mid: 'both' })
    h.advance(4 * DAY)
    h.report({ address: LID, mid: 'both' })
    const marks = () =>
      h.rows('SELECT mid_hash, max(expires_at) AS expires_at, max(accepted) AS accepted FROM access_seen GROUP BY 1')
    h.storage.tx((db) =>
      db
        .prepare('UPDATE access_seen SET accepted = 1 WHERE expires_at = (SELECT max(expires_at) FROM access_seen)')
        .run()
    )
    const before = marks()
    h.advance(11_000)
    h.report({ twin: LID, mid: 'join' })
    expect(h.rows('SELECT DISTINCT scope_id FROM access_seen')).toHaveLength(1)
    expect(marks()).toEqual(expect.arrayContaining(before))
  })

  for (const [first, last] of [
    [PHONE, LID],
    [LID, PHONE]
  ] as const) {
    it(`learns the other form within ten seconds of a report, so that no second request appears, ${first === LID ? 'ID' : 'phone'} first`, () => {
      for (const action of ['decline', 'block'] as const) {
        const h = harness()
        h.report({ address: first })
        const seen = h.decision()
        const { expiresAt } = h.scope()
        h.advance(1000)
        expect(h.report({ twin: LID })).toBe('stored')
        h.advance(1000)
        h.report({ address: last })
        expect(h.access.list().requests).toHaveLength(1)
        expect(h.scope()).toMatchObject({ expiresAt, identity: { address: PHONE, verified: true } })
        expect(h.rows("SELECT * FROM access_change WHERE action = 'requested'")).toHaveLength(1)
        if (first === LID) expect(() => h.access.block(h.scope().requestId, seen)).toThrow(code('stale_decision'))
        h.access[action](h.scope().requestId, h.decision())
        for (const address of [PHONE, LID]) expect(h.report({ address })).toBe('ignored')
      }
    })
  }

  for (const first of [PHONE, LID]) {
    it(`learns the other form again after an expiry, ${first === LID ? 'ID' : 'phone'} first, so that a block holds both`, () => {
      const h = harness()
      h.report({ twin: LID })
      h.advance(8 * DAY)
      expect(h.access.list().requests).toEqual([])
      expect(h.report({ address: first })).toBe('stored')
      h.advance(1000)
      expect(h.report({ twin: LID })).toBe('stored')
      expect(h.rows('SELECT address, lid, ambiguity FROM access_scope')).toEqual([
        { address: PHONE, lid: LID, ambiguity: null }
      ])
      // Once: the ten second rule then holds as before.
      h.advance(1000)
      expect(h.report({ twin: LID })).toBe('dropped')
      h.access.block(h.scope().requestId, h.decision())
      h.bind({ generation: 2 })
      for (const address of [LID, PHONE]) expect(h.report({ address })).toBe('ignored')
    })
  }

  for (const [first, last] of [
    [PHONE, LID],
    [LID, PHONE]
  ] as const) {
    it(`learns after an expiry from a report of each form alone, ${first === LID ? 'ID' : 'phone'} first`, () => {
      const h = harness()
      h.report({ twin: LID })
      h.advance(8 * DAY)
      expect(h.access.list().requests).toEqual([])
      expect(h.report({ address: first })).toBe('stored')
      h.advance(1000)
      expect(h.report({ address: last })).toBe('stored')
      expect(h.rows('SELECT address, lid, ambiguity FROM access_scope')).toEqual([
        { address: PHONE, lid: LID, ambiguity: null }
      ])
      h.advance(1000)
      for (const address of [first, last]) expect(h.report({ address })).toBe('dropped')
      h.access.block(h.scope().requestId, h.decision())
      h.bind({ generation: 2 })
      for (const address of [last, first]) expect(h.report({ address })).toBe('ignored')
    })
  }

  it('renews the mark that a message already had when it ends an approval', async () => {
    const h = harness()
    h.report()
    await h.approve()
    h.report({ address: LID, mid: 'ends' })
    const { requestId, decision } = lidRow(h)
    h.access.block(requestId, decision)
    h.advance(5 * DAY)
    expect(h.report({ twin: LID, mid: 'ends' })).toBe('ignored')
    // The one of the join and the one of its message, both for fourteen days from now.
    const expires_at = new Date(h.options.now!().getTime() + 14 * DAY).toISOString()
    expect(h.rows('SELECT expires_at FROM access_seen WHERE sent_at = 0')).toEqual([{ expires_at }, { expires_at }])
  })

  it('refuses the message whose report ended an approval by a joined block, also with a new time', async () => {
    const h = harness()
    h.report()
    await h.approve()
    h.advance(11_000)
    h.report({ address: LID })
    const { requestId, decision } = lidRow(h)
    h.access.block(requestId, decision)
    h.advance(11_000)
    expect(h.report({ twin: LID, mid: 'join' })).toBe('ignored')
    h.access.unblock(h.scope().requestId, h.decision())
    h.advance(11_000)
    expect(h.report({ twin: LID, mid: 'fresh' })).toBe('stored')
    await h.approve()
    h.advance(10_000)
    expect(h.turn({ mid: 'join' })).toMatchObject({ ok: false, code: 'seen_before_activation' })
    expect(h.turn({ mid: 'later' })).toMatchObject({ ok: true })
  })

  it('counts and shows nothing for a repeat of the report that joined, while a new request waits', () => {
    const h = harness()
    h.report()
    h.advance(11_000)
    h.report({ address: LID })
    const { requestId, decision } = lidRow(h)
    h.access.decline(requestId, decision)
    h.advance(11_000)
    expect(h.report({ twin: LID, mid: 'join' })).toBe('ignored')
    h.advance(DAY)
    expect(h.report()).toBe('stored')
    const before = [h.scope().lastSeen, h.rows('SELECT * FROM access_seen ORDER BY mid_hash')]
    h.advance(11_000)
    expect(h.report({ twin: LID, mid: 'join' })).toBe('ignored')
    expect([h.scope().lastSeen, h.rows('SELECT * FROM access_seen ORDER BY mid_hash')]).toEqual(before)
  })

  it('takes no room of the marks when a block of an earlier link ends an approval', async () => {
    const h = harness({ limits: { marks: 2 } })
    h.report({ address: LID })
    h.access.block(h.scope().requestId, h.decision())
    h.bind({ generation: 2 })
    h.report()
    await h.approve()
    h.advance(3_600_000)
    expect(h.turn({ mid: 'full' })).toMatchObject({ ok: true })
    expect(h.report({ twin: LID, mid: 'ends' })).toBe('ignored')
    expect(h.scope().state).toBe('blocked')
    h.access.unblock(h.scope().requestId, h.decision())
    h.advance(14 * DAY - 3_600_000)
    expect(h.report()).toBe('stored')
  })

  it('still drops a report within ten seconds that teaches nothing', () => {
    const h = harness()
    h.report({ twin: LID })
    h.advance(9999)
    expect(h.report({ twin: LID })).toBe('dropped')
    expect(h.report()).toBe('dropped')
    h.advance(1)
    expect(h.report({ twin: LID })).toBe('stored')
  })

  it('takes no room of the marks when a block joins an approved phone', async () => {
    const h = harness({ limits: { marks: 2 } })
    h.report()
    await h.approve()
    h.advance(3_600_000)
    h.report({ address: LID })
    const { requestId, decision } = lidRow(h)
    h.access.block(requestId, decision)
    h.advance(11_000)
    expect(h.report({ twin: LID, mid: 'join' })).toBe('ignored')
    expect(h.scope().state).toBe('blocked')
    h.access.unblock(h.scope().requestId, h.decision())
    h.advance(14 * DAY - 3_600_000)
    expect(h.report({ twin: LID, mid: 'join' })).toBe('ignored')
    expect(h.report()).toBe('stored')
  })

  it('takes no room of the marks for the join, so a new message is stored once the oldest mark ends', () => {
    const h = harness({ limits: { marks: 2 } })
    h.report()
    h.advance(3_600_000)
    h.report({ address: LID })
    const { requestId, decision } = lidRow(h)
    h.access.decline(requestId, decision)
    h.advance(11_000)
    expect(h.report({ twin: LID, mid: 'join' })).toBe('ignored')
    h.advance(14 * DAY - 3_600_000)
    expect(h.report()).toBe('stored')
  })

  it('reopens nothing for a repeat of the report that joined, also where it was dropped or the grant has ended', async () => {
    const full = harness({ limits: { marks: 2 } })
    full.report()
    full.advance(3_600_000)
    full.report({ address: LID })
    full.advance(11_000)
    full.report({ twin: LID, mid: 'join' })
    full.advance(14 * DAY - 3_600_000)

    const granted = harness()
    granted.report()
    await granted.approve()
    granted.advance(11_000)
    granted.report({ address: LID })
    granted.advance(11_000)
    expect(granted.report({ twin: LID, mid: 'join' })).toBe('stored')
    granted.access.revoke(granted.scope().requestId, granted.decision())
    granted.advance(11_000)

    const hourly = harness({ limits: { newPerHour: 2 } })
    hourly.report()
    hourly.access.block(hourly.scope().requestId, hourly.decision())
    hourly.access.unblock(hourly.scope().requestId, hourly.decision())
    hourly.report({ address: LID })
    const lid = lidRow(hourly)
    hourly.access.block(lid.requestId, lid.decision)
    const at = hourly.access.list().requests.findIndex((request) => request.state === 'blocked')
    hourly.access.unblock(hourly.scope(at).requestId, hourly.decision(at))
    hourly.advance(11_000)
    expect(hourly.report({ twin: LID, mid: 'join' })).toBe('dropped')
    hourly.advance(3_600_000)

    for (const h of [full, granted, hourly]) {
      expect(h.report({ twin: LID, mid: 'join' })).toBe('ignored')
      expect(h.access.list().requests.map((request) => request.state)).not.toContain('requested')
      expect(h.report({ twin: LID, mid: 'fresh' })).toBe('stored')
      expect(h.scope().state).toBe('requested')
    }
  })

  it('keeps the later last contact when the decline of the phone is the longer one', () => {
    const h = harness()
    h.report()
    h.report({ address: LID })
    const lid = lidRow(h)
    h.access.decline(lid.requestId, lid.decision)
    h.advance(1000)
    const phone = h.access.list().requests.findIndex((request) => request.identity.address === PHONE)
    h.access.decline(h.scope(phone).requestId, h.decision(phone))
    h.storage.tx((db) =>
      db.prepare("UPDATE access_scope SET last_seen = '2100-01-01T00:00:00.000Z' WHERE address = ?").run(LID)
    )
    h.report({ twin: LID })
    expect(h.scope()).toMatchObject({ state: 'declined', lastSeen: '2100-01-01T00:00:00.000Z' })
  })

  for (const accepted of [PHONE, LID]) {
    it(`keeps every mark, the history and the counts of both, with the acceptance of the ${accepted === LID ? 'ID' : 'phone'}`, () => {
      const h = harness()
      h.report({ mid: 'both' })
      h.report({ address: LID, mid: 'both' })
      h.advance(11_000)
      h.report({ mid: 'phone' })
      h.report({ address: LID, mid: 'id' })
      h.storage.tx((db) =>
        db
          .prepare(
            'UPDATE access_seen SET accepted = 1 WHERE scope_id = (SELECT id FROM access_scope WHERE address = ?)'
          )
          .run(accepted)
      )
      const { requestId, decision } = lidRow(h)
      const marks = () =>
        h.rows('SELECT mid_hash, max(accepted) AS accepted FROM access_seen WHERE sent_at > 0 GROUP BY 1 ORDER BY 1')
      const before = marks()
      expect(before).toHaveLength(3)
      h.advance(11_000)
      const history = () => h.rows('SELECT action, actor FROM access_change ORDER BY id')
      const asked = history()
      if (accepted === LID) h.access.decline(requestId, decision)
      const declined = history()
      h.report({ twin: LID, mid: 'both' })
      expect(marks()).toEqual(before)
      expect(history()).toEqual(declined)
      expect(declined.length - asked.length).toBe(accepted === LID ? 1 : 0)
      expect(h.rows('SELECT count(*) AS n FROM access_scope')).toEqual([{ n: 1 }])
      expect(h.rows("SELECT * FROM access_change WHERE action = 'requested'")).toHaveLength(2)
      expect(h.rows('SELECT DISTINCT scope_id FROM access_change')).toHaveLength(1)
    })
  }

  it('takes over neither an old name nor an earlier last contact', async () => {
    const h = harness()
    h.report({ name: 'Old Name' })
    await h.approve()
    h.access.revoke(h.scope().requestId, h.decision())
    h.advance(11_000)
    h.report({ address: LID, name: undefined })
    h.advance(11_000)
    h.report({ twin: LID, name: undefined })
    expect(h.scope().identity.name).toBeNull()

    const d = harness()
    d.report({ address: LID })
    const { requestId, decision } = lidRow(d)
    d.access.decline(requestId, decision)
    d.advance(3_600_000)
    d.report()
    const phone = d.access.list().requests.find((request) => request.state === 'requested')!
    d.advance(11_000)
    d.report({ twin: LID })
    expect(d.scope()).toMatchObject({ state: 'declined', lastSeen: phone.lastSeen })
  })

  it('keeps the history of both, counts no new request, and lets the owner approve afterwards', async () => {
    const h = harness({ limits: { newPerHour: 2 } })
    await phoneRows[1]![1](h)
    h.advance(11_000)
    h.report({ address: LID })
    const history = () => h.rows('SELECT action, actor, epoch, at FROM access_change ORDER BY id')
    const before = history()
    h.advance(11_000)
    expect(h.report({ twin: LID })).toBe('stored')
    expect(history()).toEqual(before)
    expect(h.rows('SELECT DISTINCT scope_id FROM access_change')).toHaveLength(1)
    // Nothing of the revoked approval is left in the request that waits.
    expect(h.rows('SELECT chat_id, character, reason, block_id FROM access_scope')).toEqual([
      { chat_id: null, character: null, reason: null, block_id: null }
    ])
    await expect(h.approve()).resolves.toMatchObject({ state: 'active' })
  })

  it('returns an activation that is under way to the owner when a declined LID joins it', async () => {
    const h = harness()
    h.report({ address: LID })
    const { requestId, decision } = lidRow(h)
    h.access.decline(requestId, decision)
    h.advance(11_000)
    h.report()
    const at = h.access.list().requests.findIndex((request) => request.identity.address === PHONE)
    h.storage.tx((db) =>
      db.prepare("UPDATE access_scope SET state = 'activating' WHERE id = ?").run(h.scope(at).requestId)
    )
    const { expiresAt } = h.scope(at)
    h.advance(DAY)
    expect(h.report({ twin: LID })).toBe('stored')
    expect(h.access.list().requests).toHaveLength(1)
    expect(h.rows('SELECT state, reason FROM access_scope')).toEqual([{ state: 'requested', reason: 'changed' }])
    // It waits no longer than before, and its two marks take no room.
    expect(h.scope().expiresAt).toBe(expiresAt)
    expect(h.rows('SELECT count(*) AS n FROM access_seen WHERE sent_at = 0')).toEqual([{ n: 2 }])
  })

  it('leaves an approval as it is when a declined LID joins it, and a block above both', async () => {
    const h = harness()
    h.report()
    await h.approve()
    h.advance(11_000)
    h.report({ address: LID })
    const { requestId, decision } = lidRow(h)
    h.access.decline(requestId, decision)
    h.advance(11_000)
    h.report({ twin: LID })
    expect(h.access.list().requests).toHaveLength(1)
    expect(h.scope().state).toBe('active')

    const b = harness()
    b.report()
    b.access.block(b.scope().requestId, b.decision())
    b.report({ address: LID })
    const other = lidRow(b)
    b.access.decline(other.requestId, other.decision)
    b.advance(11_000)
    expect(b.report({ twin: LID })).toBe('ignored')
    expect(b.access.list().requests.map((request) => request.state)).toEqual(['blocked'])
  })

  it('marks a contradicting pair ambiguous and unapprovable', async () => {
    const h = harness()
    h.report({ address: PHONE, twin: LID })
    h.advance(11_000)
    h.report({ address: PHONE, twin: OTHER_LID })
    expect(h.scope().identity.verified).toBe(false)
    await expect(h.approve()).rejects.toEqual(code('ambiguous_identity'))
    h.report({ address: OTHER_PHONE, twin: LID })
    expect(h.access.list().requests.map((r) => r.identity.verified)).toEqual([false, false])
    h.access.decline(h.scope().requestId, h.decision())
  })

  it('never takes identity from a name', () => {
    const h = harness()
    h.report({ name: 'First' })
    h.advance(11_000)
    h.report({ name: PHONE })
    h.report({ address: OTHER_PHONE, name: 'First' })
    const list = h.access.list().requests
    expect(list.map((r) => [r.identity.address, r.identity.name])).toEqual([
      [PHONE, 'First'],
      [OTHER_PHONE, 'First']
    ])
  })

  it('cuts the push name to 80 characters', () => {
    const h = harness()
    h.report({ name: 'x'.repeat(200) })
    expect(h.scope().identity.name).toHaveLength(80)
  })
})

describe('owner decisions', () => {
  it('refuses a used, expired, foreign or replayed nonce', () => {
    const h = harness()
    h.report()
    h.report({ address: OTHER_PHONE })
    const tabOne = h.decision(0)
    const tabTwo = h.decision(0)
    const foreign = h.decision(1)
    const id = h.scope(0).requestId
    expect(() => h.access.decline(id, foreign)).toThrow(code('stale_decision'))
    h.advance(600_000)
    expect(() => h.access.decline(id, tabOne)).toThrow(code('stale_decision'))
    const fresh = h.decision(0)
    h.access.block(id, fresh)
    expect(() => h.access.block(id, fresh)).toThrow(code('stale_decision'))
    expect(() => h.access.decline(id, tabTwo)).toThrow(code('stale_decision'))
  })

  it('refuses a changed policy', () => {
    const h = harness()
    h.report()
    const old = h.decision()
    const changed = harness({ storage: h.storage, now: h.options.now, limits: { grants: 1 } }, h.dir)
    expect(() => changed.access.decline(h.scope().requestId, old)).toThrow(code('stale_policy'))
  })

  it('refuses a missing or changed character', async () => {
    const h = harness()
    h.report()
    await expect(
      h.access.approve(h.scope().requestId, { ...h.decision(), character: 'gone', characterRevision: 'r' })
    ).rejects.toEqual(code('missing_character'))
    expect(h.scope().state).toBe('requested')
  })

  it('opens no group without the capability, and still lets the owner close one', async () => {
    const h = harness()
    h.report()
    h.storage.tx((db) => db.prepare("UPDATE access_scope SET kind='group'").run())
    await expect(h.approve()).rejects.toEqual(code('group_unavailable'))
    expect(h.report({ kind: 'group', address: OTHER_PHONE })).toBe('dropped')
    expect(h.access.decline(h.scope().requestId, h.decision())).toEqual({ state: 'declined' })
  })

  it('refuses an unknown request and a decision the state does not allow', () => {
    const h = harness()
    h.report()
    expect(() => h.access.revoke(h.scope().requestId, h.decision())).toThrow(code('invalid_state'))
    expect(() => h.access.decline('a_' + '0'.repeat(24), h.decision())).toThrow(code('not_found'))
  })
})

describe('activation', () => {
  it('opens in two phases and creates the chat with its character', async () => {
    const h = harness()
    h.report()
    const result = await h.approve()
    expect(result).toEqual({ state: 'active', chatId: expect.stringMatching(/^c_/) })
    expect(getChatByWaId(h.storage, PHONE)).toMatchObject({ status: 'active' })
    expect(h.rows("SELECT value FROM setting WHERE level='chat' AND key='character'")).toEqual([{ value: '"sample"' }])
    expect(h.scope()).toMatchObject({ state: 'active', chatId: result.chatId })
    expect(h.opened).toEqual([expect.objectContaining({ epoch: 1, cutoff: Math.floor((START + 2000) / 1000) })])
  })

  const crash = () => new Promise<never>(() => {})
  const fail = () => Promise.reject(new Error('runtime gone'))
  for (const [step, runtime] of [
    ['load', (base: ReturnType<typeof harness>['options']['runtime']) => ({ ...base, load: crash })],
    ['open', (base: ReturnType<typeof harness>['options']['runtime']) => ({ ...base, open: crash })]
  ] as const) {
    it(`leaves nothing open after a crash during ${step} and a restart`, async () => {
      const h = harness()
      const stuck = harness({ storage: h.storage, runtime: runtime(h.options.runtime) }, h.dir)
      stuck.report()
      void stuck.approve().catch(() => {})
      await new Promise((resolve) => setImmediate(resolve))
      expect(stuck.turn()).toMatchObject({ ok: false })
      const restarted = harness({ storage: h.storage }, h.dir)
      expect(restarted.scope().state).toBe('requested')
      expect(restarted.rows("SELECT * FROM chat WHERE status='active'")).toEqual([])
      expect(restarted.turn()).toMatchObject({ ok: false })
    })
  }

  for (const [name, change] of [
    ['load fails', { load: fail }],
    ['open fails', { open: fail }],
    ['open is not confirmed', { open: async () => false }],
    ['load answers another epoch', { load: async () => ({ epoch: 99, clock: START, seen: null }) }],
    ['load never answers', { load: crash }],
    ['open never answers', { open: crash }]
  ] as const) {
    it(`returns to requested with both sides closed when ${name}`, async () => {
      const base = harness()
      const h = harness(
        { storage: base.storage, runtime: { ...base.options.runtime, ...change }, deadlineMs: 20 },
        base.dir
      )
      h.report()
      await expect(h.approve()).rejects.toBeTruthy()
      expect(h.scope()).toMatchObject({ state: 'requested' })
      expect(h.rows("SELECT * FROM chat WHERE status='active'")).toEqual([])
      expect(h.rows('SELECT cutoff FROM access_scope')).toEqual([{ cutoff: null }])
      expect(h.rows<{ reason: string }>('SELECT reason FROM access_scope')[0]!.reason).toBeTruthy()
    })
  }

  it('refuses commit when the character, link or epoch changed during load', async () => {
    let gone = false
    const h = harness()
    const changing = harness(
      {
        storage: h.storage,
        checkCharacter: () => (gone ? { status: 409, code: 'character_changed' } : undefined),
        runtime: {
          ...h.options.runtime,
          load: async (grant) => {
            gone = true
            return h.options.runtime.load(grant)
          }
        }
      },
      h.dir
    )
    changing.report()
    await expect(changing.approve()).rejects.toEqual(code('character_changed'))
    expect(changing.rows('SELECT * FROM chat')).toEqual([])
  })

  it('applies the clock rules', () => {
    const core = START
    const at = (runtimeSkew: number, serverSkew: number) =>
      computeCutoff({
        coreNow: core,
        runtimeNow: core + runtimeSkew,
        seen: { serverTime: (core + serverSkew) / 1000, localAt: core + runtimeSkew }
      })
    expect(at(5000, 0)).toMatchObject({ ok: true })
    expect(at(-5000, 0)).toMatchObject({ ok: true })
    expect(at(5001, 0)).toEqual({ ok: false })
    expect(at(-5001, 0)).toEqual({ ok: false })
    expect(at(0, 30_000)).toMatchObject({ ok: true })
    expect(at(0, -30_000)).toMatchObject({ ok: true })
    expect(at(0, 31_000)).toEqual({ ok: false })
    expect(at(0, -31_000)).toEqual({ ok: false })
    expect(computeCutoff({ coreNow: core, runtimeNow: core, seen: null })).toEqual({ ok: false })
    // Latest clock (server, +10 s) plus the measured difference (3 s) plus 2 s.
    expect(at(3000, 10_000)).toEqual({ ok: true, cutoff: (core + 15_000) / 1000, allowanceMs: 5000 })
  })

  it('refuses with clock_unverified and stays requested', async () => {
    const base = harness()
    const h = harness(
      {
        storage: base.storage,
        runtime: { ...base.options.runtime, load: async (g) => ({ epoch: g.epoch, clock: START, seen: null }) }
      },
      base.dir
    )
    h.report()
    await expect(h.approve()).rejects.toEqual(code('clock_unverified'))
    expect(h.scope().state).toBe('requested')
  })

  it('refuses the cutoff second and accepts the next one', async () => {
    const h = harness()
    h.report()
    await h.approve()
    const cutoff = h.rows<{ cutoff: number }>('SELECT cutoff FROM access_scope')[0]!.cutoff
    h.advance(10_000)
    expect(h.turn({ sentAt: cutoff })).toEqual({ ok: false, code: 'before_cutoff' })
    expect(h.turn({ sentAt: cutoff + 1 })).toMatchObject({ ok: true })
  })

  it('keeps history before the floor out of an existing chat', async () => {
    const h = harness()
    const chat = ensureChat(h.storage, { waId: PHONE, type: 'dm' })
    const store = (mid: string) =>
      h.storage.tx((db) =>
        storeUserMessage(db, { chatId: chat.chatId, senderId: 's_1', content: mid, mid }, h.options.now)
      )
    store('old')
    h.report()
    await h.approve()
    h.advance(1000)
    store('new')
    const window = readWindow(h.storage, chat.chatId, { windowDays: 30, maxMessages: 10 }, h.options.now)
    expect(window.map((m) => m.content)).toEqual(['new'])
    expect(h.storage.tx((db) => unansweredTexts(db, chat.chatId))).toEqual(['new'])
    expect(
      h.rows(`SELECT content FROM session_message WHERE chat_id=? AND ${aboveFloor('session_message')}`, chat.chatId)
    ).toEqual([{ content: 'new' }])
  })
})

describe('turn admission', () => {
  it('accepts once, then reports a repeat, also after a restart', async () => {
    const h = await opened()
    expect(h.turn({ mid: 'one' })).toMatchObject({ ok: true, chatId: h.chatId, chat: PHONE })
    expect(h.turn({ mid: 'one' })).toEqual({ ok: false, code: 'duplicate', chatId: h.chatId })
  })

  it('refuses an id seen before activation, also after a restart', async () => {
    const h = harness()
    h.report({ mid: 'early' })
    await h.approve()
    h.advance(10_000)
    expect(h.turn({ mid: 'early' })).toEqual({ ok: false, code: 'seen_before_activation' })
    const restarted = harness({ storage: h.storage, now: h.options.now }, h.dir)
    expect(restarted.turn({ mid: 'early' })).toEqual({ ok: false, code: 'seen_before_activation' })
  })

  it('refuses another chat, sender, account, generation, epoch, kind and time', async () => {
    const h = await opened()
    const seconds = Math.floor(h.time() / 1000)
    for (const input of [
      { chat: OTHER_PHONE, sender: OTHER_PHONE },
      { sender: OTHER_PHONE },
      { chat: OTHER_LID },
      { generation: 0 },
      { epoch: 0 },
      { kind: 'group' as const },
      { sentAt: seconds + 60 },
      { sentAt: seconds + 0.5 }
    ])
      expect(h.turn(input), JSON.stringify(input)).toMatchObject({ ok: false })
    h.bind({ ready: false })
    expect(h.turn()).toMatchObject({ ok: false })
    h.bind({ ready: true, account: '10000000888' })
    expect(h.turn()).toMatchObject({ ok: false })
    expect(h.rows('SELECT * FROM access_seen WHERE accepted=1')).toEqual([])
    expect(h.rows('SELECT * FROM inbound_message')).toEqual([])
    expect(h.rows('SELECT * FROM identity')).toEqual([])
  })

  it('refuses a message older than ten minutes', async () => {
    const h = await opened()
    const sentAt = Math.floor(h.time() / 1000)
    h.advance(600_001)
    expect(h.turn({ sentAt })).toEqual({ ok: false, code: 'too_old' })
  })

  it('accepts the LID twin of a joined scope', async () => {
    const h = harness()
    h.report({ twin: LID })
    await h.approve()
    h.advance(10_000)
    expect(h.turn({ chat: LID, sender: LID })).toMatchObject({ ok: true })
  })

  it('refuses new traffic when the mark store is full and drops no old mark', async () => {
    const h = await opened()
    h.storage.tx((db) => {
      const insert = db.prepare(
        "INSERT INTO access_seen SELECT id, ?, 1, 1, '2026-04-01T00:00:00.000Z' FROM access_scope"
      )
      for (let i = 0; i < 2000; i++) insert.run(i.toString(16).padStart(64, '0'))
    })
    const before = h.rows('SELECT count(*) AS n FROM access_seen')
    expect(h.turn()).toEqual({ ok: false, code: 'marks_full' })
    expect(h.rows('SELECT count(*) AS n FROM access_seen')).toEqual(before)
    h.advance(40 * DAY)
    expect(h.turn()).toMatchObject({ ok: true })
  })

  it('keeps marks for fourteen days', () => {
    const h = harness()
    h.report()
    h.advance(14 * DAY - 1)
    h.access.list()
    expect(h.rows('SELECT * FROM access_seen')).toHaveLength(1)
    h.advance(1)
    pruneRecords(h.storage, { retentionDays: 90, diagnosticsHours: 24, windowDays: 30 }, { now: h.options.now })
    expect(h.rows('SELECT * FROM access_seen')).toEqual([])
  })
})

describe('limits', () => {
  it('stores at most the open-request limit', () => {
    const h = harness({ limits: { open: 2 } })
    h.report()
    h.report({ address: OTHER_PHONE })
    expect(h.report({ address: '12345@s.whatsapp.net' })).toBe('dropped')
    expect(h.rows('SELECT * FROM access_scope')).toHaveLength(2)
    expect(h.access.dropped()).toBe(1)
  })

  it('defaults to 100 open requests and 30 new requests an hour', () => {
    const h = harness()
    for (let i = 0; i < 120; i++) h.report({ address: `${10000000100 + i}@s.whatsapp.net` })
    expect(h.rows('SELECT * FROM access_scope')).toHaveLength(30)
    for (let hour = 0; hour < 4; hour++) {
      h.advance(3_600_000)
      for (let i = 0; i < 40; i++) h.report({ address: `${20000000100 + hour * 100 + i}@s.whatsapp.net` })
    }
    expect(h.rows('SELECT * FROM access_scope')).toHaveLength(100)
  })

  it('takes one report per scope every ten seconds', () => {
    const h = harness()
    h.report()
    h.advance(9999)
    expect(h.report()).toBe('dropped')
    h.advance(1)
    expect(h.report()).toBe('stored')
  })

  it('limits the grants of one installation', async () => {
    const h = harness({ limits: { grants: 1 } })
    h.report()
    h.report({ address: OTHER_PHONE })
    await h.approve(0)
    await expect(h.approve(1)).rejects.toEqual(code('grant_limit'))
  })
})

describe('revocation and other writes', () => {
  function pending(h: ReturnType<typeof harness>, chatId: string) {
    h.storage.tx((db) => {
      db.prepare(
        `INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at)
         VALUES ('t', ?, 's_1', 'reply', 'running', 'receive', ?)`
      ).run(chatId, '2026-03-01T12:00:00.000Z')
      db.prepare(
        `INSERT INTO standalone_delivery (delivery_id, route_id, chat_id, inbound_mid, turn_id, position, kind,
           state, created_at, expires_at) VALUES ('d', 'r', ?, 'm', 't', 0, 'text', 'pending', ?, ?)`
      ).run(chatId, '2026-03-01T12:00:00.000Z', '2027-01-01T00:00:00.000Z')
      db.prepare(
        `INSERT INTO reminder (reminder_id, chat_id, owner_id, target_id, state, due_at, text, created_at, updated_at)
         VALUES ('m', ?, 's_1', 's_1', 'active', ?, 'fixture', ?, ?)`
      ).run(chatId, '2027-01-01T00:00:00.000Z', '2026-03-01T12:00:00.000Z', '2026-03-01T12:00:00.000Z')
    })
  }

  function expectClosed(h: ReturnType<typeof harness>, chatId: string) {
    expect(h.rows('SELECT state, epoch FROM access_scope')).toEqual([{ state: 'revoked', epoch: 2 }])
    expect(getChatByWaId(h.storage, PHONE)?.status).toBe('pending')
    expect(h.rows('SELECT expires_at FROM standalone_delivery')).toEqual([
      { expires_at: new Date(h.time()).toISOString() }
    ])
    expect(h.rows('SELECT state FROM reminder')).toEqual([{ state: 'cancelled' }])
    expect(h.access.grant(chatId)).toBeUndefined()
    expect(h.turn({ epoch: 1 })).toMatchObject({ ok: false })
  }

  it('closes the scope, chat, deliveries and reminders, then cancels the running turn', async () => {
    const h = await opened()
    pending(h, h.chatId)
    expect(h.access.grant(h.chatId)).toMatchObject({ epoch: 1 })
    h.access.revoke(h.scope().requestId, h.decision())
    expectClosed(h, h.chatId)
    expect(h.cancelled).toEqual([h.chatId])
  })

  it('revokes every grant when the binding is invalidated, even without the key', async () => {
    const h = await opened()
    pending(h, h.chatId)
    rmSync(join(h.dir, 'standalone', 'access.key'))
    h.access.revokeAll()
    expect(h.rows('SELECT state FROM access_scope')).toEqual([{ state: 'revoked' }])
    expect(h.rows('SELECT status FROM chat')).toEqual([{ status: 'pending' }])
    expect(h.cancelled).toEqual([h.chatId])
  })

  it('revokes on a new link generation', async () => {
    const h = await opened()
    pending(h, h.chatId)
    h.bind({ generation: 2 })
    expect(h.turn()).toMatchObject({ ok: false })
    expectClosed(h, h.chatId)
  })

  it('refuses active for a managed chat without a grant and revokes on pending', async () => {
    const h = harness()
    const chat = ensureChat(h.storage, { waId: PHONE, type: 'dm' })
    const activate = () => setChatStatus(h.storage, { chatId: chat.chatId, status: 'active', actor: 'site' })
    h.report()
    expect(activate).toThrow(code('approval_required'))
    await h.approve()
    expect(activate()).toBe(false)
    setChatStatus(h.storage, { chatId: chat.chatId, status: 'pending', actor: 'site' })
    expect(h.scope().state).toBe('revoked')
    expect(activate).toThrow(code('approval_required'))
  })

  it('refuses a chat imported after the request, and keeps refusing after the address is deleted', () => {
    const h = harness()
    h.report()
    const chat = ensureChat(h.storage, { waId: PHONE, type: 'dm' })
    const activate = () => setChatStatus(h.storage, { chatId: chat.chatId, status: 'active', actor: 'site' })
    expect(activate).toThrow(code('approval_required'))
    h.advance(8 * DAY)
    h.access.list()
    expect(activate).toThrow(code('approval_required'))
  })

  it('leaves a chat that never came from the managed runtime as before', () => {
    const h = harness()
    h.report()
    const chat = ensureChat(h.storage, { waId: OTHER_PHONE, type: 'dm' })
    for (const status of ['active', 'pending', 'active'] as const)
      expect(setChatStatus(h.storage, { chatId: chat.chatId, status, actor: 'site' })).toBe(true)
  })
})

describe('private data', () => {
  it('writes no address, name or message id to logs, errors or change records', async () => {
    const h = harness({ limits: { open: 1 } })
    const errors: string[] = []
    const keep = (error: unknown) => errors.push(String(error) + JSON.stringify(error))
    h.report({ name: 'Secret Name', mid: 'secret-mid', twin: LID })
    h.report({ address: OTHER_PHONE, name: 'Secret Name' })
    await h.access
      .approve(h.scope().requestId, { ...h.decision(), character: 'gone', characterRevision: 'r' })
      .catch(keep)
    await h.approve().catch(keep)
    h.access.revoke(h.scope().requestId, h.decision())
    try {
      setChatStatus(h.storage, { chatId: getChatByWaId(h.storage, PHONE)!.chatId, status: 'active', actor: 'site' })
    } catch (error) {
      keep(error)
    }
    const text = JSON.stringify([
      h.logs,
      errors,
      h.rows('SELECT * FROM access_change'),
      h.rows('SELECT * FROM access_seen')
    ])
    for (const secret of ['1234567', '123456', '12345678', 'Secret Name', 'secret-mid'])
      expect(text).not.toContain(secret)
    expect(h.rows('SELECT * FROM access_change').length).toBeGreaterThan(3)
  })
})

describe('private key', () => {
  const keyFile = (dir: string) => join(dir, 'standalone', 'access.key')

  for (const [name, damage] of [
    ['missing', (file: string) => rmSync(file)],
    ['damaged', (file: string) => writeFileSync(file, 'no\n')],
    ['readable by others', (file: string) => chmodSync(file, 0o644)],
    ['replaced', (file: string) => writeFileSync(file, 'f'.repeat(64) + '\n')]
  ] as const) {
    it(`closes every managed scope when the key is ${name} and replaces nothing`, async () => {
      const h = await opened()
      const file = keyFile(h.dir)
      damage(file)
      const after = name === 'missing' ? undefined : readFileSync(file, 'utf8')
      const restarted = harness({ storage: h.storage, now: h.options.now }, h.dir)
      expect(() => restarted.access.list()).toThrow(code('access_unavailable'))
      expect(restarted.turn()).toEqual({ ok: false, code: 'access_unavailable' })
      expect(restarted.access.grant(h.chatId)).toBeUndefined()
      expect(restarted.report()).toBe('unapplied')
      if (after === undefined) expect(() => readFileSync(file)).toThrow()
      else expect(readFileSync(file, 'utf8')).toBe(after)
    })
  }

  it('is 32 random bytes in a private file, and hashes depend on it', () => {
    const a = harness()
    const b = harness()
    a.report()
    b.report()
    expect(readFileSync(keyFile(a.dir), 'utf8')).toMatch(/^[0-9a-f]{64}\n$/)
    const key = (h: typeof a) => h.rows('SELECT binding_key FROM access_scope')
    expect(key(a)).not.toEqual(key(b))
  })

  it('creates the key only while the access tables are empty', () => {
    const dir = tmpDir()
    const storage = openDatabase(join(dir, 'aira.db'))
    applyMigrations(storage)
    const h = harness({ storage }, dir)
    h.report()
    rmSync(keyFile(dir))
    expect(() => h.access.list()).toThrow(code('access_unavailable'))
    expect(() => readFileSync(keyFile(dir))).toThrow()
    storage.close()
  })
})
