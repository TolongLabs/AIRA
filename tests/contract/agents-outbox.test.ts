import { createHmac } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createEndAccess } from '../../src/agents/end-access.js'
import { createMembership } from '../../src/agents/membership.js'
import { createOutbox, sweepDeliveries } from '../../src/agents/outbox.js'
import { renderList } from '../../src/agents/render.js'
import { createSpool } from '../../src/agents/spool.js'
import { createStore } from '../../src/agents/store.js'
import {
  AGENT_MOMENTS,
  type AgentMoment,
  type AgentRuntime,
  type OutboxItem,
  TEXT_TTL_MS
} from '../../src/agents/types.js'
import type { DeliverySettings } from '../../src/turn/deliver.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const key = 'fixture-key-π'
const dm = 'native-dm'
const room = 'native-room'
const report = { class: 'card', moment: 'finished', about: 'result' } as const

function fixture() {
  const root = tmpDir()
  const storage = tmpStorage({ dir: root })
  const alerts: string[] = []
  let clock = Date.parse('2032-01-01T00:00:00.000Z')
  const now = () => new Date(clock)
  const runtime: AgentRuntime = {
    root,
    storage,
    now,
    diskOk: () => true,
    enabledHere: () => true,
    log: vi.fn(),
    timeZone: 'Asia/Kuala_Lumpur',
    alert: (kind) => alerts.push(kind),
    config: { enabled: 'on', port: 9884, publicUrl: '', clientIpHeader: '', maxFileBytes: 1024, explainPerDay: 20 }
  }
  const spool = createSpool(runtime)
  const end = createEndAccess(runtime, spool)
  const store = createStore(runtime, end)
  const membership = createMembership(runtime, ['bot'])
  const settings: DeliverySettings = { muted: false }
  const lines = Object.fromEntries(AGENT_MOMENTS.map((moment) => [moment, ['First.', 'Second.']])) as Record<
    AgentMoment,
    string[]
  >
  const outbox = createOutbox(runtime, {
    store,
    spool,
    authority: createAuthority(runtime, membership),
    gatewayToken: key,
    settings: () => settings,
    mentions: () => true,
    lines: () => lines
  })
  const at = now().toISOString()
  const deadline = new Date(clock + TEXT_TTL_MS)
  const session = storage.tx((db) => {
    const chat = db.prepare("INSERT INTO chat(chat_id,wa_id,type,status,created_at) VALUES (?,?,?,'active',?)")
    chat.run('dm', dm, 'dm', at)
    chat.run('room', room, 'group', at)
    db.prepare("INSERT INTO identity(wa_id,subject_id,created_at) VALUES (?,'owner',?)").run(dm, at)
    db.prepare("INSERT INTO agent_person VALUES ('owner','allowed','dm','fixture',?)").run(at)
    db.prepare("INSERT INTO agent_client VALUES ('client','registered','codex','[]',?,?)").run(at, at)
    db.prepare(
      "INSERT INTO agent_connection VALUES ('connection','owner','client','machine','codex','fixture','active',NULL,?,?,NULL)"
    ).run(at, at)
    const session = store.checkIn(db, 'connection', {
      clientSessionId: 'fixture-key',
      name: 'private',
      project: 'project'
    }).id
    db.prepare("INSERT INTO agent_share VALUES (?,'room','shared',?)").run(session, at)
    store.add(db, 'message', {
      message_id: 'result',
      session_id: session,
      kind: 'finished',
      state: 'noted',
      created_at: at,
      expires_at: deadline.toISOString(),
      text_expires_at: deadline.toISOString()
    })
    db.prepare("INSERT INTO agent_group_post VALUES ('post',?,'room',NULL,'used',?,?)").run(
      session,
      at,
      deadline.toISOString()
    )
    return session
  })
  membership.put(room, 'Fixture Room', [{ id: 'bot' }, { id: dm }])
  spool.write('result', 'Fixture result', deadline)
  function queue(item: Omit<OutboxItem, 'chatId' | 'forSubject'>, chatId = 'dm') {
    return storage.tx((db) => outbox.queue(db, { ...item, chatId, forSubject: 'owner' }))
  }
  const slash = (body = 'Fixture reply', about?: string) =>
    queue({ class: 'reply', moment: 'slash', text: { body, deadline: new Date(clock + TEXT_TTL_MS) }, about })
  const claim = (id: string) => outbox.claim(id, now())
  function advance(ms: number) {
    clock += ms
    sweepDeliveries(runtime, now())
  }
  const state = (id: string) =>
    storage.read((db) => db.prepare('SELECT state FROM agent_outbox WHERE delivery_id=?').pluck().get(id))
  return {
    runtime,
    storage,
    spool,
    session,
    settings,
    alerts,
    at,
    deadline,
    slash,
    claim,
    now,
    advance,
    state,
    end,
    due: outbox.due,
    ack: outbox.ack,
    quoted: outbox.quoted,
    sessionless: outbox.sessionless,
    enqueue: queue
  }
}

