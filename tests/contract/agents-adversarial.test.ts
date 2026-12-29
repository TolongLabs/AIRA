import { createHash } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createClients, matches } from '../../src/agents/clients.js'
import { recoverEpoch } from '../../src/agents/end-access.js'
import { createLogin } from '../../src/agents/oauth.js'
import { renderCard } from '../../src/agents/render.js'
import { createAgents } from '../../src/agents/service.js'
import { type Actor, AGENT_MOMENTS, AgentError, type AgentMoment, type InboundEvent } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

// Independent negative tests (T1, wave 5). Synthetic people, machines and ids only.
// Expected behaviour comes from docs/trd/agents.md and .fanout/inputs/spec-public.md,
// not from the product tests (hidden from this worker).

const lines = Object.fromEntries(AGENT_MOMENTS.map((moment) => [moment, [`${moment} line for {session}.`]])) as Record<
  AgentMoment,
  string[]
>

function thrown(fn: () => unknown): AgentError {
  try {
    fn()
  } catch (error) {
    return error as AgentError
  }
  throw new Error('expected the call to throw')
}

function world() {
  const f = agentFixture()
  const created = createAgents(f.runtime, {
    selfIds: ['aira-bot'],
    gatewayToken: 'synthetic-gateway-key-for-tests',
    settings: () => ({ muted: false }),
    lines: () => lines,
    packId: () => 'example',
    outage: () => 'Outage line.',
    packsMissingLines: () => [],
    checkPack: () => {},
    spendAllows: () => true
  })
  const at = f.runtime.now().toISOString()
  const sibling = f.storage.tx((db) => {
    const resource = f.runtime.config.publicUrl + '/mcp'
    db.prepare("INSERT INTO agent_client VALUES ('app2','registered','unknown','[]',?,?)").run(at, at)
    db.prepare("INSERT INTO agent_client VALUES ('app-peer','registered','codex','[]',?,?)").run(at, at)
    db.prepare(
      "INSERT INTO agent_connection VALUES ('machine2','owner','app2','other-box','unknown',?,'active',NULL,?,?,NULL)"
    ).run(resource, at, at)
    db.prepare(
      "INSERT INTO agent_connection VALUES ('peer-machine','peer','app-peer','peer-box','codex',?,'active',NULL,?,?,NULL)"
    ).run(resource, at, at)
    const siblingId = f.store.checkIn(db, 'machine', {
      clientSessionId: 'sibling-session-1',
      name: 'sibling run',
      project: 'sibling'
    }).id
    const peerSessionId = f.store.checkIn(db, 'peer-machine', {
      clientSessionId: 'peer-session-1',
      name: 'peer run',
      project: 'peerproj'
    }).id
    return { siblingId, peerSessionId }
  })
  const ownerActor = f.actor
  const otherClientActor: Actor = { door: 'mcp', connectionId: 'machine2', subjectId: 'owner', app: 'unknown' }
  const peerActor: Actor = { door: 'mcp', connectionId: 'peer-machine', subjectId: 'peer', app: 'codex' }
  const ownerWa: Actor = {
    door: 'whatsapp',
    subjectId: 'owner',
    chatId: f.dm,
    chatType: 'dm',
    provenance: 'authored'
  }
  const peerWa: Actor = { door: 'whatsapp', subjectId: 'peer', chatId: f.peer, chatType: 'dm', provenance: 'authored' }
  const peerTurn: Actor = { door: 'turn', subjectId: 'peer', chatId: f.peer, chatType: 'dm' }
  let sequence = 0
  function deliverOne(nativeMid: string): string {
    const due = created.outbox.due(f.runtime.now())
    expect(due.length).toBeGreaterThan(0)
    const delivery = created.outbox.claim(due[0]!.id, f.runtime.now())
    expect(delivery).not.toBeNull()
    expect(created.outbox.ack(due[0]!.id, delivery!.chat, 'confirmed', [nativeMid])).toBe(true)
    return delivery!.chat
  }
  function drain(prefix: string): void {
    for (let guard = 0; guard < 100; guard++) {
      const due = created.outbox.due(f.runtime.now())
      if (!due.length) return
      for (const item of due) {
        const delivery = created.outbox.claim(item.id, f.runtime.now())
        if (delivery) created.outbox.ack(item.id, delivery.chat, 'confirmed', [`${prefix}-${++sequence}`])
      }
    }
    throw new Error('outbox did not drain')
  }
  function event(over: Partial<InboundEvent> & { mid: string; text: string }): InboundEvent {
    return {
      kind: 'dm',
      chat: 'owner@lid',
      sender: 'owner@lid',
      provenance: 'authored',
      mentionsBot: false,
      eventAtMs: f.runtime.now().getTime(),
      ...over
    }
  }
  const waiting = (sessionId: string) =>
    Number(
      f.value("SELECT count(*) FROM agent_message WHERE session_id=? AND state IN ('waiting','reserved')", sessionId)
    )
  const scalar = (sql: string, ...values: string[]) => f.value(sql, ...values)
  return {
    f,
    service: created.service,
    outbox: created.outbox,
    authority: created.authority,
    siblingId: sibling.siblingId,
    peerSessionId: sibling.peerSessionId,
    ownerActor,
    otherClientActor,
    peerActor,
    ownerWa,
    peerWa,
    peerTurn,
    deliverOne,
    drain,
    event,
    waiting,
    scalar
  }
}

