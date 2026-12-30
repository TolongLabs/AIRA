import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ensureChat, ensureSubject, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { queueModel, startApp } from '../support/app.js'
import { addPack } from '../support/core.js'

const hosts: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await new Promise((resolve) => host.close(resolve))
})
const owner = 'fixture-key'
async function dashboard() {
  const host = createServer((req, res) => {
    const signed = req.url === '/api/settings' && req.headers['x-tolongai-token'] === owner
    res
      .writeHead(signed ? 200 : 401, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(signed ? { markets: {} } : {}))
  })
  hosts.push(host)
  await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve))
  const a = host.address()
  if (!a || typeof a === 'string') throw new Error('No test port')
  const f = await startApp(queueModel([]), { env: { AIRA_OWNER_API_ORIGIN: 'http://127.0.0.1:' + a.port } })
  const address = await f.app.listenSite(0, '127.0.0.1')
  const base = 'http://127.0.0.1:' + address.port
  function call(path: string, body?: unknown, token = owner) {
    return fetch(base + path, {
      method: body === undefined ? 'GET' : 'PUT',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'x-tolongai-token': token } : {}) },
      body: JSON.stringify(body)
    })
  }
  const { storage } = f.app
  const chat = ensureChat(storage, { waId: 'fixture@lid', type: 'dm' })
  setChatStatus(storage, { chatId: chat.chatId, status: 'active', actor: 'fixture' })
  const id = ensureSubject(storage, chat.waId)
  const route = '/owner-api/core/agents'
  /** A waiting request, as the dashboard sees it. */
  const ask = () => {
    const requestedAt = new Date().toISOString()
    storage.tx((db) =>
      db.prepare("INSERT INTO agent_request VALUES (?,?,'pending',?,NULL)").run(id, chat.chatId, requestedAt)
    )
    return { change: 'allow', requestedAt }
  }
  return { ...f, base, storage, call, route, ask, person: route + '/people/' + id, id, dm: chat.chatId }
}

