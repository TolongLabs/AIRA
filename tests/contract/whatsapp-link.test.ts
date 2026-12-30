import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type App, createApp } from '../../src/app.js'
import { createLogger } from '../../src/records/logger.js'
import { createWhatsAppLink, LinkError, type WhatsAppLink } from '../../src/whatsapp/link.js'
import { loadBundleRegistry } from '../../src/whatsapp/protocol.js'
import { queueModel, startApp } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

// Invented values only: no scannable payload and no real account.
const ACCOUNT = '1234567890'
const OTHER = '123456789'
const MODULES = '10'.repeat(220) + '1'
const BUILD = 'unknown'
const bundleId = loadBundleRegistry().id

const apps: App[] = []
const logs: string[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  logs.splice(0)
})

function clock() {
  let at = Date.parse('2030-01-01T00:00:00.000Z')
  return { now: () => new Date(at), advance: (ms: number) => (at += ms) }
}

function syncBody(runtimeId: string, over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    runtimeId,
    bundleId,
    buildSha: BUILD,
    phase: 'idle',
    hasSession: true,
    attemptId: null,
    generation: null,
    ...over
  }
}

function setup(root = tmpDir('aira-wa-'), time = clock()) {
  const invalidated: string[] = []
  const link = createWhatsAppLink({
    dataRoot: root,
    bundleId,
    buildSha: BUILD,
    now: time.now,
    onBindingInvalidated: (binding) => invalidated.push(binding.account)
  })
  const runtimeId = randomUUID()
  const sync = (over: Record<string, unknown> = {}, id = runtimeId) => link.sync(syncBody(id, over))
  const send = (body: Record<string, unknown>, at = link.view()) =>
    link.event({
      schemaVersion: 3,
      runtimeId,
      attemptId: at.attemptId,
      generation: at.generation,
      ...body
    })
  const pair = () => {
    sync()
    return link.pair({ expectedGeneration: link.view().generation })
  }
  const linked = (account = ACCOUNT) => {
    const attempt = pair()
    send({ type: 'linked', account })
    return attempt.attemptId!
  }
  const ready = (account = ACCOUNT) => link.confirm({ attemptId: linked(account) })
  return { root, time, link, invalidated, runtimeId, sync, send, pair, linked, ready }
}

function refusal(run: () => unknown): [number, string] {
  try {
    run()
  } catch (error) {
    if (error instanceof LinkError) return [error.status, error.code]
    throw error
  }
  throw new Error('expected a refusal')
}

const stored = (root: string) => readFileSync(join(root, 'standalone', 'whatsapp.json'), 'utf8')
const restart = (root: string, time = clock()) =>
  createWhatsAppLink({ dataRoot: root, bundleId, buildSha: BUILD, now: time.now })

