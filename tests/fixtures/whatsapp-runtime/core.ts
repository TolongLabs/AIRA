import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import type { Access } from '../../../src/access/service.js'
import { type App, createApp } from '../../../src/app.js'
import { createStandaloneModelStore } from '../../../src/config/standalone-models.js'
import type { ModelClient } from '../../../src/models/types.js'
import { createLogger } from '../../../src/records/logger.js'
import type { LinkView } from '../../../src/whatsapp/link.js'
import { queueModel } from '../../support/app.js'
import { testConfig } from '../../support/core.js'
import { tmpDir } from '../../support/tmp.js'

// A real standalone core on loopback, with the owner's routes, for the runtime tests.

const apps: App[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

export type Core = Awaited<ReturnType<typeof startCore>>

/** With `model`, the core has an applied model revision, so that it can answer turns. */
export async function startCore(options: { model?: ModelClient; root?: string } = {}) {
  const root = options.root ?? tmpDir('aira-wa-core-')
  const logs: string[] = []
  let offset = 0
  let wall = 0
  const config = testConfig((value) => {
    value.storage.path = root
    value.storage.minFreeMb = 2
    value.storage.criticalFreeMb = 1
    value.gateway.hostDataDir = '/host/example'
    value.memory.enabled = 'off'
    value.turn.batchMs = 20
  })
  if (options.model && !options.root) {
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
  const app = await createApp({
    config,
    env: { AIRA_INSTALL_MODE: 'standalone' },
    logger: createLogger({ level: 'debug', module: 'test', sink: (line) => logs.push(line) }),
    now: () => new Date(Date.now() + wall),
    monotonic: () => performance.now() + offset,
    clients: { main: options.model ?? queueModel([]) }
  })
  apps.push(app)
  app.completeStartup()
  // Past the core's start-up wait. A core that admits turns keeps the true wall clock, as the runtime does.
  offset += 10_000
  if (!options.model) wall += 10_000
  const gateway = await app.listen(0, '127.0.0.1')
  const site = await app.listenSite(0, '127.0.0.1')
  const token = (file: string) => readFileSync(join(root, 'standalone', file), 'utf8').trim()
  async function call<T>(path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${site.port}/owner-api/core/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-tolongai-token': token('owner.token'), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    return { status: response.status, body: (await response.json()) as T }
  }
  const owner = (path = '', body?: unknown) => call<LinkView & Record<string, unknown>>('whatsapp' + path, body)
  return {
    app,
    root,
    logs,
    owner,
    async setStatus(chatId: string, status: 'pending' | 'active') {
      const response = await fetch(`http://127.0.0.1:${site.port}/owner-api/core/chats/${chatId}/status`, {
        method: 'PUT',
        headers: { 'x-tolongai-token': token('owner.token'), 'content-type': 'application/json' },
        body: JSON.stringify({ status })
      })
      return response.status
    },
    call,
    /** The core's wall clock. */
    time: () => Date.now() + wall,
    health: () => call<Record<string, unknown>>('health'),
    access: (path = '', body?: unknown) => call<ReturnType<Access['list']>>('access' + path, body),
    view: async () => (await owner()).body,
    gatewayUrl: `http://127.0.0.1:${gateway.port}`,
    linkToken: token('whatsapp-link.token'),
    linkTokenPath: join(root, 'standalone', 'whatsapp-link.token'),
    /** Moves the core's wall clock forward to `ms`, leaving its monotonic one alone. */
    skipTo: (ms: number) => {
      wall = Math.max(wall, ms - Date.now())
    },
    /** Lets the monotonic clock run on alone, so that a lost runtime's lease ends at once. */
    elapse: (ms: number) => {
      offset += ms
    },
    advance: (ms: number) => {
      offset += ms
      wall += ms
    }
  }
}
