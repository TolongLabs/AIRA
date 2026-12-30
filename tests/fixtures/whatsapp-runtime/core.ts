import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import { type App, createApp } from '../../../src/app.js'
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

export async function startCore() {
  const root = tmpDir('aira-wa-core-')
  const logs: string[] = []
  let offset = 0
  const app = await createApp({
    config: testConfig((value) => {
      value.storage.path = root
      value.storage.minFreeMb = 2
      value.storage.criticalFreeMb = 1
      value.gateway.hostDataDir = '/host/example'
    }),
    env: { AIRA_INSTALL_MODE: 'standalone' },
    logger: createLogger({ level: 'debug', module: 'test', sink: (line) => logs.push(line) }),
    now: () => new Date(Date.now() + offset),
    monotonic: () => performance.now() + offset,
    clients: { main: queueModel([]) }
  })
  apps.push(app)
  app.completeStartup()
  // Past the core's start-up wait.
  offset += 10_000
  const gateway = await app.listen(0, '127.0.0.1')
  const site = await app.listenSite(0, '127.0.0.1')
  const token = (file: string) => readFileSync(join(root, 'standalone', file), 'utf8').trim()
  const owner = async (path = '', body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${site.port}/owner-api/core/whatsapp${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-tolongai-token': token('owner.token'), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    return { status: response.status, body: (await response.json()) as LinkView & Record<string, unknown> }
  }
  return {
    root,
    logs,
    owner,
    view: async () => (await owner()).body,
    gatewayUrl: `http://127.0.0.1:${gateway.port}`,
    linkToken: token('whatsapp-link.token'),
    linkTokenPath: join(root, 'standalone', 'whatsapp-link.token'),
    advance: (ms: number) => {
      offset += ms
    }
  }
}
