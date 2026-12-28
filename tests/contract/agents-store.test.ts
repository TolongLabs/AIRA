import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createEndAccess, recoverEpoch } from '../../src/agents/end-access.js'
import { createSpool } from '../../src/agents/spool.js'
import { createStore } from '../../src/agents/store.js'
import { type AgentRuntime, type EndScope, TEXT_TTL_MS } from '../../src/agents/types.js'
import { openDatabase } from '../../src/storage/database.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const input = { clientSessionId: 'synthetic-key', name: 'Synthetic', project: 'fixture' }
function fixture() {
  const root = tmpDir()
  const storage = tmpStorage({ dir: root })
  let clock = Date.parse('2032-01-01T00:00:00.000Z')
  const runtime: AgentRuntime = {
    root,
    storage,
    now: () => new Date(clock),
    diskOk: () => true,
    enabledHere: () => true,
    log: vi.fn(),
    alert: vi.fn(),
    config: { enabled: 'on', port: 9884, publicUrl: '', clientIpHeader: '', maxFileBytes: 1024, explainPerDay: 20 }
  }
  const spool = createSpool(runtime)
  const end = createEndAccess(runtime, spool)
  recoverEpoch(runtime, end)
  const store = createStore(runtime, end)
  const at = runtime.now().toISOString()
  const deadline = new Date(clock + TEXT_TTL_MS)
  const expires = deadline.toISOString()
  const id = storage.tx((db) => {
    db.prepare("INSERT INTO agent_person VALUES ('subject','allowed','dm','fixture',?)").run(at)
    db.prepare("INSERT INTO agent_client VALUES ('client','registered','codex','[]',?,?)").run(at, at)
    db.prepare(
      `INSERT INTO agent_connection VALUES
      ('conn','subject','client','fixture','codex','fixture','active',NULL,?,?,NULL)`
    ).run(at, at)
    db.prepare("INSERT INTO agent_token VALUES (?,'conn','access',?,?,NULL)").run('a'.repeat(64), at, expires)
    const { id } = store.checkIn(db, 'conn', input)
    db.prepare("INSERT INTO agent_share VALUES (?,'group','fixture',?)").run(id, at)
    return id
  })
  const path = (...parts: string[]) => join(root, 'agents', ...parts)
  const value = (sql: string) => storage.read((db) => db.prepare(sql).pluck().get())
  const draft = {
    session_id: id,
    sender_subject_id: 'subject',
    chat_id: 'dm',
    target_chat_id: 'group',
    want: 'file',
    confirm_code: 'X2',
    state: 'open',
    created_at: at,
    expires_at: expires
  }
  const message = {
    session_id: id,
    kind: 'instruction',
    state: 'waiting',
    sender_subject_id: 'subject',
    origin_chat_id: 'group',
    created_at: at,
    expires_at: expires,
    text_expires_at: expires
  }
  function work() {
    for (const key of ['draft', 'msg', 'held', 'reply']) spool.write(key, 'synthetic', deadline)
    writeFileSync(path('files', 'upload'), 'fixture', { mode: 0o600 })
    storage.tx((db) => {
      store.add(db, 'draft', { ...draft, draft_id: 'draft' })
      store.add(db, 'message', { ...message, message_id: 'msg' })
      store.add(db, 'message', { ...message, message_id: 'held', state: 'reserved', reserved_by: 'fixture' })
      store.add(db, 'file', {
        file_id: 'upload',
        connection_id: 'conn',
        message_id: 'msg',
        target_chat_id: 'dm',
        state: 'uploading',
        upload_hash: 'b'.repeat(64),
        expires_at: expires
      })
      store.add(db, 'post', { session_id: id, chat_id: 'group', state: 'armed', created_at: at, expires_at: expires })
      for (const state of ['pending', 'failed', 'claimed']) {
        store.add(db, 'delivery', {
          state,
          session_id: id,
          class: 'card',
          chat_id: 'group',
          moment: 'file',
          for_subject_id: 'subject',
          created_at: at,
          not_before: at,
          text_expires_at: expires
        })
      }
      store.add(db, 'delivery', {
        delivery_id: 'reply',
        state: 'failed',
        class: 'reply',
        about: 'draft',
        chat_id: 'dm',
        moment: 'slash',
        for_subject_id: 'subject',
        created_at: at,
        not_before: at,
        text_expires_at: expires
      })
      store.add(db, 'login', {
        client_id: 'client',
        redirect_uri: 'fixture',
        code_challenge: 'fixture',
        cookie_hash: 'c'.repeat(64),
        machine: 'fixture',
        link_code: 'X222',
        state: 'issued',
        subject_id: 'subject',
        grant_hash: 'd'.repeat(64),
        created_at: at,
        expires_at: expires
      })
    })
  }
  return {
    runtime,
    storage,
    store,
    spool,
    end,
    id,
    path,
    deadline,
    value,
    work,
    message,
    draft,
    advance: (ms: number) => {
      clock += ms
    }
  }
}

