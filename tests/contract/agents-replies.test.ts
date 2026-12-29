import { expect, it, vi } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createMembership } from '../../src/agents/membership.js'
import { createOutbox } from '../../src/agents/outbox.js'
import { createReplies } from '../../src/agents/replies.js'
import {
  AGENT_MOMENTS,
  type AgentMoment,
  type AgentsService,
  type InboundEvent,
  TEXT_TTL_MS
} from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

function fixture(group = false) {
  const f = agentFixture()
  const { runtime, storage, store, spool, session, value } = f
  const membership = createMembership(runtime, ['bot'])
  const authority = createAuthority(runtime, membership)
  const lines = Object.fromEntries(AGENT_MOMENTS.map((m) => [m, ['Fixture line.']])) as Record<AgentMoment, string[]>
  const outbox = createOutbox(runtime, {
    store,
    spool,
    authority,
    settings: () => ({ muted: false }),
    mentions: () => true,
    gatewayToken: 'fixture-key',
    lines: () => lines
  })
  const waiting = vi.fn(() => false)
  const replies = createReplies(runtime, { store, spool, authority, outbox, waiting })
  const chatId = group ? f.group : f.dm
  const chatType: InboundEvent['kind'] = group ? 'group' : 'dm'
  const chat = group ? 'fixture@g.us' : 'owner@lid'
  const speaker = { subjectId: 'owner', chatId, chatType }
  if (group) {
    membership.put(chat, 'Fixture room', [{ id: 'bot' }, { id: 'owner@lid' }])
    storage.tx((db) =>
      db
        .prepare("INSERT INTO agent_share VALUES (?,?,'visible run',?)")
        .run(session, chatId, runtime.now().toISOString())
    )
  }
  function prepare(input: Partial<Parameters<AgentsService['prepare']>[2]> = {}) {
    return storage.tx((db) =>
      replies.prepare(
        db,
        { door: 'turn', ...speaker },
        {
          session: group ? 'visible run' : 'fixture run',
          want: 'message',
          instruction: 'synthetic task',
          ...input
        }
      )
    )
  }
  let seq = 0
  function reply(text: string, quotedMid?: string, overrides: Partial<InboundEvent> = {}) {
    const event: InboundEvent = {
      kind: chatType,
      chat,
      sender: 'owner@lid',
      mid: 'input-' + ++seq,
      text,
      quotedMid,
      eventAtMs: +runtime.now(),
      provenance: 'authored',
      mentionsBot: false,
      ...overrides
    }
    return storage.tx((db) =>
      replies.reply(
        db,
        {
          door: 'whatsapp',
          ...speaker,
          provenance: 'authored',
          quotedMid: event.quotedMid,
          eventAtMs: event.eventAtMs
        },
        event
      )
    )
  }
  function native(moment: string, about: string, mid = 'native') {
    storage.tx((db) =>
      db
        .prepare("INSERT INTO agent_native VALUES (?,?,?,?,?,'owner',?,NULL)")
        .run(chatId, mid, session, about, moment, runtime.now().toISOString())
    )
  }
  const code = () => String(value("SELECT confirm_code FROM agent_draft WHERE state='open'"))
  return { ...f, prepare, reply, native, code, outbox, waiting, chat }
}

it('accepts a casual DM decision once, after the card arrived, without showing a code', () => {
  const f = fixture()
  f.prepare()
  const card = f.outbox.claim(f.outbox.due(f.runtime.now())[0]!.id, f.runtime.now())!
  expect(card.text).toContain('1. Yes, send it\n2. No, cancel')
  expect(card.text).not.toContain(f.code())
  f.advance(1000)
  f.reply('yes')
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
  expect(f.outbox.ack(card.id, f.chat, 'confirmed', ['shown'])).toBe(true)
  f.advance(1000)
  expect(f.reply('  YeS,   please send it!!  ')).toBe(true)
  expect(f.reply('yep')).toBe(false)
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(1)
})