it('renders the current quote, share and voice only after checking the owner again', () => {
  const f = fixture()
  const card = { ...report, session: f.session }
  const first = f.claim(f.enqueue(card))!
  expect(first.text).toContain('> Fixture result')
  const group = f.enqueue(card, 'room')
  expect(f.due(f.now())).toEqual([{ id: group, group: room }])
  const second = f.enqueue(card)
  f.spool.take('result', f.now())
  const text = f.claim(second)!.text
  expect(text).not.toContain('> ')
  expect(text.split('\n')[0]).not.toBe(first.text.split('\n')[0])
  const posted = f.claim(group)!
  expect(posted.mentions).toEqual([dm])
  expect(posted.text).toContain('*shared*')
  expect(posted.text).not.toMatch(/private|machine|project|Fixture result/)
  const list = f.enqueue({ class: 'reply', moment: 'slash', page: 1 }, 'room')
  const denied = f.enqueue(card, 'room')
  f.storage.tx((db) => db.exec('DELETE FROM agent_share'))
  expect(f.claim(denied)).toBeNull()
  expect(f.claim(list)?.text).toBe('*No Sessions Shared Here*')
})

it('reads the open draft and group target on claim without showing a code', () => {
  const f = fixture()
  f.storage.tx((db) =>
    db
      .prepare("INSERT INTO agent_draft VALUES ('draft',?,'owner','dm','file','room','X4','open',?,?)")
      .run(f.session, f.at, f.deadline.toISOString())
  )
  f.spool.write('draft', 'Fixture request', f.deadline)
  const text = f.claim(f.enqueue({ class: 'card', session: f.session, moment: 'confirm', about: 'draft' }))!.text
  expect(text).toContain('> Fixture request')
  expect(text).toContain('File Will Be Posted In: Fixture Room')
  expect(text).toContain('2. No, cancel')
  expect(text).not.toContain('send X4')
})

it('holds unresolved quotes and never retries an uncertain send after restart', () => {
  const f = fixture()
  const id = f.slash('🌱'.repeat(500) + 'suffix')
  const hash = createHmac('sha256', key).update('🌱'.repeat(500)).digest('hex')
  expect(f.ack(id, dm, 'confirmed', ['mid'])).toBe(false)
  expect(f.quoted(dm, 'mid', hash)).toBe('other')
  expect(f.claim(id)?.goodForMs).toBe(5000)
  expect(f.claim(id)).toBeNull()
  expect(f.ack(id, room, 'confirmed', ['mid'])).toBe(false)
  expect(f.ack(id, dm, 'confirmed', [])).toBe(false)
  expect(f.quoted(dm, 'mid', hash)).toBe('unsettled')
  expect(f.quoted(room, 'mid', hash)).toBe('other')
  f.advance(119999)
  expect(f.state(id)).toBe('claimed')
  f.advance(1)
  expect(f.spool.read(id, f.now())).toBeNull()
  expect(f.quoted(dm, 'mid', hash)).toBe('lost')
  expect(f.quoted(dm, 'mid', 'x')).toBe('other')
  expect(f.ack(id, dm, 'confirmed', ['mid'])).toBe(true)
  expect(f.quoted(dm, 'mid', 'x')).toBe('agent')
  expect(f.sessionless(dm, 'mid')).toBe(true)
  expect(f.sessionless(room, 'mid')).toBe(false)
  f.advance(3600000)
  expect(f.state(id)).toBe('unknown')
  expect(f.due(f.now())).toEqual([])
})

