import { chmodSync, cpSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, get } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { standaloneUnits } from '../../site/src/dashboard/card-state.js'
import { core, useCoreTransport } from '../../site/src/lib/core.js'
import { type App, type AppOptions, createApp } from '../../src/app.js'
import { createStandaloneModelStore } from '../../src/config/standalone-models.js'
import { addSpend } from '../../src/models/spend.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { recordFailure } from '../../src/records/turn-record.js'
import { ensureChat } from '../../src/settings/chats.js'
import { closeTurn, openTurn, receiveInbound } from '../../src/storage/turns.js'
import { queueModel } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

const apps: App[] = []
const logs: string[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  logs.splice(0)
})

function options(root: string, env: NodeJS.ProcessEnv = { AIRA_INSTALL_MODE: 'standalone' }) {
  return {
    config: testConfig((value) => {
      value.storage.path = root
      value.storage.minFreeMb = 2
      value.storage.criticalFreeMb = 1
      value.gateway.hostDataDir = '/host/example'
    }),
    env,
    logger: createLogger({ level: 'debug', module: 'test', sink: (line) => logs.push(line) })
  }
}

async function start(root: string, env?: NodeJS.ProcessEnv, siteDir?: string, more: Partial<AppOptions> = {}) {
  const app = await createApp({ ...options(root, env), siteDir, clients: { main: queueModel([]) }, ...more })
  apps.push(app)
  const address = await app.listenSite(0, '127.0.0.1')
  return { app, url: `http://127.0.0.1:${address.port}` }
}

const tokenFile = (root: string) => join(root, 'standalone', 'owner.token')
const localToken = (root: string) => readFileSync(tokenFile(root), 'utf8').trim()
const auth = (token: string) => ({ 'x-tolongai-token': token })

