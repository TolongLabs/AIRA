import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createHandoff } from '../../src/agents/handoff.js'
import { createLifecycle } from '../../src/agents/lifecycle.js'
import { createMembership } from '../../src/agents/membership.js'
import { agentFixture } from '../support/agents.js'

function setup() {
  const f = agentFixture()
  const { runtime, storage, spool, store } = f
  const authority = createAuthority(runtime, createMembership(runtime, []))
  const queue = vi.fn(() => 'delivery')
  const handoff = createHandoff(runtime, { ...f, authority, outbox: { queue } })
  const lifecycle = createLifecycle(runtime, { ...f, handoff })
  const text = (id: string) => join(f.root, 'agents', 'text', id)
  const now = runtime.now()
  const deadline = new Date(+now + 23 * 3600_000)
  const msg = storage.tx((db) =>
    store.add(db, 'message', {
      kind: 'instruction',
      state: 'reserved',
      reserved_by: 'interrupted',
      sender_subject_id: 'owner',
      origin_chat_id: f.dm,
      session_id: f.session,
      created_at: now.toISOString(),
      expires_at: deadline.toISOString(),
      text_expires_at: deadline.toISOString()
    })
  )
  spool.write(msg, 'pending', deadline)
  const file = storage.tx((db) =>
    store.add(db, 'file', {
      state: 'uploading',
      message_id: msg,
      target_chat_id: f.dm,
      connection_id: 'machine',
      upload_hash: 'f'.repeat(64),
      upload_expires_at: deadline.toISOString(),
      expires_at: deadline.toISOString()
    })
  )
  const path = join(f.root, 'agents', 'files', file)
  writeFileSync(path, 'partial')
  return { ...f, ...lifecycle, queue, handoff, msg, path, text }
}

it('recovers interrupted handoffs and uploads before serving, and promptly purges consumed or orphaned text', async () => {
  const f = setup()
  f.spool.write('orphan', 'stray', new Date(+f.runtime.now() + 3600_000))
  f.recover()
  expect(f.value('SELECT state FROM agent_message')).toBe('waiting')
  expect(f.value('SELECT state FROM agent_file')).toBe('requested')
  expect(existsSync(f.path)).toBe(false)
  expect(existsSync(f.text('orphan'))).toBe(false)
  expect(existsSync(f.text(f.msg))).toBe(true)
  const picked = await f.handoff.reserve(
    f.actor,
    { ...f.caller, call: 'received', seconds: 0, resend: false },
    new AbortController().signal
  )
  expect(picked).toMatchObject([{ text: 'pending' }])
  f.handoff.settle('received', true)
  f.advance(600_001)
  f.sweep(f.runtime.now())
  expect(existsSync(f.text(f.msg))).toBe(false)
  expect(f.value('SELECT count(*) FROM agent_outcome')).toBe(1)
  f.advance(7 * 86400_000)
  f.sweep(f.runtime.now())
  expect(f.value('SELECT count(*) FROM agent_session')).toBe(0)
  expect(f.value('SELECT count(*) FROM agent_outcome')).toBe(1)
  f.advance(24 * 86400_000)
  f.sweep(f.runtime.now())
  expect(f.value('SELECT count(*) FROM agent_outcome')).toBe(0)
})

it('disables outstanding work once, preserves logins, and sends nothing at emergency switch-off', () => {
  const f = setup()
  f.runtime.config.enabled = 'off'
  f.recover()
  const epoch = f.value('SELECT epoch FROM agent_state')
  expect(f.value('SELECT state FROM agent_connection')).toBe('active')
  expect(f.value('SELECT state FROM agent_message')).toBe('cancelled')
  expect(f.value('SELECT state FROM agent_file')).toBe('cancelled')
  expect(existsSync(f.text(f.msg))).toBe(false)
  expect(f.queue).not.toHaveBeenCalled()
  f.recover()
  expect(f.value('SELECT epoch FROM agent_state')).toBe(epoch)
})

it('invalidates connections at a changed resource and refuses to resurrect authorizations from a backup', () => {
  const f = setup()
  f.runtime.config.publicUrl = 'https://replacement.invalid'
  f.recover()
  expect(f.value('SELECT state FROM agent_connection')).toBe('ended')
  expect(f.value("SELECT state FROM agent_person WHERE subject_id='owner'")).toBe('allowed')
  f.storage.tx((db) => db.exec('UPDATE agent_state SET epoch=0'))
  f.recover()
  expect(f.value("SELECT state FROM agent_person WHERE subject_id='owner'")).toBe('removed')
  expect(f.runtime.alert).toHaveBeenCalledWith('agents_keys_reset')
})

it('keeps retryable metadata but discards settled and overdue bodies, and expires questions and drafts', () => {
  const f = setup()
  f.recover()
  const now = f.runtime.now()
  const at = now.toISOString()
  const expires = new Date(+now + 60000)
  const [draft, question] = f.storage.tx((db) => {
    const id = f.store.add(db, 'draft', {
      want: 'message',
      sender_subject_id: 'owner',
      session_id: f.session,
      chat_id: f.dm,
      target_chat_id: f.dm,
      confirm_code: 'K7',
      state: 'open',
      created_at: at,
      expires_at: expires.toISOString()
    })
    const q = f.store.add(db, 'message', {
      kind: 'question',
      state: 'open',
      session_id: f.session,
      created_at: at,
      text_expires_at: expires.toISOString(),
      expires_at: expires.toISOString()
    })
    db.exec("UPDATE agent_session SET state='needs_you'")
    return [id, q] as const
  })
  for (const id of [draft, question]) f.spool.write(id, 'fixture', expires)
  f.advance(400_000)
  expect(f.sweep(f.runtime.now()).expired).toBeGreaterThanOrEqual(2)
  expect(f.value('SELECT state FROM agent_draft')).toBe('lapsed')
  expect(f.value("SELECT state FROM agent_message WHERE kind='question'")).toBe('expired')
  expect(f.value('SELECT state FROM agent_session')).toBe('idle')
  expect(f.runtime.alert).toHaveBeenCalledWith('agents_spool_overdue')
  for (const id of [draft, question]) expect(existsSync(f.text(id))).toBe(false)
})