it('binds a stable handle, keeps the question and status flag, and drops shares on project change', async () => {
  const f = fixture()
  f.work()
  f.storage.tx((db) => {
    db.prepare('UPDATE agent_session SET status_only=1').run()
    f.store.add(db, 'message', {
      ...f.message,
      sender_subject_id: null,
      origin_chat_id: null,
      kind: 'question',
      state: 'open'
    })
    expect(f.store.sessions(db, { subjectId: 'subject', sharedIn: 'group' })).toHaveLength(1)
    const row = f.store.checkIn(db, 'conn', { ...input, name: 'X\u0301e\u0301', project: 'other', state: 'idle' })
    expect(row).toMatchObject({ id: f.id, name: 'X\u0301é', statusOnly: true, state: 'needs_you', shares: [] })
    expect(f.store.sessions(db, { subjectId: 'subject', sharedIn: 'group' })).toHaveLength(0)
    expect(existsSync(f.path('text', 'msg'))).toBe(true)
  })
  await Promise.resolve()
  expect(existsSync(f.path('text', 'msg'))).toBe(false)
  expect(f.value('SELECT client_key FROM agent_session')).toBe(
    createHash('sha256').update(input.clientSessionId).digest('hex')
  )
  expect(f.value("SELECT count(*) FROM agent_message WHERE state='cancelled'")).toBe(2)
})

it('uses the label alphabet and limits before registration', () => {
  const f = fixture()
  f.storage.tx((db) => {
    for (const name of ['*spoof*', 'hi@speaker', 'task: ask', 'a'.repeat(41), '\u202etest', ' [note] ', 'note\n']) {
      expect(() => f.store.checkIn(db, 'conn', { ...input, name })).toThrow(
        expect.objectContaining({ code: 'name_invalid' })
      )
    }
    for (const clientSessionId of ['short', 'x'.repeat(129), 'bad/session', 'bad session']) {
      expect(() => f.store.checkIn(db, 'conn', { ...input, clientSessionId })).toThrow()
    }
    expect(f.store.checkIn(db, 'conn', { ...input, name: '修复 / C++ #4 (a_b).' }).name).toBe('修复 / C++ #4 (a_b).')
  })
})

it('rejects paths, controls, disallowed owners and a full recent session list', () => {
  const f = fixture()
  f.storage.tx((db) => {
    for (const project of ['..', 'test/x', 'test\\x', '']) {
      expect(() => f.store.checkIn(db, 'conn', { ...input, project })).toThrow()
    }
    expect(() => f.store.checkIn(db, 'conn', { ...input, name: 'x\ny' })).toThrow()
    for (let i = 1; i < 30; i++) f.store.checkIn(db, 'conn', { ...input, clientSessionId: 'fixture' + i })
    const add = () => f.store.checkIn(db, 'conn', { ...input, clientSessionId: 'replacement' })
    expect(add).toThrow('Session limit')
    f.advance(86_400_000)
    add()
    expect(f.store.session(db, f.id)).toBeNull()
    expect(f.store.sessions(db, { subjectId: 'subject' })).toHaveLength(30)
    db.prepare("UPDATE agent_person SET state='removed'").run()
    expect(f.store.sessions(db, { subjectId: 'subject' })).toHaveLength(0)
    expect(add).toThrow('Connection unavailable')
  })
})

