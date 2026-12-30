import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { type IncomingMessage, request } from 'node:http'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createFiles } from '../../src/agents/files.js'
import { AgentLimits } from '../../src/agents/limits.js'
import { createAgentServer } from '../../src/agents/server.js'
import { createSpool } from '../../src/agents/spool.js'
import { AgentError, type AgentRuntime, type AgentsService, type Login } from '../../src/agents/types.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const host = 'synthetic.invalid'
const actor = { door: 'mcp', connectionId: 'con_test', subjectId: 'sub_test', app: 'codex' } as const
const pair = { session: 'ses_test', client_session_id: 'synthetic-thread' }
const info = { maxWait: 50, statusOnly: false }
const note = { id: 'm_test', kind: 'instruction', text: 'Test item' } as const
const expires_at = '2030-01-01T00:00:00.000Z'
const auth = { authorization: 'Bearer test-key' }

async function fixture(migrate = false) {
  const runtime: AgentRuntime = {
    config: {
      enabled: 'on',
      publicUrl: 'https://' + host,
      port: 9884,
      clientIpHeader: '',
      maxFileBytes: 128,
      explainPerDay: 20
    },
    storage: tmpStorage({ migrate }),
    root: tmpDir(),
    now: () => new Date('2029-01-01T00:00:00.000Z'),
    diskOk: () => true,
    enabledHere: () => true,
    log: vi.fn(),
    alert: vi.fn()
  }
  const login: Login = {
    verify: (token) =>
      token === 'test-key' ? actor : token === 'other-key' ? { ...actor, connectionId: 'other' } : null,
    handle: vi.fn(async () => false),
    link: () => null,
    answer: () => false
  }
  const reserve = vi.fn<AgentsService['reserve']>(async () => [note])
  const settle = vi.fn<AgentsService['settle']>()
  const checkIn = vi.fn<AgentsService['checkIn']>((_, i) => ({ ...info, session: pair.session, name: i.name }))
  const unused = (): never => {
    throw new Error('Unexpected service method')
  }
  const service = {
    ingress: unused,
    poll: unused,
    factsLine: unused,
    lookup: unused,
    prepare: unused,
    shutdown: unused,
    sweep: unused,
    inspect: () => info,
    checkIn,
    reserve,
    settle,
    report: vi.fn<AgentsService['report']>(() => ({ delivery: 'dm', repeated: true })),
    ask: vi.fn<AgentsService['ask']>(() => ({ question_id: 'q_test', delivery: 'held', expires_at })),
    startFile: () => ({ token: 'test_upload', expires_at }),
    storeFile: vi.fn<AgentsService['storeFile']>(),
    leave: vi.fn<AgentsService['leave']>()
  } satisfies AgentsService
  const server = createAgentServer(runtime, login, service)
  expect(server.listening).toBe(false)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  servers.add(server)
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address')
  const url = new URL('http://127.0.0.1:' + address.port + '/mcp')
  function open(path: string, method: string, headers: Record<string, string>) {
    return request({ hostname: url.hostname, port: url.port, path, method, headers: { host, ...headers } })
  }
  async function send(path: string, method = 'GET', headers: Record<string, string> = {}, body = '') {
    const req = open(path, method, headers)
    const response = new Promise<Response>((resolve, reject) => {
      req.on('error', reject)
      req.on('response', (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (part: string) => {
          data += part
        })
        res.on('end', () =>
          resolve(
            new Response(data || null, {
              status: res.statusCode,
              headers: res.headers as Record<string, string>
            })
          )
        )
        res.on('error', reject)
      })
    })
    req.end(body)
    return response
  }
  async function connect(modern: boolean) {
    const client = new Client(
      { name: 'synthetic', version: '1' },
      modern ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}
    )
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        fetch: async (_, init) => {
          const headers = Object.fromEntries(new Headers(init?.headers).entries())
          const response = await send('/mcp', init?.method, { ...headers, ...auth }, String(init?.body ?? ''))
          expect(response.headers.has('mcp-session-id')).toBe(false)
          return response
        }
      })
    )
    return client
  }
  return { runtime, service, server, open, send, connect, login }
}

const servers = new Set<ReturnType<typeof createAgentServer>>()
afterEach(() => {
  for (const server of servers) {
    server.close()
    server.closeAllConnections()
  }
  servers.clear()
})

