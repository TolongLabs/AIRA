import { describe, expect, it } from 'vitest'
import { isManagedAddress } from '../../src/access/managed.js'
import { ensureChat, getChatByWaId, setChatStatus } from '../../src/settings/chats.js'
import { harness, LID, OTHER_LID, OTHER_PHONE, PHONE } from '../support/access.js'

// What the core does with evidence about an open grant, and what it refuses to publish
// (docs/trd/access-requests.md#request-record and #turns-and-delivery). Invented addresses only.

async function opened(h = harness()) {
  h.report()
  const { chatId } = await h.approve()
  h.advance(11_000)
  return { ...h, chatId }
}

describe('a new form of an open grant', () => {
  it('raises the epoch and is listed, also within ten seconds of a turn', async () => {
    const h = await opened()
    expect(h.turn()).toMatchObject({ ok: true })
    const [before] = h.access.grants()
    expect(h.report({ twin: LID, mid: 'pair' })).toBe('stored')
    // The running turn of the earlier epoch is cancelled.
    expect(h.cancelled).toEqual([h.chatId])
    expect(h.access.grants()).toEqual([expect.objectContaining({ lid: LID, epoch: before!.epoch + 1 })])
    expect(h.turn({ chat: LID, sender: LID })).toMatchObject({ ok: true })
    // It was seen after activation, so no mark says otherwise.
    expect(h.rows('SELECT * FROM access_seen WHERE accepted = 0')).toHaveLength(1)
    // A later report of the same pair changes nothing.
    h.advance(11_000)
    h.report({ twin: LID })
    expect(h.access.grants()[0]!.epoch).toBe(before!.epoch + 1)
  })

  it('revokes the grant when that form is blocked', async () => {
    const h = harness()
    h.report({ address: LID })
    h.access.block(h.scope().requestId, h.decision())
    h.report()
    const { chatId } = await h.approve(1)
    h.advance(11_000)
    h.report({ twin: LID })
    expect(h.access.grants()).toEqual([])
    expect(getChatByWaId(h.storage, PHONE)?.status).toBe('pending')
    expect(h.cancelled).toEqual([chatId])
    expect(h.rows('SELECT state FROM access_scope')).toEqual([{ state: 'blocked' }])
  })

  it('returns an activation to requested', async () => {
    let joined = () => {}
    const h = harness({
      runtime: {
        load: async (grant) => {
          joined()
          return { epoch: grant.epoch, clock: h.time(), seen: { serverTime: h.time() / 1000, localAt: h.time() } }
        },
        open: async () => true
      }
    })
    h.report()
    joined = () => {
      h.advance(11_000)
      h.report({ twin: LID })
    }
    await expect(h.approve()).rejects.toMatchObject({ code: 'stale_decision' })
    expect(h.scope().state).toBe('requested')
    expect(h.access.grants()).toEqual([])
  })
})

describe('a grant whose record does not fit', () => {
  it.each([
    ['another phone address', `UPDATE access_scope SET address = '${OTHER_PHONE}'`],
    ['another LID', `UPDATE access_scope SET lid = '${OTHER_LID}'`],
    ['no history floor', 'UPDATE access_chat SET history_floor = NULL'],
    ['a negative history floor', 'UPDATE access_chat SET history_floor = -1'],
    ['no managed chat row', 'DELETE FROM access_chat']
  ])('is neither published nor admitted with %s', async (_name, damage) => {
    const h = harness()
    h.report({ twin: LID })
    await h.approve()
    h.advance(10_000)
    expect(h.access.grants()).toHaveLength(1)
    h.storage.tx((db) => db.exec(damage))
    expect(h.access.grants()).toEqual([])
    expect(h.turn({ chat: LID, sender: LID })).toEqual({ ok: false, code: 'not_granted' })
  })
})

async function two() {
  const h = harness()
  h.report()
  h.report({ address: OTHER_PHONE })
  const first = await h.approve(0)
  const second = await h.approve(1)
  h.advance(11_000)
  return { ...h, first: first.chatId, second: second.chatId }
}

