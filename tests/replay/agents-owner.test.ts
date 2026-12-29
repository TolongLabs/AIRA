import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAgents } from '../../src/agents/service.js'
import type { Actor, AgentMoment, Caller, ClientApp } from '../../src/agents/types.js'
import { ensureChat, setChatLabel, setChatStatus } from '../../src/settings/chats.js'
import { openDatabase } from '../../src/storage/database.js'
import { applyMigrations } from '../../src/storage/migrate.js'

/**
 * UAT 1-10 replayed as the synthetic owner on two synthetic laptops.
 *
 * Real doors only: the OAuth HTTP handler on the real listener, WhatsApp DM
 * confirmation through the gateway ingress route, prepared drafts through the
 * turn door, agent tools through the service the MCP handler dispatches to,
 * and every WhatsApp send through gateway poll/claim/ack. No product module
 * is stubbed; the injected explain function is the port createAgents accepts.
 * `login.verify` is not returned by createAgents, so the MCP actor is rebuilt
 * from the exact connection row the OAuth token exchange issued (and the
 * listener's 401 door is asserted directly). Native MCP clients are left to
 * the orchestrator's native run.
 */

const OWNER_WA = 'syntheticowner@lid'
const PEER_WA = 'syntheticpeer@lid'
const GROUP_WA = 'buildgroup@g.us'
const BOT_WA = 'aira@lid'
const PUBLIC = 'https://aira.fixture.invalid'
const RESOURCE = PUBLIC + '/mcp'

const LINES: Record<AgentMoment, string[]> = {
  finished: ['{session} has finished.'],
  question: ['{session} has a question for you.'],
  failed: ['{session} had to stop.'],
  confirm: ['Is this the right session?'],
  saved: ['Saved for {session}.'],
  pickedUp: ['{session} has your message.'],
  expired: ['{session} never picked up your message.'],
  groupNext: ['I will post the next result here.'],
  notOwner: ['Only its owner can instruct {session}.'],
  file: ['Here is the file from {session}.'],
  connect: ['Someone wants to connect an agent to you.'],
  connected: ['You are connected.'],
  cancelled: ['All right, I dropped it.'],
  notAllowed: ['I cannot connect agents for you yet.'],
  gone: ['I no longer have that.'],
  trouble: ['That did not go through.']
}

let nowMs = Date.UTC(2031, 3, 1, 1, 0, 0)
const now = () => new Date(nowMs)
const advance = (ms: number) => {
  nowMs += ms
}

// One lab for all ten UATs: its own temp store, closed once in afterAll.
const root = mkdtempSync(join(tmpdir(), 'aira-uat-owner-'))
const storage = openDatabase(join(root, 'aira.db'))
applyMigrations(storage)
const mutedChats = new Set<string>()

const agents = createAgents(
  {
    storage,
    root,
    now,
    diskOk: () => true,
    enabledHere: () => true,
    log: () => undefined,
    alert: () => undefined,
    config: {
      enabled: 'on',
      port: 9884,
      publicUrl: PUBLIC,
      clientIpHeader: '',
      maxFileBytes: 5242880,
      explainPerDay: 20
    }
  },
  {
    selfIds: [BOT_WA],
    gatewayToken: 'uat-gateway-token',
    settings: (chatId) =>
      mutedChats.has(chatId) ? { muted: { by: 'synthetic-owner', at: now().toISOString() } } : { muted: false },
    lines: () => LINES,
    packId: () => 'example',
    outage: () => 'Synthetic outage line.',
    packsMissingLines: () => [],
    checkPack: () => undefined,
    explain: async () => 'Explained simply.',
    spendAllows: () => true
  }
)
const { service, gateway, listener } = agents