function show(f: ReturnType<typeof fixture>) {
  const card = f.outbox.claim(f.outbox.due(f.runtime.now())[0]!.id, f.runtime.now())!
  expect(f.outbox.ack(card.id, f.chat, 'confirmed', ['shown'])).toBe(true)
  f.advance(1000)
}

it.each([
  '1',
  '1. Yes, send it',
  'yeah 👍',
  'YES!',
  'yeSSS',
  'Sure, send it',
  'go ahead',
  'ok',
  'please do it',
  '👍🏽',
  '✅',
  'boleh',
  'yes pls 🙏'
])('accepts a clear file request decision %s', (reply) => {
  const f = fixture()
  f.prepare({ want: 'file' })
  show(f)
  expect(f.reply(reply)).toBe(true)
  expect(f.value("SELECT count(*) FROM agent_file WHERE state='requested'")).toBe(1)
})

it.each([
  '2',
  '2. No, cancel',
  'no 👎',
  'NO thanks!',
  'cancel it',
  'nah',
  'NO, CANCEL',
  'don’t send it',
  'batal',
  '👎',
  '❌'
])('cancels the quoted draft with %s', (reply) => {
  const f = fixture()
  f.prepare()
  show(f)
  expect(f.reply(reply, 'shown')).toBe(true)
  expect(f.value('SELECT state FROM agent_draft')).toBe('cancelled')
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
})

it('never guesses, edits, or arms a post on an unrelated or mixed reply', () => {
  const f = fixture(true)
  f.prepare({ session: 'visible run', want: 'next_result_here', instruction: undefined })
  show(f)
  expect(f.reply('yes')).toBe(false)
  for (const text of [
    'yes?',
    'maybe',
    'no, yes',
    'not yet',
    '1 2',
    'go ahead but wait',
    'send typo',
    'edit: text',
    '2 yes',
    '1 no',
    'no 👍',
    'yes 👎'
  ]) {
    expect(f.reply(text, 'shown')).toBe(true)
  }
  expect(f.value("SELECT count(*) FROM agent_outbox WHERE reason='unclear_draft'")).toBe(12)
  expect(f.value('SELECT count(*) FROM agent_draft')).toBe(1)
  expect(f.value('SELECT count(*) FROM agent_group_post')).toBe(0)
  expect(f.reply('sure', 'shown')).toBe(true)
  expect(f.value("SELECT count(*) FROM agent_group_post WHERE state='armed'")).toBe(1)
})

it('keeps ordinary answers with their question and ignores uncertain or stale drafts', () => {
  const f = fixture()
  f.prepare()
  show(f)
  f.native('question', 'another', 'question')
  expect(f.reply('yes', 'question')).toBe(true)
  expect(f.value('SELECT state FROM agent_draft')).toBe('open')
  expect(f.reply('yes but later', 'shown')).toBe(true)
  expect(f.reply('yes', 'missing')).toBe(false)
  expect(f.reply('1', 'shown', { eventAtMs: +f.runtime.now() - 1000 })).toBe(true)
  expect(f.value("SELECT count(*) FROM agent_outbox WHERE reason='unclear_draft'")).toBe(2)
  expect(f.value('SELECT count(*) FROM agent_draft')).toBe(1)
  f.advance(600000)
  expect(f.reply('yes', 'shown')).toBe(false)
  expect(f.reply('send it')).toBe(false)
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(1)
})

