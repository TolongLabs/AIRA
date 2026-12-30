import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Db } from '../storage/database.js'
import { type Client, createClients, matches, OAuthError, requireValid, saveClient } from './clients.js'
import { consentPage, errorPage, pagePolicy, waitingPage } from './connect-page.js'
import { allowedDm, displayLabel } from './membership.js'
import type { AgentRuntime, ClientApp, EndAccess, Login } from './types.js'

const minute = 60000
const hour = 60 * minute
const alphabet = '23456789ABCDEFGHJKMNPQRSTVWXYZ'
const secret = () => randomBytes(32).toString('base64url')
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const iso = (ms: number) => new Date(ms).toISOString()
const cookieName = (id: string) => '__Host-aira-login-' + id

interface Authorization {
  client: Pick<Client, 'id' | 'source' | 'app'>
  redirect: string
  state: string | null
  challenge: string
  resource: string
  expires: number
}

interface Pending {
  login_id: string
  client_id: string
  client_state: string | null
  redirect_uri: string
  code_challenge: string
  connection_id: string | null
  machine: string
  source: Client['source']
  app: ClientApp
  state: string
  expires_at: string
  subject_id: string | null
}

function tokenKey(root: string) {
  const dir = join(root, 'agents')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'token.key')
  try {
    writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx', flush: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size !== 32) throw new Error('Invalid agent token key')
  const key = readFileSync(path)
  if (key.length !== 32) throw new Error('Invalid agent token key')
  return key
}

function equal(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function unique(params: URLSearchParams) {
  const keys = new Set(params.keys())
  requireValid(keys.size === params.size)
  return params
}

async function body(req: IncomingMessage, limit: number, json = false) {
  const type = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
  requireValid(type === (json ? 'application/json' : 'application/x-www-form-urlencoded'))
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > limit) {
      req.resume()
      throw new OAuthError('invalid_request', 413)
    }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString()
}

function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new OAuthError()
  }
}

function browser(req: IncomingMessage, params: URLSearchParams) {
  const id = params.get('login_id')
  requireValid(id && /^login_[a-f0-9]{32}$/.test(id))
  const prefix = cookieName(id) + '='
  const cookie = req.headers.cookie
    ?.split(';')
    .map((v) => v.trim())
    .find((v) => v.startsWith(prefix))
    ?.slice(prefix.length)
  requireValid(cookie && /^[\w-]{43}$/.test(cookie))
  return { id, cookie }
}

function limiter() {
  const buckets = new Map<string, { at: number; left: number }>()
  return (key: string, now: number, capacity: number, period: number) => {
    const old = buckets.get(key)
    const left = old ? Math.min(capacity, old.left + ((now - old.at) * capacity) / period) : capacity
    if (left < 1) throw new OAuthError('temporarily_unavailable', 429)
    buckets.delete(key)
    if (buckets.size >= 10000) buckets.delete(buckets.keys().next().value!)
    buckets.set(key, { at: now, left: left - 1 })
  }
}

function makeRoom(db: Db, address: string, now: string) {
  db.prepare(
    `UPDATE agent_login SET state='expired' WHERE expires_at<=?
    AND state IN ('coded','claimed','approved','issued')`
  ).run(now)
  const open = db
    .prepare<[], { login_id: string; state: string; address_hash: string }>(
      `
    SELECT login_id,state,address_hash FROM agent_login WHERE state IN ('coded','claimed','approved','issued')
    ORDER BY created_at,rowid`
    )
    .all()
  const local = open.filter((row) => row.address_hash === address)
  if (local.length < 3 && open.length < 50) return
  const victim = (local.length >= 3 ? local : open).find((row) => row.state === 'coded')
  if (!victim) throw new OAuthError('temporarily_unavailable', 429)
  db.prepare("UPDATE agent_login SET state='expired' WHERE login_id=? AND state='coded'").run(victim.login_id)
}

function linkCode(db: Db) {
  for (;;) {
    const code = Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('')
    if (
      /\d/.test(code) &&
      !db
        .prepare(
          `SELECT 1 FROM agent_login WHERE link_code=?
      AND state IN ('coded','claimed','approved')`
        )
        .get(code)
    )
      return code
  }
}

function approver(runtime: AgentRuntime, db: Db, subject: string | null) {
  const dm = subject && allowedDm(runtime, db, subject)
  if (!dm) return null
  return displayLabel(
    db
      .prepare<[string], string | null>(
        `SELECT NULLIF(COALESCE(NULLIF(trim(c.label),''),trim(i.display_name)),c.wa_id)
        FROM chat c JOIN identity i USING(wa_id) WHERE c.chat_id=?`
      )
      .pluck()
      .get(dm) ?? null
  )
}