function chat(waId: string, type: 'dm' | 'group'): string {
  const found = ensureChat(storage, { waId, type })
  setChatStatus(storage, { chatId: found.chatId, status: 'active', actor: 'uat' })
  return found.chatId
}
const ownerDm = chat(OWNER_WA, 'dm')
// OAuth status/finish show this label as the approver name.
setChatLabel(storage, { chatId: ownerDm, label: 'Synthetic Owner', actor: 'uat' })
const peerDm = chat(PEER_WA, 'dm')
const groupChat = chat(GROUP_WA, 'group')
void peerDm
void groupChat
storage.tx((db) => {
  const at = now().toISOString()
  db.prepare('INSERT INTO identity (wa_id,subject_id,display_name,created_at) VALUES (?,?,?,?)').run(
    OWNER_WA,
    'synthetic-owner',
    'Synthetic Owner',
    at
  )
  db.prepare('INSERT INTO identity (wa_id,subject_id,display_name,created_at) VALUES (?,?,?,?)').run(
    PEER_WA,
    'synthetic-peer',
    'Synthetic Peer',
    at
  )
  // The peer is known to WhatsApp identity but never allowed by the operator.
  db.prepare("INSERT INTO agent_person VALUES (?,'allowed',?,'uat',?)").run('synthetic-owner', ownerDm, at)
})

const turnActor: Actor = { door: 'turn', subjectId: 'synthetic-owner', chatId: ownerDm, chatType: 'dm' }

interface Sent {
  id: string
  chat: string
  text: string
  nativeMid: string
}
let nativeSeq = 0
let inboundSeq = 0

async function drain(): Promise<Sent[]> {
  const poll = (await gateway('poll', {
    capabilities: { send: true, mentions: true, groups: true, resolveLid: true }
  })) as { deliveries: { id: string }[] }
  const sent: Sent[] = []
  for (const { id } of poll.deliveries) {
    const delivery = (await gateway('claim', { id })) as { chat: string; text: string } | undefined
    if (!delivery) continue
    const nativeMid = 'wamid-' + ++nativeSeq
    const ack = (await gateway('ack', {
      id,
      chat: delivery.chat,
      outcome: 'confirmed',
      nativeIds: [nativeMid]
    })) as { accepted: boolean }
    expect(ack.accepted).toBe(true)
    sent.push({ id, chat: delivery.chat, text: delivery.text, nativeMid })
  }
  return sent
}

async function wa(input: {
  chat?: string
  sender?: string
  kind?: 'dm' | 'group'
  text: string
  quotedMid?: string
  provenance?: 'authored' | 'forwarded'
  mentionsBot?: boolean
}): Promise<void> {
  const chatWa = input.chat ?? OWNER_WA
  const res = (await gateway('ingress', {
    kind: input.kind ?? 'dm',
    chat: chatWa,
    sender: input.sender ?? chatWa,
    mid: 'in-' + ++inboundSeq,
    text: input.text,
    provenance: input.provenance ?? 'authored',
    mentionsBot: input.mentionsBot ?? false,
    eventAtMs: nowMs,
    ...(input.quotedMid ? { quotedMid: input.quotedMid } : {})
  })) as { accepted: boolean } | undefined
  expect(res?.accepted).toBe(true)
}

function dbValue<T>(sql: string, ...values: string[]): T | undefined {
  return storage.read((db) =>
    db
      .prepare(sql)
      .pluck()
      .get(...values)
  ) as T | undefined
}

// --- OAuth over real HTTP ----------------------------------------------------

let port = 0
function http(
  method: string,
  path: string,
  options: { body?: string; contentType?: string; cookie?: string; authorization?: string } = {}
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          host: 'aira.fixture.invalid',
          ...(options.contentType ? { 'content-type': options.contentType } : {}),
          ...(options.cookie ? { cookie: options.cookie } : {}),
          ...(options.authorization ? { authorization: options.authorization } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() })
        )
      }
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

function hidden(html: string, name: string): string {
  const match = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)
  if (!match?.[1]) throw new Error('missing form field ' + name)
  return match[1]
}

interface Laptop {
  clientId: string
  redirectUri: string
  verifier: string
  access: string
  actor: Extract<Actor, { door: 'mcp' }>
  connectionId: string
}

async function register(clientName: string): Promise<{ clientId: string; redirectUri: string }> {
  const redirectUri = 'http://127.0.0.1:54321/callback'
  const res = await http('POST', '/oauth/register', {
    contentType: 'application/json',
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'sessions',
      token_endpoint_auth_method: 'none'
    })
  })
  expect(res.status).toBe(201)
  return { clientId: (JSON.parse(res.body) as { client_id: string }).client_id, redirectUri }
}

interface PendingLogin {
  cookie: string
  verifier: string
  fields: { login_id: string; request: string; csrf: string }
}

