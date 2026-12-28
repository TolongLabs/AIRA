import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createMembership } from '../../src/agents/membership.js'
import { type Action, type Actor, AgentError, type AgentRuntime, TEXT_TTL_MS } from '../../src/agents/types.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const start = Date.parse('2032-01-01T00:00:00.500Z')
const stamp = start + 500
const session = 'fixture-session'
const clientSessionId = 'fixture-client-key'
const call = { do: 'call', session, clientSessionId } as const
const share = { do: 'share', session, chatId: 'room' } as const
const people = [{ id: 'bot' }, { id: 'speaker', alt: 'native-owner' }, { id: 'native-member' }]
const roles = ['owner', 'member', 'stranger', 'removed'] as const
const chats = ['dm', 'group'] as const
function speaker(subjectId = 'owner', chatType: 'dm' | 'group' = 'dm') {
  return {
    door: 'whatsapp',
    subjectId,
    chatType,
    chatId: chatType === 'dm' ? 'dm-' + subjectId : 'room',
    provenance: 'authored',
    eventAtMs: stamp
  } as const
}
function fixture() {
  const root = tmpDir()
  const storage = tmpStorage({ dir: root })
  let clock = stamp
  const disabled = new Set<string>()
  const runtime: AgentRuntime = {
    root,
    storage,
    now: () => new Date(clock),
    diskOk: () => true,
    enabledHere: (id) => !disabled.has(id),
    log: () => {},
    alert: () => {},
    config: { enabled: 'on', port: 9884, publicUrl: '', clientIpHeader: '', maxFileBytes: 1024, explainPerDay: 20 }
  }
  const membership = createMembership(runtime, ['bot'])
  const authority = createAuthority(runtime, membership)
  const at = new Date(start).toISOString()
  const expires = new Date(start + 600_000).toISOString()
  const deadline = new Date(start + TEXT_TTL_MS).toISOString()
  storage.tx((db) => {
    const chat = db.prepare("INSERT INTO chat(chat_id,wa_id,type,status,created_at) VALUES (?,?,?,'active',?)")
    const identity = db.prepare('INSERT INTO identity(wa_id,subject_id,created_at) VALUES (?,?,?)')
    chat.run('room', 'native-room', 'group', at)
    identity.run('speaker', 'unrelated', at)
    for (const role of roles) {
      chat.run('dm-' + role, 'native-' + role, 'dm', at)
      identity.run('native-' + role, role, at)
      if (role !== 'stranger')
        db.prepare("INSERT INTO agent_person VALUES (?,?,?,'fixture',?)").run(
          role,
          role === 'removed' ? 'removed' : 'allowed',
          'dm-' + role,
          at
        )
    }
    db.prepare("INSERT INTO agent_client VALUES ('client','registered','codex','[]',?,?)").run(at, at)
    for (const id of ['connection', 'other'])
      db.prepare(
        `INSERT INTO agent_connection VALUES
      (?,'owner','client',?,'codex','fixture','active',NULL,?,?,NULL)`
      ).run(id, id, at, at)
    db.prepare("INSERT INTO agent_session VALUES (?,'connection',?,'fixture','fixture','idle',0,?,?,?)").run(
      session,
      createHash('sha256').update(clientSessionId).digest('hex'),
      at,
      at,
      at
    )
    db.prepare("INSERT INTO agent_share VALUES (?,'room','fixture',?)").run(session, at)
    for (const type of chats) {
      const { chatId } = speaker('owner', type)
      db.prepare("INSERT INTO agent_draft VALUES (?,?,'owner',?,'message',?,?,'open',?,?)").run(
        type,
        session,
        chatId,
        chatId,
        type === 'dm' ? 'A1' : 'B2',
        at,
        expires
      )
      db.prepare("INSERT INTO agent_native VALUES (?,'card',?,?,'confirm','owner',?,NULL)").run(
        chatId,
        session,
        type,
        at
      )
      db.prepare(
        `INSERT INTO agent_outbox(delivery_id,class,chat_id,session_id,about,moment,for_subject_id,state,
        created_at,not_before,text_expires_at) VALUES (?,'card',?,?,?,'confirm','owner','pending',?,?,?)`
      ).run(type, chatId, session, type, at, at, deadline)
    }
  })
  const put = (list: { id: string; alt?: string }[] = people) => membership.put('native-room', 'fixture', list)
  put()
  const check = (actor: Actor, action: Action) => storage.tx((db) => authority.check(db, actor, action))
  const deny = (actor: Actor, action: Action) => expect(() => check(actor, action)).toThrow(AgentError)
  const person = (id: string) => storage.read((db) => authority.person(db, id))
  const has = () => storage.read((db) => membership.has(db, 'room', 'owner', 600_000))
  return {
    storage,
    check,
    deny,
    person,
    has,
    put,
    membership,
    disabled,
    advance: (ms: number) => {
      clock += ms
    }
  }
}

