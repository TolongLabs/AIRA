import { expect, it, vi } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createCommands } from '../../src/agents/commands.js'
import { createMembership } from '../../src/agents/membership.js'
import { createLogin } from '../../src/agents/oauth.js'
import { createOutbox } from '../../src/agents/outbox.js'
import { AGENT_MOMENTS, AgentError, type AgentMoment, TEXT_TTL_MS } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

function fixture() {
  const f = agentFixture()
  const { runtime, storage, spool, store, dm, group } = f
  const membership = createMembership(runtime, ['bot'])
  const refresh = () => membership.put('fixture@g.us', 'Fixture Room', [{ id: 'bot' }, { id: 'owner@lid' }])
  refresh()
  const authority = createAuthority(runtime, membership)
  const login = createLogin(runtime, f.endAccess)
  const lines = () =>
    Object.fromEntries(AGENT_MOMENTS.map((m) => [m, [m + ' one', m + ' two']])) as Record<AgentMoment, string[]>
  const outbox = createOutbox(runtime, {
    store,
    spool,
    authority,
    lines,
    gatewayToken: 'fixture',
    settings: () => ({ muted: false }),
    mentions: () => true
  })
  const endAccess = vi.fn(f.endAccess)
  const run = createCommands(runtime, { store, authority, membership, login, outbox, endAccess, lines })
  let sequence = 0
  function send(text: string, kind: 'dm' | 'group' = 'dm', subjectId = 'owner') {
    const mid = 'synthetic-' + ++sequence
    return storage.tx((db) =>
      run(
        db,
        { door: 'whatsapp', provenance: 'authored', chatType: kind, chatId: kind === 'dm' ? dm : group, subjectId },
        {
          kind,
          chat: kind === 'dm' ? 'owner@lid' : 'fixture@g.us',
          sender: 'owner@lid',
          mid,
          text,
          provenance: 'authored',
          mentionsBot: false
        }
      )
    )
  }
  function last() {
    const row = storage.read((db) =>
      db
        .prepare<
          [],
          {
            id: string
            moment: string
            chat_id: string
            about: string | null
            variant: number | null
            page: number | null
            text_expires_at: string
            reason: string | null
          }
        >("SELECT *,delivery_id AS id FROM agent_outbox WHERE class='reply' ORDER BY rowid DESC LIMIT 1")
        .get()
    )!
    return { ...row, body: spool.read(row.id, runtime.now()) }
  }
  function dmReply(text: string) {
    expect(send(text)).toBe(true)
    return last().body
  }
  const at = runtime.now().toISOString()
  function pending() {
    storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO agent_login(login_id,state,client_id,redirect_uri,resource,code_challenge,
      cookie_hash,machine,link_code,created_at,expires_at) VALUES('synthetic','coded','app','fixture',?,'fixture',?,'test-box','7K4P',?,?)`
        )
        .run(runtime.config.publicUrl + '/mcp', 'a'.repeat(64), at, new Date(+runtime.now() + 600000).toISOString())
    )
  }
  function waiting() {
    storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO agent_message(message_id,session_id,kind,state,sender_subject_id,created_at,expires_at,text_expires_at)
      VALUES('waiting',?,'instruction','waiting','owner',?,?,?)`
        )
        .run(
          f.session,
          at,
          new Date(+runtime.now() + 23 * 3600000).toISOString(),
          new Date(+runtime.now() + TEXT_TTL_MS).toISOString()
        )
    )
  }
  return { ...f, send, dmReply, refresh, last, pending, waiting, endAccess, outbox, at }
}

it('isolates leading commands and whole login tokens', () => {
  const f = fixture()
  for (const input of [
    'ordinary',
    '/other /dev',
    '/devtool',
    'prefix/dev',
    'yes baby',
    'link 7K4P now',
    'maybe no 7K4P',
    'yes 7K'
  ])
    expect(f.send(input)).toBe(false)
  expect(f.send('link 7K4P', 'group')).toBe(false)
  expect(f.value('SELECT count(*) FROM agent_outbox')).toBe(0)
  expect(f.dmReply('  /DEV help')).toContain('Your Agent Commands')
  expect(f.last()).toMatchObject({
    chat_id: f.dm,
    reason: null,
    text_expires_at: new Date(+f.runtime.now() + TEXT_TTL_MS).toISOString()
  })
  expect(f.dmReply('/dev share 1 from A')).toContain('I Did Not Get That')
})