describe('a scope that names another chat', () => {
  it.each([
    ['the chat of another grant', (h: { second: string; group: string }) => h.second],
    ['a chat that is no direct chat', (h: { second: string; group: string }) => h.group]
  ])('is neither published nor admitted with %s', async (_name, target) => {
    const made = await two()
    const group = ensureChat(made.storage, { waId: 'fixture-group', type: 'group' }).chatId
    setChatStatus(made.storage, { chatId: group, status: 'active', actor: 'test' })
    const h = { ...made, group }
    h.storage.tx((db) => {
      db.prepare('INSERT OR IGNORE INTO access_chat (chat_id, history_floor) VALUES (?, 0)').run(group)
      db.prepare('UPDATE access_scope SET chat_id = ? WHERE chat_id = ?').run(target(h), h.first)
    })
    expect(h.access.grants().map((grant) => grant.address)).toEqual([OTHER_PHONE])
    expect(h.access.grant(h.first)).toBeUndefined()
    expect(h.turn({ epoch: 1 })).toEqual({ ok: false, code: 'not_granted' })
  })
})

describe('an approval over a damaged record', () => {
  const nothing = (h: ReturnType<typeof harness>) => {
    expect(h.rows('SELECT * FROM chat')).toEqual([])
    expect(h.rows('SELECT * FROM access_chat')).toEqual([])
    expect(h.access.grants()).toEqual([])
  }

  it('changes no chat for an address that does not fit its hash', async () => {
    const h = harness()
    h.report()
    h.storage.tx((db) => db.exec(`UPDATE access_scope SET address = '${OTHER_PHONE}'`))
    await expect(h.approve()).rejects.toMatchObject({ code: 'stale_decision' })
    nothing(h)
  })

  it.each([
    ['another address', `UPDATE access_scope SET address = '${OTHER_PHONE}'`],
    ['a LID that was not loaded', `UPDATE access_scope SET lid = '${OTHER_LID}'`]
  ])('commits nothing when the record turns to %s while the gate loads', async (_name, damage) => {
    let damaged = () => {}
    const h = harness({
      runtime: {
        load: async (grant) => {
          damaged()
          return { epoch: grant.epoch, clock: h.time(), seen: { serverTime: h.time() / 1000, localAt: h.time() } }
        },
        open: async () => true
      }
    })
    h.report()
    damaged = () => h.storage.tx((db) => db.exec(damage))
    await expect(h.approve()).rejects.toMatchObject({ code: 'stale_decision' })
    nothing(h)
  })
})

describe('a missing column that access reads', () => {
  it.each([
    ['access_scope', 'name'],
    ['access_seen', 'accepted'],
    ['access_change', 'actor'],
    ['access_block', 'block_key'],
    ['access_chat', 'history_floor'],
    ['access_chat', 'forms']
  ])('closes managed chats: %s.%s', async (table, column) => {
    const h = await opened()
    h.storage.tx((db) => db.exec(`ALTER TABLE ${table} RENAME COLUMN ${column} TO damaged`))
    expect(h.access.available()).toBe(false)
    expect(h.access.grants()).toEqual([])
    expect(h.turn()).toEqual({ ok: false, code: 'access_unavailable' })
  })
})

describe('the approved forms of a chat', () => {
  it('stay managed when the request records cannot be read', async () => {
    const h = harness()
    h.report({ twin: LID })
    await h.approve()
    h.storage.tx((db) => db.exec('ALTER TABLE access_scope RENAME COLUMN lid TO damaged'))
    const managed = (address: string) => h.storage.read((db) => isManagedAddress(db, address))
    expect([PHONE, LID, OTHER_PHONE, OTHER_LID].map(managed)).toEqual([true, true, false, false])
  })

  it('include a form that was learned after the approval', async () => {
    const h = await opened()
    h.report({ twin: LID })
    h.storage.tx((db) => db.exec('ALTER TABLE access_scope RENAME COLUMN address TO damaged'))
    expect(h.storage.read((db) => isManagedAddress(db, LID))).toBe(true)
  })
})

