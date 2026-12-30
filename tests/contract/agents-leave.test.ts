import { once } from 'node:events'
import { type IncomingMessage, request, type Server } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { renderList } from '../../src/agents/render.js'
import { createAgents } from '../../src/agents/service.js'
import { AGENT_MOMENTS, type AgentMoment } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

const servers: { close: () => void; closeAllConnections: () => void }[] = []
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close()
    server.closeAllConnections()
  }
})

const minute = 60_000

async function start(clientIpHeader = 'x-test') {
  const f = agentFixture()
  f.runtime.config.clientIpHeader = clientIpHeader
  const lines = () => Object.fromEntries(AGENT_MOMENTS.map((m) => [m, [m]])) as Record<AgentMoment, string[]>
  const { service, listener } = createAgents(f.runtime, {
    selfIds: ['bot'],
    gatewayToken: 'fixture',
    settings: () => ({ muted: false }),
    lines,
    packId: () => 'example',
    outage: () => 'Later.',
    packsMissingLines: () => [],
    checkPack: () => {},
    spendAllows: () => true
  })
  const server = listener!
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  servers.push(server)
  const { port } = server.address() as AddressInfo

  function call(body: string, headers: Record<string, string> = {}, method = 'POST', path = '/sessions/leave') {
    return new Promise<{ status: number; body: string }>((done, fail) => {
      const req = request(
        { port, path, method, agent: false, headers: { host: 'fixture.invalid', ...headers } },
        (res) => {
          let data = ''
          res.on('data', (chunk) => {
            data += chunk
          })
          res.on('end', () => done({ status: res.statusCode!, body: data }))
        }
      )
      req.on('error', fail)
      req.end(body)
    })
  }
  const leave = (id: unknown, address = 'one') => call(JSON.stringify({ client_session_id: id }), { 'x-test': address })
  const empty = { status: 204, body: '' }
  const checkIn = (clientSessionId: string, name = 'second run') =>
    service.checkIn(f.actor, { clientSessionId, name, project: 'test', state: 'working' }).session
  const seen = (session = f.session) => f.value('SELECT last_seen_at FROM agent_session WHERE session_id=?', session)
  const ago = (minutes: number) => new Date(+f.runtime.now() - minutes * minute).toISOString()
  const list = () =>
    f.storage.read((db) => renderList({ sessions: f.store.sessions(db, { subjectId: 'owner' }), now: f.runtime.now() }))
  return { ...f, service, server: server as Server, port, call, leave, empty, checkIn, seen, ago, list }
}

it('moves only the named session to Not Active, until its next call', async () => {
  const f = await start()
  const other = f.checkIn('fixture-session-2')
  const before = f.seen(other)
  expect(await f.leave(f.caller.clientSessionId)).toEqual(f.empty)
  expect(f.seen()).toBe(f.ago(30))
  expect(f.seen(other)).toBe(before)
  expect(f.list()).toContain('*Not Active*\n\n`test-box` · Codex\n└ 2. *fixture run* · Seen 30m')
  expect(f.value('SELECT count(*) FROM agent_session')).toBe(2)
  f.advance(1000)
  f.service.inspect(f.actor, f.caller)
  expect(f.seen()).toBe(f.ago(0))
  expect(f.list()).not.toContain('Not Active')
  await f.leave(f.caller.clientSessionId)
  f.advance(1000)
  f.checkIn(f.caller.clientSessionId, 'fixture run')
  expect(f.seen()).toBe(f.ago(0))
})

it('never moves the time again or forward, however often it is called', async () => {
  const f = await start()
  await f.leave(f.caller.clientSessionId)
  const first = f.seen()
  f.advance(5 * minute)
  expect(await f.leave(f.caller.clientSessionId)).toEqual(f.empty)
  expect(f.seen()).toBe(first)
  f.advance(120 * minute)
  await f.leave(f.caller.clientSessionId)
  expect(f.seen()).toBe(first)
})