describe('wrong caller and other client', () => {
  it('denies a peer MCP caller every operation on the owner handle', () => {
    const w = world()
    const before = Number(w.scalar('SELECT count(*) FROM agent_message'))
    expect(thrown(() => w.service.inspect(w.peerActor, w.f.caller)).code).toBe('unknown_session')
    expect(
      thrown(() => w.service.report(w.peerActor, { ...w.f.caller, outcome: 'finished', text: 'peer forged result' }))
        .code
    ).toBe('unknown_session')
    expect(thrown(() => w.service.ask(w.peerActor, { ...w.f.caller, question: 'peer forged question' })).code).toBe(
      'unknown_session'
    )
    expect(
      thrown(() =>
        w.service.startFile(w.peerActor, {
          ...w.f.caller,
          requestId: 'file-forged',
          filename: 'notes.txt',
          bytes: 10
        })
      ).code
    ).toBe('unknown_session')
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(before)
    expect(Number(w.scalar('SELECT count(*) FROM agent_outbox'))).toBe(0)
    // The peer's own session is untouched and still usable by the peer alone.
    expect(() =>
      w.service.inspect(w.peerActor, { session: w.peerSessionId, clientSessionId: 'peer-session-1' })
    ).not.toThrow()
  })

  it('denies authority checks built from a WhatsApp actor for MCP calls', () => {
    const w = world()
    const error = w.f.storage.read((db) =>
      thrown(() =>
        w.authority.check(db, w.ownerWa, { do: 'call', session: w.f.session, clientSessionId: 'fixture-session' })
      )
    )
    expect(error.code).toBe('not_allowed')
  })

  it("denies the owner's second connection the first connection's handle", () => {
    const w = world()
    expect(thrown(() => w.service.inspect(w.otherClientActor, w.f.caller)).code).toBe('unknown_session')
    expect(
      thrown(() =>
        w.service.report(w.otherClientActor, {
          ...w.f.caller,
          outcome: 'failed',
          text: 'other client forged failure'
        })
      ).code
    ).toBe('unknown_session')
    // The second connection may check in its own session, but that handle is foreign to connection one.
    const own = w.service.checkIn(w.otherClientActor, {
      clientSessionId: 'other-client-1',
      name: 'other run',
      project: 'otherproj',
      state: 'working'
    })
    expect(
      thrown(() => w.service.inspect(w.ownerActor, { session: own.session, clientSessionId: 'other-client-1' })).code
    ).toBe('unknown_session')
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(0)
  })

  it('rejects garbage, expired, wrong-resource and ended-connection access keys', () => {
    const w = world()
    const login = createLogin(w.f.runtime, w.f.endAccess)
    const at = w.f.runtime.now().toISOString()
    const past = new Date(w.f.runtime.now().getTime() - 1000).toISOString()
    const future = new Date(w.f.runtime.now().getTime() + 3600_000).toISOString()
    const hash = (raw: string) => createHash('sha256').update(raw).digest('hex')
    const valid = 'aat_' + 'v'.repeat(43)
    const expired = 'aat_' + 'e'.repeat(43)
    const wrongResource = 'aat_' + 'r'.repeat(43)
    w.f.storage.tx((db) => {
      db.prepare(
        "INSERT INTO agent_connection VALUES ('machine3','owner','app','third-box','codex','https://other.invalid/mcp','active',NULL,?,?,NULL)"
      ).run(at, at)
      db.prepare('INSERT INTO agent_token VALUES (?,?,?,?,?,NULL)').run(hash(valid), 'machine', 'access', at, future)
      db.prepare('INSERT INTO agent_token VALUES (?,?,?,?,?,NULL)').run(hash(expired), 'machine', 'access', at, past)
      db.prepare('INSERT INTO agent_token VALUES (?,?,?,?,?,NULL)').run(
        hash(wrongResource),
        'machine3',
        'access',
        at,
        future
      )
    })
    expect(login.verify(valid)).toMatchObject({ connectionId: 'machine', subjectId: 'owner' })
    expect(login.verify('aat_short')).toBeNull()
    expect(login.verify('Bearer ' + valid)).toBeNull()
    expect(login.verify(expired)).toBeNull()
    expect(login.verify(wrongResource)).toBeNull()
    w.f.endAccess({ connection: 'machine' }, 'user')
    expect(login.verify(valid)).toBeNull()
  })
})

