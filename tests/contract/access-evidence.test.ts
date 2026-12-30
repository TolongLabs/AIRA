import { describe, expect, it } from 'vitest'
import { getChatByWaId } from '../../src/settings/chats.js'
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
