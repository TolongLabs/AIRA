import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { type App, createApp } from '../../src/app.js'
import type { PackSet } from '../../src/character/loader.js'
import { createStandaloneModelStore } from '../../src/config/standalone-models.js'
import { createStandaloneSetup } from '../../src/config/standalone-setup.js'
import { createStandaloneDeliveryLedger } from '../../src/gateway/standalone-delivery.js'
import type { ModelClient } from '../../src/models/types.js'
import { createLogger } from '../../src/records/logger.js'
import { pruneRecords } from '../../src/records/retention.js'
import { updateTurnRecord } from '../../src/records/turn-record.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import type { Storage } from '../../src/storage/database.js'
import { closeTurn, openTurn, receiveInbound } from '../../src/storage/turns.js'
import { loadBundleRegistry } from '../../src/whatsapp/protocol.js'
import { queueModel } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const apps: App[] = []
const servers: Server[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done))
})

function setupConfig(root: string) {
  return testConfig((value) => {
    value.storage.path = root
    value.storage.minFreeMb = 2
    value.storage.criticalFreeMb = 1
    value.gateway.hostDataDir = '/host/fixture'
    value.memory.enabled = 'off'
    value.turn.batchMs = 20
  })
}

function applyModel(root: string) {
  const store = createStandaloneModelStore(root, setupConfig(root))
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

async function boot(
  root: string,
  env: NodeJS.ProcessEnv = { AIRA_INSTALL_MODE: 'standalone' },
  answer = 'fixture reply alpha',
  model: ModelClient = queueModel([{ text: answer }])
) {
  // Jumped once the link exists, so the runtime is heard without the ten seconds after a start.
  let jump = 0
  const app = await createApp({
    config: setupConfig(root),
    env,
    monotonic: () => performance.now() + jump,
    clients: { main: model },
    logger: createLogger({ level: 'error', module: 'test', sink: () => undefined })
  })
  apps.push(app)
  jump = 11_000
  const gateway = await app.listen(0, '127.0.0.1')
  const site = await app.listenSite(0, '127.0.0.1')
  app.completeStartup()
  const origin = `http://127.0.0.1:${site.port}`
  const standalone = env.AIRA_INSTALL_MODE === 'standalone'
  const owner = standalone ? readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim() : 'legacy-fixture'
  const gatewayToken = standalone ? readFileSync(join(root, 'standalone', 'gateway.token'), 'utf8').trim() : ''
  async function call(path: string, init: RequestInit = {}, headers: Record<string, string> = {}) {
    const response = await fetch(`${origin}/owner-api/core/${path}`, {
      ...init,
      headers: { 'x-tolongai-token': owner, 'content-type': 'application/json', ...headers }
    })
    return { status: response.status, body: (await response.json()) as unknown }
  }
  const setup = () => call('setup')
  const confirm = (body: unknown = {}) => call('setup/confirm', { method: 'POST', body: JSON.stringify(body) })
  async function send(path: string, body: unknown) {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gatewayToken, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    expect(response.status).toBe(200)
    return (await response.json()) as unknown
  }
  async function close() {
    apps.splice(apps.indexOf(app), 1)
    await app.close()
  }
  return { app, origin, gatewayPort: gateway.port, call, setup, confirm, send, close }
}
type Core = Awaited<ReturnType<typeof boot>>

const attach = (capabilities?: string[]) => ({
  schemaVersion: capabilities ? 2 : 1,
  adapterVersion: 'hermes-v0.23.4',
  profile: 'fixture',
  action: 'connect',
  ...(capabilities ? { capabilities, deadlineMs: Date.now() + 10_000 } : {})
})
const turn = (mid: string) => ({
  schemaVersion: 1,
  profile: 'fixture',
  platform: 'whatsapp',
  kind: 'dm',
  chat: 'fixture-a',
  sender: 'fixture-a',
  mid,
  text: 'synthetic request'
})

async function enableChat(core: Core) {
  setSetting(core.app.storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'test' })
  const chats = z.object({ chats: z.array(z.object({ chatId: z.string() })) }).parse((await core.call('chats')).body)
  const changed = await core.call(`chats/${chats.chats[0]!.chatId}/status`, {
    method: 'PUT',
    body: JSON.stringify({ status: 'active' })
  })
  expect(changed.status).toBe(200)
}

async function replyOnce(core: Core) {
  await core.send('/v1/aira/attach-check', attach())
  await core.send('/v1/aira/turn', turn('m1'))
  await enableChat(core)
  await core.send('/v1/aira/turn', turn('m2'))
}