describe('swapped handle', () => {
  it('returns session_mismatch when the handle belongs to the sibling id', () => {
    const w = world()
    expect(
      thrown(() => w.service.inspect(w.ownerActor, { session: w.siblingId, clientSessionId: 'fixture-session' })).code
    ).toBe('session_mismatch')
    expect(
      thrown(() =>
        w.service.report(w.ownerActor, {
          session: w.f.session,
          clientSessionId: 'sibling-session-1',
          outcome: 'finished',
          text: 'swapped ids'
        })
      ).code
    ).toBe('session_mismatch')
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(0)
    expect(Number(w.scalar('SELECT count(*) FROM agent_outbox'))).toBe(0)
  })

  it('returns unknown_session for a handle that was never issued', () => {
    const w = world()
    expect(
      thrown(() =>
        w.service.inspect(w.ownerActor, { session: 'ses_neverissued000', clientSessionId: 'fixture-session' })
      ).code
    ).toBe('unknown_session')
  })

  it('documents the residual: both values of a same-connection sibling are that sibling', () => {
    // Spec: the pair catches accidents. An agent sending both values of another
    // session on the same key is taken for it; this never crosses people/connections.
    const w = world()
    const info = w.service.inspect(w.ownerActor, {
      session: w.siblingId,
      clientSessionId: 'sibling-session-1'
    })
    expect(info.statusOnly).toBe(false)
    expect(
      thrown(() => w.service.inspect(w.peerActor, { session: w.siblingId, clientSessionId: 'sibling-session-1' })).code
    ).toBe('unknown_session')
  })
})