async function beginLogin(clientId: string, redirectUri: string): Promise<PendingLogin> {
  const verifier = 'uat-verifier-' + 'a'.repeat(30)
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
    scope: 'sessions',
    state: 'uat-state'
  })
  const res = await http('GET', '/oauth/authorize?' + query.toString())
  expect(res.status).toBe(200)
  expect(res.body).toContain('Connect This Agent To AIRA')
  expect(res.body).toContain('I understand, and I want to connect this agent.')
  const setCookie = res.headers['set-cookie']
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';')[0] ?? ''
  expect(cookie).toMatch(/^__Host-aira-login-login_[a-f0-9]{32}=/)
  return {
    cookie,
    verifier,
    fields: {
      login_id: hidden(res.body, 'login_id'),
      request: hidden(res.body, 'request'),
      csrf: hidden(res.body, 'csrf')
    }
  }
}

async function nameMachine(pending: PendingLogin, machine: string): Promise<string> {
  const res = await http('POST', '/oauth/connect', {
    contentType: 'application/x-www-form-urlencoded',
    cookie: pending.cookie,
    body: new URLSearchParams({ ...pending.fields, consent: 'on', machine }).toString()
  })
  expect(res.status).toBe(200)
  const match = /<code>link ([2-9A-Z]{4})<\/code>/.exec(res.body)
  if (!match?.[1]) throw new Error('no link code shown')
  expect(match[1]).toMatch(/\d/)
  return match[1]
}

async function finishLogin(
  pending: PendingLogin,
  client: { clientId: string; redirectUri: string; verifier: string }
): Promise<Laptop> {
  const statusRes = await http('GET', '/oauth/connect/status?login_id=' + pending.fields.login_id, {
    cookie: pending.cookie
  })
  expect(statusRes.status).toBe(200)
  const status = JSON.parse(statusRes.body) as { status: string; name?: string; csrf?: string }
  expect(status).toMatchObject({ status: 'approved', name: 'Synthetic Owner' })
  const finish = await http('POST', '/oauth/finish', {
    contentType: 'application/x-www-form-urlencoded',
    cookie: pending.cookie,
    body: new URLSearchParams({ login_id: pending.fields.login_id, csrf: status.csrf ?? '' }).toString()
  })
  expect(finish.status).toBe(303)
  const location = new URL(finish.headers.location as string)
  expect(location.searchParams.get('state')).toBe('uat-state')
  expect(location.searchParams.get('iss')).toBe(PUBLIC)
  const code = location.searchParams.get('code')
  if (!code) throw new Error('no authorization code')

  const tokenRes = await http('POST', '/oauth/token', {
    contentType: 'application/x-www-form-urlencoded',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: client.redirectUri,
      client_id: client.clientId,
      code_verifier: client.verifier,
      resource: RESOURCE,
      scope: 'sessions'
    }).toString()
  })
  expect(tokenRes.status).toBe(200)
  const tokens = JSON.parse(tokenRes.body) as { access_token: string; refresh_token: string; expires_in: number }
  expect(tokens.access_token).toMatch(/^aat_/)
  expect(tokens.refresh_token).toMatch(/^art_/)
  expect(tokens.expires_in).toBe(3600)

  // The actor login.verify would return, rebuilt from the issued connection.
  const row = storage.read(
    (db) =>
      db
        .prepare(
          'SELECT c.connection_id,c.subject_id,c.app FROM agent_token t JOIN agent_connection c USING(connection_id) WHERE t.token_hash=?'
        )
        .get(createHash('sha256').update(tokens.access_token).digest('hex')) as
        { connection_id: string; subject_id: string; app: ClientApp } | undefined
  )
  if (!row) throw new Error('token was not issued')
  return {
    clientId: client.clientId,
    redirectUri: client.redirectUri,
    verifier: client.verifier,
    access: tokens.access_token,
    connectionId: row.connection_id,
    actor: { door: 'mcp', connectionId: row.connection_id, subjectId: row.subject_id, app: row.app }
  }
}

