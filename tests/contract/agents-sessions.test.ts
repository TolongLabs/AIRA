import { expect, it, vi } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createMembership } from '../../src/agents/membership.js'
import { createOutbox } from '../../src/agents/outbox.js'
import { createSessions } from '../../src/agents/sessions.js'
import { agentFixture } from '../support/agents.js'

function setup() {
  const f = agentFixture()
  const authority = createAuthority(f.runtime, createMembership(f.runtime, []))
  const settings = () => ({ muted: false as const })
  const outbox = createOutbox(f.runtime, {
    ...f,
    authority,
    settings,
    gatewayToken: 'fixture',
    mentions: () => true,
    lines: () => {
      throw new Error('Only render after a claim')
    }
  })
  const queue = vi.spyOn(outbox, 'queue')
  const sessions = createSessions(f.runtime, { ...f, authority, outbox: { queue }, settings })
  const report = (operationId?: string, outcome: 'finished' | 'failed' = 'finished') =>
    sessions.report(f.actor, { ...f.caller, text: 'synthetic result', outcome, operationId })
  const ask = (operationId?: string) => sessions.ask(f.actor, { ...f.caller, question: 'Which fixture?', operationId })
  return { ...f, sessions, ask, report, queue, settings }
}

it('checks the connection, keeps a stable handle and returns the right wait cap', () => {
  const f = setup()
  const input = { clientSessionId: f.caller.clientSessionId, name: 'Renamed', project: 'demo', state: 'idle' as const }
  expect(f.sessions.checkIn(f.actor, input)).toEqual({
    session: f.session,
    name: input.name,
    maxWait: 50,
    statusOnly: false
  })
  expect(f.sessions.inspect(f.actor, f.caller).maxWait).toBe(50)
  expect(() => f.sessions.checkIn({ ...f.actor, subjectId: 'peer' }, input)).toThrow()
  expect(() =>
    f.sessions.report(f.actor, { ...f.caller, clientSessionId: 'wrong-key', outcome: 'failed', text: 'test' })
  ).toThrow()
  expect(f.queue).not.toHaveBeenCalled()
})

it('returns the first result on retry, caps open questions and closes them at completion', () => {
  const f = setup()
  const a = f.ask('op-1')
  if (!('question_id' in a)) throw new Error('Missing question receipt')
  expect(f.report('op-1')).toEqual({ ...a, repeated: true })
  expect(f.ask('op-1')).toEqual({ ...a, repeated: true })
  expect(f.value('SELECT state FROM agent_session')).toBe('needs_you')
  expect(f.spool.read(a.question_id, f.runtime.now())).toBe('Which fixture?')
  f.ask()
  f.ask()
  expect(() => f.ask()).toThrow(expect.objectContaining({ code: 'too_many_questions' }))
  expect(f.report('op-2')).toEqual({ delivery: 'dm' })
  expect(f.ask('op-2')).toEqual({ delivery: 'dm', repeated: true })
  expect(f.report('op-2', 'failed')).toEqual({ delivery: 'dm', repeated: true })
  expect(f.queue).toHaveBeenCalledTimes(4)
  expect(f.value("SELECT count(*) FROM agent_message WHERE state='closed'")).toBe(3)
  expect(f.value('SELECT state FROM agent_session')).toBe('idle')
})

it('posts only the next terminal result of a confirmed share, preserving the native fallback quote', () => {
  const f = setup()
  const at = f.runtime.now()
  f.storage.tx((db) => {
    db.prepare('INSERT INTO agent_share VALUES (?,?,?,?)').run(f.session, f.group, 'Shared alias', at.toISOString())
    f.store.add(db, 'post', {
      session_id: f.session,
      chat_id: f.group,
      state: 'armed',
      origin_mid: 'quoted-request',
      created_at: at.toISOString(),
      expires_at: new Date(+at + 10000).toISOString()
    })
  })
  f.ask()
  expect(f.report('op-3', 'failed').delivery).toBe('dm_and_group')
  expect(f.value('SELECT state FROM agent_group_post')).toBe('used')
  expect(f.report().delivery).toBe('dm')
  expect(f.queue).toHaveBeenCalledTimes(4)
  expect(f.queue).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ chatId: f.group, replyTo: 'quoted-request', moment: 'failed' })
  )
})

it('does not spool hidden text, and rate limits terminal notices without hiding state changes', () => {
  const f = setup()
  f.storage.tx((db) => db.exec('UPDATE agent_session SET status_only=1'))
  for (let i = 0; i < 6; i++) expect(f.report().delivery).toBe('dm')
  expect(f.report().delivery).toBe('list_only')
  expect(f.report(undefined, 'failed').delivery).toBe('dm')
  expect(f.value('SELECT state FROM agent_session')).toBe('failed')
  f.advance(3600_001)
  expect(f.report().delivery).toBe('dm')
  const ids = f.storage.read((db) => db.prepare('SELECT message_id FROM agent_message').pluck().all()) as string[]
  for (const id of ids) expect(f.spool.read(id, f.runtime.now())).toBeNull()
})

it('checks deadlines, disk guard and per-person quotas in a single write transaction', () => {
  const f = setup()
  f.runtime.diskOk = () => false
  expect(() => f.report()).toThrow(expect.objectContaining({ code: 'unavailable' }))
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
  f.runtime.diskOk = () => true
  f.storage.tx((db) => {
    const add = db.prepare("INSERT INTO agent_event VALUES ('owner','card',?)")
    for (let i = 0; i < 30; i++) add.run(f.runtime.now().toISOString())
  })
  expect(f.report(undefined, 'failed').delivery).toBe('list_only')
  expect(() => f.ask()).toThrow(expect.objectContaining({ code: 'slow_down' }))
  expect(f.queue).not.toHaveBeenCalled()
})