it('records late native ids after session removal without accepting a new send', () => {
  const f = fixture()
  const id = f.enqueue({ ...report, session: f.session })
  f.claim(id)
  f.end({ session: f.session }, 'user')
  expect(f.ack(id, dm, 'confirmed', ['late'])).toBe(true)
  expect(f.quoted(dm, 'late', '')).toBe('agent')
  expect(f.sessionless(dm, 'late')).toBe(false)
  expect(f.state(id)).toBe('unknown')
  expect(
    f.storage.read((db) => db.prepare("SELECT session_id FROM agent_native WHERE native_mid='late'").pluck().get())
  ).toBeNull()
})

it('retries only definite refusals at five bounded intervals', () => {
  const f = fixture()
  const id = f.slash()
  expect(f.ack(id, dm, 'failed', [])).toBe(false)
  for (const seconds of [5, 30, 120, 600, 1800]) {
    expect(f.claim(id)?.text).toBe('Fixture reply')
    expect(f.ack(id, dm, 'failed', ['mid'])).toBe(false)
    expect(f.ack(id, dm, 'failed', [])).toBe(true)
    expect(f.ack(id, dm, 'failed', [])).toBe(true)
    f.advance(seconds * 1000 - 1)
    expect(f.claim(id)).toBeNull()
    f.advance(1)
    // The adapter can lose the original response and retry its journal after a restart.
    expect(f.ack(id, dm, 'failed', [])).toBe(true)
    expect(f.ack(id, room, 'failed', [])).toBe(false)
    expect(f.ack(id, dm, 'confirmed', ['late'])).toBe(false)
    expect(f.state(id)).toBe('pending')
  }
  f.claim(id)
  f.ack(id, dm, 'failed', [])
  f.advance(3600000)
  expect(f.state(id)).toBe('failed')
  expect(f.alerts).toEqual(['agents_delivery_stuck'])
  expect(f.spool.read(id, f.now())).toBeNull()
})

it('holds updates through quiet hours, drops muted updates and lets replies through', () => {
  const f = fixture()
  const card = { ...report, session: f.session }
  f.settings.quietHours = { start: '00:00', end: '01:00', timeZone: 'UTC' }
  const held = f.enqueue(card)
  expect(f.due(f.now())).toEqual([])
  expect(f.claim(held)).toBeNull()
  f.advance(TEXT_TTL_MS)
  const text = f.claim(held)!.text
  expect(text).toContain('Sent 08:00')
  expect(text).not.toContain(f.at)
  expect(text).not.toContain('Fixture result')
  const muted = f.enqueue(card)
  f.settings.muted = { by: 'owner', at: f.at }
  expect(f.claim(muted)).toBeNull()
  expect(f.state(muted)).toBe('cancelled')
  expect(f.claim(f.slash())?.text).toBe('Fixture reply')
})

it('keeps missed outcomes after deletion until a confirmed list, including same-time arrivals', () => {
  const f = fixture()
  const add = (id: string) =>
    f.storage.tx((db) =>
      db.prepare("INSERT INTO agent_outcome VALUES (?,'owner','private','cancelled',?)").run(id, f.at)
    )
  add('old')
  f.end({ session: f.session }, 'user')
  const body = renderList({
    sessions: [],
    now: f.now(),
    missed: [{ session: 'private', moment: 'cancelled', time: f.at }]
  })
  const lost = f.slash(body, f.at)
  f.claim(lost)
  f.ack(lost, dm, 'unknown', [])
  const id = f.slash(body, f.at)
  add('later')
  expect(f.claim(id)?.text).toContain('*Updates You Missed*')
  const remaining = () =>
    f.storage.read((db) => db.prepare('SELECT message_id FROM agent_outcome ORDER BY rowid').pluck().all())
  expect(remaining()).toEqual(['old', 'later'])
  expect(f.ack(id, dm, 'confirmed', ['list'])).toBe(true)
  expect(f.ack(id, dm, 'confirmed', ['list'])).toBe(true)
  expect(remaining()).toEqual(['later'])
})