it('keeps an open question, its card, shares and waiting messages', async () => {
  const f = await start()
  f.service.ask(f.actor, { ...f.caller, question: 'Which map?' })
  const tables = () =>
    ['agent_message', 'agent_outbox', 'agent_share', 'agent_draft', 'agent_group_post'].map((table) =>
      f.storage.read((db) => db.prepare('SELECT * FROM ' + table).all())
    )
  const before = tables()
  const state = () => f.value('SELECT state FROM agent_session')
  expect(await f.leave(f.caller.clientSessionId)).toEqual(f.empty)
  expect(tables()).toEqual(before)
  expect(state()).toBe('needs_you')
  expect(f.list()).toContain('*Not Active*')
})

it('answers every body alike and changes nothing for the wrong ones', async () => {
  const f = await start()
  const before = f.seen()
  const id = f.caller.clientSessionId
  const bodies = [
    '',
    '{',
    'null',
    '[]',
    '"' + id + '"',
    '{}',
    JSON.stringify({ client_session_id: 7 }),
    JSON.stringify({ client_session_id: [id] }),
    JSON.stringify({ client_session_id: '' }),
    JSON.stringify({ client_session_id: id.toUpperCase() }),
    JSON.stringify({ client_session_id: ' ' + id }),
    JSON.stringify({ client_session_id: id + '\n' }),
    JSON.stringify({ client_session_id: 'never-seen-0001' }),
    JSON.stringify({ session: f.session }),
    JSON.stringify({ client_session_id: f.session }),
    JSON.stringify({ client_session_id: id, more: 'x'.repeat(1024) })
  ]
  for (const [i, body] of bodies.entries()) expect(await f.call(body, { 'x-test': 'a' + i })).toEqual(f.empty)
  expect(f.seen()).toBe(before)
  expect(JSON.stringify(vi.mocked(f.runtime.log).mock.calls)).not.toContain(id)
  // Extra fields within the size limit are ignored.
  expect(await f.call(JSON.stringify({ client_session_id: id, reason: 'exit' }))).toEqual(f.empty)
  expect(f.seen()).toBe(f.ago(30))
})

it('answers an unfinished oversized body without reading the rest', async () => {
  const f = await start()
  const socket = connect(f.port, '127.0.0.1')
  await once(socket, 'connect')
  socket.write('POST /sessions/leave HTTP/1.1\r\nHost: fixture.invalid\r\nContent-Length: 10000000\r\n\r\n')
  socket.write('x'.repeat(2048))
  let answer = ''
  for await (const chunk of socket) answer += chunk
  expect(answer).toMatch(/^HTTP\/1\.1 204 [\s\S]*Connection: close/)
})

it('admits 10 a minute for each client address and 60 in total', async () => {
  const f = await start()
  const before = f.seen()
  for (let i = 0; i < 10; i++) await f.leave('unknown-id-' + i)
  expect(await f.leave(f.caller.clientSessionId)).toEqual(f.empty)
  expect(f.seen()).toBe(before)
  await f.leave(f.caller.clientSessionId, 'two')
  expect(f.seen()).toBe(f.ago(30))

  f.advance(minute)
  f.service.inspect(f.actor, f.caller)
  const fresh = f.seen()
  // Refused calls do not count toward the total.
  for (let i = 0; i < 100; i++) await f.leave('unknown-id', 'loud')
  for (let i = 0; i < 49; i++) await f.leave('unknown-id', 'client-' + i)
  await f.leave('unknown-id', 'client-last')
  expect(await f.leave(f.caller.clientSessionId, 'late')).toEqual(f.empty)
  expect(f.seen()).toBe(fresh)
  f.advance(minute)
  await f.leave(f.caller.clientSessionId, 'late')
  expect(f.seen()).toBe(f.ago(30))
})

it('shares one bucket when no client address header is set', async () => {
  const f = await start('')
  const before = f.seen()
  for (let i = 0; i < 10; i++) await f.leave('unknown-id', 'client-' + i)
  await f.leave(f.caller.clientSessionId, 'another')
  expect(f.seen()).toBe(before)
})