/** Plays the managed runtime and the owner until the invented account is confirmed. */
async function confirmAccount(core: Core, root: string) {
  const linkToken = readFileSync(join(root, 'standalone', 'whatsapp-link.token'), 'utf8').trim()
  const runtimeId = randomUUID()
  let seq = 0
  async function link(path: 'sync' | 'event', body: Record<string, unknown>) {
    const response = await fetch(`http://127.0.0.1:${core.gatewayPort}/v3/aira/link/${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + linkToken, 'content-type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 3, runtimeId, ...(path === 'sync' ? { seq: ++seq } : {}), ...body })
    })
    expect(response.ok).toBe(true)
  }
  await link('sync', {
    bundleId: loadBundleRegistry().id,
    buildSha: 'unknown',
    phase: 'idle',
    session: null,
    account: null,
    connected: false,
    attemptId: null,
    generation: null
  })
  const paired = await core.call('whatsapp/pair', { method: 'POST', body: '{"expectedGeneration":0}' })
  const { attemptId, generation } = paired.body as { attemptId: string; generation: number }
  await link('event', { type: 'linked', account: '1234567890', attemptId, generation })
  const whatsapp = async () => ((await core.setup()).body as { milestones: { whatsapp: boolean } }).milestones.whatsapp
  expect(await whatsapp()).toBe(false)
  expect((await core.call('whatsapp/confirm', { method: 'POST', body: JSON.stringify({ attemptId }) })).status).toBe(
    200
  )
}

const record = (root: string) => join(root, 'standalone', 'setup.json')
const stored = (root: string) => JSON.parse(readFileSync(record(root), 'utf8')) as Record<string, unknown>

describe('standalone setup progress', () => {
  it('seeds a fresh installation as open with a private record', async () => {
    const root = tmpDir('aira-setup-')
    const core = await boot(root)
    expect(await core.setup()).toEqual({
      status: 200,
      body: {
        schemaVersion: 1,
        state: 'open',
        completedBy: null,
        milestones: { model: false, whatsapp: false, chat: false, reply: 'none' },
        next: 'model'
      }
    })
    expect(stored(root)).toMatchObject({ schemaVersion: 1, state: 'open', completedBy: null })
    expect(statSync(record(root)).mode & 0o777).toBe(0o600)
    expect(await core.confirm()).toEqual({ status: 409, body: { error: 'setup_incomplete' } })
  })

  it('advances from authoritative state, survives a restart and completes only by confirmation', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    let core = await boot(root)
    expect((await core.setup()).body).toMatchObject({ milestones: { model: true }, next: 'whatsapp' })
    await core.send('/v1/aira/attach-check', attach())
    await core.send('/v1/aira/turn', turn('m1'))
    expect((await core.setup()).body).toMatchObject({ milestones: { whatsapp: true, chat: false }, next: 'chat' })
    await enableChat(core)
    expect((await core.setup()).body).toMatchObject({ milestones: { chat: true, reply: 'none' }, next: 'reply' })
    expect(await core.confirm()).toEqual({ status: 409, body: { error: 'setup_incomplete' } })
    await core.send('/v1/aira/turn', turn('m2'))
    expect((await core.setup()).body).toMatchObject({ milestones: { reply: 'generated' }, next: 'confirm' })

    await core.close()
    core = await boot(root)
    expect((await core.setup()).body).toMatchObject({ state: 'open', completedBy: null, next: 'confirm' })
    expect(await core.confirm({ sent: true })).toEqual({ status: 400, body: { error: 'invalid_body' } })
    const done = await core.confirm()
    expect(done).toMatchObject({ status: 200, body: { state: 'complete', completedBy: 'owner', next: null } })
    const bytes = readFileSync(record(root), 'utf8')
    expect(await core.confirm()).toEqual(done)
    expect(readFileSync(record(root), 'utf8')).toBe(bytes)

    await core.close()
    core = await boot(root)
    expect((await core.setup()).body).toMatchObject({ state: 'complete', completedBy: 'owner', next: null })
  })

  it('reports sent only from a confirmed typed delivery', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    const core = await boot(root)
    const connected = await core.send('/v2/aira/attach-check', attach(['text']))
    const routeId = z.object({ hermes: z.object({ routeId: z.uuid() }) }).parse(connected).hermes.routeId
    const typed = (mid: string) => ({ ...turn(mid), schemaVersion: 2, routeId })
    await core.send('/v2/aira/turn', typed('m1'))
    await enableChat(core)
    const reply = await core.send('/v2/aira/turn', typed('m2'))
    const id = z.object({ deliveries: z.array(z.object({ id: z.uuid() })) }).parse(reply).deliveries[0]!.id
    expect((await core.setup()).body).toMatchObject({ milestones: { reply: 'generated' } })
    const binding = { schemaVersion: 2, profile: 'fixture', routeId, chat: 'fixture-a', mid: 'm2', id }
    await core.send('/v2/aira/delivery/claim', binding)
    expect((await core.setup()).body).toMatchObject({ milestones: { reply: 'generated' } })
    await core.send('/v2/aira/delivery/ack', { ...binding, outcome: 'confirmed' })
    expect((await core.setup()).body).toMatchObject({ milestones: { reply: 'sent' }, next: 'confirm' })
  })

  it('counts a confirmed managed runtime as the WhatsApp step, also after a restart', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    let core = await boot(root)
    expect((await core.setup()).body).toMatchObject({ milestones: { whatsapp: false }, next: 'whatsapp' })
    await confirmAccount(core, root)
    expect((await core.setup()).body).toMatchObject({ milestones: { whatsapp: true }, next: 'chat' })
    // A ready managed link makes the chatbot ready, with no Hermes route.
    expect((await core.call('health')).body).toMatchObject({ chatbot: 'ready', chatbotReason: null })
    await core.close()
    core = await boot(root)
    expect((await core.setup()).body).toMatchObject({ milestones: { whatsapp: true }, next: 'chat' })
  })

  it('counts a damaged runtime state as not connected and keeps setup readable', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    let core = await boot(root)
    await confirmAccount(core, root)
    await core.close()
    writeFileSync(join(root, 'standalone', 'whatsapp.json'), '{ not json')
    core = await boot(root)
    const damaged = await core.setup()
    expect(damaged).toMatchObject({ status: 200, body: { milestones: { whatsapp: false }, next: 'whatsapp' } })
    await core.send('/v1/aira/attach-check', attach())
    expect((await core.setup()).body).toMatchObject({ milestones: { whatsapp: true }, next: 'chat' })
  })

  it.each(['whatsapp.json', 'whatsapp-link.token'])(
    'counts %s damaged while running as not connected and nothing else',
    async (file) => {
      const root = tmpDir('aira-setup-')
      applyModel(root)
      const core = await boot(root)
      await confirmAccount(core, root)
      const path = join(root, 'standalone', file)
      writeFileSync(path, 'damaged\n')
      expect(await core.call('whatsapp')).toEqual({ status: 503, body: { error: 'whatsapp_unavailable' } })
      expect(await core.setup()).toMatchObject({
        status: 200,
        body: { state: 'open', milestones: { model: true, whatsapp: false }, next: 'whatsapp' }
      })
      expect(readFileSync(path, 'utf8')).toBe('damaged\n')
    }
  )

  it('seeds an installation that already replies as complete', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    let core = await boot(root)
    await replyOnce(core)
    await core.close()
    rmSync(record(root))
    core = await boot(root)
    expect((await core.setup()).body).toMatchObject({ state: 'complete', completedBy: 'existing', next: null })
    expect(stored(root)).toMatchObject({ state: 'complete', completedBy: 'existing' })
  })

  it('keeps an unreadable record untouched and still starts the core', async () => {
    const root = tmpDir('aira-setup-')
    await (await boot(root)).close()
    for (const bytes of ['{ not json', '{"schemaVersion":1,"state":"complete","completedBy":null}\n']) {
      writeFileSync(record(root), bytes)
      const core = await boot(root)
      const unavailable = { status: 503, body: { error: 'setup_unavailable' } }
      expect(await core.setup()).toEqual(unavailable)
      expect(await core.confirm()).toEqual(unavailable)
      expect((await core.call('health')).status).toBe(200)
      expect(readFileSync(record(root), 'utf8')).toBe(bytes)
      await core.close()
    }
  })

  it('refuses a symlinked record without following or replacing it', async () => {
    const root = tmpDir('aira-setup-')
    await (await boot(root)).close()
    const target = join(tmpDir('aira-setup-target-'), 'target.json')
    const bytes = readFileSync(record(root), 'utf8')
    writeFileSync(target, bytes)
    chmodSync(target, 0o600)
    rmSync(record(root))
    symlinkSync(target, record(root))
    const core = await boot(root)
    expect(await core.setup()).toEqual({ status: 503, body: { error: 'setup_unavailable' } })
    expect((await core.confirm()).status).toBe(503)
    expect(readFileSync(target, 'utf8')).toBe(bytes)
  })

  it('keeps a confirmed delivery as sent after retention prunes the conversation rows', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    const core = await boot(root)
    const connected = await core.send('/v2/aira/attach-check', attach(['text']))
    const routeId = z.object({ hermes: z.object({ routeId: z.uuid() }) }).parse(connected).hermes.routeId
    const typed = (mid: string) => ({ ...turn(mid), schemaVersion: 2, routeId })
    await core.send('/v2/aira/turn', typed('m1'))
    await enableChat(core)
    const reply = await core.send('/v2/aira/turn', typed('m2'))
    const id = z.object({ deliveries: z.array(z.object({ id: z.uuid() })) }).parse(reply).deliveries[0]!.id
    const binding = { schemaVersion: 2, profile: 'fixture', routeId, chat: 'fixture-a', mid: 'm2', id }
    await core.send('/v2/aira/delivery/claim', binding)
    await core.send('/v2/aira/delivery/ack', { ...binding, outcome: 'confirmed' })
    // Retention keeps the newest window row, so a later one lets the reply age out.
    core.app.storage.tx((db) =>
      db
        .prepare("INSERT INTO session_message (chat_id, role, content, created_at) VALUES ('c_other', 'user', 'x', ?)")
        .run(new Date().toISOString())
    )
    pruneRecords(
      core.app.storage,
      { retentionDays: 90, diagnosticsHours: 72, windowDays: 7 },
      { now: () => new Date(Date.now() + 8 * 86_400_000) }
    )
    const replies = "SELECT count(*) FROM session_message WHERE role = 'assistant'"
    expect(core.app.storage.read((db) => db.prepare(replies).pluck().get())).toBe(0)
    expect((await core.setup()).body).toMatchObject({ milestones: { reply: 'sent' }, next: 'confirm' })
    expect(await core.confirm()).toMatchObject({ status: 200, body: { state: 'complete' } })
  })

  it('leaves no permanent decision when an activation rolls back', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    const app = await createApp({
      config: setupConfig(root),
      env: { AIRA_INSTALL_MODE: 'standalone' },
      clients: { main: queueModel([]) },
      logger: createLogger({ level: 'error', module: 'test', sink: () => undefined })
    })
    await app.listenSite(0, '127.0.0.1')
    app.failStartup()
    await app.close()
    expect(existsSync(record(root))).toBe(false)
    const core = await boot(root)
    expect((await core.setup()).body).toMatchObject({ state: 'open', milestones: { model: false } })
  })

  it('wires the sendable length into a standalone turn', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    // The route sends nothing for the sentinel, although the stored reply has a length.
    const core = await boot(root, undefined, 'NO_REPLY')
    await replyOnce(core)
    const last = `SELECT t.reply_chars AS chars, s.content AS content FROM turn t
                  JOIN session_message s ON s.turn_id = t.turn_id AND s.role = 'assistant'`
    expect(core.app.storage.read((db) => db.prepare(last).get())).toEqual({ chars: 0, content: 'NO_REPLY' })
    expect((await core.setup()).body).toMatchObject({ milestones: { reply: 'none' }, next: 'reply' })
  })

  it('remembers a verified completion while the record is damaged, and forgets it at a restart', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    let core = await boot(root)
    await replyOnce(core)
    expect((await core.confirm()).status).toBe(200)
    writeFileSync(record(root), '{ not json')
    const remembered = { status: 503, body: { error: 'setup_unavailable', completed: true } }
    expect(await core.setup()).toEqual(remembered)
    expect(await core.confirm()).toEqual(remembered)
    await core.close()
    core = await boot(root)
    expect(await core.setup()).toEqual({ status: 503, body: { error: 'setup_unavailable' } })
  })

  it('remembers a completion that was only read at start-up', async () => {
    const root = tmpDir('aira-setup-')
    await (await boot(root)).close()
    writeFileSync(
      record(root),
      JSON.stringify({ schemaVersion: 1, state: 'complete', completedBy: 'owner', at: new Date().toISOString() })
    )
    const core = await boot(root)
    rmSync(record(root))
    expect(await core.setup()).toEqual({ status: 503, body: { error: 'setup_unavailable', completed: true } })
  })

  it('applies the core prefix authentication, origin and method checks', async () => {
    const core = await boot(tmpDir('aira-setup-'))
    for (const path of ['setup', 'setup/confirm']) {
      const url = `${core.origin}/owner-api/core/${path}`
      for (const headers of [new Headers(), new Headers({ 'x-tolongai-token': 'wrong-token' })])
        expect((await fetch(url, { headers })).status).toBe(401)
      expect((await core.call(path, {}, { origin: 'https://untrusted.invalid' })).status).toBe(403)
    }
    expect((await core.call('setup', { method: 'POST', body: '{}' })).status).toBe(405)
    expect((await core.call('setup/confirm')).status).toBe(405)
  })

  it('reports no Hermes disconnection while the core shuts down', async () => {
    const root = tmpDir('aira-setup-')
    applyModel(root)
    const held = Promise.withResolvers<void>()
    const asked = Promise.withResolvers<void>()
    const slow = queueModel([{ text: 'late reply' }])
    const core = await boot(root, undefined, undefined, {
      async call(request) {
        asked.resolve()
        await held.promise
        return slow.call(request)
      }
    })
    await core.send('/v1/aira/attach-check', attach())
    await core.send('/v1/aira/turn', turn('first'))
    await enableChat(core)
    const turned = core.send('/v1/aira/turn', turn('slow'))
    await asked.promise
    const closing = core.close()
    const health = (await core.call('health')).body
    held.resolve()
    await turned
    await closing
    expect(health).toMatchObject({ status: 'starting', chatbotReason: 'service_unavailable' })
  })

  it('answers capability_unavailable on a legacy installation', async () => {
    const owner = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ markets: {} }))
    })
    servers.push(owner)
    await new Promise<void>((done) => owner.listen(0, '127.0.0.1', done))
    const root = tmpDir('aira-setup-')
    const core = await boot(root, {
      AIRA_OWNER_API_ORIGIN: `http://127.0.0.1:${(owner.address() as AddressInfo).port}`
    })
    const unavailable = { status: 503, body: { error: 'capability_unavailable' } }
    expect(await core.setup()).toEqual(unavailable)
    expect(await core.confirm()).toEqual(unavailable)
    expect(() => statSync(record(root))).toThrow()
  })
})

