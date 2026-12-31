import { describe, expect, it } from 'vitest'
import { accessFlow, PHONE, sleep, until } from '../fixtures/whatsapp-runtime/access.js'

// A chat that WhatsApp addresses by LID (docs/trd/access-requests.md#request-record). Invented values only.

const LID = '12345678@lid'
const BARE = '123456789@lid'

describe('managed access by LID', () => {
  it('asks by LID with its phone twin, and answers that chat at the phone address', async () => {
    const f = await accessFlow()
    await f.link()
    await f.emit([f.message('first', { from: LID, alt: PHONE })])
    await until(async () => expect((await f.requests()).requests).toHaveLength(1))
    expect((await f.requests()).requests[0]!.identity).toMatchObject({ address: PHONE, verified: true })
    await f.approve()

    await f.emit([f.message('by lid', { from: LID, alt: PHONE })])
    await until(() => expect(f.sent()).toEqual([{ chatId: PHONE, message: 'Reply one' }]))
    // The other form of the same person is the same chat.
    await f.emit([f.message('by phone', { from: PHONE, alt: LID })])
    await until(() => expect(f.sent()).toHaveLength(2))
    await f.emit([f.message('by lid alone', { from: LID })])
    await until(() => expect(f.sent()).toHaveLength(3))
    expect(f.sent().every((s) => s.chatId === PHONE)).toBe(true)
    expect(f.rows('SELECT wa_id FROM chat')).toEqual([{ wa_id: PHONE }])
    expect(f.rows('SELECT * FROM identity')).toHaveLength(1)
  }, 60_000)

  it('keeps a LID without a phone ambiguous and impossible to approve', async () => {
    const f = await accessFlow()
    await f.link()
    await f.emit([f.message('first', { from: BARE })])
    await until(async () => expect((await f.requests()).requests).toHaveLength(1))
    expect((await f.requests()).requests[0]!.identity).toMatchObject({ address: BARE, verified: false })
    expect(await f.tryApprove()).toMatchObject({ status: 409, body: { error: 'ambiguous_identity' } })
    await f.emit([f.message('again', { from: BARE })])
    await sleep(500)
    expect(f.rows('SELECT * FROM chat')).toEqual([])
    expect(f.model.requests).toEqual([])
    expect(f.sent()).toEqual([])
  }, 60_000)

  it('approves a chat that names only the LID when the session knows its phone', async () => {
    const f = await accessFlow()
    await f.link()
    f.known(PHONE, LID)
    await f.emit([f.message('first', { from: LID })])
    await until(async () => expect((await f.requests()).requests).toHaveLength(1))
    expect((await f.requests()).requests[0]!.identity).toMatchObject({ address: PHONE, verified: true })
    await f.approve()
    await f.emit([f.message('second', { from: LID })])
    await until(() => expect(f.sent()).toEqual([{ chatId: PHONE, message: 'Reply one' }]))
  }, 60_000)

  it('lets a request by LID alone be approved after the next message, once the session knows the phone', async () => {
    const f = await accessFlow()
    await f.link()
    await f.emit([f.message('first', { from: LID })])
    await until(async () => expect((await f.requests()).requests).toHaveLength(1))
    expect(await f.tryApprove()).toMatchObject({ status: 409, body: { error: 'ambiguous_identity' } })
    const [before] = (await f.requests()).requests
    f.known(PHONE, LID)
    await f.emit([f.message('second', { from: LID })])
    await until(async () =>
      expect((await f.requests()).requests).toEqual([
        expect.objectContaining({
          requestId: before!.requestId,
          identity: expect.objectContaining({ address: PHONE, verified: true })
        })
      ])
    )
    await f.approve()
    await f.emit([f.message('third', { from: LID })])
    await until(() => expect(f.sent()).toEqual([{ chatId: PHONE, message: 'Reply one' }]))
  }, 60_000)
})