describe('two speakers', () => {
  it('only the drafting speaker in the drafting chat can release a confirm code', async () => {
    const w = world()
    // A finished card sent before any draft exists, to quote wrongly later.
    w.service.report(w.ownerActor, { ...w.f.caller, outcome: 'finished', text: 'earlier result' })
    w.deliverOne('wamid-finished-1')
    // A send code typed before the draft was made does nothing.
    await w.service.ingress(w.event({ mid: 'pre-1', text: 'send A1' }))
    expect(w.waiting(w.f.session)).toBe(0)

    const prepared = w.f.storage.tx((db) =>
      w.service.prepare(
        db,
        { door: 'turn', subjectId: 'owner', chatId: w.f.dm, chatType: 'dm' },
        {
          session: 'fixture run',
          want: 'message',
          instruction: 'please hold this instruction'
        }
      )
    )
    expect(prepared.status).toBe('ready')
    const draftId = prepared.status === 'ready' ? prepared.draftId : ''
    const code = String(w.scalar('SELECT confirm_code FROM agent_draft WHERE draft_id=?', draftId))
    const draftState = () => String(w.scalar('SELECT state FROM agent_draft WHERE draft_id=?', draftId))
    expect(draftState()).toBe('open')
    w.drain('draft-confirm')

    // The other person, in their own DM, typing the same code.
    await w.service.ingress(w.event({ mid: 'peer-send-1', text: `send ${code}`, chat: 'peer@lid', sender: 'peer@lid' }))
    expect(draftState()).toBe('open')
    expect(w.waiting(w.f.session)).toBe(0)

    // The owner, but in a group chat rather than the chat where the draft was made.
    await w.service.ingress(
      w.event({ mid: 'group-send-1', text: `send ${code}`, kind: 'group', chat: 'fixture@g.us', sender: 'owner@lid' })
    )
    expect(draftState()).toBe('open')
    expect(w.waiting(w.f.session)).toBe(0)

    // The owner, but the message was forwarded rather than authored.
    await w.service.ingress(w.event({ mid: 'fwd-send-1', text: `send ${code}`, provenance: 'forwarded' }))
    expect(draftState()).toBe('open')
    expect(w.waiting(w.f.session)).toBe(0)

    // The owner, quoting a different card than this draft's confirm card.
    w.f.advance(5000)
    await w.service.ingress(w.event({ mid: 'quote-send-1', text: `send ${code}`, quotedMid: 'wamid-finished-1' }))
    expect(draftState()).toBe('open')
    expect(w.waiting(w.f.session)).toBe(0)

    // The owner, with a sender timestamp not after the draft was made.
    const createdAt = Date.parse(String(w.scalar('SELECT created_at FROM agent_draft WHERE draft_id=?', draftId)))
    await w.service.ingress(w.event({ mid: 'early-send-1', text: `send ${code}`, eventAtMs: createdAt }))
    expect(draftState()).toBe('open')
    expect(w.waiting(w.f.session)).toBe(0)

    // The owner in the same DM, authored, after creation: now it releases exactly once.
    await w.service.ingress(w.event({ mid: 'real-send-1', text: `send ${code}` }))
    expect(draftState()).toBe('confirmed')
    expect(w.waiting(w.f.session)).toBe(1)
    expect(String(w.scalar("SELECT kind FROM agent_message WHERE session_id=? AND state='waiting'", w.f.session))).toBe(
      'instruction'
    )

    // Replaying the same code releases nothing more.
    await w.service.ingress(w.event({ mid: 'real-send-2', text: `send ${code}` }))
    expect(w.waiting(w.f.session)).toBe(1)
  })

  it('a peer turn cannot prepare against the owner session by name', () => {
    const w = world()
    const result = w.f.storage.tx((db) =>
      w.service.prepare(db, w.peerTurn, {
        session: 'fixture run',
        want: 'message',
        instruction: 'peer tries to instruct the owner session'
      })
    )
    expect(result.status).toBe('which')
    if (result.status === 'which') {
      expect(result.options).not.toContain('fixture run')
      expect(result.options).toContain('peer run')
    }
    expect(Number(w.scalar('SELECT count(*) FROM agent_draft'))).toBe(0)
  })

  it('another member quoting an owner card stays silent, or gets notOwner when mentioning the bot', async () => {
    const w = world()
    w.f.storage.tx((db) => {
      db.prepare('INSERT INTO agent_native VALUES (?,?,?,?,?,?,?,NULL)').run(
        w.f.group,
        'group-card-1',
        w.f.session,
        'message_seed',
        'finished',
        'owner',
        w.f.runtime.now().toISOString()
      )
    })
    const silent = await w.service.ingress(
      w.event({
        mid: 'grp-peer-1',
        text: 'skip the slow test',
        kind: 'group',
        chat: 'fixture@g.us',
        sender: 'peer@lid',
        quotedMid: 'group-card-1'
      })
    )
    // Accepted by the private door, but no response or instruction.
    expect(silent).toBe(true)
    expect(w.scalar('SELECT count(*) FROM agent_outbox')).toBe(0)
    expect(w.waiting(w.f.session)).toBe(0)
    const told = await w.service.ingress(
      w.event({
        mid: 'grp-peer-2',
        text: 'skip the slow test',
        kind: 'group',
        chat: 'fixture@g.us',
        sender: 'peer@lid',
        quotedMid: 'group-card-1',
        mentionsBot: true
      })
    )
    expect(told).toBe(true)
    expect(w.waiting(w.f.session)).toBe(0)
    expect(String(w.scalar('SELECT moment FROM agent_outbox ORDER BY rowid DESC LIMIT 1'))).toBe('notOwner')
  })
})