it('still accepts legacy codes after creation and preserves the original text deadline', () => {
  const f = fixture()
  const start = +f.runtime.now()
  const draft = f.prepare()
  expect(draft).toEqual({ status: 'ready', draftId: f.value('SELECT about FROM agent_outbox') })
  const delivery = f.outbox.due(f.runtime.now())[0]!
  const card = f.outbox.claim(delivery.id, f.runtime.now())!
  const code = f.code()
  expect(code).toMatch(/^[A-Z]\d$/)
  expect(card.text).not.toContain('send ' + code)
  expect(f.outbox.ack(card.id, f.chat, 'confirmed', ['shown'])).toBe(true)
  const send = 'send ' + code
  expect(() => f.reply(send, 'shown')).toThrow()
  f.advance(60000)
  expect(() => f.reply(send, 'other')).toThrow()
  expect(() => f.reply(send, 'shown', { eventAtMs: undefined })).toThrow()
  expect(() => f.reply(send, 'shown', { eventAtMs: start + 61000 })).toThrow()
  expect(() => f.reply(send, 'shown', { provenance: 'forwarded' })).toThrow()
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
  expect(f.reply(send, 'shown')).toBe(true)
  expect(() => f.reply(send, 'shown')).toThrow()
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(1)
  const id = String(f.value("SELECT about FROM agent_outbox WHERE moment='saved'"))
  expect(f.spool.read(id, f.runtime.now())).toBe('synthetic task')
  expect(f.value('SELECT text_expires_at FROM agent_message')).toBe(new Date(start + TEXT_TTL_MS).toISOString())
  expect(f.value('SELECT count(reason) FROM agent_outbox')).toBe(0)
})

it('replaces wording with a fresh code and cancels once', () => {
  const f = fixture()
  f.prepare()
  const old = f.code()
  const card = f.outbox.claim(f.outbox.due(f.runtime.now())[0]!.id, f.runtime.now())!
  f.outbox.ack(card.id, f.chat, 'confirmed', ['native'])
  f.advance(1000)
  f.reply('Edit: synthetic edit', 'native')
  const code = f.code()
  expect(code).not.toBe(old)
  expect(f.spool.read(String(f.value("SELECT draft_id FROM agent_draft WHERE state='open'")), f.runtime.now())).toBe(
    'synthetic edit'
  )
  f.advance(1000)
  expect(() => f.reply('send ' + old)).toThrow()
  expect(() => f.reply('cancel ' + code, 'native')).toThrow()
  f.reply('cancel ' + code)
  expect(() => f.reply('send ' + code)).toThrow()
  expect(f.value("SELECT count(*) FROM agent_draft WHERE state='cancelled'")).toBe(2)
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
})

it('limits matching to shared labels and arms one group post with a fallback quote', () => {
  const f = fixture(true)
  for (const session of ['test', 'fixture run', 'missing']) {
    expect(() => f.prepare({ session })).toThrow(expect.objectContaining({ code: 'not_shared_here' }))
  }
  f.prepare({ session: 'VISIB', want: 'next_result_here', instruction: undefined })
  const card = f.outbox.claim(f.outbox.due(f.runtime.now())[0]!.id, f.runtime.now())!
  expect(card.text).toContain('visible run')
  expect(card.text).not.toMatch(/fixture run|test-box/)
  f.advance(1000)
  const send = 'send ' + f.code()
  f.reply(send, undefined, { mid: 'anchor' })
  expect(() => f.reply(send)).toThrow()
  expect(f.value("SELECT origin_mid FROM agent_group_post WHERE state='armed' AND chat_id=?", f.group)).toBe('anchor')
  expect(f.value("SELECT count(*) FROM agent_outbox WHERE moment='groupNext'")).toBe(1)
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
})

it('rolls back the file, instruction and code on a failed receipt, then retries once', () => {
  const f = fixture(true)
  f.prepare({ want: 'file', fileTo: 'here' })
  f.advance(1000)
  const send = 'send ' + f.code()
  vi.spyOn(f.outbox, 'queue').mockImplementationOnce(() => {
    throw new Error('fixture fault')
  })
  expect(() => f.reply(send)).toThrow(expect.objectContaining({ code: 'unavailable' }))
  expect(f.value('SELECT state FROM agent_draft')).toBe('open')
  expect(f.value('SELECT count(*) FROM agent_file')).toBe(0)
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
  f.waiting.mockReturnValue(true)
  f.reply(send)
  expect(
    f.value(
      `SELECT count(*) FROM agent_file f JOIN agent_message m USING(message_id)
    WHERE f.state='requested' AND f.expires_at=m.expires_at AND f.target_chat_id=? AND f.connection_id='machine'`,
      f.group
    )
  ).toBe(1)
  expect(f.value("SELECT count(*) FROM agent_outbox WHERE moment='saved'")).toBe(0)
})