it.each([false, true])('lists and calls all five tools with modern mode %s', async (modern) => {
  const { connect, service } = await fixture()
  const client = await connect(modern)
  try {
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(['check_in', 'report', 'ask_user', 'get_messages', 'send_file'])
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ additionalProperties: false })
      expect(tool._meta?.['anthropic/alwaysLoad']).toBe(tool.name === 'send_file' ? undefined : true)
    }
    const check = await client.callTool({
      name: 'check_in',
      arguments: { client_session_id: '?', name: 'Test', project: 'Demo' },
      _meta: { 'ai.opencode/sessionID': 'hook-test' }
    })
    expect(service.checkIn).toHaveBeenCalledWith(actor, {
      clientSessionId: 'hook-test',
      name: 'Test',
      project: 'Demo',
      state: 'working'
    })
    expect(check.structuredContent).toEqual({
      ok: true,
      session: pair.session,
      max_wait: 50,
      status_only: false,
      messages: [note],
      result: { name: 'Test' }
    })
    expect(check.content).toEqual([{ type: 'text', text: JSON.stringify(check.structuredContent) }])
    expect(service.settle).toHaveBeenCalledWith(service.reserve.mock.calls[0]?.[1].call, true)
    const report = await client.callTool({
      name: 'report',
      arguments: { ...pair, outcome: 'finished', text: 'Test', operation_id: 'op_test' }
    })
    expect(report.structuredContent).toMatchObject({ messages: [], result: { delivery: 'dm' } })
    expect(service.reserve).toHaveBeenCalledTimes(1)
    const ask = await client.callTool({ name: 'ask_user', arguments: { ...pair, question: 'Test?' } })
    expect(ask.structuredContent).toMatchObject({
      messages: [note],
      result: { question_id: 'q_test', delivery: 'held', expires_at }
    })
    const file = await client.callTool({
      name: 'send_file',
      arguments: { ...pair, request_id: 'f_test', filename: 'test.txt', bytes: 5 }
    })
    expect(file.structuredContent).toMatchObject({
      result: {
        upload: { method: 'PUT', content_length: 5, expires_at, url: 'https://' + host + '/files/test_upload' }
      }
    })
    await client.callTool({ name: 'get_messages', arguments: { ...pair, wait_seconds: 110 } })
    expect(service.reserve.mock.lastCall?.[1]).toMatchObject({ seconds: 50, resend: false })
    const resend = await client.callTool({
      name: 'get_messages',
      arguments: { ...pair, resend: true, wait_seconds: 110 }
    })
    expect(resend.structuredContent).toMatchObject({ messages: [note] })
    expect(service.reserve.mock.lastCall?.[1]).toMatchObject({ seconds: 0, resend: true })
  } finally {
    await client.close()
  }
})

it('keeps validation and service failures inside safe envelopes', async () => {
  const { connect, service, runtime } = await fixture()
  const client = await connect(true)
  service.ask.mockImplementationOnce(() => {
    throw new AgentError('slow_down', 'secret-test', 9)
  })
  try {
    for (const [name, args, code] of [
      [
        'check_in',
        { client_session_id: pair.client_session_id, name: 'a'.repeat(41), project: 'Test' },
        'name_invalid'
      ],
      ['check_in', { client_session_id: pair.client_session_id, name: 'Test', project: '../test' }, 'name_invalid'],
      ['report', { ...pair, text: 'a'.repeat(1501), outcome: 'failed' }, 'text_too_long'],
      ['ask_user', { ...pair, question: 'Test?', extra: true }, 'unavailable'],
      ['ask_user', { ...pair, question: 'Test?' }, 'slow_down']
    ] as const) {
      const answer = await client.callTool({ name, arguments: args })
      expect(answer.isError).toBe(true)
      expect(answer.structuredContent).toMatchObject({
        ok: false,
        code,
        ...(code === 'slow_down' ? { retry_after: 9 } : {})
      })
      expect(answer.structuredContent).not.toHaveProperty('messages')
      expect(answer.content).toEqual([{ type: 'text', text: JSON.stringify(answer.structuredContent) }])
      expect(JSON.stringify(answer)).not.toContain('secret-test')
      expect(runtime.log).toHaveBeenLastCalledWith('agents.call', { tool: name, code, durationMs: expect.any(Number) })
    }
    expect(service.reserve).not.toHaveBeenCalled()
  } finally {
    await client.close()
  }
})