it('delivers a stored document and removes it on settlement', () => {
  const f = fixture()
  const path = join(f.storage.file, '..', 'agents', 'files', 'document')
  writeFileSync(path, 'abc')
  f.storage.tx((db) => {
    db.prepare(
      `INSERT INTO agent_message(message_id,session_id,kind,state,sender_subject_id,created_at,expires_at,text_expires_at)
      VALUES ('request',?,'instruction','picked_up','owner',?,?,?)`
    ).run(f.session, f.at, f.at, f.at)
    db.prepare(
      `INSERT INTO agent_file(file_id,message_id,connection_id,target_chat_id,state,bytes,name,expires_at)
      VALUES ('document','request','connection','room','stored',3,'fixture.txt',?)`
    ).run(f.deadline.toISOString())
  })
  const id = f.enqueue({ class: 'card', session: f.session, moment: 'file', fileId: 'document' }, 'room')
  expect(f.claim(id)?.file).toEqual({ name: 'fixture.txt', mime: 'text/plain', base64: 'YWJj' })
  f.ack(id, room, 'confirmed', ['file'])
  expect(existsSync(path)).toBe(false)
})

it('rejects a false pickup and clears only the outcome of a confirmed pickup', () => {
  const f = fixture()
  const card = { class: 'card', moment: 'pickedUp', session: f.session } as const
  expect(f.claim(f.enqueue({ ...card, about: 'result' }))).toBeNull()
  f.storage.tx((db) => {
    db.prepare(
      `INSERT INTO agent_message(message_id,session_id,kind,state,sender_subject_id,created_at,expires_at,text_expires_at)
      VALUES ('request',?,'instruction','picked_up','owner',?,?,?)`
    ).run(f.session, f.at, f.at, f.deadline.toISOString())
    const add = db.prepare("INSERT INTO agent_outcome VALUES (?,'owner','private','picked_up',?)")
    add.run('request', f.at)
    add.run('other', f.at)
  })
  const first = f.slash()
  f.claim(first)
  f.ack(first, dm, 'confirmed', ['used'])
  const id = f.enqueue({ ...card, about: 'request' })
  expect(f.claim(id)?.text).toContain('Picked Up')
  expect(f.ack(id, dm, 'confirmed', ['used'])).toBe(false)
  expect(f.ack(id, dm, 'confirmed', ['fresh'])).toBe(true)
  expect(f.ack(id, dm, 'failed', [])).toBe(false)
  expect(f.storage.read((db) => db.prepare('SELECT message_id FROM agent_outcome').pluck().all())).toEqual(['other'])
})

it('never renews an explanation deadline when retrying', () => {
  const f = fixture()
  const id = f.enqueue({
    class: 'reply',
    moment: 'explained',
    session: f.session,
    text: { body: 'Fixture explanation', deadline: new Date(f.now().getTime() + 4000) }
  })
  expect(f.claim(id)?.text).toBe('Fixture explanation')
  f.ack(id, dm, 'failed', [])
  f.advance(5000)
  expect(f.claim(id)).toBeNull()
  expect(f.ack(id, dm, 'failed', [])).toBe(true)
  expect(f.state(id)).toBe('cancelled')
  expect(f.spool.read(id, f.now())).toBeNull()
})

it('logs only moment, state, attempts and elapsed wait at delivery transitions', () => {
  const f = fixture()
  const first = f.slash('private canary')
  f.advance(1200)
  f.claim(first)
  f.advance(50)
  f.ack(first, dm, 'confirmed', ['private-native'])
  f.ack(first, dm, 'confirmed', ['private-native'])
  f.claim(f.slash())
  f.advance(120000)
  const events = vi.mocked(f.runtime.log).mock.calls.filter(([event]) => event === 'agents.delivery')
  expect(events.map(([, fields]) => fields)).toEqual([
    { moment: 'slash', state: 'claimed', attempts: 1, waitMs: 1200 },
    { moment: 'slash', state: 'confirmed', attempts: 1, waitMs: 1250 },
    { moment: 'slash', state: 'claimed', attempts: 1, waitMs: 0 },
    { moment: 'slash', state: 'unknown', attempts: 1, waitMs: 120000 }
  ])
})

it('frees a login cancellation but keeps a draft cancellation isolated', () => {
  const f = fixture()
  f.storage.tx((db) => {
    const add = db.prepare("INSERT INTO agent_native VALUES (?,?,NULL,?,'cancelled','owner',?,NULL)")
    const chat = db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(dm)
    add.run(chat, 'login', null, f.at)
    add.run(chat, 'draft', 'draft_fixture', f.at)
  })
  expect(f.sessionless(dm, 'login')).toBe(true)
  expect(f.sessionless(dm, 'draft')).toBe(false)
})