it('leaves questions in chat even with a current list and a valid command at the end', () => {
  const f = fixture()
  f.dmReply('/dev')
  for (const text of [
    'hi what does /dev status-only mean',
    'what does /DEV status-only 1',
    'how do I share? /dev share 1 to A',
    'explain\n/dev forget 1',
    'explain /dev disconnect test-box',
    'show me /dev help'
  ]) {
    expect(f.send(text), text).toBe(false)
    expect(f.send(text, 'group'), text).toBe(false)
  }
  expect(f.dmReply('/dev share 1 to A')).toContain('Session Shared')
  expect(f.dmReply('/dev status-only 1')).toContain('Status Only Is On')
})

it('shows generic DM help for incomplete commands and questions without sharing or forgetting', () => {
  const f = fixture()
  const help = f.dmReply('/dev help')
  expect(help).not.toContain('Fixture Room')
  f.dmReply('/dev')
  for (const text of ['/dev status-only', '/dev share', '/dev forget 1?', '/dev? share 1 to A', '/dev share 1 to A？'])
    expect(f.dmReply(text), text).toBe(help)
  expect(f.dmReply('/dev share 1 to A')).toContain('Session Shared')
  expect(f.dmReply('/dev help')).toBe(help)
  f.send('/dev help', 'group')
  expect(f.last().body).toBe('*Use That In Our DM*')
})

it('keeps unknown speakers out of lists, management and login', () => {
  const f = fixture()
  f.pending()
  f.send('/dev', 'dm', 'unknown')
  expect(f.last().body).toContain('Not Available To You Yet')
  f.send('/dev help', 'group', 'unknown')
  expect(f.last().body).toBe('*No Sessions Shared Here*')
  f.send('link 7K4P', 'dm', 'unknown')
  expect(f.last()).toMatchObject({ moment: 'notAllowed', body: null })
  expect(f.value('SELECT state FROM agent_login')).toBe('coded')
  expect(f.value('SELECT count(*) FROM agent_listing')).toBe(0)
})

it('warns about a twin and unverified app before approval and rejects replay', () => {
  const f = fixture()
  f.pending()
  const body = f.dmReply('Link 7k4p')
  for (const part of [
    'connect ',
    'Codex',
    'You Already Have A `test-box`',
    'Unverified',
    '`yes 7K4P` Only If You Started This On Your Computer Just Now'
  ])
    expect(body).toContain(part)
  expect(f.dmReply('yes 7K4P')).toContain('Connected · `test-box`')
  expect(f.last().body).toContain('Press Finish In Your Browser')
  expect(f.value('SELECT state FROM agent_login')).toBe('approved')
  expect(f.dmReply('yes 7k4p')).toContain('That Code Is Not Valid Now')
  const first = f.last()
  expect(first.variant).not.toBeNull()
  f.dmReply('link 7K4P')
  expect(f.last().variant).not.toBe(first.variant)
  expect(f.last().reason).toBeNull()
})

it.each(['`%`', '```%```', '*%*', '_%_', '~%~', '*_%_*'])('accepts login replies formatted as %s', (style) => {
  const f = fixture()
  f.pending()
  expect(f.dmReply(style.replace('%', 'link 7K4P'))).toContain('`yes 7K4P`')
  expect(f.dmReply(style.replace('%', 'yes 7K4P'))).toContain('Connected')
  expect(f.value('SELECT state FROM agent_login')).toBe('approved')
})

// The gateway helper holds sign-in codes with its own copy of this grammar. Change both together.
it('reads a login reply with any JavaScript white space, and no other separator', () => {
  const f = fixture()
  f.pending()
  for (const space of ['\u00a0', '\u1680', '\u2003', '\u2028', '\u202f', '\u205f', '\u3000', '\ufeff'])
    expect(f.send(`${space}link${space}0AAA${space}`), JSON.stringify(space)).toBe(true)
  for (const other of ['\u001c', '\u0085', '\u180e', '\u200b'])
    expect(f.send(`link${other}0AAA`), JSON.stringify(other)).toBe(false)
})

it('accepts a login reply with only the code formatted', () => {
  const f = fixture()
  f.pending()
  f.dmReply('link `7K4P`')
  expect(f.dmReply('no *7K4P*')).toContain('Not Connected')
  expect(f.send('`yes please`')).toBe(false)
  expect(f.send('`yes 7K4P` is what I sent')).toBe(false)
})

it('denies a claimed login and rolls back a claim if queuing fails', () => {
  const f = fixture()
  f.pending()
  vi.spyOn(f.outbox, 'queue').mockImplementationOnce(() => {
    throw new Error('fixture failure')
  })
  expect(() => f.send('link 7K4P')).toThrow(AgentError)
  expect(f.value('SELECT state FROM agent_login')).toBe('coded')
  f.send('link 7K4P')
  expect(f.dmReply('no 7K4P')).toContain('Not Connected')
  expect(f.value('SELECT state FROM agent_login')).toBe('denied')
})

