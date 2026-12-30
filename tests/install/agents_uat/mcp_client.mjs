// TEST ONLY driver around the real MCP SDK client. One JSON command per stdin line, one JSON answer per line.
// The browser steps of the consent page are done with fetch; discovery, registration, PKCE, the token exchange
// and the tool calls are the SDK's.
import dns from 'node:dns'
import { createInterface } from 'node:readline'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const base = process.env.FIXTURE_URL
const address = process.env.FIXTURE_IP
const lookup = dns.lookup
dns.lookup = (host, options, callback) => {
  if (!host.endsWith('.fixture.ts.net')) return lookup(host, options, callback)
  const done = typeof options === 'function' ? options : callback
  if (options?.all) return process.nextTick(done, null, [{ address, family: 4 }])
  return process.nextTick(done, null, address, 4)
}

const redirect = 'http://127.0.0.1:9/callback'
let tokens
let information
let verifier
let discovery
let authorizationUrl
const secrets = []
const provider = {
  get redirectUrl() {
    return redirect
  },
  get clientMetadata() {
    return {
      client_name: 'fixture client',
      redirect_uris: [redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'sessions'
    }
  },
  clientInformation: () => information,
  saveClientInformation: (value) => {
    information = value
  },
  tokens: () => tokens,
  saveTokens: (value) => {
    tokens = value
    secrets.push(value.access_token, value.refresh_token)
  },
  redirectToAuthorization: (url) => {
    authorizationUrl = url
  },
  saveCodeVerifier: (value) => {
    verifier = value
    secrets.push(value)
  },
  codeVerifier: () => verifier,
  saveDiscoveryState: (value) => {
    discovery = value
  },
  discoveryState: () => discovery
}

const keepAlives = []
async function watch(input, init) {
  const response = await fetch(input, init)
  if (!response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body) return response
  const decoder = new TextDecoder()
  const body = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        for (const line of decoder.decode(chunk, { stream: true }).split('\n'))
          if (line.startsWith(':') && !line.includes('open')) keepAlives.push(Date.now())
        controller.enqueue(chunk)
      }
    })
  )
  return new Response(body, response)
}

const transport = () =>
  new StreamableHTTPClientTransport(new URL(base + '/mcp'), { authProvider: provider, fetch: watch })
let client
let pending
let browser

async function connect() {
  client = new Client({ name: 'fixture client', version: '1.0' })
  await client.connect(transport())
}

const commands = {
  // Discovery and registration by the SDK, then the consent page up to the code that the owner sends.
  async signin() {
    pending = transport()
    client = new Client({ name: 'fixture client', version: '1.0' })
    try {
      await client.connect(pending)
      throw new Error('connected without consent')
    } catch (error) {
      if (!authorizationUrl) throw error
    }
    const page = await fetch(authorizationUrl)
    const html = await page.text()
    const cookie = page.headers.get('set-cookie').split(';')[0]
    const field = (name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)[1]
    const headers = {
      cookie,
      origin: base,
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded'
    }
    const id = field('login_id')
    const connected = await fetch(base + '/oauth/connect', {
      method: 'POST',
      headers,
      body: new URLSearchParams({
        login_id: id,
        request: field('request'),
        csrf: field('csrf'),
        consent: 'on',
        machine: 'fixture-box'
      })
    })
    if (connected.status !== 200) throw new Error('consent refused ' + connected.status)
    browser = { id, headers }
    return { code: (await connected.json()).code }
  },
  async loginStatus() {
    const response = await fetch(base + '/oauth/connect/status?login_id=' + browser.id, { headers: browser.headers })
    return { http: response.status, ...(await response.json()) }
  },
  async finish() {
    let state
    for (let i = 0; i < 20 && state?.status !== 'approved'; i++) {
      await new Promise((done) => setTimeout(done, 2000))
      state = await commands.loginStatus()
    }
    if (state.status !== 'approved') throw new Error('not approved: ' + JSON.stringify({ ...state, csrf: undefined }))
    const response = await fetch(base + '/oauth/finish', {
      method: 'POST',
      headers: browser.headers,
      body: new URLSearchParams({ login_id: browser.id, csrf: state.csrf })
    })
    if (response.status !== 200) throw new Error('finish refused ' + response.status)
    const location = new URL((await response.json()).location)
    secrets.push(location.searchParams.get('code'))
    await pending.finishAuth(location.searchParams)
    await connect()
    return { connected: true }
  },
  async reconnect() {
    await client.close().catch(() => {})
    await connect()
    return { connected: true }
  },
  async call({ name, args }) {
    const started = Date.now()
    const before = keepAlives.length
    const result = await client.callTool({ name, arguments: args }, { timeout: 100000 })
    return {
      envelope: result.structuredContent,
      seconds: (Date.now() - started) / 1000,
      keepAlives: keepAlives.slice(before).map((at) => Math.round((at - started) / 1000))
    }
  },
  async secrets() {
    return { values: secrets.filter(Boolean) }
  }
}

// Commands run concurrently, so a long wait does not hold back the others.
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, op, ...rest } = JSON.parse(line)
  try {
    process.stdout.write(JSON.stringify({ id, ok: true, ...(await commands[op](rest)) }) + '\n')
  } catch (error) {
    process.stdout.write(JSON.stringify({ id, ok: false, error: String(error?.message ?? error).slice(0, 300) }) + '\n')
  }
})
