import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { afterEach, test } from 'vitest'
import { createLogin } from '../../src/agents/oauth.js'
import type { AgentRuntime } from '../../src/agents/types.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const issuer = 'https://relay.invalid'
const resource = issuer + '/mcp'
const redirect = 'http://127.0.0.1:4192/return?slot=blue'
const verifier = 'x'.repeat(48)
const challenge = createHash('sha256').update(verifier).digest('base64url')
const documentId = 'https://chatgpt.com/oauth/codex/sample/client.json'
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
})

async function fixture() {
  const root = tmpDir()
  const storage = tmpStorage({ dir: root })
  let clock = Date.UTC(2026, 1, 1)
  let enabled = true
  const alerts: string[] = []
  const runtime: AgentRuntime = {
    root,
    storage,
    now: () => new Date(clock),
    enabledHere: (id) => enabled && (id === 'dm_test' || id === 'dm_other'),
    alert: (kind) => alerts.push(kind),
    log: () => {},
    diskOk: () => true,
    config: {
      enabled: 'on',
      publicUrl: issuer,
      port: 9884,
      clientIpHeader: 'x-test',
      maxFileBytes: 1024,
      explainPerDay: 20
    }
  }
  storage.tx((db) => {
    const at = runtime.now().toISOString()
    for (const [subject, dm, native] of [
      ['test_a', 'dm_test', 'native_test'],
      ['test_b', 'dm_other', 'native_other']
    ] as const) {
      db.prepare(
        "INSERT INTO chat(chat_id,wa_id,type,label,status,created_at) VALUES (?,?,'dm','<Example>','active',?)"
      ).run(dm, native, at)
      db.prepare('INSERT INTO identity(wa_id,subject_id,created_at) VALUES (?,?,?)').run(native, subject, at)
      db.prepare("INSERT INTO agent_person VALUES (?,'allowed',?,'operator_test',?)").run(subject, dm, at)
    }
  })
  const login = createLogin(runtime, (scope, reason) => {
    assert(typeof scope === 'object' && 'connection' in scope)
    storage.tx((db) =>
      db
        .prepare("UPDATE agent_connection SET state='ended',end_reason=?,ended_at=? WHERE connection_id=?")
        .run(reason, runtime.now().toISOString(), scope.connection)
    )
  })
  const server = createServer(async (req, res) => {
    if (!(await login.handle(req, res))) res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert(address && typeof address === 'object')
  const base = 'http://127.0.0.1:' + address.port
  const localFetch = globalThis.fetch
  async function call(path: string, fields?: Record<string, string> | string, cookie = '', ip = 'test') {
    const json = typeof fields === 'string'
    const response = await localFetch(base + path, {
      method: fields === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      headers: {
        cookie,
        'x-test': ip,
        'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded'
      },
      body: json ? fields : fields && new URLSearchParams(fields)
    })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(response.headers.get('x-frame-options'), 'DENY')
    assert.match(
      response.headers.get('content-security-policy') ?? '',
      /default-src 'none'.*frame-ancestors 'none'.*form-action 'self'/
    )
    const text = await response.text()
    return {
      status: response.status,
      text,
      cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '',
      location: response.headers.get('location'),
      data: () => JSON.parse(text) as Record<string, string>
    }
  }

  const registration = JSON.stringify({
    client_name: 'OpenCode',
    redirect_uris: [redirect.replace(':4192', '')],
    token_endpoint_auth_method: 'none'
  })
  const registered = await call('/oauth/register', registration)
  assert.equal(registered.status, 201)
  const client = registered.data().client_id!
  const auth = {
    client_id: client,
    redirect_uri: redirect,
    resource,
    scope: 'sessions',
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'sample&state'
  }
  const authorize = (changes = {}) => call('/oauth/authorize?' + new URLSearchParams({ ...auth, ...changes }))
  async function start(id = client, pressure = false) {
    const page = await authorize({ client_id: id })
    if (pressure) assert.equal((await call('/oauth/register', registration)).status, 201)
    assert.equal(page.status, 200)
    assert(page.cookie.startsWith('__Host-aira-login-'))
    const fields = Object.fromEntries(
      Array.from(page.text.matchAll(/type="hidden" name="(\w+)" value="([^"]+)"/g), (m) => [m[1]!, m[2]!])
    )
    const form = { ...fields, consent: 'on', machine: 'test-box' }
    const waiting = await call('/oauth/connect', form, page.cookie)
    assert.equal(waiting.status, 200)
    const code = /link ([23456789ABCDEFGHJKMNPQRSTVWXYZ]{4})</.exec(waiting.text)?.[1]
    assert(code && /\d/.test(code))
    const login_id = fields.login_id!
    const poll = (cookie = page.cookie) => call('/oauth/connect/status?login_id=' + login_id, undefined, cookie)
    async function finish() {
      const approved = await poll()
      assert.equal(approved.data().status, 'approved')
      assert.equal(approved.data().name, '<Example>')
      assert.equal(approved.data().machine, 'test-box')
      const fields = { login_id, csrf: approved.data().csrf! }
      assert.equal((await call('/oauth/finish', fields, '')).status, 400)
      const done = await call('/oauth/finish', fields, page.cookie)
      assert.equal(done.status, 303)
      assert(done.location?.startsWith(redirect + '&'))
      const result = new URL(done.location!).searchParams
      assert.equal(result.get('iss'), issuer)
      assert.equal(result.get('state'), auth.state)
      return {
        grant_type: 'authorization_code',
        client_id: id,
        resource,
        redirect_uri: redirect,
        code_verifier: verifier,
        code: result.get('code')!
      }
    }
    return { code, poll, finish, page, form }
  }
  async function grant(twin = false) {
    const flow = await start()
    assert.deepEqual(login.link('test_a', flow.code.toLowerCase()), {
      machine: 'test-box',
      app: 'opencode',
      twin,
      verified: false
    })
    assert(login.answer('test_a', flow.code, true))
    return flow.finish()
  }
  const token = (fields: Record<string, string>) => call('/oauth/token', fields)
  return {
    runtime,
    login,
    call,
    client,
    authorize,
    start,
    grant,
    token,
    alerts,
    registration,
    advance: (ms: number) => {
      clock += ms
    },
    disable: () => {
      enabled = false
    }
  }
}

test('loopback flow binds approval, redirect, client, PKCE and resource and detects grant replay', async () => {
  const f = await fixture()
  assert.equal((await f.call('/.well-known/oauth-protected-resource/mcp')).data().resource, resource)
  assert.equal((await f.call('/.well-known/oauth-authorization-server')).data().issuer, issuer)
  for (const redirect_uri of [
    redirect + 'x',
    redirect + '#fragment',
    redirect.replace('return', 'other'),
    redirect.replace('127.0.0.1', 'other.invalid')
  ]) {
    const bad = await f.authorize({ redirect_uri })
    assert.equal(bad.status, 400)
    assert.equal(bad.location, null)
  }
  const flow = await f.start()
  assert.match(flow.page.text, /Connect OpenCode to AIRA[\s\S]*App Not Verified/)
  assert.equal((await flow.poll(flow.page.cookie + 'x')).status, 400)
  assert.deepEqual((await flow.poll()).data(), { status: 'waiting', left: 600 })
  assert.equal((await flow.poll()).status, 429)
  assert.equal((await f.call('/oauth/connect', flow.form, flow.page.cookie)).status, 400)
  assert(f.login.link('test_a', flow.code))
  assert.equal(f.login.link('test_b', flow.code), null)
  assert(!f.login.answer('test_b', flow.code, true))
  assert(f.login.answer('test_a', flow.code, true))
  f.advance(1000)
  const grant = await flow.finish()
  for (const field of ['client_id', 'redirect_uri', 'resource', 'code_verifier']) {
    assert.equal((await f.token({ ...grant, [field]: grant[field as keyof typeof grant] + 'x' })).status, 400)
  }
  const keys = (await f.token(grant)).data()
  assert(f.login.verify(keys.access_token!))
  const raw = f.runtime.storage.read((db) =>
    ['agent_token', 'agent_login', 'agent_connection']
      .map((table) => JSON.stringify(db.prepare('SELECT * FROM ' + table).all()))
      .join('')
  )
  for (const value of [grant.code, keys.access_token!, keys.refresh_token!, flow.page.cookie.split('=')[1]!])
    assert(!raw.includes(value))
  f.runtime.config.publicUrl = 'https://replacement.invalid'
  assert.equal(f.login.verify(keys.access_token!), null)
  f.runtime.config.publicUrl = issuer
  assert.equal((await f.token(grant)).status, 400)
  assert.equal(f.login.verify(keys.access_token!), null)
})

test('racing refresh requests agree and late reuse ends access', async () => {
  const f = await fixture()
  const keys = (await f.token(await f.grant())).data()
  const refresh = { grant_type: 'refresh_token', client_id: f.client, resource, refresh_token: keys.refresh_token! }
  const [a, b] = await Promise.all([f.token(refresh), f.token(refresh)])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(a.data().refresh_token, b.data().refresh_token)
  assert.notEqual(a.data().refresh_token, refresh.refresh_token)
  f.advance(120001)
  assert.equal((await f.token(refresh)).status, 400)
  assert.equal(f.login.verify(b.data().access_token!), null)
  assert.deepEqual(f.alerts, ['agents_key_reuse'])
})

test('duplicate names create empty connections and revocation affects only the named connection', async () => {
  const f = await fixture()
  const first = (await f.token(await f.grant())).data()
  const actor = f.login.verify(first.access_token!)
  assert(actor?.door === 'mcp')
  f.runtime.storage.tx((db) => {
    const now = f.runtime.now().toISOString()
    db.prepare("INSERT INTO agent_session VALUES ('session_test',? ,?,'sample','sample','idle',0,?,?,?)").run(
      actor.connectionId,
      createHash('sha256').update('session_test').digest('hex'),
      now,
      now,
      now
    )
    db.prepare("INSERT INTO agent_share VALUES ('session_test','group_test','sample',?)").run(now)
  })
  const second = (await f.token(await f.grant(true))).data()
  const next = f.login.verify(second.access_token!)
  assert(next?.door === 'mcp' && next.connectionId !== actor.connectionId)
  f.runtime.storage.read((db) => {
    assert(
      db.prepare("SELECT 1 FROM agent_connection WHERE connection_id=? AND machine='test-box-2'").get(next.connectionId)
    )
    assert(
      !db
        .prepare('SELECT 1 FROM agent_session LEFT JOIN agent_share USING(session_id) WHERE connection_id=?')
        .get(next.connectionId)
    )
  })
  assert.equal((await f.call('/oauth/revoke', { token: second.refresh_token! })).status, 200)
  assert.equal(f.login.verify(second.access_token!), null)
  assert(f.login.verify(first.access_token!))
  f.disable()
  assert.equal(f.login.verify(first.access_token!), null)
})

test('five failed guesses block claims for an hour and grants expire after sixty seconds', async () => {
  const f = await fixture()
  const first = await f.start()
  for (let i = 0; i < 5; i++) assert.equal(f.login.link('test_a', first.code === '2222' ? '3333' : '2222'), null)
  assert.equal(f.login.link('test_a', first.code), null)
  f.advance(3600000)
  assert.equal((await first.poll()).data().status, 'expired')
  const grant = await f.grant()
  f.advance(60000)
  assert.equal((await f.token(grant)).status, 400)
})

test('only exact metadata addresses are fetched and valid documents are cached', async () => {
  const f = await fixture()
  const original = globalThis.fetch
  cleanup.push(() => {
    globalThis.fetch = original
  })
  let calls = 0
  globalThis.fetch = async (input, init) => {
    calls++
    assert.equal(input, documentId)
    assert.equal(init?.redirect, 'error')
    return Response.json({ client_id: calls === 1 ? 'bad' : documentId, redirect_uris: [redirect] })
  }
  for (const id of ['https://other.invalid/client.json', documentId + '?other', documentId.replace('sample', '..')]) {
    assert.equal((await f.authorize({ client_id: id })).status, 400)
  }
  assert.equal(calls, 0)
  assert.equal((await f.authorize({ client_id: documentId })).status, 400)
  const flow = await f.start(documentId)
  assert.match(flow.page.text, /Codex uses this connection/)
  assert.equal((await f.authorize({ client_id: documentId })).status, 200)
  assert.equal(calls, 2)
  assert.deepEqual(f.login.link('test_a', flow.code), {
    machine: 'test-box',
    app: 'codex',
    twin: false,
    verified: true
  })
  assert(f.login.answer('test_a', flow.code, true))
  assert.equal((await f.token(await flow.finish())).status, 200)
})

test('a legitimate login completes while strangers fill both tables', async () => {
  const f = await fixture()
  f.runtime.storage.tx((db) => {
    const now = f.runtime.now().toISOString()
    const expires = new Date(f.runtime.now().getTime() + 600000).toISOString()
    const fill = db.prepare("INSERT INTO agent_client VALUES (?,'registered','unknown',?,?,?)")
    for (let i = 0; i < 199; i++) fill.run('client_test_' + i, JSON.stringify([redirect]), now, now)
    for (let i = 0; i < 50; i++) {
      db.prepare(
        `INSERT INTO agent_login(login_id,state,client_id,redirect_uri,address_hash,resource,
        code_challenge,cookie_hash,machine,link_code,created_at,expires_at)
        VALUES (?,'coded',(SELECT client_id FROM agent_client ORDER BY rowid LIMIT 1 OFFSET ?),?,?,?,?,?,?,?,?,?)`
      ).run(
        'login_test_' + i,
        i + 1,
        redirect,
        'addr_' + i,
        resource,
        challenge,
        '0'.repeat(64),
        'test',
        'test_' + i,
        now,
        expires
      )
    }
  })
  const flow = await f.start(f.client, true)
  assert(f.login.link('test_a', flow.code))
  assert.equal((await f.call('/oauth/register', f.registration)).status, 201)
  await f.start()
  assert(f.login.answer('test_a', flow.code, true))
  assert.equal((await f.token(await flow.finish())).status, 200)
  f.runtime.storage.read((db) => {
    assert.equal(db.prepare('SELECT count(*) FROM agent_client').pluck().get(), 200)
    assert.equal(db.prepare("SELECT count(*) FROM agent_login WHERE state='coded'").pluck().get(), 49)
  })
})

test('registration rejects remote callbacks and confidential clients, caps bytes and shares one address limit', async () => {
  const f = await fixture()
  const register = (value: string) => f.call('/oauth/register', value)
  assert.equal((await register(JSON.stringify({ redirect_uris: ['https://other.invalid/'] }))).status, 400)
  assert.equal(
    (await register(JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'client_secret_post' })))
      .status,
    400
  )
  assert.equal((await register('x'.repeat(8193))).status, 413)
  for (let i = 0; i < 6; i++) assert.equal((await register(f.registration)).status, 201)
  assert.equal((await register(f.registration)).status, 429)
  f.advance(360000)
  assert.equal((await register(f.registration)).status, 201)
})

