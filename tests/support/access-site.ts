import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { type AccessRuntime, createAccess } from '../../src/access/service.js'
import { createSiteApiServer } from '../../src/api/server.js'
import { loadPacks } from '../../src/character/loader.js'
import { activationRevision } from '../../src/character/revision.js'
import { createLogger } from '../../src/records/logger.js'
import { addPack } from './core.js'
import { tmpDir, tmpStorage } from './tmp.js'

export const OWNER_TOKEN = 'a'.repeat(64)

const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const close = (server: Server) =>
  new Promise<void>((done) => {
    server.closeAllConnections()
    server.close(() => done())
  })

/** The site server with a real access store and a fake managed runtime, on the real clock the browser shares. */
export async function accessSite(options: { mode?: 'standalone' | 'legacy'; hermes?: boolean } = {}) {
  const mode = options.mode ?? 'standalone'
  const dir = tmpDir('aira-browser-access-')
  const storage = tmpStorage({ dir })
  addPack(dir, 'sample')
  const packs = () => loadPacks({ repositoryDir: 'characters', dataDir: join(dir, 'characters') })
  const logs: string[] = []
  const logger = createLogger({ module: 'test', level: 'debug', sink: (line) => logs.push(line) })

  let groups = true
  /** While held, an approval waits in `activating`. */
  let gate: Promise<void> | undefined
  const runtime: AccessRuntime = {
    async load(grant) {
      await gate
      const now = Date.now()
      return { epoch: grant.epoch, clock: now, seen: { serverTime: Math.floor(now / 1000), localAt: now } }
    },
    open: async () => true
  }
  const access = createAccess({
    storage,
    dataRoot: dir,
    binding: () => ({ installationId: 'a'.repeat(32), account: '123456789', generation: 1, ready: true, groups }),
    runtime,
    checkCharacter(character, revision) {
      const pack = packs().packs.get(character)
      if (!pack) return { status: 409, code: 'missing_character' }
      return activationRevision(pack) === revision ? undefined : { status: 409, code: 'stale_character' }
    },
    logger
  })

  const host = createServer((_request, response) => void response.end(JSON.stringify({ markets: {} })))
  const role = { configured: true, breakerOpen: false }
  const server = createSiteApiServer({
    storage,
    logger,
    packs,
    paths: { root: dir },
    registry: { all: () => [] },
    version: 'test',
    ready: () => true,
    activeTurns: () => 0,
    roles: () => ({ main: role, fallback: role, judge: role, media: role }),
    allowedOrigins: [],
    siteDir: resolve('site/dist'),
    installationMode: mode,
    standaloneOwnerToken: OWNER_TOKEN,
    access,
    ...(mode === 'legacy' ? { ownerApiOrigin: await listen(host), dashboardEntry: true } : {}),
    // Complete, as a real standalone core answers: the dashboard refuses anything less.
    ...(mode === 'standalone'
      ? {
          standaloneReadiness: () => ({
            configuration: 'configured',
            chatbot: options.hermes ? 'ready' : 'inactive',
            chatbotReason: options.hermes ? null : 'hermes_disconnected',
            appliedRevision: null,
            hermes: options.hermes
              ? {
                  state: 'connected',
                  adapterVersion: 'hermes-v0.23.4',
                  profile: 'fixture',
                  verifiedAt: '2030-01-01T00:00:00.000Z'
                }
              : { state: 'disconnected', adapterVersion: null, profile: null, verifiedAt: null }
          })
        }
      : {})
  } as unknown as Parameters<typeof createSiteApiServer>[0])
  const origin = await listen(server)

  let mids = 0
  return {
    access,
    storage,
    dir,
    logs,
    origin,
    token: OWNER_TOKEN,
    report(input: { address: string; name?: string; twin?: string }) {
      return access.report({ kind: 'dm', mid: `mid-${++mids}`, sentAt: Math.floor(Date.now() / 1000), ...input })
    },
    /** A live join of the account. */
    join(input: { address: string; name?: string }) {
      const sentAt = Math.floor(Date.now() / 1000)
      return access.report({ kind: 'group', event: 'join', mid: `mid-${++mids}`, sentAt, ...input })
    },
    /** A membership check of the runtime found the account out of the group. */
    unverified(address: string) {
      const sentAt = Math.floor(Date.now() / 1000)
      return access.report({ kind: 'group', event: 'unverified', mid: `mid-${++mids}`, sentAt, address })
    },
    /** The runtime stops, or starts, to support groups. */
    groups(supported: boolean) {
      groups = supported
    },
    /** Returns the release. */
    hold() {
      let release = () => {}
      gate = new Promise<void>((done) => (release = done))
      return () => {
        gate = undefined
        release()
      }
    },
    async stop() {
      await close(server)
      if (host.listening) await close(host)
    }
  }
}

export type AccessSite = Awaited<ReturnType<typeof accessSite>>