async function connectLaptop(clientName: string, machine: string): Promise<{ laptop: Laptop; code: string }> {
  const client = await register(clientName)
  const pending = await beginLogin(client.clientId, client.redirectUri)
  const code = await nameMachine(pending, machine)
  await wa({ text: 'link ' + code })
  const linked = await drain()
  expect(linked).toHaveLength(1)
  expect(linked[0]!.text).toContain('Someone wants to connect an agent to you.')
  expect(linked[0]!.text).toContain('`' + machine + '`')
  expect(linked[0]!.text).toContain('Reply `yes ' + code + '` Only If You Started This On Your Computer Just Now')
  await wa({ text: 'yes ' + code })
  const approved = await drain()
  expect(approved).toHaveLength(1)
  expect(approved[0]!.text).toContain('You are connected.')
  expect(approved[0]!.text).toContain('Press Finish In Your Browser')
  const laptop = await finishLogin(pending, { ...client, verifier: pending.verifier })
  return { laptop, code }
}

async function pickup(actor: Actor, caller: Caller, call: string) {
  const messages = await service.reserve(
    actor,
    { ...caller, call, seconds: 0, resend: false },
    new AbortController().signal
  )
  if (messages.length) service.settle(call, true)
  return messages
}

function prepare(session: string, instruction: string): { status: string; draftId?: string; options?: string[] } {
  return storage.tx((db) => service.prepare(db, turnActor, { session, want: 'message', instruction })) as {
    status: string
    draftId?: string
    options?: string[]
  }
}

async function confirmDraft(): Promise<Sent> {
  const sent = await drain()
  expect(sent).toHaveLength(1)
  expect(sent[0]!.text).toContain('1. Yes, send it\n2. No, cancel')
  return sent[0]!
}

beforeAll(async () => {
  if (!listener) throw new Error('agents listener did not start')
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  port = (listener.address() as AddressInfo).port
})

afterAll(async () => {
  service.shutdown()
  await new Promise<void>((resolve) => listener?.close(() => resolve()))
  storage.close()
  rmSync(root, { recursive: true, force: true })
})

let laptopA: Laptop
let laptopB: Laptop
let payroll: Caller
let clientApi: Caller
let gameMap: Caller
let payrollReport: Caller
let payrollDoneCard: Sent