it('guards transitions and fields, reserves codes and refuses a twenty-first waiting message', () => {
  const f = fixture()
  f.storage.tx((db) => {
    const id = f.store.add(db, 'draft', f.draft)
    expect(f.store.move(db, 'draft', id, 'open', 'confirmed')).toBe(true)
    expect(f.store.move(db, 'draft', id, 'open', 'cancelled')).toBe(false)
    expect(f.store.move(db, 'draft', id, 'confirmed', 'open')).toBe(false)
    expect(() => f.store.add(db, 'draft', f.draft)).toThrow()
    expect(() => f.store.add(db, 'message', { ...f.message, 'x) VALUES (1)': 1 })).toThrow('Invalid field')
    for (let i = 0; i < 20; i++) f.store.add(db, 'message', f.message)
    expect(() => f.store.add(db, 'message', f.message)).toThrow('Waiting message limit')
  })
})

const scopes: EndScope[] = [
  { share: { session: 'fixture', chatId: 'group' } },
  { session: 'fixture' },
  { connection: 'conn' },
  { person: 'subject' },
  'cards',
  'everything'
]
function scopeFor(scope: EndScope, id: string): EndScope {
  if (typeof scope === 'string') return scope
  if ('share' in scope) return { share: { session: id, chatId: 'group' } }
  return 'session' in scope ? { session: id } : scope
}
it.each(scopes)('ends %j with no retry or remaining upload', (scope) => {
  const f = fixture()
  f.work()
  f.end(scopeFor(scope, f.id), 'operator')
  expect(f.value("SELECT count(*) FROM agent_outbox WHERE state IN ('pending','failed','claimed')")).toBe(0)
  expect(f.value("SELECT count(*) FROM agent_outcome WHERE outcome='cancelled'")).toBe(2)
  expect(f.value("SELECT count(*) FROM agent_group_post WHERE state='armed'")).toBe(0)
  expect(f.value('SELECT state FROM agent_draft')).toBe('cancelled')
  expect(f.value('SELECT count(*) FROM agent_file WHERE upload_hash IS NOT NULL')).toBe(0)
  expect(existsSync(f.path('files', 'upload'))).toBe(false)
  expect(f.storage.tx((db) => f.store.move(db, 'delivery', 'reply', 'failed', 'pending'))).toBe(false)
  expect(() =>
    f.storage.tx((db) => f.store.add(db, 'draft', { ...f.draft, session_id: null, state: 'cancelled' }))
  ).toThrow()
  if (scope === 'everything' || (typeof scope !== 'string' && ('connection' in scope || 'person' in scope))) {
    expect(f.value('SELECT count(*) FROM agent_token')).toBe(0)
    expect(f.value('SELECT state FROM agent_connection')).toBe('ended')
  }
  f.storage.check()
})

it.each(scopes)('recovers an interrupted %j before serving', (scope) => {
  const f = fixture()
  f.work()
  expect(() =>
    f.storage.tx(() => {
      f.end(scopeFor(scope, f.id), 'operator')
      throw new Error('synthetic interruption')
    })
  ).toThrow('synthetic interruption')
  expect(f.value('SELECT epoch FROM agent_state')).toBe(0)
  expect(existsSync(f.path('text', 'msg'))).toBe(true)
  recoverEpoch(f.runtime, f.end)
  expect(f.value('SELECT count(*) FROM agent_session')).toBe(0)
  expect(f.value('SELECT grant_hash FROM agent_login')).toBeNull()
  expect(f.value('SELECT state FROM agent_person')).toBe('removed')
  expect(f.value("SELECT count(*) FROM agent_outbox WHERE state IN ('pending','failed')")).toBe(0)
})

it.each(['unshare', 'remove'])('revokes restored access from a backup immediately before %s', async (action) => {
  const f = fixture()
  f.work()
  const backup = join(f.runtime.root, 'backup.db')
  await f.storage.backup(backup)
  if (action === 'remove')
    f.end({ person: 'subject' }, 'operator', (db) => {
      db.prepare("UPDATE agent_person SET state='removed'").run()
    })
  else f.end({ share: { session: f.id, chatId: 'group' } }, 'user')
  const storage = openDatabase(backup)
  try {
    const runtime = { ...f.runtime, storage }
    const end = createEndAccess(runtime, createSpool(runtime))
    recoverEpoch(runtime, end)
    const counter = readFileSync(f.path('epoch'), 'utf8')
    recoverEpoch(runtime, end)
    expect(readFileSync(f.path('epoch'), 'utf8')).toBe(counter)
    storage.read((db) => {
      expect(db.prepare('SELECT state FROM agent_person').pluck().get()).toBe('removed')
      expect(db.prepare('SELECT grant_hash FROM agent_login').pluck().get()).toBeNull()
      expect(db.prepare('SELECT count(*) FROM agent_share').pluck().get()).toBe(0)
      expect(db.prepare('SELECT count(*) FROM agent_token').pluck().get()).toBe(0)
    })
  } finally {
    storage.close()
  }
})