for (const role of roles) {
  for (const type of chats) {
    it(`fixture ${role} in ${type} checks each action and provenance`, () => {
      const { check, deny } = fixture()
      const actor = speaker(role, type)
      const allowed = role === 'owner' || role === 'member'
      const owner = role === 'owner'
      const dm = type === 'dm'
      const cases: [Action, boolean][] = [
        [call, false],
        [{ do: 'link' }, allowed && dm],
        [{ do: 'manage' }, allowed && dm],
        [{ do: 'list' }, allowed],
        [share, owner && dm],
        [{ do: 'draft', session }, owner],
        [{ do: 'answer', session }, owner],
        [{ do: 'explain', session }, owner],
        [{ do: 'confirm', draft: type }, owner],
        [{ do: 'deliver', delivery: type }, owner]
      ]
      for (const [action, ok] of cases) {
        if (ok) check(actor, action)
        else deny(actor, action)
        for (const provenance of ['forwarded', 'unknown', 'transcript', undefined] as const)
          deny({ ...actor, provenance }, action)
        const turn = { ...actor, door: 'turn', provenance: undefined } as const
        if (ok && (action.do === 'list' || action.do === 'draft')) check(turn, action)
        else deny(turn, action)
      }
    })
  }
}

it('binds the handle and client key to one active fixture connection', () => {
  const { check, deny, storage } = fixture()
  const actor = { door: 'mcp', connectionId: 'connection', subjectId: 'owner', app: 'codex' } as const
  check(actor, call)
  for (const role of ['member', 'removed', 'stranger']) deny({ ...actor, subjectId: role }, call)
  deny({ ...actor, connectionId: 'other' }, call)
  deny(actor, { ...call, clientSessionId: 'other-key' })
  expect(() => check(actor, { ...call, session: 'missing' })).toThrow(
    expect.objectContaining({ code: 'unknown_session' })
  )
  expect(() => check({ ...actor, connectionId: 'other' }, call)).toThrow(
    expect.objectContaining({ code: 'unknown_session' })
  )
  expect(() => check(actor, { ...call, clientSessionId: 'other-key' })).toThrow(
    expect.objectContaining({ code: 'session_mismatch' })
  )
  deny(actor, { do: 'list' })
  storage.tx((db) => {
    db.exec("UPDATE agent_connection SET state='ended', ended_at=created_at,end_reason='user'")
    deny(actor, call)
    deny(speaker(), { do: 'draft', session })
  })
})

it('requires a fresh whole second stamp, matching chat, open draft and exact quoted fixture card', () => {
  const { check, deny, storage, advance } = fixture()
  const actor = { ...speaker(), quotedMid: 'card' }
  const action = { do: 'confirm', draft: 'dm' } as const
  check(actor, action)
  for (const eventAtMs of [undefined, stamp - 1000, stamp - 1, stamp + 1000, NaN]) deny({ ...actor, eventAtMs }, action)
  deny({ ...actor, quotedMid: 'other' }, action)
  deny(actor, { ...action, draft: 'group' })
  storage.tx((db) => db.exec("UPDATE agent_native SET about='group'"))
  deny(actor, action)
  storage.tx((db) => db.exec("UPDATE agent_draft SET state='cancelled' WHERE draft_id='group'"))
  deny(speaker('owner', 'group'), { do: 'confirm', draft: 'group' })
  advance(600_000)
  deny(speaker(), action)
})

it('keeps the fixture core identity and latches conflicting bridge evidence', () => {
  const { storage, person, put, has } = fixture()
  expect(person('speaker')).toBe('owner')
  expect(storage.read((db) => db.prepare("SELECT subject_id FROM identity WHERE wa_id='speaker'").pluck().get())).toBe(
    'unrelated'
  )
  put([{ id: 'bot' }, { id: 'speaker', alt: 'native-member' }])
  put()
  expect(person('speaker')).toBe(null)
  expect(has()).toBe(false)
  storage.tx((db) => db.exec("UPDATE identity SET subject_id='owner' WHERE wa_id='speaker'"))
  expect(person('speaker')).toBe(null)
})