describe('Agents owner UAT 1-10', () => {
  it('UAT 1: connects two laptops by OAuth + DM confirmation; both machines in /dev', async () => {
    // The MCP door refuses callers without the issued key.
    const unauthenticated = await http('POST', '/mcp', { contentType: 'application/json', body: '{}' })
    expect(unauthenticated.status).toBe(401)
    expect(unauthenticated.headers['www-authenticate']).toContain('/.well-known/oauth-protected-resource/mcp')

    laptopA = (await connectLaptop('OpenCode', 'mac-laptop')).laptop
    laptopB = (await connectLaptop('Codex', 'work-laptop')).laptop
    expect(laptopA.actor.app).toBe('opencode')
    expect(laptopB.actor.app).toBe('unknown')
    expect(dbValue('SELECT machine FROM agent_connection WHERE connection_id=?', laptopA.connectionId)).toBe(
      'mac-laptop'
    )
    expect(dbValue('SELECT machine FROM agent_connection WHERE connection_id=?', laptopB.connectionId)).toBe(
      'work-laptop'
    )

    const a1 = service.checkIn(laptopA.actor, {
      clientSessionId: 'payroll-sess-1',
      name: 'payroll fix',
      project: 'payroll',
      state: 'working'
    })
    const a2 = service.checkIn(laptopA.actor, {
      clientSessionId: 'client-sess-1',
      name: 'client api',
      project: 'clientapi',
      state: 'working'
    })
    const b1 = service.checkIn(laptopB.actor, {
      clientSessionId: 'game-sess-1',
      name: 'game map',
      project: 'gamedev',
      state: 'working'
    })
    const b2 = service.checkIn(laptopB.actor, {
      clientSessionId: 'payrollrep-1',
      name: 'payroll report',
      project: 'payroll',
      state: 'working'
    })
    payroll = { session: a1.session, clientSessionId: 'payroll-sess-1' }
    clientApi = { session: a2.session, clientSessionId: 'client-sess-1' }
    gameMap = { session: b1.session, clientSessionId: 'game-sess-1' }
    payrollReport = { session: b2.session, clientSessionId: 'payrollrep-1' }
    // Check-in alone sends no WhatsApp card.
    expect(await drain()).toEqual([])

    await wa({ text: '/dev' })
    const list = await drain()
    expect(list).toHaveLength(1)
    expect(list[0]!.chat).toBe(OWNER_WA)
    expect(list[0]!.text).toContain('*Your Agents*')
    expect(list[0]!.text).toContain('`mac-laptop` · OpenCode')
    expect(list[0]!.text).toContain('`work-laptop` · Unknown')
    expect(list[0]!.text).toContain('*payroll fix*')
    expect(list[0]!.text).toContain('*client api*')
    expect(list[0]!.text).toContain('*game map*')
    expect(list[0]!.text).toContain('*payroll report*')
  })

  it('UAT 2: wrong code then right code from another phone are both refused; nothing connects', async () => {
    const client = await register('OpenCode')
    const pending = await beginLogin(client.clientId, client.redirectUri)
    const code = await nameMachine(pending, 'rogue-laptop')
    const wrong = code === 'Z9Z9' ? 'Y8Y8' : 'Z9Z9'

    await wa({ text: 'link ' + wrong })
    const refused = await drain()
    expect(refused).toHaveLength(1)
    expect(refused[0]!.text).toContain('That did not go through.')
    expect(refused[0]!.text).toContain('That Code Is Not Valid Now')

    await wa({ chat: PEER_WA, text: 'link ' + code })
    const peerRefused = await drain()
    expect(peerRefused).toHaveLength(1)
    expect(peerRefused[0]!.chat).toBe(PEER_WA)
    expect(peerRefused[0]!.text).toContain('I cannot connect agents for you yet.')
    expect(peerRefused[0]!.text).toContain('Ask The Person Who Runs This Bot')

    // Neither attempt claimed or connected anything.
    expect(dbValue("SELECT state FROM agent_login WHERE machine='rogue-laptop'")).toBe('coded')
    expect(dbValue("SELECT count(*) FROM agent_connection WHERE machine='rogue-laptop'")).toBe(0)

    // An unclaimed code cannot be cancelled by anyone. Only the person who claims it can decline.
    await wa({ text: 'no ' + code })
    expect((await drain())[0]?.text).toContain('That Code Is Not Valid Now')
    expect(dbValue("SELECT state FROM agent_login WHERE machine='rogue-laptop'")).toBe('coded')
    await wa({ text: 'link ' + code })
    expect((await drain())[0]?.text).toContain('rogue-laptop')
    await wa({ text: 'no ' + code })
    const denied = await drain()
    expect(denied).toHaveLength(1)
    expect(denied[0]!.text).toContain('All right, I dropped it.')
    expect(denied[0]!.text).toContain('✖️ Not Connected')
    expect(dbValue("SELECT state FROM agent_login WHERE machine='rogue-laptop'")).toBe('denied')
    expect(dbValue("SELECT count(*) FROM agent_connection WHERE machine='rogue-laptop'")).toBe(0)
  })

  it('UAT 3: a second mac-laptop connection is suffixed, empty, and the first keeps its sessions', async () => {
    const client = await register('OpenCode')
    const pending = await beginLogin(client.clientId, client.redirectUri)
    const code = await nameMachine(pending, 'mac-laptop')
    await wa({ text: 'link ' + code })
    const linked = await drain()
    expect(linked).toHaveLength(1)
    expect(linked[0]!.text).toContain('You Already Have A `mac-laptop`')
    const pendingDraft = prepare('payroll fix', 'check this later')
    const draft = await confirmDraft()
    advance(1000)
    await wa({ text: 'yes' })
    expect((await drain())[0]?.text).toContain('Use WhatsApp Reply')
    expect(dbValue('SELECT state FROM agent_login WHERE link_code=?', code)).toBe('claimed')
    expect(dbValue('SELECT state FROM agent_draft WHERE draft_id=?', pendingDraft.draftId!)).toBe('open')
    await wa({ text: '2', quotedMid: draft.nativeMid })
    expect((await drain())[0]?.text).toContain('Not Sent')
    await wa({ text: 'yes ' + code })
    expect(await drain()).toHaveLength(1)

    const twin = await finishLogin(pending, { ...client, verifier: pending.verifier })
    expect(dbValue('SELECT machine FROM agent_connection WHERE connection_id=?', twin.connectionId)).toBe(
      'mac-laptop-2'
    )
    expect(dbValue('SELECT count(*) FROM agent_session WHERE connection_id=?', twin.connectionId)).toBe(0)
    // The first laptop's sessions are untouched and still callable.
    expect(dbValue('SELECT count(*) FROM agent_session WHERE connection_id=?', laptopA.connectionId)).toBe(2)
    const again = service.checkIn(laptopA.actor, {
      clientSessionId: 'payroll-sess-1',
      name: 'payroll fix',
      project: 'payroll',
      state: 'working'
    })
    expect(again.session).toBe(payroll.session)
  })

  it('UAT 4: one Done card, agent words identical, none for steps', async () => {
    const text = 'Added the payroll export. All checks pass.'
    const result = service.report(laptopA.actor, {
      ...payroll,
      outcome: 'finished',
      text,
      operationId: 'uat4-done'
    })
    expect(result.delivery).toBe('dm')
    const sent = await drain()
    expect(sent).toHaveLength(1)
    payrollDoneCard = sent[0]!
    expect(sent[0]!.chat).toBe(OWNER_WA)
    expect(sent[0]!.text).toBe('payroll fix has finished.\n\n*payroll fix* · ✅ Done · `mac-laptop`\n> ' + text)
    expect(await drain()).toEqual([])
  })

  it('UAT 5: question card, reply while waiting; Picked Up only, no Saved first', async () => {
    const asked = service.ask(laptopA.actor, {
      ...clientApi,
      question: 'Should I use the slow export path?',
      operationId: 'uat5-q'
    })
    expect(asked.delivery).toBe('dm')
    const cards = await drain()
    expect(cards).toHaveLength(1)
    expect(cards[0]!.text).toBe(
      'client api has a question for you.\n\n*client api* · ❓ Needs You · `mac-laptop`\n> Should I use the slow export path?\n\nReply To This Message To Answer'
    )

    const signal = new AbortController().signal
    const waiting = service.reserve(
      laptopA.actor,
      { ...clientApi, call: 'call-uat5', seconds: 50, resend: false },
      signal
    )
    await wa({ text: 'Use the fast path please.', quotedMid: cards[0]!.nativeMid })
    const handed = await waiting
    expect(handed).toHaveLength(1)
    expect(handed[0]).toMatchObject({ kind: 'answer', text: 'Use the fast path please.' })
    const questionId = 'question_id' in asked ? asked.question_id : undefined
    expect(questionId).toBeTruthy()
    expect(handed[0]!.question_id).toBe(questionId)
    service.settle('call-uat5', true)

    const sent = await drain()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toBe('client api has your message.\n\n*client api* · 📨 Picked Up')
    expect(sent[0]!.text).not.toContain('Waiting For Check-In')
  })

  it('UAT 6: replying to an older card reaches that older session', async () => {
    await wa({ text: 'Also update the payroll docs.', quotedMid: payrollDoneCard.nativeMid })
    const saved = await drain()
    expect(saved).toHaveLength(1)
    expect(saved[0]!.text).toBe('Saved for payroll fix.\n\n*payroll fix* · 📥 Waiting For Check-In')

    const forPayroll = await pickup(laptopA.actor, payroll, 'call-uat6')
    expect(forPayroll).toHaveLength(1)
    expect(forPayroll[0]).toMatchObject({ kind: 'instruction', text: 'Also update the payroll docs.' })
    const picked = await drain()
    expect(picked).toHaveLength(1)
    expect(picked[0]!.text).toContain('*payroll fix* · 📨 Picked Up')

    // And nothing was saved for the other session.
    expect(await pickup(laptopB.actor, gameMap, 'call-uat6-empty')).toEqual([])
  })

  it('UAT 7: plain-words draft first; nothing reaches the agent before send; forwarded send does nothing', async () => {
    const prepared = prepare('payroll fix', 'skip the slow test')
    expect(prepared.status).toBe('ready')
    const card = await confirmDraft()
    expect(card.text).toContain('Is this the right session?')
    expect(card.text).toContain('*payroll fix* · ✉️ Ready To Send · `mac-laptop`')
    expect(card.text).toContain('> skip the slow test')
    expect(await pickup(laptopA.actor, payroll, 'call-uat7-early')).toEqual([])

    await wa({ text: 'yes please', provenance: 'forwarded' })
    const trouble = await drain()
    expect(trouble).toHaveLength(1)
    expect(trouble[0]!.text).toContain('That did not go through.')
    expect(trouble[0]!.text).toContain('Please Type It Yourself')
    expect(await pickup(laptopA.actor, payroll, 'call-uat7-forwarded')).toEqual([])
    expect(dbValue('SELECT state FROM agent_draft WHERE draft_id=?', prepared.draftId!)).toBe('open')

    advance(1000)
    await wa({ text: 'YeS, please!' })
    const saved = await drain()
    expect(saved).toHaveLength(1)
    expect(saved[0]!.text).toContain('Saved for payroll fix.')
    const handed = await pickup(laptopA.actor, payroll, 'call-uat7')
    expect(handed).toHaveLength(1)
    expect(handed[0]).toMatchObject({ kind: 'instruction', text: 'skip the slow test' })
    const picked = await drain()
    expect(picked).toHaveLength(1)
    expect(picked[0]!.text).toContain('📨 Picked Up')
  })

  it('UAT 8: instruction to a closed session expires within 24h, words quoted', async () => {
    const prepared = prepare('game map', 'Rebalance the level timers.')
    expect(prepared.status).toBe('ready')
    await confirmDraft()
    advance(1000)
    await wa({ text: '1' })
    const saved = await drain()
    expect(saved).toHaveLength(1)
    expect(saved[0]!.text).toContain('Saved for game map.')

    advance(23 * 3600_000 + 60_000)
    service.sweep(now())
    const expired = await drain()
    expect(expired).toHaveLength(1)
    expect(expired[0]!.text).toContain('game map never picked up your message.')
    expect(expired[0]!.text).toContain('⏳ Expired')
    expect(expired[0]!.text).toContain('> Rebalance the level timers.')
    expect(expired[0]!.text).toContain('Open That Session, Then Send It Again')
    expect(await pickup(laptopB.actor, gameMap, 'call-uat8-after')).toEqual([])
    expect(dbValue("SELECT count(*) FROM agent_message WHERE session_id=? AND state='expired'", gameMap.session)).toBe(
      1
    )
  })

  it('UAT 9: muted DM sends no pickup card; next /dev lists it under Updates You Missed', async () => {
    mutedChats.add(ownerDm)
    try {
      const prepared = prepare('client api', 'Ship the client fix after lunch.')
      expect(prepared.status).toBe('ready')
      await confirmDraft()
      advance(1000)
      await wa({ text: 'OK go ahead' })
      const saved = await drain()
      expect(saved).toHaveLength(1)
      expect(saved[0]!.text).toContain('Saved for client api.')

      const handed = await pickup(laptopA.actor, clientApi, 'call-uat9')
      expect(handed).toHaveLength(1)
      expect(handed[0]).toMatchObject({ kind: 'instruction', text: 'Ship the client fix after lunch.' })
      // Mute suppresses the agent_update pickup card entirely.
      expect(await drain()).toEqual([])
      expect(
        dbValue(
          "SELECT count(*) FROM agent_outbox WHERE moment='pickedUp' AND state='cancelled' AND session_id=?",
          clientApi.session
        )
      ).toBeGreaterThanOrEqual(1)
    } finally {
      mutedChats.delete(ownerDm)
    }

    await wa({ text: '/dev' })
    const list = await drain()
    expect(list).toHaveLength(1)
    expect(list[0]!.text).toContain('*Updates You Missed*')
    expect(list[0]!.text).toMatch(/\*client api\* · 📨 Picked Up \d{2}:\d{2}/)
  })

  it('UAT 10: two sessions fit the words; AIRA asks which and drafts nothing', async () => {
    const before = dbValue('SELECT count(*) FROM agent_draft') as number
    const result = prepare('payroll', 'skip the slow test')
    expect(result.status).toBe('which')
    expect([...(result.options ?? [])].sort()).toEqual(['payroll fix', 'payroll report'])
    expect(dbValue('SELECT count(*) FROM agent_draft')).toBe(before)
    expect(await drain()).toEqual([])
    void payrollReport
  })
})