it('restricts the public surface before tool dispatch', async () => {
  const { server, send, login } = await fixture()
  expect(server).toMatchObject({ maxConnections: 200, headersTimeout: 10000, requestTimeout: 30000 })
  expect((await send('/healthz')).status).toBe(204)
  expect((await send('/healthz', 'GET', { host: host + ':443' })).status).toBe(403)
  expect((await send('/mcp', 'POST', { origin: 'https://other.invalid' })).status).toBe(403)
  expect((await send('/mcp', 'POST', { origin: 'https://' + host })).status).toBe(401)
  expect((await send('/mcp', 'DELETE')).status).toBe(405)
  expect((await send('/mcp')).status).toBe(405)
  expect((await send('/mcp', 'POST', auth, 'x'.repeat(65537))).status).toBe(413)
  await send('/oauth/authorize')
  expect(login.handle).toHaveBeenCalledTimes(1)
  for (const path of ['/files/../healthz', '/%2e%2e/mcp', '/owner-api/core/agents', '/v1/aira/agents/poll']) {
    const response = await send(path)
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('')
  }
})

it('holds 100 waits during a synthetic burst and preserves replacement slots', () => {
  const limits = new AgentLimits()
  const releases = Array.from({ length: 100 }, (_, i) => limits.wait('key' + Math.floor(i / 10), 'ses_' + i))
  const replacement = limits.wait('key0', 'ses_0')
  releases[0]?.()
  expect(() => limits.wait('new', 'ses_extra')).toThrow(AgentError)
  releases[99]?.()
  expect(() => limits.wait('key0', 'ses_extra')).toThrow(AgentError)
  replacement()
  limits.wait('key0', 'ses_extra')()
  for (let i = 0; i < 60; i++) expect(limits.retryAfter('key0', i)).toBe(0)
  expect(limits.retryAfter('key0', 999)).toBe(60)
  expect(limits.retryAfter('key1', 999)).toBe(0)
  expect(limits.retryAfter('key0', 60000)).toBe(0)
})

it('opens SSE immediately and releases an interrupted reservation without pickup', async () => {
  const { open, service } = await fixture()
  const pending = Promise.withResolvers<void>()
  service.reserve.mockImplementationOnce(async (_, __, signal) => {
    signal.addEventListener('abort', () => pending.resolve(), { once: true })
    await pending.promise
    return [note]
  })
  const req = open('/mcp', 'POST', {
    ...auth,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream'
  })
  req.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_messages', arguments: { ...pair, wait_seconds: 50 } }
    })
  )
  const response = await new Promise<IncomingMessage>((resolve, reject) =>
    req.once('response', resolve).once('error', reject)
  )
  expect(response.headers['content-type']).toContain('text/event-stream')
  await vi.waitFor(() => expect(service.reserve).toHaveBeenCalledOnce())
  req.destroy()
  await vi.waitFor(() => expect(service.settle.mock.calls).toEqual([[service.reserve.mock.calls[0]?.[1].call, false]]))
})

it('cancels legacy waits across POSTs, scoped to a connection and an exact request id', async () => {
  const { send, service } = await fixture()
  const release = Promise.withResolvers<void>()
  service.reserve.mockImplementation(async (_actor, _input, signal) => {
    await Promise.race([release.promise, once(signal, 'abort')])
    return []
  })
  const post = (body: unknown, token = 'test-key') =>
    send(
      '/mcp',
      'POST',
      {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      JSON.stringify(body)
    )
  const calls = [
    ['one', 0, 'test-key'],
    ['two', 0, 'test-key'],
    ['three', '0', 'test-key'],
    ['four', 0, 'other-key']
  ] as const
  const pending = calls.map(([session, id, token]) =>
    post(
      {
        jsonrpc: '2.0',
        method: 'tools/call',
        id,
        params: { name: 'get_messages', arguments: { ...pair, session, wait_seconds: 50 } }
      },
      token
    )
  )
  const cancelled = () =>
    service.reserve.mock.calls
      .filter(([, , signal]) => signal.aborted)
      .map(([, input]) => input.session)
      .sort()
  try {
    await vi.waitFor(() => expect(service.reserve).toHaveBeenCalledTimes(4), { timeout: 3000 })
    const cancel = await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0 } })
    expect(cancel.status).toBe(202)
    await vi.waitFor(() => expect(cancelled()).toEqual(['one', 'two']))
    expect(service.settle.mock.calls.map(([, written]) => written)).toEqual([false, false])
  } finally {
    release.resolve()
    await Promise.allSettled(pending)
  }
})