describe('managed WhatsApp pairing states', () => {
  it('goes from absent through a code to ready', () => {
    const { link, sync, send, pair, root } = setup()
    expect(link.view()).toMatchObject({ state: 'absent', generation: 0, online: false, account: null })
    expect(refusal(() => link.pair({ expectedGeneration: 0 }))).toEqual([409, 'runtime_absent'])
    expect(sync()).toEqual({ desired: 'idle', attemptId: null, generation: 0 })
    expect(link.view().state).toBe('prepared')

    const attempt = pair()
    expect(attempt).toMatchObject({ state: 'awaiting_scan', generation: 1, expiresAt: '2030-01-01T00:03:00.000Z' })
    const attemptId = attempt.attemptId!
    expect(sync()).toEqual({ desired: 'pair', attemptId, generation: 1 })
    expect(refusal(() => link.pair({ expectedGeneration: 1 }))).toEqual([409, 'pairing_in_progress'])
    expect(refusal(() => link.pair({ expectedGeneration: 0 }))).toEqual([409, 'stale_generation'])
    expect(refusal(() => link.code({ attemptId }))).toEqual([409, 'code_pending'])

    send({ type: 'code', size: 21, modules: MODULES, ttlMs: 60_000 })
    expect(link.code({ attemptId })).toEqual({ size: 21, modules: MODULES, expiresAt: '2030-01-01T00:01:00.000Z' })
    expect(JSON.stringify(link.view())).not.toContain(MODULES)
    expect(stored(root)).not.toContain(MODULES)

    send({ type: 'linked', account: ACCOUNT })
    send({ type: 'linked', account: ACCOUNT })
    expect(link.view()).toMatchObject({ state: 'linked_unapproved', account: ACCOUNT, expiresAt: null })
    expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
    expect(sync().desired).toBe('idle')
    expect(refusal(() => send({ type: 'connected', account: ACCOUNT }))).toEqual([409, 'stale_event'])

    expect(link.confirm({ attemptId }).state).toBe('ready')
    expect(link.confirm({ attemptId }).state).toBe('ready')
    expect(sync().desired).toBe('run')
    send({ type: 'connected', account: ACCOUNT })
    sync({ phase: 'running' })
    expect(link.view()).toMatchObject({ state: 'ready', online: true, account: ACCOUNT })
    sync({ phase: 'paired' })
    expect(link.view().online).toBe(false)

    expect(statSync(join(root, 'standalone', 'whatsapp.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, 'standalone', 'whatsapp-link.token')).mode & 0o777).toBe(0o600)
  })

  it('expires codes and attempts, and refuses events of an earlier attempt', () => {
    const { link, time, sync, send, pair } = setup()
    const first = pair()
    send({ type: 'code', size: 21, modules: MODULES, ttlMs: 20_000 })
    time.advance(9_000)
    sync()
    time.advance(9_000)
    sync()
    time.advance(2_000)
    expect(refusal(() => link.code({ attemptId: first.attemptId }))).toEqual([410, 'code_expired'])
    for (let elapsed = 20_000; elapsed < 180_000; elapsed += 8_000) {
      sync()
      time.advance(8_000)
    }
    expect(link.view()).toMatchObject({ state: 'expired', reason: 'timeout', expiresAt: null })
    expect(sync().desired).toBe('unlink')
    expect(refusal(() => send({ type: 'linked', account: ACCOUNT }, first))).toEqual([409, 'stale_event'])

    const second = pair()
    expect(second.generation).toBeGreaterThan(first.generation)
    expect(sync().desired).toBe('pair')
    expect(refusal(() => send({ type: 'linked', account: ACCOUNT }, first))).toEqual([409, 'stale_event'])
    expect(refusal(() => link.code({ attemptId: first.attemptId }))).toEqual([410, 'code_expired'])
    expect(refusal(() => send({ type: 'linked', account: ACCOUNT }, { ...second, generation: 1 }))).toEqual([
      409,
      'stale_event'
    ])
    expect(link.view().state).toBe('awaiting_scan')
  })

  it('cancels an open or unconfirmed attempt and has the session deleted', () => {
    const { link, sync, send, linked, pair } = setup()
    const attemptId = pair().attemptId!
    send({ type: 'code', size: 21, modules: MODULES, ttlMs: 20_000 })
    expect(link.cancel({ attemptId: randomUUID() }).state).toBe('awaiting_scan')
    expect(link.cancel({ attemptId })).toMatchObject({ state: 'cancelled', reason: 'owner_cancelled' })
    expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
    expect(sync().desired).toBe('unlink')
    send({ type: 'unlinked' })
    expect(sync().desired).toBe('idle')

    const next = linked()
    expect(link.cancel({ attemptId: next })).toMatchObject({ state: 'cancelled', account: null })
    expect(sync().desired).toBe('unlink')
    expect(refusal(() => link.confirm({ attemptId: next }))).toEqual([409, 'not_linked'])
    expect(refusal(() => link.confirm({ attemptId: randomUUID() }))).toEqual([409, 'stale_generation'])
  })

  it('ends an attempt or a run with the reason the runtime reports', () => {
    for (const [reason, state] of [
      ['passkey_required', 'failed'],
      ['bridge_exited', 'failed'],
      ['timeout', 'expired']
    ] as const) {
      const { link, send, pair } = setup()
      pair()
      send({ type: 'failed', reason })
      expect(link.view()).toMatchObject({ state, reason })
    }
    const { link, send, ready, sync } = setup()
    ready()
    send({ type: 'failed', reason: 'logged_out' })
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'logged_out', account: null })
    expect(sync().desired).toBe('idle')
  })

  it('stops a bridge that reports another account', () => {
    const { link, send, ready, sync } = setup()
    ready()
    send({ type: 'connected', account: OTHER })
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'wrong_account', online: false })
    expect(sync({ phase: 'running' }).desired).toBe('idle')
  })

  it('invalidates the earlier binding before a different account can run', () => {
    const { link, invalidated, send, ready, sync } = setup()
    ready()
    send({ type: 'failed', reason: 'bridge_exited' })
    ready()
    expect(invalidated).toEqual([])
    send({ type: 'failed', reason: 'logged_out' })
    const attempt = link.pair({ expectedGeneration: link.view().generation })
    send({ type: 'linked', account: OTHER })
    expect(invalidated).toEqual([ACCOUNT])
    expect(sync().desired).toBe('idle')
    expect(link.confirm({ attemptId: attempt.attemptId }).account).toBe(OTHER)
  })

  it('unlinks: invalidates grants and leaves ready before the runtime deletes the session', () => {
    const { link, invalidated, send, ready, sync } = setup()
    const { generation } = ready()
    expect(refusal(() => link.unlink({ expectedGeneration: generation - 1 }))).toEqual([409, 'stale_generation'])
    expect(link.unlink({ expectedGeneration: generation })).toMatchObject({
      state: 'unlinked',
      reason: 'owner_cancelled',
      generation: generation + 1,
      account: null
    })
    expect(invalidated).toEqual([ACCOUNT])
    expect(sync().desired).toBe('unlink')
    send({ type: 'unlinked' })
    expect(sync().desired).toBe('idle')
    expect(link.view().state).toBe('unlinked')
  })

  it('refuses a second runtime for ten seconds and loses an attempt with its runtime', () => {
    const { link, time, sync, pair } = setup()
    const attempt = pair()
    const second = randomUUID()
    time.advance(9_999)
    expect(refusal(() => sync({}, second))).toEqual([409, 'runtime_conflict'])
    expect(
      refusal(() =>
        link.event({ schemaVersion: 3, runtimeId: second, ...ids(attempt), type: 'linked', account: ACCOUNT })
      )
    ).toEqual([409, 'runtime_conflict'])
    time.advance(1)
    expect(sync({}, second).desired).toBe('unlink')
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'runtime_lost' })
  })

  it('keeps ready but offline while the runtime is silent', () => {
    const { link, time, sync, send, ready } = setup()
    ready()
    send({ type: 'connected', account: ACCOUNT })
    sync({ phase: 'running' })
    time.advance(10_000)
    expect(link.view()).toMatchObject({ state: 'ready', online: false })
  })

  it('answers idle while the build or the bundle differs', () => {
    for (const over of [{ buildSha: 'other-build' }, { bundleId: 'a'.repeat(64) }]) {
      const { link, sync, send, pair, ready } = setup()
      expect(sync(over).desired).toBe('idle')
      expect(link.view().state).toBe('absent')
      expect(refusal(() => link.pair({ expectedGeneration: 0 }))).toEqual([409, 'runtime_absent'])
      pair()
      expect(sync(over).desired).toBe('idle')
      expect(link.view()).toMatchObject({ state: 'failed', reason: 'bundle_mismatch' })
      ready()
      expect(sync(over).desired).toBe('idle')
      expect(link.view()).toMatchObject({ state: 'ready', online: false })
      expect(refusal(() => send({ type: 'connected', account: ACCOUNT }))).toEqual([409, 'bundle_mismatch'])
    }
  })

  it('keeps the binding across a restart and fails an open attempt as interrupted', () => {
    const open = setup()
    const attempt = open.pair()
    const after = restart(open.root)
    expect(after.view()).toMatchObject({
      state: 'failed',
      reason: 'interrupted',
      generation: attempt.generation,
      expiresAt: null
    })
    expect(refusal(() => after.code({ attemptId: attempt.attemptId }))).toEqual([410, 'code_expired'])

    const done = setup()
    done.ready()
    expect(restart(done.root).view()).toMatchObject({ state: 'ready', account: ACCOUNT, online: false })
  })

  it('unlinks a linked binding whose session is missing, as after a restored backup', () => {
    for (const confirmed of [false, true]) {
      const { root, linked, link } = setup()
      const attemptId = linked()
      if (confirmed) link.confirm({ attemptId })
      const { generation } = link.view()
      const invalidated: string[] = []
      const restored = createWhatsAppLink({
        dataRoot: root,
        bundleId,
        buildSha: BUILD,
        now: clock().now,
        onBindingInvalidated: (binding) => invalidated.push(binding.account)
      })
      const answer = restored.sync(syncBody(randomUUID(), { hasSession: false }))
      expect(answer).toEqual({ desired: 'idle', attemptId, generation: generation + 1 })
      expect(restored.view()).toMatchObject({ state: 'unlinked', reason: 'session_missing', account: null })
      expect(invalidated).toEqual([ACCOUNT])
    }
  })

  it('needs no session before an account is linked', () => {
    const { link, sync, pair } = setup()
    sync({ hasSession: false })
    expect(link.view().state).toBe('prepared')
    pair()
    expect(sync({ hasSession: false }).desired).toBe('pair')
    expect(refusal(() => sync({ hasSession: undefined }))).toEqual([400, 'invalid_body'])
  })

  it('refuses bodies outside the strict shapes', () => {
    const { link, sync, send, pair } = setup()
    expect(refusal(() => sync({ extra: true }))).toEqual([400, 'invalid_body'])
    const attempt = pair()
    for (const body of [
      { type: 'code', size: 22, modules: '1'.repeat(484), ttlMs: 1 },
      { type: 'code', size: 21, modules: MODULES.slice(1), ttlMs: 1 },
      { type: 'code', size: 21, modules: MODULES, ttlMs: 60_001 },
      { type: 'linked', account: ACCOUNT + '@s.whatsapp.net' },
      { type: 'linked', account: ACCOUNT, extra: 1 }
    ])
      expect(refusal(() => send(body))).toEqual([400, 'invalid_body'])
    expect(refusal(() => link.cancel({ attemptId: attempt.attemptId, extra: 1 }))).toEqual([400, 'invalid_body'])
  })
})

