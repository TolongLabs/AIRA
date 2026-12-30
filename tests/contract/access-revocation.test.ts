import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { accessFlow, heldModel, sleep, until } from '../fixtures/whatsapp-runtime/access.js'

// An ended grant ends the running turn and everything after it (docs/trd/access-requests.md#revocation).

describe('managed access revocation', () => {
  it.each(['revoke', 'unlink', 'another account'])(
    'ends a running turn on %s, and no claim or send succeeds',
    async (how) => {
      const held = heldModel()
      const f = await accessFlow(held.model)
      await f.link()
      await f.emit([f.message('first')])
      const { requestId } = await f.approve()
      await f.emit([f.message('slow question')])
      await until(() => expect(held.model.requests).toHaveLength(1))

      if (how === 'revoke') expect((await f.decide(requestId, 'revoke')).status).toBe(200)
      if (how === 'unlink') {
        const { generation } = await f.core().view()
        expect((await f.core().owner('/unlink', { expectedGeneration: generation })).status).toBe(200)
      }
      if (how === 'another account') {
        writeFileSync(join(f.control, 'account'), '1234567890123456')
        f.trigger('reconnect')
        await until(async () => expect((await f.core().view()).reason).toBe('wrong_account'))
      }
      // The turn is aborted, not only silenced.
      await until(() => expect(held.signals[0]?.aborted).toBe(true))
      held.release()
      await sleep(800)
      expect(f.sent()).toEqual([])
      expect(f.asked.filter((a) => a.path === 'claim')).toEqual([])
      expect(f.rows("SELECT * FROM standalone_delivery WHERE state <> 'pending'")).toEqual([])
      expect(f.rows("SELECT * FROM session_message WHERE role = 'assistant'")).toEqual([])
      expect(f.rows('SELECT state FROM access_scope')).toEqual([{ state: 'revoked' }])
      expect(f.rows('SELECT status FROM chat')).toEqual([{ status: 'pending' }])
    },
    60_000
  )

  it('runs no tool and keeps no reply once the owner sets the chat to pending', async () => {
    const tool = { id: 'call-1', name: 'search_history', args: { query: 'words' } }
    const held = heldModel([{ toolCalls: [tool] }, { text: 'late reply' }])
    const f = await accessFlow(held.model)
    await f.link()
    await f.emit([f.message('first')])
    await f.approve()
    await f.emit([f.message('question')])
    await until(() => expect(held.model.requests).toHaveLength(1))
    const [chat] = f.rows<{ chat_id: string }>('SELECT chat_id FROM chat')
    expect(await f.core().setStatus(chat!.chat_id, 'pending')).toBe(200)
    held.release()
    await sleep(800)
    expect(f.rows('SELECT * FROM tool_call')).toEqual([])
    expect(f.rows("SELECT * FROM session_message WHERE role = 'assistant'")).toEqual([])
    expect(f.rows('SELECT state FROM access_scope')).toEqual([{ state: 'revoked' }])
    expect(f.sent()).toEqual([])
  }, 60_000)

  it.each(['before', 'after'] as const)(
    'sends nothing when the grant ends right %s the claim',
    async (moment) => {
      const f = await accessFlow()
      await f.link()
      await f.emit([f.message('first')])
      const { requestId } = await f.approve()
      f.faults[moment] = async (action) => {
        if (action !== 'claim') return
        expect((await f.decide(requestId, 'revoke')).status).toBe(200)
        // Long enough for the runtime to hold the newer, empty list.
        await sleep(300)
      }
      await f.emit([f.message('question')])
      await until(() => expect(f.asked.some((a) => a.path === 'claim')).toBe(true))
      await sleep(1000)
      // Revoked before the claim, the core refuses it; after, only the runtime's newest list can stop the send.
      if (moment === 'before') expect(f.asked.find((a) => a.path === 'claim')!.answer).toBeUndefined()
      expect(f.sent()).toEqual([])
      expect(f.rows("SELECT * FROM standalone_delivery WHERE state = 'confirmed'")).toEqual([])
    },
    60_000
  )
})