describe('a repeated closing report', () => {
  it('reopens no scope that it closed', async () => {
    const h = await two()
    h.report({ twin: LID })
    h.advance(11_000)
    // The second phone with the first one's LID ends both grants.
    const event = { address: OTHER_PHONE, twin: LID, mid: 'conflict' }
    h.report(event)
    const states = () => h.rows('SELECT state FROM access_scope ORDER BY rowid')
    expect(states()).toEqual([{ state: 'revoked' }, { state: 'revoked' }])
    h.advance(11_000)
    expect(h.report(event)).toBe('ignored')
    expect(states()).toEqual([{ state: 'revoked' }, { state: 'revoked' }])
  })
})

describe('a report that the core cannot keep', () => {
  it('creates no request when there is no room for its mark', () => {
    const h = harness({ limits: { marks: 1 } })
    h.report()
    h.access.decline(h.scope().requestId, h.decision())
    h.advance(86_400_000)
    expect(h.report()).toBe('dropped')
    expect(h.scope().state).toBe('declined')
    expect(h.rows("SELECT * FROM access_change WHERE action='requested'")).toHaveLength(1)
  })

  it('is told apart when the key cannot be read', async () => {
    const h = await opened()
    h.storage.tx((db) => db.exec(`UPDATE access_meta SET key_check = '${'0'.repeat(64)}'`))
    expect(h.report({ twin: LID })).toBe('unapplied')
  })
})

it('approves a revoked person again, in the same chat and without the old epoch', async () => {
  const h = harness()
  h.report({ twin: LID })
  await h.approve()
  const chat = h.scope().chatId
  const before = h.access.grants()[0]!.epoch
  h.access.revoke(h.scope().requestId, h.decision())
  expect(h.access.grants()).toEqual([])
  h.advance(20_000)
  h.report({ twin: LID, mid: 'asks-again' })
  await h.approve()
  expect(h.access.grants()).toEqual([expect.objectContaining({ chatId: chat, lid: LID })])
  expect(chat).toBeTruthy()
  expect(h.access.grants()[0]!.epoch).toBeGreaterThan(before)
})

describe('a pair that the session contradicts', () => {
  it('makes a request that cannot be approved', async () => {
    const h = harness()
    expect(h.report({ twin: LID, conflict: true })).toBe('stored')
    expect(h.rows('SELECT ambiguity FROM access_scope')).toEqual([{ ambiguity: 'contradiction' }])
    await expect(h.approve()).rejects.toMatchObject({ code: 'ambiguous_identity' })
  })

  it('takes back a request that could be approved', async () => {
    const h = harness()
    h.report({ twin: LID })
    expect(h.report({ twin: LID, conflict: true })).toBe('stored')
    expect(h.rows('SELECT * FROM access_seen')).toHaveLength(2)
    // Told once.
    expect(h.report({ twin: LID, conflict: true })).toBe('dropped')
    await expect(h.approve()).rejects.toMatchObject({ code: 'ambiguous_identity' })
  })

  it('counts within ten seconds of a request by LID alone', async () => {
    const h = harness()
    h.report({ address: LID })
    expect(h.report({ address: LID, twin: PHONE, conflict: true })).toBe('stored')
    h.advance(11_000)
    h.report({ address: LID, twin: PHONE })
    await expect(h.approve()).rejects.toMatchObject({ code: 'ambiguous_identity' })
    // Told once: a flood of the same conflict is limited like any other report.
    expect(h.report({ address: LID, twin: PHONE, conflict: true })).toBe('dropped')
  })

  it('ends a grant that holds both forms once', async () => {
    const h = harness()
    h.report({ twin: LID })
    const { chatId } = await h.approve()
    h.advance(11_000)
    const [before] = h.access.grants()
    h.report({ twin: LID, conflict: true })
    expect(h.access.grants()).toEqual([])
    expect(h.cancelled).toEqual([chatId])
    expect(h.rows('SELECT epoch FROM access_scope')).toEqual([{ epoch: before!.epoch + 1 }])
    expect(h.rows("SELECT * FROM access_change WHERE action = 'revoked'")).toHaveLength(1)
  })

  it('ends an open grant', async () => {
    const h = await opened()
    expect(h.report({ twin: LID, conflict: true })).toBe('stored')
    expect(h.access.grants()).toEqual([])
    expect(h.cancelled).toEqual([h.chatId])
  })
})
