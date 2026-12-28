import { randomBytes } from 'node:crypto'
import type { Db } from '../storage/database.js'
import type { AgentRuntime, ClientApp } from './types.js'

export class OAuthError extends Error {
  constructor(
    code = 'invalid_request',
    readonly status = 400
  ) {
    super(code)
  }
}

export function requireValid(value: unknown, code?: string): asserts value {
  if (!value) throw new OAuthError(code)
}

export interface Client {
  id: string
  app: ClientApp
  redirects: string[]
  source: 'registered' | 'document'
}

function knownApp(id: string): ClientApp | null {
  if (id === 'https://claude.ai/oauth/claude-code-client-metadata') return 'claude-code'
  if (id === 'https://opencode.ai/oauth/opencode/client.json') return 'opencode'
  if (/^https:\/\/chatgpt\.com\/oauth\/codex\/(?:[A-Za-z0-9_-]+\/)?client\.json$/.test(id)) return 'codex'
  return null
}

// Compare the original spelling. URL normalization can silently remove dot segments or change hosts.
function withoutPort(uri: string): string | undefined {
  const match = /^(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]))(?::\d+)?((?:[/?][^#]*)?)$/.exec(uri)
  if (!match || /[^!-~]|\\/.test(uri) || !URL.canParse(uri)) return
  return match[1] + (match[2] ?? '')
}

export function matches(client: Client, uri: string): boolean {
  const target = withoutPort(uri)
  return target !== undefined && client.redirects.some((entry) => withoutPort(entry) === target)
}

function parseClient(input: unknown, id?: string): Client {
  const error = id ? 'invalid_client' : 'invalid_client_metadata'
  requireValid(input && typeof input === 'object', error)
  const data = input as Record<string, unknown>
  requireValid(!id || data.client_id === id, error)
  requireValid(data.token_endpoint_auth_method === undefined || data.token_endpoint_auth_method === 'none', error)
  requireValid(data.client_secret === undefined, error)
  const redirects = data.redirect_uris
  requireValid(Array.isArray(redirects) && redirects.length && redirects.every((uri) => typeof uri === 'string'), error)
  const local = (redirects as string[]).filter((uri) => withoutPort(uri))
  requireValid(local.length && (id || local.length === redirects.length), id ? error : 'invalid_redirect_uri')
  if (!id) {
    for (const [field, allowed] of Object.entries({
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code']
    })) {
      const values = data[field]
      requireValid(
        values === undefined ||
          (Array.isArray(values) && values.includes(allowed[0]) && values.every((v) => allowed.includes(v))),
        error
      )
    }
    requireValid(data.scope === undefined || data.scope === 'sessions', error)
  }
  return {
    id: id ?? 'client_' + randomBytes(24).toString('hex'),
    app: id ? knownApp(id)! : data.client_name === 'OpenCode' ? 'opencode' : 'unknown',
    redirects: local,
    source: id ? 'document' : 'registered'
  }
}

async function documentClient(id: string): Promise<Client> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(id, { redirect: 'error', signal: controller.signal })
    requireValid(response.ok && !response.redirected && response.body)
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      requireValid(size <= 16384)
      chunks.push(part.value)
    }
    return parseClient(JSON.parse(Buffer.concat(chunks).toString()), id)
  } catch {
    throw new OAuthError('invalid_client')
  } finally {
    clearTimeout(timeout)
    controller.abort()
  }
}

export function createClients(runtime: AgentRuntime) {
  const cache = new Map<string, { expires: number; client: Promise<Client> }>()
  return {
    async get(id: string): Promise<Client> {
      if (/^client_[a-f0-9]{48}$/.test(id)) {
        const row = runtime.storage.read((db) =>
          db
            .prepare<[string], { app: ClientApp; redirect_uris: string }>(
              "SELECT app, redirect_uris FROM agent_client WHERE client_id=? AND source='registered'"
            )
            .get(id)
        )
        requireValid(row, 'invalid_client')
        return { id, app: row.app, redirects: JSON.parse(row.redirect_uris), source: 'registered' }
      }
      requireValid(knownApp(id), 'invalid_client')
      const now = runtime.now().getTime()
      const cached = cache.get(id)
      if (cached && cached.expires > now) return cached.client
      if (cache.size >= 200) cache.delete(cache.keys().next().value!)
      const client = documentClient(id)
      cache.set(id, { client, expires: now + 86400000 })
      try {
        return await client
      } catch (error) {
        if (cache.get(id)?.client === client) cache.delete(id)
        throw error
      }
    },
    register(input: unknown) {
      const client = parseClient(input)
      runtime.storage.tx((db) => saveClient(db, client, runtime.now().toISOString()))
      return {
        client_id: client.id,
        redirect_uris: client.redirects,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: 'sessions'
      }
    }
  }
}

export function saveClient(db: Db, client: Client, now: string) {
  const updated = db
    .prepare('UPDATE agent_client SET last_used_at=?, redirect_uris=? WHERE client_id=?')
    .run(now, JSON.stringify(client.redirects), client.id)
  if (updated.changes) return
  if (db.prepare('SELECT 1 FROM agent_client LIMIT 1 OFFSET 199').get()) {
    const victim = db
      .prepare<[], { client_id: string }>(
        `
      SELECT client_id FROM agent_client c
      WHERE NOT EXISTS (SELECT 1 FROM agent_connection WHERE client_id=c.client_id)
      AND NOT EXISTS (SELECT 1 FROM agent_login WHERE client_id=c.client_id AND state NOT IN ('expired','denied'))
      ORDER BY last_used_at, rowid LIMIT 1`
      )
      .get()
    if (!victim) throw new OAuthError('temporarily_unavailable', 429)
    db.prepare('DELETE FROM agent_login WHERE client_id=?').run(victim.client_id)
    db.prepare('DELETE FROM agent_client WHERE client_id=?').run(victim.client_id)
  }
  db.prepare(
    'INSERT INTO agent_client (client_id,source,app,redirect_uris,created_at,last_used_at) VALUES (?,?,?,?,?,?)'
  ).run(client.id, client.source, client.app, JSON.stringify(client.redirects), now, now)
}