it('resets on a missing counter and recovers a failed change', () => {
  const f = fixture()
  expect(() =>
    f.end({ session: f.id }, 'user', () => {
      throw new Error('fixture failure')
    })
  ).toThrow('fixture failure')
  expect(f.value('SELECT epoch FROM agent_state')).toBe(0)
  expect(readFileSync(f.path('epoch'), 'utf8')).toBe('1')
  unlinkSync(f.path('epoch'))
  recoverEpoch(f.runtime, f.end)
  expect(f.value('SELECT state FROM agent_connection')).toBe('ended')
})

it('writes private files, takes once, and refuses disk pressure, traversal and duplicate writes', () => {
  const f = fixture()
  f.spool.write('text', 'synthetic', f.deadline)
  for (const dir of [f.path(), f.path('text'), f.path('files')]) expect(statSync(dir).mode & 0o777).toBe(0o700)
  for (const file of [f.path('epoch'), f.path('text', 'text')]) expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(() => f.spool.write('../epoch', 'fixture', f.deadline)).toThrow()
  expect(() => f.spool.write('text', 'replacement', f.deadline)).toThrow()
  expect(f.spool.take('text', f.runtime.now())).toBe('synthetic')
  expect(f.spool.take('text', f.runtime.now())).toBeNull()
  f.runtime.diskOk = () => false
  expect(() => f.spool.write('blocked', 'fixture', f.deadline)).toThrow('unavailable')
  f.runtime.diskOk = () => true
  writeFileSync(f.path('files', 'large'), '')
  truncateSync(f.path('files', 'large'), 200 * 1024 * 1024)
  expect(() => f.spool.write('blocked', 'fixture', f.deadline)).toThrow('unavailable')
})

it('purges by the original deadline, including after restart and a wall clock rollback', () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  try {
    const f = fixture()
    f.spool.write('orphan', 'fixture', f.deadline)
    f.spool.write('fixed', 'fixture', new Date(f.deadline.getTime() + 86_400_000))
    f.spool.write('short', 'fixture', new Date(f.runtime.now().getTime() + 60000))
    const spool = createSpool(f.runtime)
    const keep = new Set(['short', 'fixed'])
    expect(spool.sweep(keep, f.runtime.now())).toBe(1)
    f.advance(60000)
    expect(spool.take('short', f.runtime.now())).toBeNull()
    f.advance(-30000)
    vi.advanceTimersByTime(TEXT_TTL_MS)
    expect(spool.sweep(keep, f.runtime.now())).toBe(1)
    expect(existsSync(f.path('text', 'fixed'))).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it('sweeps after a committed cancellation even when cleanup was interrupted', () => {
  const f = fixture()
  f.work()
  const end = createEndAccess(f.runtime, {
    ...f.spool,
    remove: () => {
      throw new Error('synthetic failure')
    }
  })
  end({ session: f.id }, 'user')
  expect(f.runtime.alert).toHaveBeenCalledWith('agents_spool_overdue')
  expect(f.value('SELECT count(*) FROM agent_session')).toBe(0)
  expect(f.value('SELECT epoch FROM agent_state')).toBe(1)
  end({ session: f.id }, 'user')
  expect(f.value('SELECT epoch FROM agent_state')).toBe(1)
  writeFileSync(f.path('files', 'orphan'), 'fixture', { mode: 0o600 })
  const restarted = createSpool(f.runtime)
  expect(restarted.sweep(new Set(), f.runtime.now())).toBe(5)
  expect(existsSync(f.path('files', 'orphan'))).toBe(false)
})

it('rejects future timestamps on restart and never reads a deadline twice', () => {
  const f = fixture()
  f.spool.write('future', 'synthetic', f.deadline)
  f.advance(-1000)
  expect(createSpool(f.runtime).sweep(new Set(['future']), f.runtime.now())).toBe(1)
  f.advance(1000)
  f.spool.write('expired', 'synthetic', f.deadline)
  f.advance(TEXT_TTL_MS)
  expect(f.spool.read('expired', f.runtime.now())).toBeNull()
  f.advance(-60000)
  expect(f.spool.read('expired', f.runtime.now())).toBeNull()
})