const ids = (view: ReturnType<WhatsAppLink['view']>) => ({ attemptId: view.attemptId, generation: view.generation })

async function start(root: string) {
  const time = clock()
  const app = await createApp({
    config: testConfig((value) => {
      value.storage.path = root
      value.storage.minFreeMb = 2
      value.storage.criticalFreeMb = 1
      value.gateway.hostDataDir = '/host/example'
    }),
    env: { AIRA_INSTALL_MODE: 'standalone' },
    logger: createLogger({ level: 'debug', module: 'test', sink: (line) => logs.push(line) }),
    now: time.now,
    clients: { main: queueModel([]) }
  })
  apps.push(app)
  app.completeStartup()
  const core = await app.listen(0, '127.0.0.1')
  const site = await app.listenSite(0, '127.0.0.1')
  const token = (file: string) => readFileSync(join(root, 'standalone', file), 'utf8').trim()
  return {
    time,
    gateway: `http://127.0.0.1:${core.port}`,
    site: `http://127.0.0.1:${site.port}`,
    owner: token('owner.token'),
    adapter: token('gateway.token'),
    link: token('whatsapp-link.token')
  }
}

describe('managed WhatsApp routes', () => {
  it('keeps the link, gateway and owner credentials apart and never logs a code or account', async () => {
    const root = tmpDir('aira-wa-app-')
    const f = await start(root)
    const runtimeId = randomUUID()
    const link = (path: string, body: unknown, token = f.link) =>
      fetch(f.gateway + '/v3/aira/link/' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    const owner = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(f.site + '/owner-api/core/whatsapp' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-tolongai-token': f.owner, 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })

    for (const token of [f.owner, f.adapter, 'a'.repeat(64), '']) {
      expect((await link('sync', syncBody(runtimeId), token)).status).toBe(401)
      expect((await link('event', {}, token)).status).toBe(401)
    }
    for (const token of [f.link, f.adapter, 'wrong']) {
      const denied = await owner('', undefined, { 'x-tolongai-token': token })
      expect(denied.status).toBe(401)
      expect(denied.headers.get('cache-control')).toBe('no-store')
    }
    // The link credential opens no other route.
    for (const path of ['/v1/aira/turn', '/v2/aira/turn', '/v2/aira/delivery/claim', '/v3/aira/attach-photo'])
      expect((await link('../../..' + path, {})).status).toBe(401)
    expect((await link('../../../v1/chat/completions', {})).status).toBe(503)

    expect((await link('sync', syncBody(runtimeId))).status).toBe(200)
    expect((await link('sync', syncBody(randomUUID()))).status).toBe(409)
    expect((await link('sync', { nope: true })).status).toBe(400)

    expect((await owner('', undefined, { origin: 'https://untrusted.invalid' })).status).toBe(403)
    const badHost = await new Promise<number | undefined>((resolve, reject) => {
      request(f.site + '/owner-api/core/whatsapp', {
        headers: { host: 'untrusted.invalid', 'x-tolongai-token': f.owner }
      })
        .on('response', (response) => resolve(response.statusCode))
        .on('error', reject)
        .end()
    })
    expect(badHost).toBe(403)
    expect((await owner('', {})).status).toBe(405)
    expect((await owner('/pair')).status).toBe(405)
    expect((await owner('/other', {})).status).toBe(404)
    expect((await owner('/pair', {})).status).toBe(400)
    expect((await owner('/pair', {}, { 'content-type': 'text/plain' })).status).toBe(415)

    const view = await owner('')
    expect(view.headers.get('cache-control')).toBe('no-store')
    expect(await view.json()).toEqual({
      schemaVersion: 1,
      state: 'prepared',
      reason: null,
      generation: 0,
      attemptId: null,
      expiresAt: null,
      online: false,
      account: null
    })
    const paired = await owner('/pair', { expectedGeneration: 0 })
    expect(paired.status).toBe(202)
    const { attemptId, generation } = (await paired.json()) as { attemptId: string; generation: number }
    const base = { schemaVersion: 3, runtimeId, attemptId, generation }
    expect((await owner('/code', { attemptId })).status).toBe(409)
    expect((await link('event', { ...base, type: 'code', size: 21, modules: MODULES, ttlMs: 60_000 })).status).toBe(200)
    const code = await owner('/code', { attemptId })
    expect(code.headers.get('cache-control')).toBe('no-store')
    expect(await code.json()).toMatchObject({ size: 21, modules: MODULES })
    expect(await (await owner('')).text()).not.toContain(MODULES)
    expect((await link('event', { ...base, type: 'linked', account: ACCOUNT })).status).toBe(200)
    expect((await owner('/code', { attemptId })).status).toBe(410)
    expect(await (await owner('/confirm', { attemptId })).json()).toMatchObject({ state: 'ready', account: ACCOUNT })
    expect(await (await owner('/unlink', { expectedGeneration: generation })).json()).toMatchObject({
      state: 'unlinked'
    })

    expect(stored(root)).not.toContain(MODULES)
    expect(logs.join('\n')).not.toContain(MODULES)
    expect(logs.join('\n')).not.toContain(ACCOUNT)
    expect(logs.join('\n')).not.toContain(f.link)
  })

  it('starts with WhatsApp closed when a private file is damaged, and leaves the file alone', async () => {
    for (const file of ['whatsapp.json', 'whatsapp-link.token']) {
      const { root, ready } = setup()
      ready()
      const path = join(root, 'standalone', file)
      const token = readFileSync(join(root, 'standalone', 'whatsapp-link.token'), 'utf8').trim()
      const damaged = '{"account":"' + ACCOUNT
      writeFileSync(path, damaged)
      const f = await start(root)
      for (const [route, init] of [
        ['', {}],
        ['/pair', { method: 'POST', body: '{"expectedGeneration":1}' }]
      ] as const) {
        const response = await fetch(f.site + '/owner-api/core/whatsapp' + route, {
          ...init,
          headers: { 'x-tolongai-token': f.owner, 'content-type': 'application/json' }
        })
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ error: 'whatsapp_unavailable' })
      }
      const sync = await fetch(f.gateway + '/v3/aira/link/sync', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(syncBody(randomUUID()))
      })
      expect(sync.ok).toBe(false)
      expect(readFileSync(path, 'utf8')).toBe(damaged)
      expect(logs.join('\n')).toContain('whatsapp.state_unavailable')
      expect(logs.join('\n')).not.toContain(ACCOUNT)
    }
  })

  it('answers 503 capability_unavailable on a legacy installation and has no link routes', async () => {
    const owner = createServer((_request, response) => response.writeHead(200).end('{"markets":{}}'))
    await new Promise<void>((resolve) => owner.listen(0, '127.0.0.1', resolve))
    const { port } = owner.address() as AddressInfo
    const f = await startApp(queueModel([]), { env: { AIRA_OWNER_API_ORIGIN: 'http://127.0.0.1:' + port } })
    const site = await f.app.listenSite(0, '127.0.0.1')
    for (const [path, method] of [
      ['', 'GET'],
      ['/pair', 'POST']
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${site.port}/owner-api/core/whatsapp${path}`, {
        method,
        headers: { 'x-tolongai-token': 'legacy-owner' }
      })
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'capability_unavailable' })
    }
    expect(existsSync(join(f.app.paths.root, 'standalone'))).toBe(false)
    owner.close()
  })
})

describe('the built bundle registry', () => {
  it('is copied byte for byte to where the host CLI reads it, and its hash is the bundle id', () => {
    const root = tmpDir('aira-wa-build-')
    for (const path of [
      'src/storage/migrations',
      'scripts/updater/offline-snapshot.py',
      'src/whatsapp-runtime/bundle.json'
    ])
      cpSync(path, join(root, path), { recursive: true })
    execFileSync(process.execPath, [resolve('scripts/copy-assets.mjs')], { cwd: root })
    const built = readFileSync(join(root, 'dist/src/whatsapp-runtime/bundle.json'))
    expect(built.equals(readFileSync('src/whatsapp-runtime/bundle.json'))).toBe(true)
    expect(createHash('sha256').update(built).digest('hex')).toBe(bundleId)
  })
})