it('keeps the listener checks and every other method and path closed', async () => {
  const f = await start()
  const before = f.seen()
  const body = JSON.stringify({ client_session_id: f.caller.clientSessionId })
  expect((await f.call(body, { host: 'other.invalid' })).status).toBe(403)
  expect((await f.call(body, { origin: 'https://other.invalid' })).status).toBe(403)
  for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) expect((await f.call('', {}, method)).status).toBe(404)
  expect((await f.call(body, {}, 'POST', '/sessions/leave?x=1')).status).toBe(404)
  expect((await f.call(body, {}, 'POST', '/sessions/leave/')).status).toBe(404)
  f.runtime.held = () => false
  expect((await f.call(body)).status).toBe(503)
  expect(f.seen()).toBe(before)
})

it('refuses a call whose route changed while its body arrived', async () => {
  const f = await start()
  const before = f.seen()
  let route = 'first'
  f.runtime.route = () => route
  const body = JSON.stringify({ client_session_id: f.caller.clientSessionId })
  const req = request({
    port: f.port,
    path: '/sessions/leave',
    method: 'POST',
    agent: false,
    headers: { host: 'fixture.invalid', 'content-length': String(body.length) }
  })
  const answered = once(req, 'response')
  req.write(body.slice(0, 1))
  await new Promise((done) => setTimeout(done, 200))
  route = 'second'
  req.end(body.slice(1))
  const [res] = await answered
  res.resume()
  expect(res.statusCode).toBe(503)
  expect(f.seen()).toBe(before)
})

it('survives chunked, aborted and pipelined bodies and keeps answering', async () => {
  const f = await start('')
  const before = f.seen()
  const head = 'POST /sessions/leave HTTP/1.1\r\nHost: fixture.invalid\r\n'
  async function raw(...parts: string[]) {
    const socket = connect(f.port, '127.0.0.1')
    await once(socket, 'connect')
    for (const part of parts) socket.write(part)
    return socket
  }
  const chunked = await raw(head + 'Transfer-Encoding: chunked\r\n\r\n', '1000\r\n' + 'x'.repeat(4096) + '\r\n')
  let answer = ''
  for await (const chunk of chunked) answer += chunk
  expect(answer).toMatch(/^HTTP\/1\.1 204/)
  const aborted = await raw(head + 'Content-Length: 100\r\n\r\n{')
  aborted.destroy()
  const body = JSON.stringify({ client_session_id: f.caller.clientSessionId })
  const one = head + 'Content-Length: ' + body.length + '\r\n\r\n' + body
  const last = one.replace('\r\n', '\r\nConnection: close\r\n')
  const piped = await raw(one.repeat(20) + last)
  let replies = ''
  for await (const chunk of piped) replies += chunk
  expect(replies.match(/HTTP\/1\.1 \d+/g)).toEqual(expect.arrayContaining(['HTTP/1.1 204']))
  expect(replies).not.toMatch(/HTTP\/1\.1 (?!204)/)
  expect(f.seen()).not.toBe(before)
  expect(f.runtime.log).not.toHaveBeenCalledWith('agents.leave_failed', {})
})

it('moves every session that checked in with the same id, such as after a new sign-in', async () => {
  const f = await start()
  f.storage.tx((db) => {
    db.prepare(
      "INSERT INTO agent_connection SELECT 'again',subject_id,client_id,'other-box',app,resource,state,end_reason,created_at,last_used_at,ended_at FROM agent_connection"
    ).run()
    f.store.checkIn(db, 'again', { clientSessionId: f.caller.clientSessionId, name: 'again', project: 'test' })
  })
  await f.leave(f.caller.clientSessionId)
  expect(f.value('SELECT count(*) FROM agent_session WHERE last_seen_at=?', f.ago(30))).toBe(2)
})