/** The record owner alone over real storage, for states the running app cannot be steered into. */
function bareSetup(root = tmpDir('aira-setup-bare-'), loading: () => void = () => {}) {
  const storage = tmpStorage()
  const chat = ensureChat(storage, { waId: 'fixture-a@lid', type: 'dm' })
  setChatStatus(storage, { chatId: chat.chatId, status: 'active', actor: 'test' })
  setSetting(storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'test' })
  const setup = createStandaloneSetup({
    dataRoot: root,
    storage,
    packs: () => {
      loading()
      return { packs: new Map([['example', {}]]) } as unknown as PackSet
    },
    modelRuns: () => true,
    routeConnected: () => true,
    runtimeReady: () => false,
    logger: createLogger({ level: 'error', module: 'test', sink: () => undefined })
  })
  return { root, storage, chatId: chat.chatId, setup }
}

function finishTurn(
  storage: Storage,
  chatId: string,
  mid: string,
  state: 'delivered' | 'declined' | 'failed',
  reply?: string
) {
  const turnId = 'turn-' + mid
  receiveInbound(storage, { chatId, mid, senderId: 'synthetic-subject' })
  openTurn(storage, { turnId, chatId, senderId: 'synthetic-subject', kind: 'reply', mids: [mid] })
  closeTurn(storage, {
    turnId,
    state,
    replyMid: mid,
    ...(reply === undefined ? {} : { reply }),
    // The pipeline records the reply length with the close.
    also: (db) => updateTurnRecord(db, turnId, { replyChars: reply?.length ?? 0 })
  })
  return turnId
}

