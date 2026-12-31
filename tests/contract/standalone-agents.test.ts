import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, createApp } from '../../src/app.js'
import { createStandaloneModelStore } from '../../src/config/standalone-models.js'
import { createLogger } from '../../src/records/logger.js'
import { ensureChat, ensureSubject, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { queueModel } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

interface Payload {
  agentsReason?: string
  capabilities: { agents: boolean }
  status: { capabilities: unknown }
  people: { subjectId: string }[]
}

interface ToolBody {
  ok: boolean
  code?: string
  session?: string
  messages?: { id: string }[]
}

const helper = vi.hoisted(() => 'a'.repeat(64))
// A disk that fails on one private file, at the moment a test chooses.
const disk = vi.hoisted(() => ({
  read: undefined as undefined | ((path: string) => void),
  write: undefined as undefined | ((path: string) => void)
}))
vi.mock('../../src/config/private-store.js', async (original) => {
  const real = await original<typeof import('../../src/config/private-store.js')>()
  return {
    ...real,
    readPrivateText(path: string, maxBytes?: number) {
      disk.read?.(path)
      return real.readPrivateText(path, maxBytes)
    },
    writePrivateText(path: string, content: string, replace?: boolean) {
      disk.write?.(path)
      return real.writePrivateText(path, content, replace)
    }
  }
})
vi.mock('../../src/gateway/standalone-agents-pin.js', () => ({ VERIFIED_STANDALONE_AGENTS_HELPERS: [helper] }))

const apps: App[] = []
afterEach(async () => {
  disk.read = disk.write = undefined
  for (const app of apps.splice(0)) await app.close()
})

const adapterVersion = 'hermes-v0.23.4'
const profile = 'fixture'
const owner = 'owner-fixture@lid'
const room = 'fixture-room@g.us'

/** A port below the range that the system hands out, so that no other test gets it before the core listens. */
async function freePort(): Promise<number> {
  const port = 20_000 + Math.floor(Math.random() * 12_000)
  const probe = createServer().listen(port, '127.0.0.1')
  try {
    await once(probe, 'listening')
  } catch {
    return freePort()
  }
  await new Promise((done) => probe.close(done))
  return port
}

async function start({
  enabled = true,
  configured = false,
  root = tmpDir('aira-agents-standalone-'),
  env = {} as NodeJS.ProcessEnv
} = {}) {
  const port = await freePort()
  const logs: string[] = []
  const config = testConfig((value) => {
    value.storage.path = root
    value.storage.minFreeMb = 2
    value.storage.criticalFreeMb = 1
    value.gateway.hostDataDir = '/host/fixture'
    value.memory.enabled = 'off'
    value.turn.batchMs = 20
    if (enabled) Object.assign(value.agents, { enabled: 'on', port, publicUrl: 'https://fixture.invalid' })
  })
  if (configured) {
    const store = createStandaloneModelStore(root, config)
    const saved = store.save({
      expectedRevision: null,
      main: {
        provider: 'openai-compatible',
        model: 'test-model',
        baseUrl: 'http://127.0.0.1:12345/v1',
        effort: '',
        deepEffort: '',
        usdPerMTokIn: 0,
        usdPerMTokOut: 0,
        usdPerMTokCached: 0,
        apiKey: 'synthetic-model-key'
      },
      fallback: null
    })
    store.requestActivation({ expectedRevision: saved.savedRevision })
  }
  const model = queueModel([{ text: 'fixture reply' }])
  const app = await createApp({
    config,
    env: { ...env, AIRA_INSTALL_MODE: 'standalone' },
    clients: { main: model },
    logger: createLogger({ level: 'debug', module: 'test', sink: (line) => logs.push(line) })
  })
  apps.push(app)
  const gateway = await app.listen(0, '127.0.0.1')
  const site = await app.listenSite(0, '127.0.0.1')
  app.completeStartup()
  const token = readFileSync(join(root, 'standalone', 'gateway.token'), 'utf8').trim()
  const ownerToken = readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim()
  const url = `http://127.0.0.1:${gateway.port}`

  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    const result = await fetch(url + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body)
    })
    return { status: result.status, body: await result.json() }
  }
  async function ownerCall(path: string, method = 'GET', body?: unknown) {
    const result = await fetch(`http://127.0.0.1:${site.port}/owner-api/core/${path}`, {
      method,
      headers: { 'x-tolongai-token': ownerToken, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    return { status: result.status, body: (await result.json()) as Payload }
  }
  const health = async () => (await (await fetch(url + '/health')).json()) as Payload

  async function parent() {
    const result = await post('/v2/aira/attach-check', {
      schemaVersion: 2,
      adapterVersion,
      profile,
      action: 'connect',
      capabilities: ['text'],
      deadlineMs: Date.now() + 9000
    })
    return (result.body as { hermes: { routeId: string } }).hermes.routeId
  }
  const attachment = (parentRouteId: string, more: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    adapterVersion,
    profile,
    parentRouteId,
    action: 'connect',
    deadlineMs: Date.now() + 9000,
    helperSha256: helper,
    ...more
  })
  async function connect() {
    const parentRouteId = await parent()
    const result = await post('/v1/aira/agents/attach', attachment(parentRouteId))
    expect(result.status).toBe(200)
    const { routeId } = (result.body as { agents: { routeId: string } }).agents
    await alive(routeId)
    return { parentRouteId, routeId }
  }
  const agents = (action: string, routeId: string, body: unknown) =>
    post('/v1/aira/agents/' + action, body, { 'x-aira-agents-route': routeId })
  const alive = async (routeId: string) =>
    (await agents('poll', routeId, { capabilities: { send: true, mentions: true, groups: true, resolveLid: true } }))
      .status

  const bearer = 'aat_' + 'a'.repeat(43)
  /** A connected coding agent of the allowed owner, without the browser sign-in. */
  function grant(subject: string) {
    app.storage.tx((db) => {
      const at = new Date().toISOString()
      db.prepare("INSERT OR IGNORE INTO agent_client VALUES ('app','registered','codex','[]',?,?)").run(at, at)
      db.prepare(
        "INSERT INTO agent_connection VALUES ('machine',?,'app','test-box','codex',?,'active',NULL,?,?,NULL)"
      ).run(subject, 'https://fixture.invalid/mcp', at, at)
      db.prepare("INSERT INTO agent_token VALUES (?,'machine','access',?,'9999-01-01T00:00:00.000Z',NULL)").run(
        createHash('sha256').update(bearer).digest('hex'),
        at
      )
    })
  }
  /** One MCP tool call over the real listener. Resolves when the response ends. */
  function tool(name: string, args: Record<string, unknown>) {
    return new Promise<{ status?: number; body: ToolBody | null }>((done) => {
      const call = request(
        {
          port,
          path: '/mcp',
          method: 'POST',
          agent: false,
          headers: {
            host: 'fixture.invalid',
            authorization: 'Bearer ' + bearer,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream'
          }
        },
        (res) => {
          let data = ''
          const finish = () => {
            const line = data.split('\n').find((row) => row.startsWith('data: {'))
            done({ status: res.statusCode, body: line ? JSON.parse(line.slice(6)).result.structuredContent : null })
          }
          res.on('data', (part) => {
            data += part
          })
          res.on('end', finish)
          res.on('error', finish)
        }
      )
      call.on('error', () => done({ body: null }))
      call.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))
    })
  }
  async function checkIn() {
    const result = await tool('check_in', { client_session_id: 'fixture-session', name: 'fixture run', project: 'p' })
    return { session: result.body!.session as string, client_session_id: 'fixture-session' }
  }
  /** A stored instruction, as a confirmed draft leaves it. */
  function instruction(session: string, subject: string, origin: string, id: string, pickedUp = false) {
    const directory = join(root, 'agents', 'text')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    // The spool's header: when the text was made and until when it lives.
    const header = Buffer.alloc(16)
    header.writeDoubleBE(Date.now(), 0)
    header.writeDoubleBE(Date.now() + 3_600_000, 8)
    writeFileSync(join(directory, id), Buffer.concat([header, Buffer.from('synthetic text ' + id)]), { mode: 0o600 })
    const at = new Date().toISOString()
    app.storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO agent_message (message_id,session_id,kind,state,sender_subject_id,origin_chat_id,created_at,
           expires_at,text_expires_at,picked_up_at) VALUES (?,?,'instruction',?,?,?,?,'9999-01-01T00:00:00.000Z',
           '9999-01-01T00:00:00.000Z',?)`
        )
        .run(id, session, pickedUp ? 'picked_up' : 'waiting', subject, origin, at, pickedUp ? at : null)
    )
  }
  const listening = () =>
    new Promise<boolean>((done) => {
      const call = request({ port, path: '/healthz', headers: { host: 'fixture.invalid' } }, (res) => {
        res.resume()
        done(res.statusCode === 204)
      })
      call.on('error', () => done(false))
      call.end()
    })

  function chat(waId: string, type: 'dm' | 'group') {
    const { chatId } = ensureChat(app.storage, { waId, type })
    setChatStatus(app.storage, { chatId, status: 'active', actor: 'fixture' })
    setSetting(app.storage, { level: 'chat', scope: chatId, key: 'features.agents', value: true, actor: 'fixture' })
    setSetting(app.storage, { level: 'chat', scope: chatId, key: 'character', value: 'example', actor: 'fixture' })
    return chatId
  }
  function allowOwner() {
    const dm = chat(owner, 'dm')
    const subject = ensureSubject(app.storage, owner)
    app.storage.tx((db) =>
      db
        .prepare("INSERT INTO agent_person VALUES (?,'allowed',?,'fixture',?)")
        .run(subject, dm, new Date().toISOString())
    )
    return { dm, subject }
  }
  const value = (sql: string) => app.storage.read((db) => db.prepare(sql).pluck().get())
  let mids = 0
  const say = (text: string, more: Record<string, unknown> = {}) => ({
    kind: 'dm',
    chat: owner,
    sender: owner,
    mid: 'fixture-mid-' + ++mids,
    text,
    provenance: 'authored',
    mentionsBot: false,
    ...more
  })
  const capabilities = { send: true, mentions: true, groups: true, resolveLid: true }
  const poll = async (routeId: string) =>
    (await agents('poll', routeId, { capabilities })).body as {
      deliveries: { id: string; group?: string }[]
      members: string[]
      chats: { id: string; on: boolean }[]
      requests: string[]
    }

  /** A request whose body stays open until `end`, so that something can happen in between. */
  async function held(to: number, path: string, method: string, headers: Record<string, string>, body: unknown) {
    const raw = JSON.stringify(body)
    const call = request({
      port: to,
      path,
      method,
      agent: false,
      headers: { ...headers, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) }
    })
    const answered = once(call, 'response')
    // The listener can close the connection before `end`; the caller sees that there.
    answered.catch(() => {})
    call.write(raw.slice(0, 1))
    // Time for the server to admit the request, also on a loaded machine.
    await new Promise((done) => setTimeout(done, 300))
    return async () => {
      call.end(raw.slice(1))
      const [response] = await answered
      let data = ''
      for await (const part of response) data += part
      return { status: response.statusCode as number, data }
    }
  }
  const heldOwner = (path: string, body: unknown) =>
    held(site.port, `/owner-api/core/${path}`, 'PUT', { 'x-tolongai-token': ownerToken }, body)
  const heldTool = (name: string, args: Record<string, unknown>) =>
    held(
      port,
      '/mcp',
      'POST',
      { host: 'fixture.invalid', authorization: 'Bearer ' + bearer, accept: 'application/json, text/event-stream' },
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }
    )

  const heldRegistration = () => held(port, '/oauth/register', 'POST', { host: 'fixture.invalid' }, {})

  /** One sign-in page request, answered when the client document is. */
  function authorize(query: Record<string, string>) {
    return new Promise<number | undefined>((done) => {
      const path = '/oauth/authorize?' + new URLSearchParams(query)
      const call = request({ port, path, agent: false, headers: { host: 'fixture.invalid' } }, (res) => {
        res.resume()
        done(res.statusCode)
      })
      call.on('error', () => done(undefined))
      call.end()
    })
  }
  const heldMethod = (method: string, params: Record<string, unknown>) =>
    held(
      port,
      '/mcp',
      'POST',
      { host: 'fixture.invalid', authorization: 'Bearer ' + bearer, accept: 'application/json, text/event-stream' },
      { jsonrpc: '2.0', id: 1, method, params }
    )
  const heldList = () =>
    held(
      port,
      '/mcp',
      'POST',
      { host: 'fixture.invalid', authorization: 'Bearer ' + bearer, accept: 'application/json, text/event-stream' },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
    )

  const heldLeave = (id: string) =>
    held(port, '/sessions/leave', 'POST', { host: 'fixture.invalid' }, { client_session_id: id })

  return {
    heldLeave,
    authorize,
    heldList,
    heldMethod,
    heldRegistration,
    heldOwner,
    heldTool,
    app,
    root,
    logs,
    model,
    url,
    token,
    port,
    post,
    ownerCall,
    health,
    parent,
    attachment,
    connect,
    agents,
    listening,
    chat,
    allowOwner,
    value,
    say,
    poll,
    capabilities,
    alive,
    grant,
    tool,
    checkIn,
    instruction
  }
}

/** Only the headers are sent. An answer proves that nothing waited for the body. */
function headersOnly(url: string, headers: Record<string, string>) {
  return new Promise<{ status?: number; body: string }>((done, fail) => {
    const call = request(url, { method: 'POST', headers: { ...headers, 'content-length': '500' } }, (res) => {
      let body = ''
      res.on('data', (chunk) => {
        body += chunk
      })
      res.on('end', () => {
        done({ status: res.statusCode, body })
        call.destroy()
      })
    })
    call.setTimeout(1500, () => call.destroy(new Error('the gateway waited for the body')))
    call.on('error', fail)
    call.flushHeaders()
  })
}

describe('standalone agents negotiation', () => {
  it('connects only the typed v2 parent with a listed digest and a strict body', async () => {
    const core = await start()
    const path = '/v1/aira/agents/attach'
    const detached = await core.post(path, core.attachment('00000000-0000-4000-8000-000000000000'))
    expect(detached).toEqual({ status: 409, body: { error: { code: 'hermes_contract_failed' } } })

    await core.post('/v1/aira/attach-check', { schemaVersion: 1, adapterVersion, profile, action: 'connect' })
    expect(await core.post(path, core.attachment('00000000-0000-4000-8000-000000000000'))).toEqual({
      status: 409,
      body: { error: { code: 'agents_transport_unsupported' } }
    })
    const parentRouteId = await core.parent()
    for (const version of ['hermes-v0.23.2', 'hermes-v0.23.3'])
      expect((await core.post(path, core.attachment(parentRouteId, { adapterVersion: version }))).body).toEqual({
        error: { code: 'agents_transport_unsupported' }
      })
    for (const bad of [
      { extra: true },
      { helperSha256: 'A'.repeat(64) },
      { routeId: parentRouteId },
      { schemaVersion: 3 }
    ])
      expect((await core.post(path, core.attachment(parentRouteId, bad))).status).toBe(400)
    for (const bad of [
      { helperSha256: 'b'.repeat(64) },
      { deadlineMs: Date.now() + 11_000 },
      { deadlineMs: Date.now() - 1 },
      { parentRouteId: '00000000-0000-4000-8000-000000000000' },
      { profile: 'other' }
    ])
      expect((await core.post(path, core.attachment(parentRouteId, bad))).status).toBe(409)
    expect(
      (await core.post(path, core.attachment(parentRouteId), { authorization: 'Bearer ' + '0'.repeat(64) })).status
    ).toBe(401)

    const first = await core.post(path, core.attachment(parentRouteId))
    expect(first).toEqual({
      status: 200,
      body: { schemaVersion: 1, agents: { routeId: expect.any(String), profile } }
    })
    expect(await core.post(path, core.attachment(parentRouteId))).toEqual(first)
    const receipt = join(core.root, 'standalone', 'hermes-agents.json')
    expect(statSync(receipt).mode & 0o777).toBe(0o600)
    const { routeId } = (first.body as { agents: { routeId: string } }).agents
    expect(routeId).not.toBe(parentRouteId)

    const wrong = core.attachment(parentRouteId, { action: 'disconnect', routeId: parentRouteId })
    expect((await core.post(path, wrong)).status).toBe(409)
    const disconnect = core.attachment(parentRouteId, { action: 'disconnect', routeId })
    expect(await core.post(path, disconnect)).toEqual({ status: 200, body: { schemaVersion: 1, agents: null } })
  })

  it('refuses all six routes without the credential and the current route, before the body', async () => {
    const core = await start()
    const { parentRouteId, routeId: old } = await core.connect()
    await core.post('/v1/aira/agents/attach', core.attachment(parentRouteId, { action: 'disconnect', routeId: old }))
    const current = (await core.connect()).routeId
    const credential = { authorization: 'Bearer ' + core.token }
    for (const action of ['quote', 'ingress', 'poll', 'members', 'claim', 'ack']) {
      const url = core.url + '/v1/aira/agents/' + action
      for (const headers of <Record<string, string>[]>[
        credential,
        { ...credential, 'x-aira-agents-route': old },
        { ...credential, 'x-aira-agents-route': parentRouteId },
        { authorization: 'Bearer ' + '0'.repeat(64), 'x-aira-agents-route': current },
        { 'x-aira-agents-route': current }
      ]) {
        const refused = await headersOnly(url, headers)
        expect(refused.status).toBe(403)
        expect(JSON.parse(refused.body)).toEqual({ error: { code: 'agents_route_refused' } })
      }
    }
    expect((await core.poll(current)).deliveries).toEqual([])
    expect(core.logs.join('')).not.toContain(core.token)
  })

  it('sends nothing once the route is revoked, rotated or its parent changes', async () => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    core.allowOwner()
    expect((await core.agents('ingress', routeId, core.say('/dev help'))).body).toEqual({ accepted: true })
    const [delivery] = (await core.poll(routeId)).deliveries
    expect(delivery).toBeDefined()

    // The claim body is still in flight when the route is revoked.
    const body = JSON.stringify({ id: delivery!.id })
    const call = request(core.url + '/v1/aira/agents/claim', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + core.token,
        'x-aira-agents-route': routeId,
        'content-length': String(body.length),
        connection: 'close'
      }
    })
    const answered = once(call, 'response')
    call.write(body.slice(0, 5))
    await new Promise((done) => setTimeout(done, 100))
    await core.post('/v1/aira/agents/attach', core.attachment(parentRouteId, { action: 'disconnect', routeId }))
    call.end(body.slice(5))
    const [response] = await answered
    response.resume()
    expect(response.statusCode).toBe(403)
    expect((await core.agents('claim', routeId, { id: delivery!.id })).status).toBe(403)
    expect(core.value('SELECT state FROM agent_outbox')).toBe('cancelled')

    const next = (await core.connect()).routeId
    await core.post('/v2/aira/attach-check', {
      schemaVersion: 2,
      adapterVersion,
      profile,
      action: 'disconnect',
      routeId: parentRouteId,
      deadlineMs: Date.now() + 9000
    })
    expect((await core.agents('claim', next, { id: delivery!.id })).status).toBe(403)
    await core.parent()
    expect((await core.agents('claim', next, { id: delivery!.id })).status).toBe(403)

    const fresh = (await core.connect()).routeId
    expect((await core.agents('claim', fresh, { id: delivery!.id })).body).toBeNull()
    expect(core.value('SELECT state FROM agent_outbox')).toBe('cancelled')
  })

  it('drains an outstanding acknowledgement at shutdown, on the current route only', async () => {
    const core = await start()
    const { routeId } = await core.connect()
    core.allowOwner()
    await core.agents('ingress', routeId, core.say('/dev help'))
    const [delivery] = (await core.poll(routeId)).deliveries
    expect((await core.agents('claim', routeId, { id: delivery!.id })).status).toBe(200)

    const closing = core.app.close()
    expect((await core.agents('claim', routeId, { id: delivery!.id })).status).toBe(503)
    const sent = { id: delivery!.id, chat: owner, outcome: 'confirmed', nativeIds: ['fixture-native'] }
    expect((await core.agents('ack', '00000000-0000-4000-8000-000000000000', sent)).status).toBe(403)
    expect(await core.agents('ack', routeId, sent)).toEqual({ status: 200, body: { accepted: true } })
    await closing
    apps.splice(apps.indexOf(core.app), 1)
  })
})

const PARENT = 'standalone/hermes.json'
const CHILD = 'standalone/hermes-agents.json'
const MARKER = 'hermes-agents-activation.json'
type Core = Awaited<ReturnType<typeof start>>

describe('standalone agents revocation', () => {
  const disconnectParent = (core: Core, routeId: string) =>
    core.post('/v2/aira/attach-check', {
      schemaVersion: 2,
      adapterVersion,
      profile,
      action: 'disconnect',
      routeId,
      deadlineMs: Date.now() + 9000
    })
  const revocations: [string, (core: Core, parent: string, child: string) => Promise<unknown>][] = [
    [
      'agents disconnect',
      (core, parent, child) =>
        core.post('/v1/aira/agents/attach', core.attachment(parent, { action: 'disconnect', routeId: child }))
    ],
    ['parent disconnect', (core, parent) => disconnectParent(core, parent)],
    [
      'parent replacement',
      async (core, parent) => {
        await disconnectParent(core, parent)
        await core.parent()
      }
    ]
  ]

  it.each(revocations)(
    'never returns after %s, whatever is restored, also after a restart',
    async (_name, revoke) => {
      const first = await start()
      const { parentRouteId, routeId } = await first.connect()
      const saved = [PARENT, CHILD, MARKER].map((name) => [name, readFileSync(join(first.root, name))] as const)
      await revoke(first, parentRouteId, routeId)

      const refused = async (core: Core) => {
        expect(await core.alive(routeId)).toBe(403)
        expect((await core.health()).agentsReason).toBe('agents_transport_missing')
      }
      const restore = (names: readonly string[]) => {
        for (const [name, body] of saved)
          if (names.includes(name)) writeFileSync(join(first.root, name), body, { mode: 0o600 })
      }
      // One by one, in both orders, and finally the activation file too.
      for (const names of [[CHILD], [PARENT], [CHILD], [MARKER]]) {
        restore(names)
        await refused(first)
      }
      await first.app.close()
      apps.splice(apps.indexOf(first.app), 1)
      restore([PARENT, CHILD, MARKER])
      const second = await start({ root: first.root })
      await refused(second)
      const again = await second.connect()
      expect(again.routeId).not.toBe(routeId)
      expect(await second.alive(again.routeId)).toBe(200)
    },
    20_000
  )

  it('stays closed after a stop at any step of a revocation, and cancels before the next route', async () => {
    const first = await start()
    const { routeId } = await first.connect()
    first.allowOwner()
    await first.agents('ingress', routeId, first.say('/dev help'))
    // Stopped after the database step: the activation and the receipt still name the route.
    first.app.storage.tx((db) => db.prepare('DELETE FROM agent_route').run())
    expect(await first.alive(routeId)).toBe(403)
    await first.app.close()
    apps.splice(apps.indexOf(first.app), 1)

    const second = await start({ root: first.root })
    expect(await second.alive(routeId)).toBe(403)
    const next = (await second.connect()).routeId
    expect(second.value('SELECT state FROM agent_outbox')).toBe('cancelled')
    expect((await second.poll(next)).deliveries).toEqual([])
    // A restored backup holds the row and the receipt, never the activation: the route is dormant.
    rmSync(join(second.root, MARKER))
    expect(await second.alive(next)).toBe(403)
  })

  it('never returns when its files were missing at the next connect and come back later', async () => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    const files = [CHILD, MARKER].map((name) => [join(core.root, name), readFileSync(join(core.root, name))] as const)
    for (const [path] of files) rmSync(path)
    const answer = await core.post('/v1/aira/agents/attach', core.attachment(parentRouteId))
    const next = (answer.body as { agents: { routeId: string } }).agents.routeId
    expect(await core.alive(next)).toBe(200)
    for (const [path, body] of files) writeFileSync(path, body, { mode: 0o600 })
    expect(await core.alive(routeId)).toBe(403)
    expect(await core.alive(next)).toBe(403)
  })

  it('answers two connects at once with one route', async () => {
    const core = await start()
    const parentRouteId = await core.parent()
    const [a, b] = await Promise.all(
      [1, 2].map(() => core.post('/v1/aira/agents/attach', core.attachment(parentRouteId)))
    )
    expect(a).toEqual(b)
    expect(a!.status).toBe(200)
  })

  it('ends waiting calls and cancels work in flight, never resending it on a new route', async () => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    const { dm, subject } = core.allowOwner()
    core.grant(subject)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const caller = await core.checkIn()
    core.instruction(caller.session, subject, dm, 'message_handed', true)
    await core.agents('ingress', routeId, core.say('/dev help'))
    const [delivery] = (await core.poll(routeId)).deliveries
    expect((await core.tool('get_messages', { ...caller, resend: true })).body?.messages).toHaveLength(1)
    const waiting = core.tool('get_messages', { ...caller, wait_seconds: 50 })
    await new Promise((done) => setTimeout(done, 200))

    await core.post('/v1/aira/agents/attach', core.attachment(parentRouteId, { action: 'disconnect', routeId }))
    const ended = await waiting
    expect(ended.body).toMatchObject({ ok: false, code: 'unavailable' })
    expect(ended.body).not.toHaveProperty('messages')
    await vi.waitFor(async () => expect(await core.listening()).toBe(false), { timeout: 5000 })
    expect(core.value('SELECT state FROM agent_outbox')).toBe('cancelled')

    const next = (await core.connect()).routeId
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    expect((await core.agents('claim', next, { id: delivery!.id })).body).toBeNull()
    expect((await core.tool('get_messages', { ...caller, resend: true })).body?.messages).toEqual([])
    // The bridge had already accepted it: a late acknowledgement still marks the quote.
    core.app.storage.tx((db) => db.prepare("UPDATE agent_outbox SET state='unknown'").run())
    const sent = { id: delivery!.id, chat: owner, outcome: 'confirmed', nativeIds: ['fixture-native'] }
    expect((await core.agents('ack', next, sent)).body).toEqual({ accepted: true })
    expect(core.value('SELECT count(*) FROM agent_native')).toBe(1)
  }, 20_000)
})

describe('standalone agents leave', () => {
  it('lets a session leave on a held route and refuses it once the route is revoked', async () => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    const { subject } = core.allowOwner()
    core.grant(subject)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const caller = await core.checkIn()
    const seen = () => Date.parse(core.value('SELECT last_seen_at FROM agent_session') as string)
    const leave = await core.heldLeave(caller.client_session_id)
    expect(await leave()).toEqual({ status: 204, data: '' })
    expect(Date.now() - seen()).toBeGreaterThanOrEqual(30 * 60_000)

    await core.checkIn()
    const before = seen()
    const late = await core.heldLeave(caller.client_session_id)
    await core.post('/v1/aira/agents/attach', core.attachment(parentRouteId, { action: 'disconnect', routeId }))
    // The listener refuses the call or has already dropped its socket.
    await late().then(
      (answer) => expect(answer.status).toBe(503),
      () => {}
    )
    expect(seen()).toBe(before)
    await vi.waitFor(async () => expect(await core.listening()).toBe(false), { timeout: 5000 })
  }, 20_000)
})

describe('standalone agents liveness', () => {
  afterEach(() => vi.useRealTimers())

  it('lapses 30 seconds after the last poll and reopens on the next one', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    const core = await start()
    const parentRouteId = await core.parent()
    const attached = await core.post('/v1/aira/agents/attach', core.attachment(parentRouteId))
    const { routeId } = (attached.body as { agents: { routeId: string } }).agents
    // A connect alone proves no helper.
    expect(await core.listening()).toBe(false)
    expect((await core.health()).agentsReason).toBe('agents_transport_missing')
    expect((await core.agents('claim', routeId, { id: 'fixture' })).status).toBe(503)

    const { subject } = core.allowOwner()
    core.grant(subject)
    expect(await core.alive(routeId)).toBe(200)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const caller = await core.checkIn()
    await core.agents('ingress', routeId, core.say('/dev help'))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await core.alive(routeId)).toBe(200)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await core.listening()).toBe(true)

    const waiting = core.tool('get_messages', { ...caller, wait_seconds: 50 })
    await new Promise((done) => setTimeout(done, 200))
    await vi.advanceTimersByTimeAsync(11_000)
    expect((await waiting).body).toMatchObject({ ok: false, code: 'unavailable' })
    await vi.waitFor(async () => expect(await core.listening()).toBe(false), { timeout: 5000 })
    // Not `agents_route_refused`: the adapter would end the route for good.
    for (const action of ['ingress', 'claim', 'quote', 'members'])
      expect(await core.agents(action, routeId, {})).toEqual({
        status: 503,
        body: { error: { code: 'agents_route_waiting' } }
      })
    expect((await core.ownerCall('agents')).status).toBe(503)

    // A lapse is not a revocation: the same route and its work come back.
    expect(await core.alive(routeId)).toBe(200)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    expect((await core.poll(routeId)).deliveries).toHaveLength(1)
  }, 20_000)
})

describe('standalone agents route state', () => {
  const files = { receipt: CHILD, activation: MARKER, parent: PARENT }
  const damage: [string, keyof typeof files, string | null][] = [
    ['a missing activation', 'activation', null],
    ['a different activation', 'activation', '{"routeId":"00000000-0000-4000-8000-000000000000"}'],
    ['a malformed activation', 'activation', 'fixture'],
    ['a missing receipt', 'receipt', null],
    ['a malformed receipt', 'receipt', '{}'],
    ['a missing parent receipt', 'parent', null]
  ]

  it.each(damage)('is revoked for good once %s is seen', async (_name, file, content) => {
    for (const observe of ['door', 'status'] as const) {
      const core = await start()
      const { routeId } = await core.connect()
      core.allowOwner()
      await core.agents('ingress', routeId, core.say('/dev help'))
      await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
      const path = join(core.root, files[file])
      const saved = readFileSync(path)
      if (content === null) rmSync(path)
      else writeFileSync(path, content, { mode: 0o600 })
      if (observe === 'door') expect(await core.alive(routeId)).toBe(403)
      else expect((await core.health()).agentsReason).toBe('agents_transport_missing')
      writeFileSync(path, saved, { mode: 0o600 })
      expect(await core.alive(routeId)).toBe(403)
      expect(core.value('SELECT count(*) FROM agent_route')).toBe(0)
      expect(core.value('SELECT state FROM agent_outbox')).toBe('cancelled')
      await vi.waitFor(async () => expect(await core.listening()).toBe(false), { timeout: 5000 })
    }
  })

  it('only refuses while a file cannot be read, and revokes nothing', async () => {
    const core = await start()
    const { routeId } = await core.connect()
    core.allowOwner()
    await core.agents('ingress', routeId, core.say('/dev help'))
    for (const file of Object.values(files)) {
      chmodSync(join(core.root, file), 0o000)
      expect((await core.agents('poll', routeId, { capabilities: core.capabilities })).status).toBe(503)
      expect((await core.health()).agentsReason).toBe('agents_transport_missing')
      chmodSync(join(core.root, file), 0o600)
      expect(await core.alive(routeId)).toBe(200)
    }
    expect(core.value('SELECT state FROM agent_outbox')).toBe('pending')
  })
})

describe('standalone agents negotiation reads the same route state', () => {
  const disconnect = (core: Core, parent: string, routeId: string) =>
    core.post('/v1/aira/agents/attach', core.attachment(parent, { action: 'disconnect', routeId }))
  const parentChange = (core: Core) =>
    core.post('/v2/aira/attach-check', {
      schemaVersion: 2,
      adapterVersion,
      profile,
      action: 'disconnect',
      routeId: '00000000-0000-4000-8000-000000000000',
      deadlineMs: Date.now() + 9000
    })

  it.each([
    ['an agents disconnect', CHILD, disconnect],
    ['a refused parent change', PARENT, parentChange]
  ] as const)('revokes a mismatch that %s sees before it refuses', async (_name, file, call) => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    const path = join(core.root, file)
    const saved = readFileSync(path)
    rmSync(path)
    expect((await call(core, parentRouteId, routeId)).status).toBe(409)
    writeFileSync(path, saved, { mode: 0o600 })
    expect(await core.alive(routeId)).toBe(403)
  })

  it('answers 503 and changes nothing while the route state cannot be read', async () => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    core.allowOwner()
    await core.agents('ingress', routeId, core.say('/dev help'))
    for (const file of [MARKER, CHILD, PARENT]) {
      chmodSync(join(core.root, file), 0o000)
      for (const call of [
        () => core.post('/v1/aira/agents/attach', core.attachment(parentRouteId)),
        () => disconnect(core, parentRouteId, routeId),
        () => parentChange(core)
      ])
        expect((await call()).status).toBe(503)
      chmodSync(join(core.root, file), 0o600)
      expect(await core.alive(routeId)).toBe(200)
    }
    expect(core.value('SELECT state FROM agent_outbox')).toBe('pending')
  })
})

describe('standalone agents route reads and revocation cleanup', () => {
  afterEach(() => vi.useRealTimers())
  const disconnect = (core: Core, parent: string, routeId: string) =>
    core.post('/v1/aira/agents/attach', core.attachment(parent, { action: 'disconnect', routeId }))

  it.each(['poll', 'disconnect'])('opens each receipt once, so a passing fault revokes nothing (%s)', async (call) => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    core.allowOwner()
    await core.agents('ingress', routeId, core.say('/dev help'))
    let opened = 0
    disk.read = (path) => {
      if (path.endsWith(PARENT) && ++opened >= 2) throw Object.assign(new Error('fixture'), { code: 'EIO' })
    }
    if (call === 'poll') {
      expect([200, 503]).toContain(await core.alive(routeId))
      disk.read = undefined
      expect(await core.alive(routeId)).toBe(200)
      expect(core.value('SELECT state FROM agent_outbox')).toBe('pending')
    } else expect((await disconnect(core, parentRouteId, routeId)).status).toBe(200)
  })

  it.each(['the activation', 'the epoch'])(
    'ends waits and the listener when %s cannot be written, and finishes the cleanup later',
    async (what) => {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], shouldAdvanceTime: true })
      const core = await start()
      const { parentRouteId, routeId } = await core.connect()
      core.grant(core.allowOwner().subject)
      await core.agents('ingress', routeId, core.say('/dev help'))
      await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
      const caller = await core.checkIn()
      const waiting = core.tool('get_messages', { ...caller, wait_seconds: 50 })
      await new Promise((done) => setTimeout(done, 200))
      // A directory in the epoch file's place can be neither read nor replaced.
      const epoch = join(core.root, 'agents', 'epoch')
      const saved = readFileSync(epoch)
      if (what === 'the epoch') {
        rmSync(epoch)
        mkdirSync(epoch)
      } else
        disk.write = (path) => {
          if (path.endsWith(MARKER)) throw new Error('fixture')
        }
      expect((await disconnect(core, parentRouteId, routeId)).status).toBeGreaterThanOrEqual(500)
      expect((await waiting).body).toMatchObject({ ok: false, code: 'unavailable' })
      await vi.waitFor(async () => expect(await core.listening()).toBe(false), { timeout: 5000 })
      if (what === 'the epoch') {
        rmSync(epoch, { recursive: true })
        writeFileSync(epoch, saved, { mode: 0o600 })
      }
      disk.write = undefined
      await vi.advanceTimersByTimeAsync(60_000)
      expect(core.value('SELECT state FROM agent_outbox')).toBe('cancelled')
      expect(await core.alive(routeId)).toBe(403)
    }
  )
})

describe('standalone agents unfinished cleanup', () => {
  afterEach(() => vi.useRealTimers())
  const disconnect = (core: Core, parent: string, routeId: string) =>
    core.post('/v1/aira/agents/attach', core.attachment(parent, { action: 'disconnect', routeId }))
  async function started() {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], shouldAdvanceTime: true })
    const core = await start()
    return { core, ...(await core.connect()) }
  }
  const sweep = () => vi.advanceTimersByTimeAsync(60_000)

  it('owes nothing when the row could not be deleted, so a later sweep keeps the route', async () => {
    const { core, parentRouteId, routeId } = await started()
    core.app.storage.tx((db) =>
      db.exec("CREATE TRIGGER kept BEFORE DELETE ON agent_route BEGIN SELECT RAISE(ABORT, 'fixture'); END")
    )
    expect((await disconnect(core, parentRouteId, routeId)).status).toBeGreaterThanOrEqual(500)
    core.app.storage.tx((db) => db.exec('DROP TRIGGER kept'))
    expect(await core.post('/v1/aira/agents/attach', core.attachment(parentRouteId))).toMatchObject({ status: 200 })
    expect(await core.alive(routeId)).toBe(200)
    await sweep()
    expect(await core.alive(routeId)).toBe(200)
  })

  it('finishes an owed cleanup before a new route, which the sweep then leaves alone', async () => {
    const { core, parentRouteId, routeId } = await started()
    disk.write = (path) => {
      if (path.endsWith(MARKER)) throw new Error('fixture')
    }
    expect((await disconnect(core, parentRouteId, routeId)).status).toBe(503)
    disk.write = undefined
    const next = (await core.connect()).routeId
    await sweep()
    expect(await core.alive(next)).toBe(200)
  })

  it('disconnects with the activation it first read', async () => {
    const { core, parentRouteId, routeId } = await started()
    let opened = 0
    disk.read = (path) => {
      if (path.endsWith(MARKER) && ++opened >= 2) throw Object.assign(new Error('fixture'), { code: 'EIO' })
    }
    expect((await disconnect(core, parentRouteId, routeId)).status).toBe(200)
    disk.read = undefined
    expect(readFileSync(join(core.root, MARKER), 'utf8')).toContain('revoked')
  })

  it('leaves the receipt for a retried disconnect while the cleanup is owed', async () => {
    const { core, parentRouteId, routeId } = await started()
    // A directory in the epoch file's place can be neither read nor replaced.
    const epoch = join(core.root, 'agents', 'epoch')
    const saved = readFileSync(epoch)
    rmSync(epoch)
    mkdirSync(epoch)
    expect((await disconnect(core, parentRouteId, routeId)).status).toBeGreaterThanOrEqual(500)
    await sweep()
    expect(readFileSync(join(core.root, CHILD), 'utf8')).toContain(routeId)
    rmSync(epoch, { recursive: true })
    writeFileSync(epoch, saved, { mode: 0o600 })
    expect((await disconnect(core, parentRouteId, routeId)).status).toBe(200)
  })

  it.each([false, true])('finishes a receipt that could not be written (reconnected: %s)', async (again) => {
    const { core, parentRouteId, routeId } = await started()
    disk.write = (path) => {
      if (path.endsWith(CHILD)) throw new Error('fixture')
    }
    expect((await disconnect(core, parentRouteId, routeId)).status).toBe(503)
    disk.write = undefined
    const next = again ? (await core.connect()).routeId : undefined
    await sweep()
    const receipt = readFileSync(join(core.root, CHILD), 'utf8')
    expect(receipt).toContain(next ?? 'disconnected')
    if (next) expect(await core.alive(next)).toBe(200)
  })

  it('finishes an owed receipt after a restart, and stays closed until then', async () => {
    const { core, parentRouteId, routeId } = await started()
    disk.write = (path) => {
      if (path.endsWith(CHILD)) throw new Error('fixture')
    }
    expect((await disconnect(core, parentRouteId, routeId)).status).toBe(503)
    await core.app.close()
    apps.splice(apps.indexOf(core.app), 1)
    const second = await start({ root: core.root })
    expect(await second.alive(routeId)).toBe(403)
    expect(readFileSync(join(core.root, CHILD), 'utf8')).toContain(routeId)
    disk.write = undefined
    await sweep()
    expect(readFileSync(join(core.root, CHILD), 'utf8')).toContain('disconnected')
    expect(await second.alive(routeId)).toBe(403)
  })
})

describe('standalone agents lease end', () => {
  afterEach(async () => {
    // The listener closes on a timer, which must not be thrown away with the fake clock.
    await vi.advanceTimersByTimeAsync(100)
    vi.useRealTimers()
  })

  it.each([0, 50])('ends waiting calls 30 seconds after the last poll (clock set back %i ms)', async (back) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    const core = await start()
    const { routeId } = await core.connect()
    core.grant(core.allowOwner().subject)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const caller = await core.checkIn()
    const waiting = core.tool('get_messages', { ...caller, wait_seconds: 50 })
    await new Promise((done) => setTimeout(done, 200))
    expect(await core.alive(routeId)).toBe(200)
    // With the clock set back, the timer fires before the lease has run out.
    vi.setSystemTime(Date.now() - back)
    await vi.advanceTimersByTimeAsync(30_000 + back)
    const late = new Promise((done) => setTimeout(() => done('still waiting'), 60))
    expect(await Promise.race([waiting.then(() => 'ended'), late])).toBe('ended')
  })
})

describe('standalone agents late poll', () => {
  afterEach(() => vi.useRealTimers())

  async function waitingCall() {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    const core = await start()
    const { routeId } = await core.connect()
    core.grant(core.allowOwner().subject)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const caller = await core.checkIn()
    const waiting = core.tool('get_messages', { ...caller, wait_seconds: 50 })
    await new Promise((done) => setTimeout(done, 200))
    return { core, routeId, waiting }
  }

  it('ends what waited through the lapse before it opens a new lease, timer fired or not', async () => {
    const { core, routeId, waiting } = await waitingCall()
    // The clock is past the lease, and the lapse timer has not fired.
    vi.setSystemTime(Date.now() + 30_050)
    expect(await core.alive(routeId)).toBe(200)
    expect((await waiting).body).toMatchObject({ ok: false, code: 'unavailable' })
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
  })

  it('renews nothing for a poll that is not valid', async () => {
    const { core, routeId, waiting } = await waitingCall()
    await vi.advanceTimersByTimeAsync(31_000)
    await waiting
    await vi.waitFor(async () => expect(await core.listening()).toBe(false), { timeout: 5000 })
    for (const body of [{}, { capabilities: {} }]) expect((await core.agents('poll', routeId, body)).status).toBe(400)
    expect((await core.health()).agentsReason).toBe('agents_transport_missing')
    expect(await core.listening()).toBe(false)
  })
})

describe('standalone agents handlers that await a body', () => {
  // A revocation closes the listener 50 ms later. Frozen, the open request is still there on the next route.
  const holdListener = () => vi.useFakeTimers({ toFake: ['setTimeout'] })
  afterEach(async () => {
    if (!vi.isFakeTimers()) return
    await vi.runOnlyPendingTimersAsync()
    vi.useRealTimers()
  })

  async function asking() {
    const core = await start()
    const route = await core.connect()
    const dm = core.chat(owner, 'dm')
    setSetting(core.app.storage, { level: 'chat', scope: dm, key: 'features.agents', value: false, actor: 'fixture' })
    await core.agents('ingress', route.routeId, core.say('/dev'))
    const { people } = (await core.ownerCall('agents')).body as unknown as {
      people: { subjectId: string; request: { at: string } }[]
    }
    const [person] = people
    const change = { change: 'allow', requestedAt: person!.request.at }
    return { core, ...route, path: `agents/people/${person!.subjectId}`, change }
  }
  const disconnect = (core: Core, parent: string, routeId: string) =>
    core.post('/v1/aira/agents/attach', core.attachment(parent, { action: 'disconnect', routeId }))

  it.each([false, true])('commits no owner decision after its route ended (reconnected: %s)', async (again) => {
    const { core, parentRouteId, routeId, path, change } = await asking()
    const finish = await core.heldOwner(path, change)
    await disconnect(core, parentRouteId, routeId)
    if (again) await core.connect()
    expect((await finish()).status).toBe(503)
    expect(core.value('SELECT count(*) FROM agent_person')).toBe(0)
  })

  it('runs no tool call that was admitted on an earlier route', async () => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    core.grant(core.allowOwner().subject)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const finish = await core.heldTool('check_in', {
      client_session_id: 'fixture-session',
      name: 'fixture run',
      project: 'p'
    })
    holdListener()
    await disconnect(core, parentRouteId, routeId)
    const next = await core.connect()
    expect(next.routeId).not.toBe(routeId)
    expect((await finish()).status).toBe(503)
    expect(core.value('SELECT count(*) FROM agent_session')).toBe(0)
  })

  it('lists no tools for a request that was admitted on an earlier route', async () => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    core.grant(core.allowOwner().subject)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const finish = await core.heldList()
    holdListener()
    await disconnect(core, parentRouteId, routeId)
    await core.connect()
    const answer = await finish()
    expect(answer.data).not.toContain('check_in')
  })

  it.each([
    ['ping', {}],
    ['initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'late', version: '1' } }]
  ])('answers no %s for a request that was admitted on an earlier route', async (method, params) => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    core.grant(core.allowOwner().subject)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const finish = await core.heldMethod(method, params)
    holdListener()
    await disconnect(core, parentRouteId, routeId)
    await core.connect()
    expect((await finish()).status).toBe(503)
  })

  it('shows no consent page after the route changed during the client lookup', async () => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const id = 'https://claude.ai/oauth/claude-code-client-metadata'
    const redirect = 'http://127.0.0.1:5555/callback'
    const real = globalThis.fetch
    let answer!: () => void
    const asked = new Promise<void>((seen) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        if (input !== id) return real(input, init)
        seen()
        return new Promise((done) => {
          answer = () => done(Response.json({ client_id: id, redirect_uris: [redirect] }))
        })
      })
    })
    const page = core.authorize({
      client_id: id,
      redirect_uri: redirect,
      response_type: 'code',
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
      resource: 'https://fixture.invalid/mcp',
      scope: 'sessions'
    })
    await asked
    holdListener()
    await disconnect(core, parentRouteId, routeId)
    await core.connect()
    answer()
    expect(await page).toBe(503)
    vi.mocked(globalThis.fetch).mockRestore()
  })

  it('serves no sign-in request that was admitted on an earlier route', async () => {
    const core = await start()
    const { parentRouteId, routeId } = await core.connect()
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    const finish = await core.heldRegistration()
    holdListener()
    await disconnect(core, parentRouteId, routeId)
    await core.connect()
    const answer = await finish()
    expect(answer?.status).toBe(503)
  })
})

describe('standalone agents group work from a legacy database', () => {
  it('cancels it at start with a record, and hands over only DM work', async () => {
    const first = await start()
    await first.connect()
    const { dm, subject } = first.allowOwner()
    const group = first.chat(room, 'group')
    first.grant(subject)
    await vi.waitFor(async () => expect(await first.listening()).toBe(true), { timeout: 5000 })
    const caller = await first.checkIn()
    first.instruction(caller.session, subject, group, 'message_group_waiting')
    first.instruction(caller.session, subject, group, 'message_group_handed', true)
    first.instruction(caller.session, subject, dm, 'message_direct')
    first.app.storage.tx((db) => {
      const at = new Date().toISOString()
      db.prepare('INSERT INTO agent_share VALUES (?,?,?,?)').run(caller.session, group, 'shared', at)
      db.prepare("INSERT INTO agent_group_post VALUES ('post_1',?,?,NULL,'armed',?,'9999-01-01T00:00:00.000Z')").run(
        caller.session,
        group,
        at
      )
    })
    await first.app.close()
    apps.splice(apps.indexOf(first.app), 1)

    const core = await start({ root: first.root })
    const stored = (id: string) => core.value(`SELECT state FROM agent_message WHERE message_id='${id}'`)
    expect(stored('message_group_waiting')).toBe('cancelled')
    expect(stored('message_direct')).toBe('waiting')
    expect(core.value("SELECT outcome FROM agent_outcome WHERE message_id='message_group_waiting'")).toBe('cancelled')
    expect(core.value('SELECT count(*) FROM agent_share')).toBe(0)
    expect(core.value('SELECT state FROM agent_group_post')).toBe('cancelled')
    expect(core.logs.some((line) => line.includes('agents.group_work_cancelled'))).toBe(true)

    // The route survives the restart. Group rows that appear later are still never read.
    const routeId = (JSON.parse(readFileSync(join(core.root, CHILD), 'utf8')) as { routeId: string }).routeId
    expect(await core.alive(routeId)).toBe(200)
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    core.instruction(caller.session, subject, group, 'message_late_waiting')
    core.instruction(caller.session, subject, group, 'message_late_handed', true)
    // Another person's direct message, filed against this session, is not this person's work.
    const peer = core.chat('peer-fixture@lid', 'dm')
    core.instruction(caller.session, 'peer-subject', peer, 'message_peer_waiting')
    core.instruction(caller.session, subject, peer, 'message_peer_chat', true)
    const ids = async (args: Record<string, unknown>) =>
      ((await core.tool('get_messages', { ...caller, ...args })).body!.messages as { id: string }[]).map((m) => m.id)
    expect(await ids({})).toEqual(['message_direct'])
    expect(await ids({ resend: true })).toEqual(['message_direct'])
  }, 20_000)
})

describe('standalone agents capability', () => {
  it('starts closed without it and opens and closes the listener with it', async () => {
    const core = await start()
    core.allowOwner()
    expect(await core.listening()).toBe(false)
    expect((await core.health()).agentsReason).toBe('agents_transport_missing')
    expect((await core.ownerCall('health')).body).toMatchObject({
      agentsReason: 'agents_transport_missing',
      capabilities: { agents: false }
    })
    const missing = { status: 503, body: { error: 'agents_transport_missing' } }
    expect(await core.ownerCall('agents')).toEqual(missing)
    expect(await core.ownerCall('agents/people/s_fixture', 'PUT', { change: 'allow' })).toEqual(missing)

    const { parentRouteId, routeId } = await core.connect()
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
    expect((await core.health()).agentsReason).toBeUndefined()
    const held = (await core.ownerCall('health')).body
    expect(held.capabilities.agents).toBe(true)
    expect(held).not.toHaveProperty('agentsReason')
    const view = await core.ownerCall('agents')
    expect(view.status).toBe(200)
    expect(view.body).toMatchObject({ status: { listener: true, publicUrl: 'https://fixture.invalid' } })
    // Access starts from a request: the person asks in their DM, then the owner approves that request.
    const guest = 'guest-fixture@lid'
    core.chat(guest, 'dm')
    expect((await core.poll(routeId)).requests).toEqual([guest])
    const asked = core.say('/dev', { chat: guest, sender: guest })
    expect((await core.agents('ingress', routeId, asked)).body).toEqual({ accepted: true })
    const people = (await core.ownerCall('agents')).body.people as {
      subjectId: string
      request: { state: string; at: string } | null
    }[]
    const { subjectId, request: open } = people.find((person) => person.request)!
    expect(open!.state).toBe('pending')
    const allow = (more: object) =>
      core.ownerCall('agents/people/' + subjectId, 'PUT', { change: 'allow', ...more }).then((answer) => answer.status)
    expect(await allow({})).toBe(409)
    expect(await allow({ requestedAt: open!.at })).toBe(200)
    expect((await core.poll(routeId)).requests).toEqual([])

    await core.post('/v1/aira/agents/attach', core.attachment(parentRouteId, { action: 'disconnect', routeId }))
    await vi.waitFor(async () => expect(await core.listening()).toBe(false), { timeout: 5000 })
    await core.connect()
    await vi.waitFor(async () => expect(await core.listening()).toBe(true), { timeout: 5000 })
  })

  it('has no listener, owner route or capability while agents are off', async () => {
    const core = await start({ enabled: false })
    await core.connect()
    expect(await core.listening()).toBe(false)
    expect((await core.ownerCall('agents')).status).toBe(404)
    expect((await core.ownerCall('health')).body.capabilities.agents).toBe(false)
    expect((await core.health()).agentsReason).toBeUndefined()
  })

  it('shows tools, the prompt note and commands only while held, in direct messages', async () => {
    const core = await start({ configured: true })
    const parentRouteId = await core.parent()
    core.allowOwner()
    core.chat(room, 'group')
    let mids = 0
    async function turn(text: string, chat = owner) {
      const before = core.model.requests.length
      const result = await core.post('/v2/aira/turn', {
        schemaVersion: 2,
        routeId: parentRouteId,
        profile,
        platform: 'whatsapp',
        kind: chat === room ? 'group' : 'dm',
        chat,
        sender: owner,
        mid: 'fixture-turn-' + ++mids,
        text
      })
      expect(result.status).toBe(200)
      return JSON.stringify(core.model.requests.slice(before))
    }
    const list = async (text: string, chat = owner) => {
      await turn(text, chat)
      return core.value("SELECT content FROM session_message WHERE role='assistant' ORDER BY id DESC LIMIT 1") as string
    }
    const hidden = (request: string) => {
      expect(request).not.toContain('agents_lookup')
      expect(request).not.toContain('agents_prepare')
      expect(request).not.toContain('Agents:')
    }

    hidden(await turn('fixture question one'))
    expect(await list('/help')).not.toContain('/dev')
    expect(await list('/list')).not.toContain('My Agents')

    const attached = await core.post('/v1/aira/agents/attach', core.attachment(parentRouteId))
    await core.alive((attached.body as { agents: { routeId: string } }).agents.routeId)
    const shown = await turn('fixture question two')
    expect(core.model.requests.at(-1)?.tools?.map((tool) => tool.name)).toContain('agents_lookup')
    expect(shown).toContain('Agents: on.')
    expect(shown).not.toMatch(/even in groups|In groups,|share a session/)
    expect(await list('/help')).toContain('/dev')
    expect(await list('/list')).toContain('My Agents')
    hidden(await turn('fixture question three', room))
    expect(await list('/help', room)).not.toContain('/dev')
    expect(await list('/list', room)).not.toContain('My Agents')
  }, 20_000)
})

describe('standalone agents direct messages only', () => {
  it('refuses every group path from an adapter that claims groups', async () => {
    const core = await start()
    const { routeId } = await core.connect()
    const { dm, subject } = core.allowOwner()
    const group = core.chat(room, 'group')

    const polled = await core.poll(routeId)
    expect(polled.members).toEqual([])
    expect(polled.chats.map((chat) => chat.id)).toEqual([owner])
    expect((await core.ownerCall('agents')).body.status.capabilities).toEqual({
      send: true,
      mentions: false,
      groups: false,
      resolveLid: false
    })
    const members = { chat: room, name: 'Room', members: [{ id: owner }, { id: 'self@lid' }] }
    expect((await core.agents('members', routeId, members)).body).toEqual({ accepted: false })
    for (const table of ['agent_group', 'agent_member', 'agent_alias'])
      expect(core.value('SELECT count(*) FROM ' + table)).toBe(0)

    for (const text of ['/dev', '/dev share 1 to A']) {
      const sent = core.say(text, { kind: 'group', chat: room, mentionsBot: true })
      expect((await core.agents('ingress', routeId, sent)).body).toEqual({ accepted: false })
    }
    expect(core.value('SELECT count(*) FROM agent_outbox')).toBe(0)

    for (const text of ['/dev help', '/dev share 1 to A'])
      expect((await core.agents('ingress', routeId, core.say(text))).body).toEqual({ accepted: true })
    const replies: string[] = []
    for (const { id } of (await core.poll(routeId)).deliveries)
      replies.push(((await core.agents('claim', routeId, { id })).body as { text: string }).text)
    core.app.storage.tx((db) => db.prepare("UPDATE agent_outbox SET state='confirmed'").run())
    expect(replies[0]).toContain('*/dev forget*')
    expect(replies.join('\n')).not.toMatch(/\/dev (un)?share|group|Sharing/i)
    expect(core.value('SELECT count(*) FROM agent_share')).toBe(0)

    // A group card from an earlier legacy database is cancelled, never sent.
    core.app.storage.tx((db) => {
      const at = new Date().toISOString()
      db.prepare(
        `INSERT INTO agent_outbox (delivery_id,class,chat_id,moment,page,for_subject_id,created_at,state,not_before,
         text_expires_at) VALUES ('fixture-card','reply',?,'slash',1,?,?,'pending',?,'9999-01-01T00:00:00.000Z')`
      ).run(group, subject, at, at)
    })
    expect(dm).not.toBe(group)
    expect((await core.agents('claim', routeId, { id: 'fixture-card' })).body).toBeNull()
    expect(core.value("SELECT state FROM agent_outbox WHERE delivery_id='fixture-card'")).toBe('cancelled')
  })
})

it('leaves agents text, epoch and the activation marker out of a standalone backup', async () => {
  const core = await start()
  await core.connect()
  mkdirSync(join(core.root, 'agents', 'text'), { recursive: true, mode: 0o700 })
  writeFileSync(join(core.root, 'agents', 'text', 'fixture'), 'synthetic private text', { mode: 0o600 })
  const script = `
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from deploy.cli import backup
print(json.dumps(sorted(backup._scan_root(Path(sys.argv[2]), True))))`
  const run = spawnSync('python3', ['-I', '-B', '-c', script, resolve('.'), core.root], { encoding: 'utf8' })
  expect(run.stderr).toBe('')
  const covered = JSON.parse(run.stdout) as string[]
  expect(covered).toContain('standalone/hermes-agents.json')
  expect(covered.filter((path) => /^agents(\/|$)|activation/.test(path))).toEqual([])
})

it('leaves the legacy gateway without an attach route or a route header', async () => {
  const { startApp } = await import('../support/app.js')
  const { gatewayToken } = await import('../../src/gateway/token.js')
  const dataDir = tmpDir('aira-agents-legacy-')
  const token = gatewayToken(dataDir, 'warn')!
  const { baseUrl } = await startApp(queueModel([]), { dataDir })
  const send = async (action: string, headers: Record<string, string>) => {
    const result = await fetch(baseUrl + '/v1/aira/agents/' + action, { method: 'POST', headers, body: '{}' })
    return { status: result.status, body: await result.json() }
  }
  expect((await send('attach', { authorization: 'Bearer ' + token })).status).toBe(404)
  expect(await send('poll', {})).toEqual({ status: 401, body: { error: { code: 'gateway_auth_required' } } })
})