function machineName(db: Db, subject: string, machine: string, app: ClientApp) {
  const names = db
    .prepare<[string], { machine: string; app: ClientApp }>(
      "SELECT machine,app FROM agent_connection WHERE subject_id=? AND state='active'"
    )
    .all(subject)
  requireValid(names.length < 10, 'access_denied')
  let name = machine
  for (let i = 2; names.some((row) => row.app === app && row.machine === name); i++) name = machine + '-' + i
  return name
}

function discovery(issuer: string, server: boolean) {
  if (!server)
    return {
      resource: issuer + '/mcp',
      authorization_servers: [issuer],
      scopes_supported: ['sessions'],
      bearer_methods_supported: ['header'],
      resource_name: 'AIRA'
    }
  return {
    issuer,
    authorization_endpoint: issuer + '/oauth/authorize',
    token_endpoint: issuer + '/oauth/token',
    registration_endpoint: issuer + '/oauth/register',
    revocation_endpoint: issuer + '/oauth/revoke',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['sessions'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true
  }
}

export function createLogin(runtime: AgentRuntime, endAccess: EndAccess): Login {
  const { storage, config } = runtime
  const clients = createClients(runtime)
  const key = tokenKey(runtime.root)
  const mac = (value: string) => createHmac('sha256', key).update(value).digest('base64url')
  const resource = () => config.publicUrl + '/mcp'
  const limit = limiter()
  const pollLimit = limiter()

  function link(subject: string, code: string) {
    const now = runtime.now().getTime()
    return storage.tx((db) => {
      if (!allowedDm(runtime, db, subject)) return null
      const misses = db
        .prepare<[string, string], { kind: string; total: number }>(
          `
        SELECT kind,count(*) AS total FROM agent_event
        WHERE subject_id=? AND kind IN ('link_error','link_block') AND at>? GROUP BY kind`
        )
        .all(subject, iso(now - hour))
      if (misses.some((row) => row.kind === 'link_block')) return null
      const login = db
        .prepare<[string, string, string], Pending>(
          `SELECT l.*,c.app,c.source FROM agent_login l
        JOIN agent_client c USING(client_id) WHERE link_code=? AND state='coded' AND expires_at>? AND resource=?`
        )
        .get(code.toUpperCase(), iso(now), resource())
      if (!login) {
        const record = db.prepare('INSERT INTO agent_event(subject_id,kind,at) VALUES (?,?,?)')
        record.run(subject, 'link_error', iso(now))
        if ((misses[0]?.total ?? 0) >= 4) record.run(subject, 'link_block', iso(now))
        return null
      }
      const twin = !!db
        .prepare(`SELECT 1 FROM agent_connection WHERE subject_id=? AND machine=? AND app=? AND state='active'`)
        .get(subject, login.machine, login.app)
      db.prepare("UPDATE agent_login SET state='claimed',subject_id=? WHERE login_id=? AND state='coded'").run(
        subject,
        login.login_id
      )
      return { machine: login.machine, app: login.app, twin, verified: login.source === 'document' }
    })
  }

  function answer(subject: string, code: string, yes: boolean) {
    return storage.tx((db) => {
      if (!allowedDm(runtime, db, subject)) return false
      return (
        db
          .prepare(
            `UPDATE agent_login SET state=? WHERE subject_id=? AND link_code=? AND state='claimed'
        AND expires_at>? AND resource=?`
          )
          .run(yes ? 'approved' : 'denied', subject, code.toUpperCase(), runtime.now().toISOString(), resource())
          .changes === 1
      )
    })
  }

  async function authorize(params: URLSearchParams, res: ServerResponse, nonce: string, admitted: () => void) {
    const client = await clients.get(params.get('client_id') ?? '')
    admitted()
    const redirect = params.get('redirect_uri')
    const challenge = params.get('code_challenge')
    requireValid(redirect && matches(client, redirect))
    requireValid(params.get('response_type') === 'code' && params.get('code_challenge_method') === 'S256')
    requireValid(challenge && /^[\w-]{43}$/.test(challenge))
    requireValid(params.get('resource') === resource(), 'invalid_target')
    requireValid(params.get('scope') === 'sessions', 'invalid_scope')
    const id = 'login_' + randomBytes(16).toString('hex')
    const cookie = secret()
    const auth: Authorization = {
      client: { id: client.id, source: client.source, app: client.app },
      redirect,
      challenge,
      state: params.get('state'),
      resource: resource(),
      expires: runtime.now().getTime() + 10 * minute
    }
    const payload = Buffer.from(JSON.stringify(auth)).toString('base64url')
    const request = payload + '.' + mac('request:' + id + ':' + cookie + ':' + payload)
    requireValid(request.length < 3400)
    res.setHeader(
      'Set-Cookie',
      cookieName(id) + '=' + cookie + '; Path=/; Max-Age=1200; HttpOnly; Secure; SameSite=Lax'
    )
    return consentPage(nonce, client, request, mac('connect:' + id + ':' + cookie), id, config.publicUrl)
  }

  function connect(req: IncomingMessage, params: URLSearchParams, address: string) {
    const { id, cookie } = browser(req, params)
    requireValid(equal(mac('connect:' + id + ':' + cookie), params.get('csrf') ?? ''))
    const parts = params.get('request')?.split('.')
    requireValid(
      parts?.length === 2 &&
        parts[0] &&
        parts[1] &&
        equal(mac('request:' + id + ':' + cookie + ':' + parts[0]), parts[1])
    )
    const auth = JSON.parse(Buffer.from(parts[0], 'base64url').toString()) as Authorization
    const now = runtime.now().getTime()
    requireValid(auth.expires > now && auth.resource === resource())
    const machine = params.get('machine')?.trim()
    requireValid(machine && machine.length <= 64 && /^[\p{L}\p{Nd}][\p{L}\p{M}\p{Nd}_. -]*$/u.test(machine))
    requireValid(params.get('consent') === 'on')
    const code = storage.tx((db) => {
      requireValid(!db.prepare('SELECT 1 FROM agent_login WHERE login_id=?').get(id))
      makeRoom(db, address, iso(now))
      // A registration may have been evicted while the signed consent page was open.
      if (
        !db.prepare('UPDATE agent_client SET last_used_at=? WHERE client_id=?').run(iso(now), auth.client.id).changes
      ) {
        saveClient(db, { ...auth.client, redirects: [auth.redirect] }, iso(now))
      }
      const code = linkCode(db)
      db.prepare(
        `INSERT INTO agent_login(login_id,state,client_id,redirect_uri,address_hash,resource,client_state,
        code_challenge,cookie_hash,machine,link_code,created_at,expires_at) VALUES (?,'coded',?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        id,
        auth.client.id,
        auth.redirect,
        address,
        auth.resource,
        auth.state,
        auth.challenge,
        hash(cookie),
        machine,
        code,
        iso(now),
        iso(now + 10 * minute)
      )
      return code
    })
    return { id, code, app: auth.client.app }
  }

  function status(req: IncomingMessage, params: URLSearchParams) {
    const { id, cookie } = browser(req, params)
    const now = runtime.now().getTime()
    return storage.read((db) => {
      const login = db
        .prepare<[string, string, string], Pending>(
          'SELECT * FROM agent_login WHERE login_id=? AND cookie_hash=? AND resource=?'
        )
        .get(id, hash(cookie), resource())
      requireValid(login)
      pollLimit(id, now, 1, 1000)
      if (login.expires_at <= iso(now)) return { status: 'expired' }
      if (login.state === 'coded') return { status: 'waiting' }
      if (login.state === 'claimed') return { status: 'claimed' }
      if (login.state === 'denied') return { status: 'denied' }
      if (login.state !== 'approved') return { status: 'expired' }
      const name = approver(runtime, db, login.subject_id)
      if (!name) return { status: 'denied' }
      return { status: 'approved', name, machine: login.machine, csrf: mac('finish:' + id + ':' + cookie + ':' + name) }
    })
  }

  function finish(req: IncomingMessage, params: URLSearchParams) {
    const { id, cookie } = browser(req, params)
    const now = runtime.now().getTime()
    return storage.tx((db) => {
      const login = db
        .prepare<[string, string, string, string], Pending>(
          `SELECT * FROM agent_login
        WHERE login_id=? AND cookie_hash=? AND state='approved' AND expires_at>? AND resource=?`
        )
        .get(id, hash(cookie), iso(now), resource())
      requireValid(login)
      const name = approver(runtime, db, login.subject_id)
      requireValid(name && equal(mac('finish:' + id + ':' + cookie + ':' + name), params.get('csrf') ?? ''))
      const code = secret()
      db.prepare(
        "UPDATE agent_login SET state='issued',grant_hash=?,expires_at=? WHERE login_id=? AND state='approved'"
      ).run(hash(code), iso(now + minute), id)
      const result = new URLSearchParams({ code, iss: config.publicUrl })
      if (login.client_state !== null) result.set('state', login.client_state)
      return login.redirect_uri + (login.redirect_uri.includes('?') ? '&' : '?') + result.toString()
    })
  }

  function tokenRow(db: Db, raw: string) {
    return db
      .prepare<
        [string, string],
        {
          connection_id: string
          client_id: string
          subject_id: string
          app: ClientApp
          kind: string
          expires_at: string
          replaced_at: string | null
        }
      >(
        `SELECT t.*,c.client_id,c.subject_id,c.app FROM agent_token t JOIN agent_connection c USING(connection_id)
       WHERE token_hash=? AND c.state='active' AND c.resource=?`
      )
      .get(hash(raw), resource())
  }

  function issue(db: Db, connection: string, refresh: string, now: number, rotated = false) {
    const access = 'aat_' + secret()
    const add = db.prepare(`INSERT INTO agent_token(token_hash,connection_id,kind,created_at,expires_at)
      VALUES (?,?,?,?,?)`)
    if (!rotated) add.run(hash(refresh), connection, 'refresh', iso(now), iso(now + 60 * 24 * hour))
    add.run(hash(access), connection, 'access', iso(now), iso(now + hour))
    db.prepare('UPDATE agent_connection SET last_used_at=? WHERE connection_id=?').run(iso(now), connection)
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope: 'sessions' }
  }

  function exchange(params: URLSearchParams) {
    const now = runtime.now().getTime()
    const grant = params.get('grant_type')
    const client = params.get('client_id')
    requireValid(client && !params.has('client_secret'), 'invalid_client')
    requireValid(params.get('resource') === resource(), 'invalid_target')
    requireValid(!params.has('scope') || params.get('scope') === 'sessions', 'invalid_scope')
    const result = storage.tx((db) => {
      if (grant === 'refresh_token') {
        const raw = params.get('refresh_token')
        requireValid(raw, 'invalid_grant')
        const row = tokenRow(db, raw)
        requireValid(row && row.kind === 'refresh' && row.client_id === client, 'invalid_grant')
        if (row.replaced_at && now >= Date.parse(row.replaced_at) + 120000) return { reuse: row.connection_id }
        requireValid(
          (row.replaced_at || row.expires_at > iso(now)) && allowedDm(runtime, db, row.subject_id),
          'invalid_grant'
        )
        const next = 'art_' + mac(raw)
        if (row.replaced_at) {
          // Never recreate a missing successor or slide its original expiry.
          requireValid(tokenRow(db, next)?.connection_id === row.connection_id, 'invalid_grant')
        } else {
          db.prepare('UPDATE agent_token SET replaced_at=? WHERE token_hash=? AND replaced_at IS NULL').run(
            iso(now),
            hash(raw)
          )
        }
        return issue(db, row.connection_id, next, now, !!row.replaced_at)
      }
      requireValid(grant === 'authorization_code', 'unsupported_grant_type')
      const verifier = params.get('code_verifier')
      const code = params.get('code')
      requireValid(code && verifier && /^[\w.~-]{43,128}$/.test(verifier), 'invalid_grant')
      const login = db
        .prepare<[string, string, string, string], Pending>(
          `SELECT l.*,c.app,c.source FROM agent_login l
        JOIN agent_client c USING(client_id) WHERE grant_hash=? AND client_id=? AND redirect_uri=? AND resource=?`
        )
        .get(hash(code), client, params.get('redirect_uri') ?? '', resource())
      requireValid(
        login && equal(login.code_challenge, createHash('sha256').update(verifier).digest('base64url')),
        'invalid_grant'
      )
      if (login.state === 'redeemed' && login.connection_id) return { reuse: login.connection_id }
      requireValid(
        login.state === 'issued' &&
          login.expires_at > iso(now) &&
          login.subject_id &&
          allowedDm(runtime, db, login.subject_id),
        'invalid_grant'
      )
      const connection = 'conn_' + randomBytes(16).toString('hex')
      const machine = machineName(db, login.subject_id, login.machine, login.app)
      db.prepare(
        `INSERT INTO agent_connection(connection_id,subject_id,client_id,machine,app,resource,state,created_at,last_used_at)
        VALUES (?,?,?,?,?,?,'active',?,?)`
      ).run(connection, login.subject_id, client, machine, login.app, resource(), iso(now), iso(now))
      db.prepare("UPDATE agent_login SET state='redeemed',connection_id=? WHERE login_id=? AND state='issued'").run(
        connection,
        login.login_id
      )
      return issue(db, connection, 'art_' + secret(), now)
    })
    if ('reuse' in result && result.reuse) {
      endAccess({ connection: result.reuse }, 'key_reuse')
      runtime.alert('agents_key_reuse')
      throw new OAuthError('invalid_grant')
    }
    return result
  }

  function revoke(params: URLSearchParams) {
    const row = storage.read((db) => tokenRow(db, params.get('token') ?? ''))
    if (row && (!params.has('client_id') || params.get('client_id') === row.client_id)) {
      endAccess({ connection: row.connection_id }, 'client')
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const target = req.url ?? ''
    const query = target.indexOf('?')
    const route = req.method + ' ' + (query < 0 ? target : target.slice(0, query))
    const paramsFromQuery = () => unique(new URLSearchParams(query < 0 ? '' : target.slice(query + 1)))
    const nonce = secret()
    const headers = {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': pagePolicy(nonce)
    }
    function send(status: number, data: unknown, html = false) {
      runtime.log('agents.login', { route, status })
      res.writeHead(status, { ...headers, 'Content-Type': html ? 'text/html; charset=utf-8' : 'application/json' })
      res.end(html ? data : JSON.stringify(data))
      return true
    }
    const header = req.headers[config.clientIpHeader.toLowerCase()]
    const address = hash(config.clientIpHeader && typeof header === 'string' ? header : '')
    const now = runtime.now().getTime()
    const isPage = ['GET /oauth/authorize', 'POST /oauth/connect', 'POST /oauth/finish'].includes(route)
    // A request admitted before a revocation does nothing after it, on this route or a later one.
    const admittedOn = runtime.route?.()
    function admitted() {
      if (runtime.held?.() === false || runtime.route?.() !== admittedOn)
        throw new OAuthError('temporarily_unavailable', 503)
    }
    async function read(limit: number, json = false) {
      const input = await body(req, limit, json)
      admitted()
      return input
    }
    try {
      switch (route) {
        case 'GET /.well-known/oauth-authorization-server':
        case 'GET /.well-known/oauth-protected-resource':
        case 'GET /.well-known/oauth-protected-resource/mcp':
          limit('metadata' + address, now, 60, minute)
          return send(200, discovery(config.publicUrl, route.endsWith('-server')))
        case 'POST /oauth/register': {
          limit('register' + address, now, 10, hour)
          const input = await read(8192, true)
          return send(201, clients.register(json(input)))
        }
        case 'GET /oauth/authorize':
          limit('authorize' + address, now, 60, hour)
          return send(200, await authorize(paramsFromQuery(), res, nonce, admitted), true)
        case 'POST /oauth/connect': {
          const { id, code, app } = connect(req, unique(new URLSearchParams(await read(4096))), address)
          if (req.headers.accept === 'application/json') return send(200, { code })
          return send(200, waitingPage(nonce, id, code, app), true)
        }
        case 'GET /oauth/connect/status':
          return send(200, status(req, paramsFromQuery()))
        case 'POST /oauth/finish': {
          const location = finish(req, unique(new URLSearchParams(await read(4096))))
          if (req.headers.accept === 'application/json') return send(200, { location })
          runtime.log('agents.login', { route, status: 303 })
          res.writeHead(303, { ...headers, Location: location })
          res.end()
          return true
        }
        case 'POST /oauth/token':
        case 'POST /oauth/revoke': {
          limit('token' + address, now, 30, minute)
          const params = unique(new URLSearchParams(await read(8192)))
          if (route.endsWith('/token')) return send(200, exchange(params))
          revoke(params)
          return send(200, {})
        }
        default:
          return false
      }
    } catch (error) {
      // Only a refused request is final. Our own fault can be tried again.
      const problem = error instanceof OAuthError ? error : new OAuthError('temporarily_unavailable', 503)
      if (isPage) return send(problem.status, errorPage(nonce), true)
      return send(problem.status, { error: problem.message })
    }
  }

  return {
    handle,
    link,
    answer,
    verify(raw) {
      if (!/^aat_[\w-]{43}$/.test(raw)) return null
      return storage.read((db) => {
        const row = tokenRow(db, raw)
        if (
          row?.kind !== 'access' ||
          row.expires_at <= runtime.now().toISOString() ||
          !allowedDm(runtime, db, row.subject_id)
        )
          return null
        return { door: 'mcp' as const, connectionId: row.connection_id, subjectId: row.subject_id, app: row.app }
      })
    }
  }
}