describe('standalone setup evidence', () => {
  it('counts a returned fallback reply, and nothing for a turn without a reply', () => {
    const { storage, chatId, setup } = bareSetup()
    setup.seed()
    finishTurn(storage, chatId, 'muted', 'declined')
    finishTurn(storage, chatId, 'silent', 'failed')
    expect(setup.read().milestones.reply).toBe('none')
    const turnId = finishTurn(storage, chatId, 'fallback', 'failed', 'fallback reply')
    expect(setup.read().milestones.reply).toBe('generated')
    const routeId = '00000000-0000-4000-8000-000000000001'
    const ledger = createStandaloneDeliveryLedger(storage, { currentRoute: () => routeId })
    const binding = { routeId, chatId, mid: 'fallback' }
    const id = ledger.issue({ ...binding, turnId, replayed: false })[0]!.id
    ledger.claim({ ...binding, id })
    expect(ledger.ack({ ...binding, id, outcome: 'confirmed' })).toBe(true)
    expect(setup.read().milestones.reply).toBe('sent')
  })

  it('does not count a stored no-reply sentinel, which the delivery filter never sends', () => {
    const { storage, chatId, setup } = bareSetup()
    setup.seed()
    finishTurn(storage, chatId, 'sentinel', 'failed', 'NO_REPLY')
    expect(setup.read()).toMatchObject({ milestones: { reply: 'none' }, next: 'reply' })
    finishTurn(storage, chatId, 'sent', 'delivered', 'a reply that would be sent')
    expect(setup.read().milestones.reply).toBe('generated')
  })

  it('keeps the decision when a damaged file takes its place, and stores it once that file is gone', () => {
    const root = tmpDir('aira-setup-bare-')
    const directory = join(root, 'standalone')
    mkdirSync(directory, { mode: 0o500 })
    const { storage, chatId, setup } = bareSetup(root)
    setup.seed()
    chmodSync(directory, 0o700)
    writeFileSync(record(root), '{ not json', { mode: 0o600 })
    expect(() => setup.read()).toThrow('setup_unavailable')
    finishTurn(storage, chatId, 'later', 'delivered', 'a reply during this run')
    rmSync(record(root))
    expect(setup.read()).toMatchObject({ state: 'open', completedBy: null, next: 'confirm' })
  })

  it('keeps the first decision in memory until it can be stored', () => {
    const root = tmpDir('aira-setup-bare-')
    const directory = join(root, 'standalone')
    mkdirSync(directory, { mode: 0o500 })
    const { storage, chatId, setup } = bareSetup(root)
    setup.seed()
    finishTurn(storage, chatId, 'later', 'delivered', 'a reply during this run')
    expect(() => setup.read()).toThrow('setup_unavailable')
    expect(() => setup.confirm({})).toThrow('setup_unavailable')
    chmodSync(directory, 0o700)
    expect(setup.read()).toMatchObject({ state: 'open', completedBy: null, next: 'confirm' })
    expect(stored(root)).toMatchObject({ state: 'open', completedBy: null })
  })

  it('never writes over a damaged file that appears before the decision is stored', () => {
    const root = tmpDir('aira-setup-bare-')
    const directory = join(root, 'standalone')
    mkdirSync(directory, { mode: 0o500 })
    const { setup } = bareSetup(root)
    setup.seed()
    chmodSync(directory, 0o700)
    writeFileSync(record(root), '{ not json', { mode: 0o600 })
    expect(() => setup.read()).toThrow('setup_unavailable')
    expect(readFileSync(record(root), 'utf8')).toBe('{ not json')
  })
})