it('builds group lists at claim and never creates a group snapshot', () => {
  const f = fixture()
  f.send('/dev page 2', 'group')
  expect(f.last()).toMatchObject({ page: 2, body: null, chat_id: f.group })
  f.send('/dev forget 1', 'group')
  expect(f.last().body).toContain('Use That In Our DM')
  expect(f.value('SELECT count(*) FROM agent_listing')).toBe(0)
  f.dmReply('/dev')
  f.dmReply('/dev share 1 to A')
  f.send('/dev', 'group')
  const id = f.last().id
  f.dmReply('/dev unshare 1 from A')
  expect(f.outbox.claim(id, f.runtime.now())?.text).toBe('*No Sessions Shared Here*')
})

it('checks membership and enablement again and cancels a pending group post through endAccess', () => {
  const f = fixture()
  expect(f.dmReply('/dev')).toContain('A. Fixture Room')
  expect(f.dmReply('/dev share 1 to B')).toContain('No Group B')
  f.advance(600000)
  expect(f.dmReply('/dev share 1 to A')).toContain('Not In That Group')
  f.runtime.enabledHere = (id) => id !== f.group
  expect(f.dmReply('/dev share 1 to A')).toContain('Agents Are Off')
  f.runtime.enabledHere = () => true
  f.refresh()
  expect(f.dmReply('/dev share 1 to a')).toContain('Session Shared')
  expect(f.dmReply('/dev share 1 to A')).toContain('Already Shared')
  f.storage.tx((db) =>
    db
      .prepare("INSERT INTO agent_group_post VALUES('post',?,?,NULL,'armed',?,?)")
      .run(f.session, f.group, f.at, new Date(+f.runtime.now() + 60000).toISOString())
  )
  expect(f.dmReply('/dev unshare 1 from A')).toContain('Cancelled: 1 Group Post')
  expect(f.endAccess).toHaveBeenCalledWith({ share: { session: f.session, chatId: f.group } }, 'user')
  expect(f.dmReply('/dev unshare 1 from A')).toContain('Was Not Shared')
})

it('keeps the rendered page numbers through check-ins and never substitutes a deleted session', () => {
  const f = fixture()
  f.storage.tx((db) => {
    for (let i = 1; i <= 20; i++) {
      f.advance(1000)
      f.store.checkIn(db, 'machine', { clientSessionId: 'synthetic-' + i, name: 'run ' + i, project: 'fixture' })
    }
  })
  expect(f.dmReply('/dev')).toContain('1. *run 20*')
  f.advance(1000)
  f.storage.tx((db) =>
    f.store.checkIn(db, 'machine', { clientSessionId: f.caller.clientSessionId, name: 'updated', project: 'test' })
  )
  expect(f.dmReply('/dev page 2')).toContain('21. *updated*')
  expect(f.dmReply('/dev status-only 21')).toContain('Status Only Is On')
  expect(f.value('SELECT status_only FROM agent_session WHERE session_id=?', f.session)).toBe(1)
  expect(f.dmReply('/dev status-only 21 off')).toContain('Status Only Is Off')
  expect(f.value('SELECT status_only FROM agent_session WHERE session_id=?', f.session)).toBe(0)
  f.dmReply('/dev forget 1')
  expect(f.dmReply('/dev forget 1')).toContain('No Session 1')
  expect(f.dmReply('/dev status-only 2')).toContain('*run 19*')
  f.advance(30 * 60000)
  expect(f.dmReply('/dev forget 2')).toContain('That List Is Old')
  expect(f.dmReply('/dev page 2')).toContain('That List Is Old')
})

it('shows a chronological prefix and acknowledges only the displayed outcomes', () => {
  const f = fixture()
  f.runtime.timeZone = 'Asia/Kuala_Lumpur'
  f.storage.tx((db) => {
    const add = db.prepare("INSERT INTO agent_outcome VALUES(?,'owner',?,'picked_up',?)")
    for (let i = 150; i >= 0; i--)
      add.run('message-' + i, 'synthetic update ' + i, new Date(+f.runtime.now() - (150 - i) * 1000).toISOString())
  })
  const body = f.dmReply('/dev')!
  expect(body).toContain('synthetic update 0* · 📨 Picked Up 08:57')
  expect(body.indexOf('update 0*')).toBeLessThan(body.indexOf('update 1*'))
  expect(body.length).toBeLessThanOrEqual(3900)
  const shown = body.match(/synthetic update /g)!.length
  const { id, about } = f.last()
  expect(about).toBe(new Date(+f.runtime.now() - (151 - shown) * 1000).toISOString())
  const delivery = f.outbox.claim(id, f.runtime.now())!
  expect(f.outbox.ack(id, delivery.chat, 'confirmed', ['synthetic-mid'])).toBe(true)
  expect(f.value('SELECT count(*) FROM agent_outcome')).toBe(151 - shown)
})