it('answers once after durable storage, then treats a later reply as a new instruction', () => {
  const f = fixture()
  const at = f.runtime.now().toISOString()
  const expires = new Date(+f.runtime.now() + TEXT_TTL_MS).toISOString()
  f.storage.tx((db) =>
    f.store.add(db, 'message', {
      message_id: 'question',
      session_id: f.session,
      kind: 'question',
      state: 'open',
      created_at: at,
      expires_at: expires,
      text_expires_at: expires
    })
  )
  f.native('question', 'question')
  f.runtime.diskOk = () => false
  expect(() => f.reply('synthetic answer', 'native')).toThrow()
  expect(f.value("SELECT state FROM agent_message WHERE message_id='question'")).toBe('open')
  f.runtime.diskOk = () => true
  f.reply('synthetic answer', 'native')
  f.reply('synthetic followup', 'native')
  expect(f.value("SELECT state FROM agent_message WHERE message_id='question'")).toBe('answered')
  expect(f.value("SELECT question_id FROM agent_message WHERE kind='answer'")).toBe('question')
  expect(f.value("SELECT count(*) FROM agent_message WHERE kind='instruction'")).toBe(1)
})

it('routes only a bounded explanation phrase to the owner DM', () => {
  const f = fixture(true)
  f.native('failed', 'result')
  expect(f.reply('ordinary')).toBe(false)
  expect(f.reply('AIRA, EXPLAIN THIS in synthetic terms', 'native')).toEqual({
    messageId: 'result',
    request: 'in synthetic terms',
    dmChatId: f.dm
  })
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
  f.reply('explain thisword', 'native')
  expect(f.value('SELECT kind FROM agent_message')).toBe('instruction')
})

it('counts reserved messages before writing and charges draft limits over a rolling day', () => {
  const f = fixture()
  f.native('saved', 'previous')
  for (let i = 0; i < 20; i++) f.reply('synthetic item', 'native')
  f.storage.tx((db) => db.exec("UPDATE agent_message SET state='reserved',reserved_by='call' WHERE state='waiting'"))
  expect(() => f.reply('overflow', 'native')).toThrow(expect.objectContaining({ code: 'slow_down' }))
  f.storage.tx((db) => {
    const insert = db.prepare("INSERT INTO agent_event VALUES ('owner','draft',?)")
    for (let i = 0; i < 100; i++) insert.run(f.runtime.now().toISOString())
  })
  f.advance(23 * 3600000 + 1000)
  expect(() => f.prepare()).toThrow(expect.objectContaining({ code: 'slow_down' }))
  f.advance(3600000)
  expect(f.prepare().status).toBe('ready')
})

it('offers only matching names and resolves a unique project in the DM', () => {
  const f = fixture()
  f.storage.tx((db) =>
    f.store.checkIn(db, 'machine', { clientSessionId: 'fixture-two', name: 'fixture batch', project: 'sample' })
  )
  const result = f.prepare({ session: 'fixture' })
  expect(result).toEqual({ status: 'which', options: expect.arrayContaining(['fixture run', 'fixture batch']) })
  expect(f.value('SELECT count(*) FROM agent_draft')).toBe(0)
  f.prepare({ session: 'TEST' })
  expect(f.value('SELECT session_id FROM agent_draft')).toBe(f.session)
  f.advance(600000)
  expect(() => f.reply('send ' + f.code())).toThrow()
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
})

it('defaults group file requests to the DM and refuses a code after unsharing', () => {
  const f = fixture(true)
  f.prepare({ want: 'file' })
  f.advance(1000)
  f.reply('send ' + f.code())
  expect(f.value('SELECT target_chat_id FROM agent_file')).toBe(f.dm)
  f.prepare({ want: 'file', fileTo: 'here' })
  f.advance(1000)
  f.storage.tx((db) => db.prepare('DELETE FROM agent_share WHERE session_id=?').run(f.session))
  expect(() => f.reply('send ' + f.code())).toThrow()
  expect(f.value('SELECT count(*) FROM agent_file')).toBe(1)
  expect(f.value("SELECT count(*) FROM agent_draft WHERE state='open'")).toBe(1)
})