describe('standalone setup record faults', () => {
  it('decides at a later read when the milestones could not be read at the first start', () => {
    let broken = true
    const { root, setup } = bareSetup(undefined, () => {
      if (broken) throw new Error('fixture')
    })
    setup.seed()
    expect(() => setup.read()).toThrow('setup_unavailable')
    broken = false
    expect(setup.read()).toMatchObject({ state: 'open', completedBy: null })
    expect(stored(root)).toMatchObject({ state: 'open', completedBy: null })
  })

  it('keeps an open record when its replacement cannot be written', () => {
    const { root, storage, chatId, setup } = bareSetup()
    setup.seed()
    finishTurn(storage, chatId, 'sent', 'delivered', 'a reply')
    const directory = join(root, 'standalone')
    chmodSync(directory, 0o500)
    expect(() => setup.confirm({})).toThrow('setup_unavailable')
    chmodSync(directory, 0o700)
    expect(stored(root)).toMatchObject({ state: 'open', completedBy: null })
    expect(setup.confirm({})).toMatchObject({ state: 'complete', completedBy: 'owner' })
  })

  it('reports a completion with a pack loader that throws afterwards', () => {
    let broken = false
    const { storage, chatId, setup } = bareSetup(undefined, () => {
      if (broken) throw new Error('fixture')
    })
    setup.seed()
    finishTurn(storage, chatId, 'sent', 'delivered', 'a reply')
    expect(setup.confirm({})).toMatchObject({ state: 'complete' })
    broken = true
    expect(() => setup.read()).toThrowError(expect.objectContaining({ code: 'setup_unavailable', completed: true }))
  })
})