it('distinguishes an empty connection from setup and reports deleted messages', () => {
  const f = fixture()
  f.waiting()
  expect(f.dmReply('/dev data')).toContain('Waiting Messages: 1')
  expect(f.dmReply('/dev forget 1')).toContain('That List Is Old')
  f.dmReply('/dev')
  expect(f.dmReply('/dev forget 1')).toContain('Waiting Messages: 1 Deleted')
  expect(f.endAccess).toHaveBeenCalledWith({ session: f.session }, 'user')
  const signedIn = f.dmReply('/dev')
  expect(signedIn).toContain('No Sessions Yet')
  expect(signedIn).toContain('`test-box` · Codex\n└ Signed In. No Session Checked In')
  expect(f.dmReply('/dev disconnect absent')).toContain('No Machine "absent"')
  expect(f.dmReply('/dev disconnect test-box')).toContain('Machine Disconnected')
  expect(f.dmReply('/dev')).toContain('https://fixture.invalid/mcp')
})

it('disconnects all apps on the exact machine for this subject alone', () => {
  const f = fixture()
  f.waiting()
  f.storage.tx((db) => {
    const add = db.prepare(
      "INSERT INTO agent_connection VALUES (?,?,'app','test-box',?,'fixture','active',NULL,?,?,NULL)"
    )
    add.run('second', 'owner', 'opencode', f.at, f.at)
    add.run('other', 'peer', 'codex', f.at, f.at)
  })
  const body = f.dmReply('/dev disconnect test-box')
  expect(body).toContain('Agents: Codex, OpenCode')
  expect(body).toContain('Sessions Removed: 1')
  expect(body).toContain('Waiting Messages: 1 Deleted')
  expect(f.value("SELECT count(*) FROM agent_connection WHERE end_reason='user'")).toBe(2)
  expect(f.value("SELECT subject_id FROM agent_connection WHERE state='active'")).toBe('peer')
})

it('drops the signed-in apps before it drops a missed update', () => {
  const f = fixture()
  f.storage.tx((db) => {
    db.prepare('DELETE FROM agent_session').run()
    const add = db.prepare("INSERT INTO agent_outcome VALUES(?,'owner',?,'cancelled',?)")
    for (let i = 0; i < 58; i++) add.run('message-' + i, String(i).padStart(40, 'x'), f.runtime.now().toISOString())
  })
  const crowded = f.dmReply('/dev')!
  expect(crowded.match(/x{38}/g)).toHaveLength(58)
  expect(crowded).not.toContain('Signed In')
  expect(f.last().about).toBe(f.runtime.now().toISOString())
  f.storage.tx((db) => db.prepare('DELETE FROM agent_outcome').run())
  expect(f.dmReply('/dev')).toContain('Signed In')
})

it('shows all twenty sessions, not the app hints, when no update is waiting', () => {
  const f = fixture()
  f.storage.tx((db) => {
    db.prepare('DELETE FROM agent_session').run()
    const connect = db.prepare(
      "INSERT INTO agent_connection VALUES (?,'owner','app',?,'codex','fixture','active',NULL,?,?,NULL)"
    )
    connect.run('full', 'm'.repeat(64), f.at, f.at)
    for (const id of ['spare-1', 'spare-2', 'spare-3', 'spare-4', 'spare-5', 'spare-6'])
      connect.run(id, id.padEnd(64, 'y'), f.at, f.at)
    for (let i = 0; i < 20; i++)
      f.store.checkIn(db, 'full', {
        clientSessionId: 'crowd-session-' + i,
        name: 'n'.repeat(40),
        project: 'p'.repeat(40),
        state: 'idle'
      })
  })
  f.advance(10 * 60000)
  f.refresh()
  const body = f.dmReply('/dev')!
  expect(body.length).toBeLessThanOrEqual(3900)
  expect(body.match(/\d+\. \*n/g)).toHaveLength(20)
  expect(body).not.toContain('Signed In')
})

it('shows the oldest batch of 68 cancellations with an empty connection, then acknowledges it', () => {
  const f = fixture()
  f.storage.tx((db) => {
    db.prepare('DELETE FROM agent_session').run()
    const add = db.prepare("INSERT INTO agent_outcome VALUES(?,'owner',?,'cancelled',?)")
    for (let i = 0; i < 68; i++) add.run('message-' + i, String(i).padStart(31, 'x'), f.at)
    add.run('later', 'later one', new Date(+f.runtime.now() + 1000).toISOString())
  })
  const body = f.dmReply('/dev')!
  expect(body.length).toBeLessThanOrEqual(3900)
  expect(body.match(/x{29}/g)).toHaveLength(68)
  expect(f.last().about).toBe(f.at)
})