it('requires fresh fixture membership for shares and claims and invalidates malformed snapshots', () => {
  const { check, deny, advance, put, has, membership } = fixture()
  const group = speaker('owner', 'group')
  const claim = { do: 'deliver', delivery: 'group' } as const
  advance(9999)
  check(group, claim)
  advance(1)
  deny(group, claim)
  check(speaker(), share)
  advance(590_000)
  deny(speaker(), share)
  expect(has()).toBe(null)
  expect(membership.put('room', 'fixture', people)).toBe(false)
  for (const list of [
    [],
    [{ id: 'native-owner' }],
    [...people, { id: ' ' }],
    [...people, { id: 'fixture', alt: '' }]
  ]) {
    put()
    expect(has()).toBe(true)
    put(list)
    expect(has()).toBe(null)
    deny(speaker(), share)
    deny(group, claim)
  }
})

it('rechecks fixture share, active group and bound DM inside the caller transaction', () => {
  const { storage, deny, disabled } = fixture()
  const group = speaker('owner', 'group')
  const action = { do: 'answer', session } as const
  disabled.add('dm-owner')
  deny(group, action)
  disabled.clear()
  disabled.add('room')
  deny(speaker(), share)
  disabled.clear()
  deny({ ...speaker(), chatId: 'dm-member' }, action)
  storage.tx((db) => {
    db.exec('DELETE FROM agent_share')
    deny(group, action)
    deny(group, { do: 'deliver', delivery: 'group' })
    db.exec("UPDATE chat SET status='pending' WHERE chat_id='room'")
    deny(speaker(), share)
    db.exec("UPDATE agent_person SET dm_chat_id='dm-member' WHERE subject_id='owner'")
    deny(speaker(), action)
  })
})

it('allows opaque fixture recipients only safe replies without a session', () => {
  const { storage, check, deny } = fixture()
  const actor = speaker('opaque', 'group')
  const claim = { do: 'deliver', delivery: 'group' } as const
  storage.tx((db) => {
    db.exec(`UPDATE agent_outbox SET class='reply',session_id=NULL,about=NULL,for_subject_id='opaque',moment='slash'`)
    check(actor, claim)
    db.exec("UPDATE agent_outbox SET moment='notOwner'")
    check(actor, claim)
    db.exec("UPDATE agent_outbox SET moment='explained'")
    deny(actor, claim)
  })
})

it('checks the fixture target group on a DM confirmation and again on the result', () => {
  const { storage, check, deny, advance, put } = fixture()
  const card = { do: 'deliver', delivery: 'dm' } as const
  const result = { do: 'deliver', delivery: 'group' } as const
  const group = speaker('owner', 'group')
  const confirm = { do: 'confirm', draft: 'dm' } as const
  storage.tx((db) =>
    db.exec(`
    UPDATE agent_draft SET want='group_post',target_chat_id='room' WHERE draft_id='dm';
    UPDATE agent_outbox SET moment='finished',about=NULL WHERE delivery_id='group'
  `)
  )
  check(speaker(), card)
  check(speaker(), confirm)
  check(group, result)
  advance(10_000)
  deny(speaker(), card)
  deny(group, result)
  put([{ id: 'bot' }, { id: 'native-member' }])
  deny(speaker(), confirm)
  deny(group, result)
  put()
  storage.tx((db) => db.exec('DELETE FROM agent_share'))
  deny(speaker(), card)
  deny(speaker(), confirm)
  deny(group, result)
})

it('requires a stored fixture file for this connection and fresh group proof', () => {
  const { storage, check, deny, advance } = fixture()
  const group = speaker('owner', 'group')
  const claim = { do: 'deliver', delivery: 'group' } as const
  storage.tx((db) =>
    db.exec(`
    INSERT INTO agent_message(message_id,session_id,kind,state,sender_subject_id,created_at,expires_at,text_expires_at)
      SELECT 'request',session_id,'instruction','picked_up','owner',created_at,expires_at,expires_at
      FROM agent_draft WHERE draft_id='group';
    INSERT INTO agent_file(file_id,message_id,connection_id,target_chat_id,state,expires_at)
      SELECT 'fixture-file',message_id,'connection','room','stored',expires_at FROM agent_message;
    UPDATE agent_outbox SET moment='file',file_id='fixture-file',about=NULL WHERE delivery_id='group'
  `)
  )
  check(group, claim)
  storage.tx((db) => db.exec("UPDATE agent_file SET connection_id='other'"))
  deny(group, claim)
  storage.tx((db) => db.exec("UPDATE agent_file SET connection_id='connection'"))
  advance(10_000)
  deny(group, claim)
})

it('invalidates a fixture alias when new evidence points to a stranger', () => {
  const { put, person } = fixture()
  put([{ id: 'bot' }, { id: 'speaker', alt: 'native-stranger' }])
  expect(person('speaker')).toBe(null)
  expect(person('native-owner')).toBe('owner')
})