it('keeps the agent listener independent of owner and local tool servers', () => {
  for (const file of ['server', 'mcp', 'limits']) {
    const source = readFileSync(new URL('../../src/agents/' + file + '.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/\/api\/|tool-server/)
  }
})

it('claims each PUT once, including wrong lengths, bad signatures and interrupted streams', async () => {
  const { runtime, service, send, open } = await fixture(true)
  createSpool(runtime)
  const queue = vi.fn(() => 'delivery_test')
  const files = createFiles(runtime, { check: vi.fn() }, { queue })
  service.storeFile.mockImplementation(files.storeFile)
  runtime.storage.tx((db) =>
    db.exec(`
    INSERT INTO agent_person VALUES ('sub_test','allowed','chat_test','test','2029-01-01T00:00:00.000Z');
    INSERT INTO agent_client VALUES ('client_test','registered','codex','[]','2029-01-01T00:00:00.000Z','2029-01-01T00:00:00.000Z');
    INSERT INTO agent_connection VALUES ('con_test','sub_test','client_test','test','codex','https://synthetic.invalid/mcp',
      'active',NULL,'2029-01-01T00:00:00.000Z','2029-01-01T00:00:00.000Z',NULL);
    INSERT INTO agent_session VALUES ('ses_test','con_test','${createHash('sha256').update(pair.client_session_id).digest('hex')}','Test','Demo','working',0,
      '2029-01-01T00:00:00.000Z','2029-01-01T00:00:00.000Z','2029-01-01T00:00:00.000Z');
  `)
  )
  function grant(id: string) {
    runtime.storage.tx((db) => {
      db.prepare(
        `INSERT INTO agent_message(message_id,session_id,kind,state,sender_subject_id,created_at,expires_at,text_expires_at)
        VALUES (?, 'ses_test','instruction','picked_up','sub_test',?,?,?)`
      ).run('m_' + id, runtime.now().toISOString(), expires_at, expires_at)
      db.prepare(
        `INSERT INTO agent_file(file_id,message_id,connection_id,target_chat_id,state,expires_at)
        VALUES (?,?,'con_test','chat_test','requested',?)`
      ).run(id, 'm_' + id, expires_at)
    })
    return (
      '/files/' +
      files.startFile(actor, {
        session: pair.session,
        clientSessionId: pair.client_session_id,
        requestId: id,
        filename: 'test.pdf',
        bytes: 5
      }).token
    )
  }
  const put = (path: string, data = '%PDF-') => send(path, 'PUT', {}, data).then((res) => res.status)
  const valid = grant('f_valid')
  expect((await Promise.all([put(valid), put(valid)])).sort()).toEqual([204, 404])
  for (const data of ['bad', 'wrong', 'x'.repeat(129)]) {
    const path = grant('f_' + data.length)
    expect(await put(path, data)).toBe(data.length > 128 ? 413 : 400)
    expect(await put(path)).toBe(404)
  }
  const broken = grant('f_broken')
  const req = open(broken, 'PUT', { 'content-length': '5' })
  req.on('error', () => {})
  req.write('%P')
  const state = () =>
    runtime.storage.read((db) => db.prepare("SELECT state FROM agent_file WHERE file_id='f_broken'").pluck().get())
  await vi.waitFor(() => expect(state()).toBe('uploading'))
  req.destroy()
  await vi.waitFor(() => expect(state()).toBe('requested'))
  expect(await put(broken)).toBe(404)
  expect(queue).toHaveBeenCalledOnce()
})

it('refuses excess waits and calls while keeping the health check available', async () => {
  const { connect, service, send } = await fixture()
  const client = await connect(true)
  const release = Promise.withResolvers<void>()
  service.reserve.mockImplementation(async () => {
    await release.promise
    return []
  })
  const wait = (index: number) =>
    client.callTool({
      name: 'get_messages',
      arguments: { ...pair, session: 'ses_' + index, wait_seconds: 50 }
    })
  const busy = Array.from({ length: 10 }, (_, index) => wait(index))
  try {
    await vi.waitFor(() => expect(service.reserve).toHaveBeenCalledTimes(10))
    expect((await wait(11)).structuredContent).toMatchObject({ ok: false, code: 'slow_down', retry_after: 1 })
    const burst = await Promise.all(Array.from({ length: 60 }, () => send('/mcp', 'POST', auth, 'x'.repeat(65537))))
    expect(burst.filter((response) => response.status === 429).length).toBeGreaterThanOrEqual(11)
    expect(burst.find((response) => response.status === 429)?.headers.get('retry-after')).toBe('60')
    expect((await send('/healthz')).status).toBe(204)
  } finally {
    release.resolve()
    await Promise.all(busy)
    await client.close()
  }
})