describe('standalone dashboard readers', () => {
  it('accept every answer that the core really sends', async () => {
    const root = tmpDir('aira-owner-')
    const { app, url } = await start(root)
    app.completeStartup()
    const gateway = `http://127.0.0.1:${(await app.listen(0, '127.0.0.1')).port}`
    const bearer = readFileSync(join(root, 'standalone', 'gateway.token'), 'utf8').trim()
    useCoreTransport((path, init) =>
      fetch(url + path.replace(/^\/api\//, '/owner-api/core/'), { ...init, headers: auth(localToken(root)) })
    )
    const attach = async (version: 1 | 2, extra: object) => {
      const response = await fetch(`${gateway}/v${version}/aira/attach-check`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          schemaVersion: version,
          adapterVersion: 'hermes-v0.23.4',
          profile: 'fixture',
          action: 'connect',
          ...extra
        })
      })
      expect(response.status).toBe(200)
    }
    expect((await core.checkedHealth()).hermes?.state).toBe('disconnected')
    await attach(1, {})
    expect((await core.checkedHealth()).hermes).toMatchObject({ state: 'connected', profile: 'fixture' })
    const media = ['text', 'document', 'receive-image', 'receive-audio', 'receive-video', 'receive-pdf']
    for (const capabilities of [['text'], ['text', 'document'], media, [...media, 'scheduler']]) {
      await attach(2, { capabilities, deadlineMs: Date.now() + 10_000 })
      expect((await core.checkedHealth()).hermes).toMatchObject({ protocolVersion: 2, capabilities })
    }
    await core.setup()
    await core.standaloneConfig()
    await core.checkedActivity()
    await core.checkedChats()
  })

  it('call the reply model what the running core proves, whatever its files say', async () => {
    const root = tmpDir('aira-owner-')
    const target = { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:12345/v1', effort: '', deepEffort: '' }
    const prices = { usdPerMTokIn: 0, usdPerMTokOut: 0, usdPerMTokCached: 0 }
    const store = () => createStandaloneModelStore(root, options(root).config)
    const save = (expectedRevision: string | null, model: string) =>
      store().save({
        expectedRevision,
        main: { ...target, ...prices, model, apiKey: 'synthetic-model-key' },
        fallback: null
      }).savedRevision!
    const file = (revision: string) => join(root, 'standalone', 'revisions', revision + '.credentials.json')
    async function boot() {
      for (const app of apps.splice(0)) await app.close()
      const { app, url } = await start(root)
      app.completeStartup()
      useCoreTransport((path, init) =>
        fetch(url + path.replace(/^\/api\//, '/owner-api/core/'), { ...init, headers: auth(localToken(root)) })
      )
    }
    const model = async () => {
      const health = await core.checkedHealth()
      return [health.configuration, health.roles.main?.configured, standaloneUnits(health)['Reply Model']]
    }
    await boot()
    expect(await model()).toEqual(['setup_required', false, 'inactive'])
    const first = save(null, 'first')
    expect(await model()).toEqual(['pending_activation', false, 'changes_pending'])
    store().requestActivation({ expectedRevision: first })
    await boot()
    expect(await model()).toEqual(['configured', true, 'active'])
    // Saved over a running one, and then requested but unreadable at the restart: the first still answers.
    const second = save(first, 'second')
    expect(await model()).toEqual(['pending_activation', true, 'changes_pending'])
    store().requestActivation({ expectedRevision: second })
    chmodSync(file(second), 0o644)
    await boot()
    expect(await model()).toEqual(['invalid', true, 'invalid_configuration'])
    // Unreadable at the start and repaired later: the files are fine again, and still nothing runs.
    chmodSync(file(second), 0o600)
    const third = save(second, 'third')
    store().requestActivation({ expectedRevision: third })
    await boot()
    expect(await model()).toEqual(['configured', true, 'active'])
    // The pointer is gone while the core runs: nothing is stored, and the model still answers.
    const pointer = join(root, 'standalone', 'models.json')
    renameSync(pointer, pointer + '.moved')
    expect(await model()).toEqual(['setup_required', true, 'setup_required'])
    renameSync(pointer + '.moved', pointer)
    expect(await model()).toEqual(['configured', true, 'active'])
    chmodSync(file(third), 0o644)
    await boot()
    expect(await model()).toEqual(['invalid', false, 'invalid_configuration'])
    chmodSync(file(third), 0o600)
    expect(await model()).toEqual(['configured', false, 'inactive'])
  })

  it('blame the core while its database cannot be written or no character loads', async () => {
    const root = tmpDir('aira-owner-')
    const characters = tmpDir('aira-characters-')
    cpSync('characters/example', join(characters, 'example'), { recursive: true })
    const { app, url } = await start(root, undefined, undefined, { repositoryCharactersDir: characters })
    app.completeStartup()
    useCoreTransport((path, init) =>
      fetch(url + path.replace(/^\/api\//, '/owner-api/core/'), { ...init, headers: auth(localToken(root)) })
    )
    const state = async () => {
      const health = await core.checkedHealth()
      return [health.status, health.repliesBlocked, standaloneUnits(health)['AIRA Core']]
    }
    expect(await state()).toEqual(['ready', null, 'active'])

    app.storage.tx((db) => db.exec('CREATE TABLE filler (data BLOB)'))
    app.storage.tx((db) => db.pragma('max_page_count = 1'))
    const fill = () => app.storage.tx((db) => db.prepare('INSERT INTO filler VALUES (zeroblob(1000000))').run())
    expect(fill).toThrow('storage write failed')
    expect(await state()).toEqual(['ready', 'storage_failing', 'storage_failing'])
    // The core's own record of the failure still fits, and proves nothing about the next message.
    const failure = { stage: 'receive', kind: 'storage_error', error: 'fixture' } as const
    app.storage.tx((db) => recordFailure(db, failure, createRedactor()))
    expect(await state()).toEqual(['ready', 'storage_failing', 'storage_failing'])
    app.storage.tx((db) => db.pragma('max_page_count = 1000000'))
    const { chatId } = ensureChat(app.storage, { waId: 'fixture@lid', type: 'dm' })
    const turn = (turnId: string, close: { state: 'delivered' | 'declined' | 'failed'; reply?: string }) => {
      const by = { chatId, senderId: 'fixture' }
      receiveInbound(app.storage, { ...by, mid: turnId })
      openTurn(app.storage, { ...by, turnId, kind: 'reply', mids: [turnId] })
      expect(closeTurn(app.storage, { turnId, ...close })).toBe(true)
    }
    turn('declined', { state: 'declined' })
    expect(await state()).toEqual(['ready', 'storage_failing', 'storage_failing'])
    turn('answered', { state: 'delivered', reply: 'A synthetic reply' })
    expect(await state()).toEqual(['ready', null, 'active'])

    // The character's own words for a reached cap or a failed model are a stored reply too.
    app.storage.tx((db) => db.pragma('max_page_count = 1'))
    expect(fill).toThrow('storage write failed')
    app.storage.tx((db) => db.pragma('max_page_count = 1000000'))
    turn('unanswered', { state: 'failed' })
    expect(await state()).toEqual(['ready', 'storage_failing', 'storage_failing'])
    turn('limited', { state: 'failed', reply: 'A synthetic limit reply' })
    expect(await state()).toEqual(['ready', null, 'active'])

    renameSync(join(characters, 'example'), join(root, 'aside'))
    expect(await state()).toEqual(['ready', 'no_characters', 'no_characters'])
    renameSync(join(root, 'aside'), join(characters, 'example'))
    expect(await state()).toEqual(['ready', null, 'active'])
    // A directory that cannot be read makes the loader throw.
    chmodSync(characters, 0o000)
    expect(await state()).toEqual(['ready', 'no_characters', 'no_characters'])
    chmodSync(characters, 0o755)
    expect(await state()).toEqual(['ready', null, 'active'])
  })

  it('stop calling the reply model online at the monthly cap, until the next month', async () => {
    const root = tmpDir('aira-owner-')
    let month = '2026-12'
    const base = options(root)
    const store = createStandaloneModelStore(root, base.config)
    const role = { provider: 'openai-compatible', model: 'fixture', baseUrl: 'http://127.0.0.1:12345/v1' }
    const { savedRevision } = store.save({
      expectedRevision: null,
      main: {
        ...role,
        effort: '',
        deepEffort: '',
        usdPerMTokIn: 1,
        usdPerMTokOut: 1,
        usdPerMTokCached: 0,
        apiKey: 'synthetic-model-key'
      },
      fallback: null
    })
    store.requestActivation({ expectedRevision: savedRevision! })
    const now = () => new Date(`${month}-15T00:00:00Z`)
    const { app, url } = await start(root, undefined, undefined, { now })
    app.completeStartup()
    useCoreTransport((path, init) =>
      fetch(url + path.replace(/^\/api\//, '/owner-api/core/'), { ...init, headers: auth(localToken(root)) })
    )
    const model = async () => standaloneUnits(await core.checkedHealth())['Reply Model']
    const spend = (costUsd: number) =>
      app.storage.tx((db) =>
        addSpend(db, { role: 'main', counted: true, costUsd, inputTokens: 1, outputTokens: 1 }, now)
      )
    const cap = base.config.llm.monthlyBudgetUsd
    expect(cap).toBeGreaterThan(1)
    spend(cap - 1)
    expect(await model()).toBe('active')
    spend(1)
    expect(await model()).toBe('budget_reached')
    month = '2027-01'
    expect(await model()).toBe('active')
  })
})

describe('standalone owner authentication', () => {
  it('serves no classic entry document under any spelling, and leaves legacy serving alone', async () => {
    const site = tmpDir('aira-owner-site-')
    mkdirSync(join(site, 'assets'))
    writeFileSync(join(site, 'preview.html'), '<!doctype html><title>Fixture dashboard</title>')
    for (const name of ['index', 'library', 'markets', 'settings', 'cron', 'extra'])
      writeFileSync(join(site, name + '.html'), '<!doctype html><title>Classic fixture</title>')
    const spellings = [
      '/app/lib%72ary.html',
      '/app/library%2ehtml',
      '/app/library%2Ehtml',
      '/app/%6darkets.html',
      '/app/%6Darkets.html',
      '/app/%69ndex.html',
      '/app/./library.html',
      '/app/assets%2F..%2Fsettings.html',
      '/app/preview/%2E%2E/cron.html',
      '/app/extra.html',
      '/app/%65xtra.html'
    ]
    // http.get keeps the spelling; fetch would normalise dot segments first.
    const raw = (url: string, path: string) =>
      new Promise<{ status: number; body: string }>((done, fail) => {
        get(url, { path }, (response) => {
          let body = ''
          response.on('data', (chunk) => (body += chunk))
          response.on('end', () => done({ status: response.statusCode!, body }))
        }).on('error', fail)
      })
    const standalone = await start(tmpDir('aira-owner-'), { AIRA_INSTALL_MODE: 'standalone' }, site)
    for (const path of spellings) {
      const answer = await raw(standalone.url, path)
      expect([302, 404], path).toContain(answer.status)
      expect(answer.body, path).not.toContain('Classic fixture')
    }
    const legacy = await start(tmpDir('aira-owner-'), {}, site)
    for (const path of spellings) {
      const answer = await raw(legacy.url, path)
      expect(answer.status, path).toBe(200)
      expect(answer.body, path).toContain('Classic fixture')
    }
  })

  it('decides on the one file a standalone request resolves to, and serves only preview.html as HTML', async () => {
    const site = tmpDir('aira-owner-site-')
    mkdirSync(join(site, 'assets'))
    writeFileSync(join(site, 'preview.html'), '<!doctype html><title>Fixture dashboard</title>')
    for (const name of ['index', 'library']) writeFileSync(join(site, name + '.html'), '<title>Classic fixture</title>')
    // An upper-case name that exists, and a directory a newline can hide in.
    writeFileSync(join(site, 'UPPER.HTML'), '<title>Classic fixture</title>')
    mkdirSync(join(site, '\n%2F..%2F'), { recursive: true })
    const table = [
      '/app/%0A%252F..%252Flibrary.html',
      '/app/%0D%252F..%252Flibrary.html',
      '/app/%250A%252F..%252Flibrary.html',
      '/app/%252F..%252Flibrary.html',
      '/app/lib%2572ary.html',
      '/app/library%252ehtml',
      '/app/assets%252F..%252Flibrary.html',
      '/app/library.html%00',
      '/app/library%00.html',
      '/app/%0A/../library.html',
      '/app/..%5Clibrary.html',
      '/app/assets%5C..%5Clibrary.html',
      '/app/assets/../library.html',
      '/app/assets/%2E%2E/library.html',
      '/app//library.html',
      '/app/library.html.',
      '/app/library.html%20',
      '/app/LIBRARY.HTML',
      '/app/library.HTML',
      '/app/UPPER.HTML'
    ]
    const raw = (url: string, path: string) =>
      new Promise<{ status: number; body: string }>((done, fail) => {
        get(url, { path }, (response) => {
          let body = ''
          response.on('data', (chunk) => (body += chunk))
          response.on('end', () => done({ status: response.statusCode!, body }))
        }).on('error', fail)
      })
    const standalone = await start(tmpDir('aira-owner-'), { AIRA_INSTALL_MODE: 'standalone' }, site)
    for (const path of table) {
      const answer = await raw(standalone.url, path)
      expect([302, 404], path).toContain(answer.status)
      expect(answer.body, path).not.toContain('Classic fixture')
    }
    expect((await raw(standalone.url, '/overview')).body).toContain('Fixture dashboard')
    expect((await raw(standalone.url, '/app/preview.html')).body).toContain('Fixture dashboard')
    // Legacy still decodes once and serves what that names.
    const legacy = await start(tmpDir('aira-owner-'), {}, site)
    expect((await raw(legacy.url, '/app/%0A%252F..%252Flibrary.html')).status).toBe(404)
    for (const path of ['/app/library.html', '/app/UPPER.HTML', '/app/assets/../library.html'])
      expect((await raw(legacy.url, path)).body, path).toContain('Classic fixture')
  })

  it('caches and redirects by the resolved file, not by the spelling', async () => {
    const site = tmpDir('aira-owner-site-')
    mkdirSync(join(site, 'assets'))
    writeFileSync(join(site, 'preview.html'), '<!doctype html><title>Fixture dashboard</title>')
    writeFileSync(join(site, 'assets', 'app-fixture.js'), 'export {}')
    const raw = (url: string, path: string) =>
      new Promise<{ status: number; cache?: string; location?: string }>((done, fail) => {
        get(url, { path }, (response) => {
          response.resume()
          done({
            status: response.statusCode!,
            cache: response.headers['cache-control'],
            location: response.headers.location
          })
        }).on('error', fail)
      })
    const standalone = await start(tmpDir('aira-owner-'), { AIRA_INSTALL_MODE: 'standalone' }, site)
    const legacy = await start(tmpDir('aira-owner-'), {}, site)
    for (const { url } of [standalone, legacy]) {
      expect((await raw(url, '/app/assets/app-fixture.js')).cache).toContain('immutable')
      expect((await raw(url, '/app/assets/..%2Fpreview.html')).cache ?? '').not.toContain('immutable')
    }
    for (const path of ['/app/no%74ices.html', '/app/assets%2F..%2Fnotices.html', '/app/notices.html'])
      expect(await raw(standalone.url, path), path).toMatchObject({ status: 302, location: '/automations/routines' })
  })

  it('protects every core and host route using its private per-install credential', async () => {
    const root = tmpDir('aira-owner-')
    const site = tmpDir('aira-owner-site-')
    writeFileSync(join(site, 'preview.html'), '<!doctype html><title>Fixture dashboard</title>')
    const { url } = await start(root, { AIRA_INSTALL_MODE: 'standalone' }, site)
    const token = localToken(root)
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(statSync(tokenFile(root)).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, 'standalone')).mode & 0o777).toBe(0o700)
    expect((await fetch(url + '/overview')).status).toBe(200)

    for (const path of [
      '/owner-api/core/health',
      '/api/health',
      '/api/agents',
      '/api/agents/people/s_fixture',
      '/owner-api/core/agents',
      '/owner-api/core/chats',
      '/owner-api/core/pack/schema',
      '/owner-api/settings'
    ]) {
      for (const headers of [{}, auth('wrong-token')]) {
        const denied = await fetch(url + path, { headers })
        expect(denied.status).toBe(401)
        expect(denied.headers.get('cache-control')).toBe('no-store')
      }
    }

    for (const path of ['/api/agents', '/owner-api/core/agents/people/s_fixture']) {
      const denied = await fetch(url + path, {
        method: 'PUT',
        headers: { ...auth(token), origin: 'https://untrusted.invalid' }
      })
      expect(denied.status).toBe(403)
      const hidden = await fetch(url + path, { method: 'PUT', headers: auth(token) })
      expect(hidden.status).toBe(404)
      expect(hidden.headers.get('cache-control')).toBe('no-store')
    }

    for (const path of ['pack/check', 'pack/try']) {
      const denied = await fetch(url + '/owner-api/core/' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      })
      expect(denied.status).toBe(401)
    }

    const health = await fetch(url + '/owner-api/core/health', { headers: auth(token) })
    expect(health.status).toBe(200)
    const body = await health.text()
    expect(body).not.toContain(token)
    expect(JSON.parse(body)).toMatchObject({
      status: 'ready',
      schemaVersion: 1,
      installationMode: 'standalone',
      configuration: 'setup_required',
      chatbot: 'inactive',
      chatbotReason: 'model_setup_required',
      capabilities: {
        hostOwnerService: false,
        subscriptionRunner: false,
        fileBrowser: false,
        gatewayConnection: false,
        scheduler: false
      }
    })
    expect((await fetch(url + '/api/health', { headers: auth(token) })).status).toBe(200)
    expect(
      (
        await fetch(url + '/owner-api/core/health', {
          headers: { ...auth(token), origin: 'http://untrusted.invalid' }
        })
      ).status
    ).toBe(403)
    // fetch normalizes Host; use the raw HTTP client to test the supplied header.
    const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
      get(
        url + '/owner-api/core/health',
        { headers: { ...auth(token), host: 'untrusted.invalid:9890' } },
        (response) => {
          response.resume()
          response.once('end', () => resolve(response.statusCode))
        }
      ).once('error', reject)
    })
    expect(hostStatus).toBe(403)

    for (const path of ['/owner-api/settings', '/owner-api/cron', '/owner-api/messages']) {
      const denied = await fetch(url + path, { method: 'POST', headers: auth(token), body: '{}' })
      expect(denied.status).toBe(503)
      expect(await denied.json()).toMatchObject({ error: 'capability_unavailable' })
    }
    expect(logs.join('\n')).not.toContain(token)
  })

  it('refuses legacy integration reads and writes without reaching a configured host service', async () => {
    let calls = 0
    const host = createServer((_request, response) => {
      calls++
      response.writeHead(500).end('{}')
    })
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve))
    try {
      const root = tmpDir('aira-owner-integration-refusal-')
      const address = host.address() as AddressInfo
      const { url } = await start(root, {
        AIRA_INSTALL_MODE: 'standalone',
        AIRA_OWNER_API_ORIGIN: `http://127.0.0.1:${address.port}`
      })
      const token = localToken(root)
      const operations = [
        ['GET', '/owner-api/library/index'],
        ['GET', '/owner-api/notices'],
        ['GET', '/owner-api/settings/file?kind=fixture'],
        ['POST', '/owner-api/settings/markets'],
        ['POST', '/owner-api/settings/models_probe'],
        ['POST', '/owner-api/cron'],
        ['POST', '/owner-api/messages']
      ]
      for (const [method, path] of operations) {
        const denied = await fetch(url + path, {
          method,
          headers: auth(token),
          ...(method === 'POST' ? { body: '{}' } : {})
        })
        expect(denied.status, path).toBe(503)
        expect(await denied.json()).toEqual({ error: 'capability_unavailable' })
      }
      expect(calls).toBe(0)
    } finally {
      host.closeAllConnections()
      await new Promise<void>((resolve) => host.close(() => resolve()))
    }
  })

  it('retains the same credential across a full core restart', async () => {
    const root = tmpDir('aira-owner-restart-')
    const first = await start(root)
    const token = localToken(root)
    await first.app.close()
    const second = await start(root)
    expect(localToken(root)).toBe(token)
    expect((await fetch(second.url + '/owner-api/core/health', { headers: auth(token) })).status).toBe(200)
  })

  it('refuses malformed or symlinked credentials without replacing them', async () => {
    for (const symlink of [false, true]) {
      const root = tmpDir('aira-owner-invalid-')
      mkdirSync(join(root, 'standalone'), { mode: 0o700 })
      const other = join(root, 'other')
      if (symlink) {
        writeFileSync(other, 'a'.repeat(64) + '\n', { mode: 0o600 })
        symlinkSync(other, tokenFile(root))
      } else {
        writeFileSync(tokenFile(root), 'malformed\n', { mode: 0o600 })
      }
      await expect(createApp(options(root))).rejects.toThrow()
      expect(readFileSync(tokenFile(root), 'utf8')).toBe(symlink ? 'a'.repeat(64) + '\n' : 'malformed\n')
    }
  })

  it('refuses insecure existing permissions without rewriting them', async () => {
    const root = tmpDir('aira-owner-mode-')
    mkdirSync(join(root, 'standalone'), { mode: 0o700 })
    writeFileSync(tokenFile(root), 'c'.repeat(64) + '\n', { mode: 0o600 })
    chmodSync(join(root, 'standalone'), 0o755)
    await expect(createApp(options(root))).rejects.toThrow()
    expect(statSync(join(root, 'standalone')).mode & 0o777).toBe(0o755)
    chmodSync(join(root, 'standalone'), 0o700)
    chmodSync(tokenFile(root), 0o644)
    await expect(createApp(options(root))).rejects.toThrow()
    expect(statSync(tokenFile(root)).mode & 0o777).toBe(0o644)
  })

  it('does not switch legacy authority when the host becomes unavailable', async () => {
    const root = tmpDir('aira-legacy-owner-')
    const token = 'synthetic-legacy-owner-token'
    const local = 'b'.repeat(64)
    mkdirSync(join(root, 'standalone'), { mode: 0o700 })
    writeFileSync(tokenFile(root), local + '\n', { mode: 0o600 })
    const host = createServer((request, response) => {
      if (request.headers['x-tolongai-token'] !== token) response.writeHead(401).end('{}')
      else response.writeHead(200, { 'content-type': 'application/json' }).end('{"markets":{}}')
    })
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve))
    try {
      const address = host.address() as AddressInfo
      const { url } = await start(root, {
        AIRA_DASHBOARD_ENTRY: 'dashboard',
        AIRA_OWNER_API_ORIGIN: `http://127.0.0.1:${address.port}`
      })
      expect((await fetch(url + '/owner-api/core/health', { headers: auth(token) })).status).toBe(200)
      expect((await fetch(url + '/owner-api/core/health', { headers: auth(local) })).status).toBe(401)
      host.closeAllConnections()
      await new Promise<void>((resolve) => host.close(() => resolve()))
      expect((await fetch(url + '/owner-api/core/health', { headers: auth(local) })).status).toBe(502)
    } finally {
      host.closeAllConnections()
      if (host.listening) await new Promise<void>((resolve) => host.close(() => resolve()))
    }
  })
})
