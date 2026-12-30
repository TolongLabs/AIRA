import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { core, useCoreTransport } from '../../site/src/lib/core.js'
import { createSiteApiServer } from '../../src/api/server.js'
import { createLogger } from '../../src/records/logger.js'
import { ensureChat } from '../../src/settings/chats.js'
import { harness, PHONE } from '../support/access.js'
import { accessSite, OWNER_TOKEN } from '../support/access-site.js'

const TOKEN = 'a'.repeat(64)
const servers: ReturnType<typeof createSiteApiServer>[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve))
})

async function start(installationMode: 'standalone' | 'legacy', h = harness(), ownerApiOrigin?: string) {
  const server = createSiteApiServer({
    storage: h.storage,
    logger: createLogger({ module: 'test', level: 'error', sink: () => {} }),
    allowedOrigins: [],
    installationMode,
    standaloneOwnerToken: TOKEN,
    access: h.access,
    ...(ownerApiOrigin ? { ownerApiOrigin } : {}),
    packs: () => ({ packs: new Map() })
  } as unknown as Parameters<typeof createSiteApiServer>[0])
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-tolongai-token': TOKEN, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
  return { ...h, base, call }
}

describe('access owner routes', () => {
  it('lists and decides with no-store answers', async () => {
    const h = await start('standalone')
    h.report()
    const list = await h.call('/owner-api/core/access')
    expect(list.status).toBe(200)
    expect(list.headers.get('cache-control')).toBe('no-store')
    const body = (await list.json()) as ReturnType<typeof h.access.list>
    expect(body.requests[0]).toMatchObject({ state: 'requested', identity: { address: PHONE, verified: true } })
    const id = body.requests[0]!.requestId
    const decision = { nonce: body.requests[0]!.nonce, policyRevision: body.policyRevision }
    const approve = await h.call(`/owner-api/core/access/${id}/approve`, {
      ...decision,
      character: 'sample',
      characterRevision: 'r1'
    })
    expect(approve.status).toBe(200)
    expect(await approve.json()).toMatchObject({ state: 'active' })
    const stale = await h.call(`/owner-api/core/access/${id}/revoke`, decision)
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({ error: 'stale_decision' })
  })

  it('checks authentication, origin and strict bodies', async () => {
    const h = await start('standalone')
    h.report()
    const id = h.scope().requestId
    const path = `/owner-api/core/access/${id}/decline`
    expect((await h.call(path, h.decision(), { 'x-tolongai-token': 'b'.repeat(64) })).status).toBe(401)
    expect((await h.call(path, h.decision(), { origin: 'http://elsewhere.example' })).status).toBe(403)
    expect((await h.call(path, { ...h.decision(), extra: 1 })).status).toBe(400)
    expect((await h.call(path, h.decision(), { 'content-type': 'text/plain' })).status).toBe(415)
    expect((await h.call('/owner-api/core/access', {})).status).toBe(405)
    expect((await h.call(path)).status).toBe(405)
    expect((await h.call(`/owner-api/core/access/${id}/other`, {})).status).toBe(404)
    expect(h.scope().state).toBe('requested')
  })

  it('answers 503 capability_unavailable in legacy', async () => {
    const host = createServer((_request, response) => void response.end(JSON.stringify({ markets: {} })))
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(host.address() as { port: number }).port}`
      const h = await start('legacy', harness(), origin)
      const response = await h.call('/owner-api/core/access')
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'capability_unavailable' })
    } finally {
      host.close()
    }
  })

  it('answers 409 approval_required from the status route', async () => {
    const h = await start('standalone')
    const chat = ensureChat(h.storage, { waId: PHONE, type: 'dm' })
    h.report()
    const response = await fetch(`${h.base}/owner-api/core/chats/${chat.chatId}/status`, {
      method: 'PUT',
      headers: { 'x-tolongai-token': TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' })
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'approval_required' })
  })
})

// The browser tests of the Requests page run on this site. The dashboard refuses an incomplete health answer.
it.each([false, true])(
  'gives the browser fixture a health answer that the dashboard accepts, attached: %s',
  async (hermes) => {
    const site = await accessSite({ hermes })
    try {
      useCoreTransport((path, init) =>
        fetch(site.origin + path.replace(/^\/api/, '/owner-api/core'), {
          ...init,
          headers: { 'x-tolongai-token': OWNER_TOKEN }
        })
      )
      expect((await core.checkedHealth()).hermes?.state).toBe(hermes ? 'connected' : 'disconnected')
    } finally {
      await site.stop()
    }
  }
)