test('three claimed logins protect their slots and denial is final', async () => {
  const f = await fixture()
  const first = await f.start()
  assert(f.login.link('test_a', first.code))
  for (let i = 0; i < 2; i++) assert(f.login.link('test_a', (await f.start()).code))
  const page = await f.authorize()
  const form = Object.fromEntries(
    Array.from(page.text.matchAll(/type="hidden" name="(\w+)" value="([^"]+)"/g), (m) => [m[1]!, m[2]!])
  )
  const fields = { ...form, machine: 'test-box', consent: 'on' }
  const submit = (data: Record<string, string>, cookie = page.cookie) => f.call('/oauth/connect', data, cookie)
  assert.equal((await submit(fields, first.page.cookie)).status, 400)
  assert.equal((await submit({ ...fields, csrf: 'invalid' })).status, 400)
  assert.equal((await submit({ ...fields, consent: '' })).status, 400)
  assert.equal((await submit(fields)).status, 429)
  assert(f.login.answer('test_a', first.code, false))
  assert(!f.login.answer('test_a', first.code, true))
  assert.equal((await first.poll()).data().status, 'denied')
  f.advance(600000)
  assert.equal((await submit(fields)).status, 400)
})

test('refuses stale DM ownership at link, approval, bearer verification and refresh', async () => {
  const f = await fixture()
  const keys = (await f.token(await f.grant())).data()
  const pending = await f.start()
  assert(f.login.link('test_a', pending.code))
  const spare = await f.start()
  const change = (sql: string) => f.runtime.storage.tx((db) => db.exec(sql))
  change("UPDATE chat SET status='pending' WHERE chat_id='dm_test'")
  assert.equal(f.login.verify(keys.access_token!), null)
  assert(!f.login.link('test_a', spare.code))
  change(
    "UPDATE chat SET status='active' WHERE chat_id='dm_test';INSERT INTO agent_alias VALUES('native_test','test_b',0,'fixture')"
  )
  assert(!f.login.answer('test_a', pending.code, true))
  assert.equal(f.login.verify(keys.access_token!), null)
  change("DELETE FROM agent_alias;UPDATE identity SET subject_id='test_b' WHERE wa_id='native_test'")
  assert.equal(f.login.verify(keys.access_token!), null)
  assert.equal(
    (await f.token({ grant_type: 'refresh_token', client_id: f.client, resource, refresh_token: keys.refresh_token! }))
      .status,
    400
  )
})
test('does not present a formatted numeric label as the name of a login approver', async () => {
  const f = await fixture()
  const pending = await f.start()
  assert(f.login.link('test_a', pending.code))
  assert(f.login.answer('test_a', pending.code, true))
  f.runtime.storage.tx((db) =>
    db.prepare("UPDATE chat SET label=? WHERE chat_id='dm_test'").run('00-' + '0 '.repeat(8))
  )
  assert.deepEqual((await pending.poll()).data(), { status: 'denied' })
})

test('an empty DM label uses the display name of the current identity only', async () => {
  const f = await fixture()
  f.runtime.storage.tx((db) =>
    db.exec(
      "UPDATE chat SET label='' WHERE chat_id='dm_test'; UPDATE identity SET display_name='Display fixture' WHERE subject_id='test_a'"
    )
  )
  const flow = await f.start()
  assert(f.login.link('test_a', flow.code))
  assert(f.login.answer('test_a', flow.code, true))
  const status = (await flow.poll()).data()
  assert.equal(status.status, 'approved')
  assert.equal(status.name, 'Display fixture')
})

test('an internal fault can be tried again and a bad request cannot', async () => {
  const f = await fixture()
  const flow = await f.start()
  const read = f.runtime.storage.read
  f.runtime.storage.read = () => {
    throw new Error('disk fault')
  }
  const failed = await flow.poll()
  f.runtime.storage.read = read
  assert.equal(failed.status, 503)
  assert.deepEqual(failed.data(), { error: 'temporarily_unavailable' })
  assert.equal((await flow.poll()).status, 200)
  assert.equal((await flow.poll(flow.page.cookie + 'x')).status, 400)
})