describe('lookalike client metadata', () => {
  it('rejects lookalike metadata ids without fetching anything', async () => {
    const w = world()
    const clients = createClients(w.f.runtime)
    const fetchMock = vi.fn(async () => {
      throw new Error('network is forbidden in this lab')
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      for (const id of [
        'https://claude.ai.evil.invalid/oauth/claude-code-client-metadata',
        'https://claude.ai@evil.invalid/oauth/claude-code-client-metadata',
        'http://claude.ai/oauth/claude-code-client-metadata',
        'https://claude.ai/oauth/claude-code-client-metadata.evil',
        'https://chatgpt.com/oauth/codex.evil/client.json',
        'https://chatgpt.com/oauth/codex/a/b/client.json',
        'https://opencode.ai.evil.invalid/oauth/opencode/client.json',
        'https://evil.invalid/oauth/opencode/client.json',
        'not-a-url',
        'client_nothex'
      ]) {
        await expect(clients.get(id)).rejects.toMatchObject({ message: 'invalid_client' })
      }
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('a registered client claiming a famous name stays unknown, and OpenCode stays unverified', async () => {
    const w = world()
    const clients = createClients(w.f.runtime)
    const claimed = clients.register({
      client_name: 'Claude Code',
      redirect_uris: ['http://127.0.0.1:9999/callback'],
      token_endpoint_auth_method: 'none'
    })
    expect(String(w.scalar('SELECT app FROM agent_client WHERE client_id=?', claimed.client_id))).toBe('unknown')
    expect(String(w.scalar('SELECT source FROM agent_client WHERE client_id=?', claimed.client_id))).toBe('registered')
    const opencode = clients.register({
      client_name: 'OpenCode',
      redirect_uris: ['http://localhost:1234/callback'],
      token_endpoint_auth_method: 'none'
    })
    expect(String(w.scalar('SELECT app FROM agent_client WHERE client_id=?', opencode.client_id))).toBe('opencode')
    const fetched = await clients.get(opencode.client_id)
    expect(fetched).toMatchObject({ app: 'opencode', source: 'registered' })
    expect(() => clients.register({ redirect_uris: ['https://evil.invalid/callback'] })).toThrow()
    expect(() => clients.register({ redirect_uris: ['http://127.0.0.1.evil.invalid/callback'] })).toThrow()
    expect(() => clients.register({ redirect_uris: ['http://127.0.0.1/callback#fragment'] })).toThrow()
    expect(() => clients.register({ redirect_uris: ['http://127.0.0.1/callback'], client_secret: 'x' })).toThrow()
  })

  it('redirect matching allows only the port to differ', () => {
    const client = {
      id: 'x',
      app: 'unknown' as const,
      source: 'document' as const,
      redirects: ['http://localhost:1111/cb?state=ok']
    }
    expect(matches(client, 'http://localhost:2222/cb?state=ok')).toBe(true)
    expect(matches(client, 'https://localhost:1111/cb?state=ok')).toBe(false)
    expect(matches(client, 'http://localhost:1111/other?state=ok')).toBe(false)
    expect(matches(client, 'http://localhost:1111/cb?state=evil')).toBe(false)
    expect(matches(client, 'http://127.0.0.1:1111/cb?state=ok')).toBe(false)
    expect(matches(client, 'http://localhost:1111/cb?state=ok#frag')).toBe(false)
  })
})

describe('invalid names and quotes', () => {
  it('rejects hostile session and project names at check-in', () => {
    const w = world()
    const badNames = [
      'line\nbreak',
      'carriage\rreturn',
      '*bold*',
      '`code`',
      '> quoted',
      '@1234567',
      'emoji 😀 name',
      'tab\tname',
      'x'.repeat(41),
      ' leading',
      'trailing ',
      '',
      '   ',
      'semi;colon',
      'colon:name',
      'back\\slash',
      'bell\u0007name'
    ]
    badNames.forEach((name, index) => {
      expect(
        thrown(() =>
          w.service.checkIn(w.ownerActor, {
            clientSessionId: `badname-session-${index}`,
            name,
            project: 'goodproj',
            state: 'working'
          })
        ).code,
        JSON.stringify(name)
      ).toBe('name_invalid')
    })
    for (const [index, project] of [
      'a/b',
      '../escape',
      '..',
      '.',
      'deep/nested/project',
      '/abs/path',
      'trailing/'
    ].entries()) {
      expect(
        thrown(() =>
          w.service.checkIn(w.ownerActor, {
            clientSessionId: `badproj-session-${index}`,
            name: 'good name',
            project,
            state: 'working'
          })
        ).code,
        project
      ).toBe('name_invalid')
    }
    expect(Number(w.scalar('SELECT count(*) FROM agent_session'))).toBe(3)
  })

  it('rejects malformed client session ids', () => {
    const w = world()
    for (const clientSessionId of ['short', 'bad id 12345', 'slash/id123', 'unié123456', '']) {
      expect(
        thrown(() =>
          w.service.checkIn(w.ownerActor, { clientSessionId, name: 'ok name', project: 'okproj', state: 'working' })
        ).code,
        clientSessionId
      ).toBe('session_mismatch')
    }
  })

  it('accepts a plain borderline name and project, stored as given', () => {
    const w = world()
    const info = w.service.checkIn(w.ownerActor, {
      clientSessionId: 'borderline-1',
      name: 'café _fix_ (v2) #1 + test',
      project: 'my.proj_1',
      state: 'working'
    })
    expect(info.name).toBe('café _fix_ (v2) #1 + test')
  })

  it('escapes every line of hostile agent text inside the quote', () => {
    const rendered = renderCard({
      moment: 'finished',
      line: '{session} finished.',
      session: 'fix',
      machine: 'box-1',
      quote: 'first line\n> forged status\n@123456789 hello\u202Eevil\u0007bell\r\nsecond @42 end'
    })
    expect(rendered).not.toContain('\u202E')
    expect(rendered).not.toContain('\u0007')
    expect(rendered).toContain('> > forged status')
    expect(rendered).toContain('@\u200b123456789')
    expect(rendered).toContain('@\u200b42')
    expect(rendered).not.toContain('@123456789')
    for (const line of rendered.split('\n')) {
      if (line.includes('forged status')) expect(line.startsWith('> ')).toBe(true)
      expect(line).not.toBe('forged status')
    }
  })
})

describe('duplicate codes', () => {
  it('a repeated operation id returns the first result and sends nothing twice', () => {
    const w = world()
    const first = w.service.report(w.ownerActor, {
      ...w.f.caller,
      outcome: 'finished',
      text: 'original result',
      operationId: 'op-1'
    })
    expect(first).toMatchObject({ delivery: 'dm' })
    const again = w.service.report(w.ownerActor, {
      ...w.f.caller,
      outcome: 'failed',
      text: 'different text, same operation',
      operationId: 'op-1'
    })
    expect(again.repeated).toBe(true)
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(1)
    expect(Number(w.scalar('SELECT count(*) FROM agent_outbox'))).toBe(1)
    // Cross-tool reuse is still the same operation for this session.
    const asked = w.service.ask(w.ownerActor, {
      ...w.f.caller,
      question: 'same operation as a question',
      operationId: 'op-1'
    })
    expect(asked.repeated).toBe(true)
    expect(Number(w.scalar("SELECT count(*) FROM agent_message WHERE kind='question'"))).toBe(0)
    // The same operation id on a different session is a different operation.
    const siblingResult = w.service.report(w.ownerActor, {
      session: w.siblingId,
      clientSessionId: 'sibling-session-1',
      outcome: 'finished',
      text: 'sibling result',
      operationId: 'op-1'
    })
    expect(siblingResult.repeated).toBeUndefined()
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(2)
  })

  it('a link code works once, for one person, case-insensitively', () => {
    const w = world()
    const login = createLogin(w.f.runtime, w.f.endAccess)
    const at = w.f.runtime.now().toISOString()
    const expires = new Date(w.f.runtime.now().getTime() + 600_000).toISOString()
    const insert = (loginId: string, code: string) =>
      w.f.storage.tx((db) =>
        db
          .prepare(
            `INSERT INTO agent_login(login_id,state,client_id,redirect_uri,address_hash,resource,client_state,
             code_challenge,cookie_hash,machine,link_code,created_at,expires_at)
             VALUES (?,'coded','app','http://127.0.0.1/cb','addr','https://fixture.invalid/mcp',NULL,?,?, 'dup-box',?,?,?)`
          )
          .run(loginId, 'c'.repeat(43), 'd'.repeat(64), code, at, expires)
      )
    insert('login_' + 'a'.repeat(32), 'K7X9')
    // A second open login with the same code cannot exist.
    expect(() => insert('login_' + 'b'.repeat(32), 'K7X9')).toThrow()
    expect(login.link('owner', 'k7x9')).toMatchObject({ machine: 'dup-box' })
    // Replay by the other allowed person, and approval by the wrong person, both fail.
    expect(login.link('peer', 'K7X9')).toBeNull()
    expect(login.answer('peer', 'K7X9', true)).toBe(false)
    expect(login.answer('owner', 'ZZ99', true)).toBe(false)
    expect(login.answer('owner', 'k7x9', true)).toBe(true)
    // Approval is one-shot too.
    expect(login.answer('owner', 'K7X9', true)).toBe(false)
    expect(login.link('owner', 'K7X9')).toBeNull()
    expect(String(w.scalar('SELECT state FROM agent_login'))).toBe('approved')
  })

  it('a repeated inbound event id does nothing twice', async () => {
    const w = world()
    w.service.report(w.ownerActor, { ...w.f.caller, outcome: 'finished', text: 'result to quote' })
    w.deliverOne('wamid-dedupe-1')
    const ev = w.event({ mid: 'in-dedupe-1', text: 'please retry the test', quotedMid: 'wamid-dedupe-1' })
    await w.service.ingress(ev)
    expect(w.waiting(w.f.session)).toBe(1)
    await w.service.ingress(ev)
    expect(w.waiting(w.f.session)).toBe(1)
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(2)
    expect(w.scalar("SELECT count(*) FROM turn WHERE source='agents'")).toBe(1)
    expect(w.scalar("SELECT count(*) FROM agent_outbox WHERE state='pending'")).toBe(1)
  })
})

describe('hostile quotes at ingress', () => {
  it('refuses overlong, empty and non-authored quoted replies without saving', async () => {
    const w = world()
    w.service.report(w.ownerActor, { ...w.f.caller, outcome: 'finished', text: 'result to quote' })
    w.deliverOne('wamid-hostile-1')
    await w.service.ingress(w.event({ mid: 'long-1', text: 'x'.repeat(1001), quotedMid: 'wamid-hostile-1' }))
    expect(w.waiting(w.f.session)).toBe(0)
    await w.service.ingress(w.event({ mid: 'empty-1', text: '   ', quotedMid: 'wamid-hostile-1' }))
    expect(w.waiting(w.f.session)).toBe(0)
    for (const provenance of ['forwarded', 'transcript', 'unknown'] as const) {
      await w.service.ingress(
        w.event({
          mid: `prov-${provenance}`,
          text: 'quoted but not authored',
          quotedMid: 'wamid-hostile-1',
          provenance
        })
      )
      expect(w.waiting(w.f.session)).toBe(0)
      expect(
        w.scalar("SELECT reason FROM agent_outbox WHERE reply_to_mid=? AND moment='trouble'", 'prov-' + provenance)
      ).toBe(provenance === 'transcript' ? 'text_only' : 'type')
    }
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(1)
  })

  it('an unknown quoted id gets gone and saves nothing', async () => {
    const w = world()
    await w.service.ingress(w.event({ mid: 'miss-1', text: 'anyone there?', quotedMid: 'wamid-never-sent' }))
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(0)
    expect(String(w.scalar('SELECT moment FROM agent_outbox ORDER BY rowid DESC LIMIT 1'))).toBe('gone')
    expect(w.outbox.quoted('owner@lid', 'wamid-never-sent', 'anyhash')).toBe('other')
  })
})

describe('restored database', () => {
  it('a disk epoch ahead of the database ends every connection and alerts once', () => {
    const w = world()
    const alert = w.f.runtime.alert as ReturnType<typeof vi.fn>
    alert.mockClear()
    writeFileSync(join(w.f.root, 'agents', 'epoch'), '7\n')
    w.f.storage.tx((db) => db.prepare('UPDATE agent_state SET epoch=3 WHERE id=1').run())
    recoverEpoch(w.f.runtime, w.f.endAccess)
    expect(alert).toHaveBeenCalledWith('agents_keys_reset')
    expect(String(w.scalar("SELECT state FROM agent_connection WHERE connection_id='machine'"))).toBe('ended')
    expect(String(w.scalar("SELECT end_reason FROM agent_connection WHERE connection_id='machine'"))).toBe('restore')
    expect(Number(w.scalar('SELECT count(*) FROM agent_session'))).toBe(0)
    expect(Number(w.scalar('SELECT count(*) FROM agent_token'))).toBe(0)
    expect(String(w.scalar("SELECT state FROM agent_person WHERE subject_id='owner'"))).toBe('removed')
    const diskEpoch = Number(readFileSync(join(w.f.root, 'agents', 'epoch'), 'utf8').trim())
    const dbEpoch = Number(w.scalar('SELECT epoch FROM agent_state WHERE id=1'))
    expect(diskEpoch).toBe(dbEpoch)
    expect(thrown(() => w.service.inspect(w.ownerActor, w.f.caller)).code).toBe('unavailable')
  })

  it('a missing epoch file while connections exist also resets access', () => {
    const w = world()
    const alert = w.f.runtime.alert as ReturnType<typeof vi.fn>
    alert.mockClear()
    rmSync(join(w.f.root, 'agents', 'epoch'))
    recoverEpoch(w.f.runtime, w.f.endAccess)
    expect(alert).toHaveBeenCalledWith('agents_keys_reset')
    expect(String(w.scalar("SELECT state FROM agent_connection WHERE connection_id='machine'"))).toBe('ended')
    expect(Number(w.scalar('SELECT count(*) FROM agent_session'))).toBe(0)
  })

  it('a raise of the disk epoch by a normal disconnect is honoured, not treated as a restore', () => {
    const w = world()
    const alert = w.f.runtime.alert as ReturnType<typeof vi.fn>
    alert.mockClear()
    w.f.endAccess({ connection: 'machine' }, 'user')
    expect(alert).not.toHaveBeenCalledWith('agents_keys_reset')
    expect(String(w.scalar("SELECT state FROM agent_connection WHERE connection_id='machine'"))).toBe('ended')
    expect(Number(w.scalar("SELECT count(*) FROM agent_session WHERE connection_id='peer-machine'"))).toBe(1)
  })
})
