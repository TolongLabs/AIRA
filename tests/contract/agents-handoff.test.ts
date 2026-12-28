import { describe, expect, it, vi } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createHandoff } from '../../src/agents/handoff.js'
import { createMembership } from '../../src/agents/membership.js'
import { TEXT_TTL_MS } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

function setup() {
  const f = agentFixture()
  const queue = vi.fn(() => 'delivery')
  const authority = createAuthority(f.runtime, createMembership(f.runtime, []))
  const handoff = createHandoff(f.runtime, { ...f, authority, outbox: { queue } })
  function add(body = 'fixture instruction', asFile = false) {
    return f.storage.tx((db) => {
      const now = f.runtime.now()
      const expiresAt = new Date(+now + 23 * 3600_000).toISOString()
      const ttl = new Date(+now + TEXT_TTL_MS)
      const id = f.store.add(db, 'message', {
        kind: 'instruction',
        state: 'waiting',
        session_id: f.session,
        sender_subject_id: 'owner',
        origin_chat_id: f.dm,
        created_at: now.toISOString(),
        expires_at: expiresAt,
        text_expires_at: ttl.toISOString()
      })
      f.spool.write(id, body, ttl)
      if (asFile)
        f.store.add(db, 'file', {
          message_id: id,
          connection_id: 'machine',
          target_chat_id: f.dm,
          state: 'requested',
          expires_at: expiresAt
        })
      return id
    })
  }
  function get(call: string, seconds = 0, resend = false, signal = new AbortController().signal) {
    return handoff.reserve(f.actor, { ...f.caller, call, seconds, resend }, signal)
  }
  return { ...f, ...handoff, queue, add, get }
}

describe('handoff to a running session', () => {
  it('returns a reservation on close, records one outcome on finish, and can resend only picked up messages', async () => {
    const f = setup()
    const id = f.add('one', true)
    const [a, b] = await Promise.all([f.get('first'), f.get('other')])
    expect(a).toEqual([
      expect.objectContaining({ id, text: 'one', file_request: expect.objectContaining({ max_bytes: 5242880 }) })
    ])
    expect(b).toEqual([])
    expect(f.queue).not.toHaveBeenCalled()
    f.settle('first', false)
    expect(await f.get('again')).toEqual(a)
    f.settle('again', true)
    f.settle('again', true)
    f.add('two')
    expect(await f.get('resend', 0, true)).toEqual(a)
    f.settle('resend', true)
    expect(f.queue).toHaveBeenCalledOnce()
    expect(f.value('SELECT outcome FROM agent_outcome')).toBe('picked_up')
    f.advance(600000)
    expect(await f.get('too-late', 0, true)).toEqual([])
    expect(await f.get('new')).toMatchObject([{ text: 'two' }])
  })

  it('supersedes a previous wait, wakes immediately, and ends a wait on abort or shutdown', async () => {
    const f = setup()
    const first = f.get('first', 50)
    const next = f.get('second', 50)
    expect(await first).toEqual([])
    expect(f.waiting(f.session)).toBe(true)
    const id = f.add()
    f.wake()
    expect(await next).toMatchObject([{ id }])
    f.settle('second', true)
    const cancel = new AbortController()
    const aborted = f.get('abort', 50, false, cancel.signal)
    cancel.abort()
    expect(await aborted).toEqual([])
    const last = f.get('final', 50)
    f.shutdown()
    expect(await last).toEqual([])
    expect(f.waiting(f.session)).toBe(false)
  })

  it('never gains access from an old wait or a late settlement', async () => {
    const f = setup()
    const id = f.add()
    await f.get('gone')
    const second = f.get('no-longer-authorized', 50)
    f.endAccess({ session: f.session }, 'user')
    f.wake()
    await expect(second).resolves.toEqual([])
    f.settle('gone', true)
    expect(f.value('SELECT outcome FROM agent_outcome WHERE message_id=?', id)).toBe('cancelled')
    expect(f.queue).not.toHaveBeenCalled()
  })

  it('counts outstanding reservations in the ten-message allowance and covers them all in one resend', async () => {
    const f = setup()
    const ids = Array.from({ length: 12 }, (_, i) => f.add('task ' + i))
    const first = await f.get('full')
    expect(first.map((m) => m.id)).toEqual(ids.slice(0, 10))
    expect(await f.get('overlap')).toEqual([])
    f.settle('full', true)
    expect(await f.get('over-limit')).toEqual([])
    expect(await f.get('all', 0, true)).toEqual(first)
    f.advance(600001)
    expect((await f.get('rest')).map((m) => m.id)).toEqual(ids.slice(10))
  })

  it('waits for settlement before expiring and never hands out missing text', async () => {
    const f = setup()
    const id = f.add()
    await f.get('slow')
    f.advance(23 * 3600_000)
    expect(f.expire(f.runtime.now())).toBe(0)
    f.settle('slow', false)
    f.expire(f.runtime.now())
    expect(f.value('SELECT outcome FROM agent_outcome WHERE message_id=?', id)).toBe('expired')
    expect(f.queue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ moment: 'expired', about: id }))
    const lost = f.add()
    f.spool.remove(lost)
    expect(await f.get('gone')).toEqual([])
    expect(f.value('SELECT outcome FROM agent_outcome WHERE message_id=?', lost)).toBe('expired')
  })
})