it('reserves agent reads and writes for the owner prefix and records only each requested change', async () => {
  const { call, route, person, id, storage, logs, ask } = await dashboard()
  for (const token of ['', 'wrong']) {
    expect((await call(route, undefined, token)).status).toBe(401)
    expect((await call(person, { change: 'allow' }, token)).status).toBe(401)
  }
  expect((await call('/api/agents')).status).toBe(404)
  expect((await call('/api/agents/people/' + id, { change: 'allow' })).status).toBe(404)
  expect((await call(person, { change: 'allow', actor: 'fiction' })).status).toBe(400)
  expect((await call(route + '/people/s_missing', { change: 'allow' })).status).toBe(404)
  const at = new Date().toISOString()
  storage.tx((db) => {
    db.prepare("INSERT INTO agent_client VALUES ('app','registered','codex','[]',?,?)").run(at, at)
  })
  expect((await call(route)).status).toBe(200)
  // Nobody gets access without asking first.
  expect((await call(person, { change: 'allow' })).status).toBe(409)
  for (const change of ['allow', 'clear_conflict', 'disconnect', 'remove']) {
    const result = await call(person, change === 'allow' ? ask() : { change })
    expect(result.status).toBe(200)
    const body = await result.json()
    expect(body).toMatchObject({
      status: { listener: false },
      people: [{ subjectId: id, allowed: change !== 'remove' }]
    })
    expect(JSON.stringify(body)).not.toMatch(/fixture@lid|session|project|machineName|hidden-/i)
    if (change === 'allow') {
      storage.tx((db) => {
        db.prepare(
          "INSERT INTO agent_connection VALUES ('machine',?,'app','hidden-machine','codex','https://test.invalid/mcp','active',NULL,?,?,NULL)"
        ).run(id, at, at)
        db.prepare(
          `INSERT INTO agent_session
          (session_id,connection_id,client_key,name,project,state,state_at,created_at,last_seen_at)
          VALUES ('one','machine',?,'hidden-name','hidden-project','working',?,?,?)`
        ).run('a'.repeat(64), at, at, at)
        db.prepare("INSERT INTO agent_alias VALUES ('hidden-alias',?,1,?)").run(id, at)
      })
      const signed = await (await call(route)).json()
      expect(signed).toMatchObject({ people: [{ machines: 1, apps: 1, connections: 1, conflicted: true }] })
      expect(JSON.stringify(signed)).not.toMatch(/fixture@lid|session|project|machineName|hidden-/i)
    } else {
      expect(body).toMatchObject({ people: [{ machines: change === 'clear_conflict' ? 1 : 0, conflicted: false }] })
    }
  }
  expect(
    storage.read((db) => db.prepare("SELECT count(*) FROM setting_change WHERE key LIKE 'agents.%'").pluck().get())
  ).toBe(4)
  expect(JSON.stringify(logs)).not.toContain(person)
})
it('checks default, override, activation and person pack lines transactionally', async () => {
  const { call, person, storage, dm, dataDir, chatId, ask } = await dashboard()
  addPack(dataDir, 'old')
  const path = join(dataDir, 'characters', 'old', 'lines.yml')
  writeFileSync(path, readFileSync(path, 'utf8').split('\nagents:')[0] + '\n')
  const change = (level: string, scope: string, key: string, value: unknown) =>
    call('/api/settings', { level, scope, key, value })
  const missing = async (p: Promise<Response>) => {
    const response = await p
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'pack_lines_missing' })
  }
  expect((await change('chat', dm, 'character', 'old')).status).toBe(200)
  await missing(call(person, ask()))
  await missing(change('chat', dm, 'features.agents', true))
  await missing(change('global', '', 'features.agents', true))
  expect(
    storage.read((db) => db.prepare("SELECT count(*) FROM setting WHERE key='features.agents'").pluck().get())
  ).toBe(0)
  expect((await change('chat', chatId, 'features.agents', true)).status).toBe(200)
  await missing(change('type', 'group', 'character', 'old'))
  await missing(change('chat', chatId, 'character', 'old'))
  expect((await change('chat', chatId, 'character', 'example')).status).toBe(200)
  expect((await change('type', 'group', 'character', 'old')).status).toBe(200)
  await missing(change('chat', chatId, 'character', null))
  expect(storage.read((db) => db.prepare('SELECT count(*) FROM agent_person').pluck().get())).toBe(0)
  // A pack may have lost its lines on disk since the last successful write.
  setChatStatus(storage, { chatId: dm, status: 'pending', actor: 'fixture' })
  setSetting(storage, { level: 'chat', scope: dm, key: 'features.agents', value: true, actor: 'fixture' })
  const status = '/api/chats/' + encodeURIComponent(dm) + '/status'
  await missing(call(status, { status: 'active' }))
  expect(storage.read((db) => db.prepare('SELECT status FROM chat WHERE chat_id=?').pluck().get(dm))).toBe('pending')
  expect((await change('chat', dm, 'character', 'example')).status).toBe(200)
  expect((await call(status, { status: 'active' })).status).toBe(200)
})

it('uses only the agent admin type contract from the owner API', () => {
  const dir = new URL('../../src/api/', import.meta.url)
  for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))) {
    const source = readFileSync(new URL(file, dir), 'utf8')
    for (const statement of source.matchAll(/^import\s+([^'"]+)\s+from\s+['"]((?:\.\.\/)+agents\/[^'"]+)['"]/gm)) {
      expect(statement[1], file).toMatch(/^type /)
      expect(statement[2], file).toBe('../agents/types.js')
    }
  }
})

it('checks owner path and method before reading request bodies', async () => {
  const { base, route, person } = await dashboard()
  const put = (path: string) =>
    fetch(base + path, { method: 'PUT', headers: { 'x-tolongai-token': owner }, body: 'bad' })
  expect((await put(route)).status).toBe(405)
  expect((await put(route + '/bad')).status).toBe(404)
  expect((await put(route + '/people/invalid')).status).toBe(404)
  expect((await put(person)).status).toBe(415)
  expect((await put('/api/agents')).status).toBe(404)
  expect((await put('/api/agents/people/s_fixture')).status).toBe(404)
})