/** Sends the parts and never ends the body. Resolves once the server has answered and closed. */
async function unfinished(port: number, headers: string, ...parts: string[]) {
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true })
  await once(socket, 'connect')
  const started = performance.now()
  socket.write('POST /sessions/leave HTTP/1.1\r\nHost: fixture.invalid\r\n' + headers + '\r\n\r\n')
  for (const part of parts) socket.write(part)
  let answer = ''
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) answer += chunk
  const took = performance.now() - started
  socket.destroy()
  return { answer, took }
}
const closed = /^HTTP\/1\.1 204 [\s\S]*Connection: close/

/** What the server still holds for each request it received. */
function watch(server: Server) {
  const requests: IncomingMessage[] = []
  server.on('request', (req) => requests.push(req))
  const connections = () => new Promise<number>((done) => server.getConnections((_, count) => done(count)))
  return { requests, connections }
}

it('answers a declared oversized body at once and reads none of it', async () => {
  const f = await start('')
  const { requests, connections } = watch(f.server)
  const before = f.seen()
  for (let i = 0; i < 10; i++) {
    const { answer, took } = await unfinished(f.port, 'Content-Length: 1025', '{')
    expect(answer).toMatch(closed)
    expect(took).toBeLessThan(1000)
  }
  expect(requests.map((req) => req.listenerCount('data'))).toEqual(Array(10).fill(0))
  await vi.waitFor(async () => expect(await connections()).toBe(0))
  // They counted against the limit.
  await f.call(JSON.stringify({ client_session_id: f.caller.clientSessionId }))
  expect(f.seen()).toBe(before)
})

it('stops a chunked body at the first byte over the limit', async () => {
  const f = await start()
  const { connections } = watch(f.server)
  const { answer, took } = await unfinished(
    f.port,
    'Transfer-Encoding: chunked',
    '400\r\n' + 'x'.repeat(1024) + '\r\n',
    '1\r\nx\r\n'
  )
  expect(answer).toMatch(closed)
  expect(took).toBeLessThan(1000)
  await vi.waitFor(async () => expect(await connections()).toBe(0))
})

it('gives a body 2 seconds, and leaves no timer or listener behind', async () => {
  const f = await start()
  const { requests, connections } = watch(f.server)
  const set = vi.spyOn(globalThis, 'setTimeout')
  const cleared = vi.spyOn(globalThis, 'clearTimeout')
  const before = f.seen()
  const body = JSON.stringify({ client_session_id: f.caller.clientSessionId })
  // A call that is never read shows what Node itself attaches.
  await unfinished(f.port, 'Content-Length: 1025', '{')
  const slow = await unfinished(f.port, 'Content-Length: ' + body.length, body.slice(0, -1))
  expect(slow.answer).toMatch(closed)
  expect(slow.took).toBeGreaterThan(1900)
  expect(slow.took).toBeLessThan(4000)
  expect(f.seen()).toBe(before)
  await f.leave(f.caller.clientSessionId)
  const timers = set.mock.calls.flatMap((call, i) => (call[1] === 2000 ? [set.mock.results[i]!.value] : []))
  expect(timers).toHaveLength(2)
  for (const timer of timers) expect(cleared).toHaveBeenCalledWith(timer)
  const attached = requests.map((req) => ['data', 'end', 'error', 'close'].map((event) => req.listenerCount(event)))
  expect(attached).toHaveLength(3)
  for (const counts of attached)
    for (const [i, count] of counts.entries()) expect(count).toBeLessThanOrEqual(attached[0]![i]!)
  await vi.waitFor(async () => expect(await connections()).toBe(0))
  vi.restoreAllMocks()
})

it.each([10, 120])('moves a time back at most 30 minutes with the clock %i minutes behind', async (behind) => {
  const f = await start()
  f.advance(60 * minute)
  f.service.inspect(f.actor, f.caller)
  const stored = Date.parse(f.seen() as string)
  f.advance(-behind * minute)
  for (let i = 0; i < 3; i++) await f.leave(f.caller.clientSessionId)
  const moved = stored - Date.parse(f.seen() as string)
  expect(moved).toBeGreaterThanOrEqual(0)
  expect(moved).toBeLessThanOrEqual(30 * minute)
})
