import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { AgentsService, Delivery } from '../../src/agents/types.js'
import { gatewayToken } from '../../src/gateway/token.js'
import { ensureChat, ensureSubject, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { writeParquet } from '../../src/storage/archive.js'
import { FakeGateway } from '../harness/gateway.js'
import { lastTurn, queueModel, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'

const owner = 'fixture@lid'
const chat = { waId: owner, kind: 'dm' as const }
const resource = 'https://lab.invalid'
const capabilities = { send: true, mentions: false, groups: false, resolveLid: false }
async function setup(model: ReturnType<typeof queueModel>) {
  const dataDir = tmpDir('agents-private-')
  const token = gatewayToken(dataDir, 'warn')!
  const f = await startApp(model, {
    dataDir,
    config(c) {
      c.gateway.requireToken = 'on'
      Object.assign(c.agents, { enabled: 'on', port: 0, publicUrl: resource })
    }
  })
  const gateway = new FakeGateway({ baseUrl: f.baseUrl, token, attempts: 1 })
  const { storage } = f.app
  const { chatId } = ensureChat(storage, { waId: owner, type: 'dm' })
  setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' })
  const subject = ensureSubject(storage, owner)
  setSetting(storage, { level: 'chat', scope: chatId, key: 'features.agents', value: true, actor: 'fixture' })
  const at = new Date().toISOString()
  storage.tx((db) => {
    db.prepare("INSERT INTO agent_person VALUES (?,'allowed',?,'fixture',?)").run(subject, chatId, at)
    db.prepare("INSERT INTO agent_client VALUES ('client','registered','codex','[]',?,?)").run(at, at)
    db.prepare("INSERT INTO agent_connection VALUES ('box',?,'client','machine','codex',?,'active',NULL,?,?,NULL)").run(
      subject,
      resource + '/mcp',
      at,
      at
    )
    db.prepare("INSERT INTO agent_session VALUES ('session','box',?,'payroll fix','fixture','working',0,?,?,?)").run(
      'a'.repeat(64),
      at,
      at,
      at
    )
  })
  async function post<T>(action: string, body: unknown) {
    const res = await fetch(f.baseUrl + '/v1/aira/agents/' + action, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
    expect(res.status).toBe(200)
    return (await res.json()) as T
  }
  async function claim(mid: string) {
    const { deliveries } = await post<ReturnType<AgentsService['poll']>>('poll', { capabilities })
    expect(deliveries).toHaveLength(1)
    const delivery = await post<Delivery>('claim', { id: deliveries[0]!.id })
    expect(delivery?.chat).toBe(owner)
    expect(await post('ack', { chat: owner, id: delivery.id, outcome: 'confirmed', nativeIds: [mid] })).toEqual({
      accepted: true
    })
    return delivery.text
  }
  function ingress(mid: string, text: string, quotedMid?: string) {
    return post('ingress', {
      kind: 'dm',
      chat: owner,
      sender: owner,
      mid,
      text,
      quotedMid,
      provenance: 'authored',
      mentionsBot: false
    })
  }
  function value(sql: string) {
    return storage.read((db) => db.prepare(sql).pluck().get())
  }
  return { ...f, token, gateway, storage, post, claim, value, ingress }
}

describe('the authenticated app, gateway and private store', () => {
  it('hands off to one confirmation, suppresses the second completion and stores only ids', async () => {
    const instruction = 'canary-' + randomUUID()
    const model = queueModel([
      {
        toolCalls: [
          { name: 'agents_prepare', id: 'prepare', args: { session: 'payroll', want: 'message', instruction } },
          {
            name: 'agents_prepare',
            id: 'again',
            args: { session: 'payroll', want: 'message', instruction: 'second action' }
          }
        ]
      },
      { text: 'must not be sent' }
    ])
    const f = await setup(model)
    const sent = await f.gateway.send({
      chat,
      sender: owner,
      mid: 'ordinary',
      text: 'Tell payroll to skip the long test.'
    })
    expect(sent.content).toBe('NO_REPLY')
    expect(model.requests).toHaveLength(1)
    expect(lastTurn(f.app)).toMatchObject({ state: 'declined', source: 'agents' })
    expect(f.value("SELECT count(*) FROM session_message WHERE role='assistant'")).toBe(0)
    expect(f.value("SELECT memory_skip FROM session_message WHERE role='user'")).toBe(1)
    expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
    expect(f.value("SELECT count(*) FROM tool_call WHERE tool='agents_prepare'")).toBe(1)
    expect(f.value("SELECT kind FROM receipt WHERE tool='agents_prepare'")).toBe('agents.prepared')
    const body = await f.claim('confirm')
    expect(body).toContain(instruction)
    expect(body).toContain('1. Yes, send it')
    expect(body).not.toMatch(/send [A-Z]\d/)
    const snapshot = await f.app.snapshot('manual')
    expect(snapshot.state).toBe('verified')
    for (const file of [
      join(f.dataDir, 'aira.db'),
      join(f.dataDir, 'aira.db-wal'),
      join(f.app.paths.snapshots, snapshot.file)
    ]) {
      expect(existsSync(file)).toBe(true)
      expect(readFileSync(file).includes(instruction)).toBe(false)
    }
    expect(JSON.stringify(f.logs)).not.toContain(instruction)
    expect(readdirSync(join(f.dataDir, 'agents', 'text')).length).toBeGreaterThan(0)
  })
  it.each(['quoted', 'unquoted'])(
    'passes a %s casual DM decision through the Python adapter once',
    async (mode) => {
      const instruction = 'adapter-' + randomUUID()
      const model = queueModel([
        {
          toolCalls: [
            { name: 'agents_prepare', id: 'prepare', args: { session: 'payroll', want: 'message', instruction } }
          ]
        }
      ])
      const f = await setup(model)
      const event = await f.gateway.send({ chat, sender: owner, mid: 'from-model', text: 'Send to payroll.' })
      expect(event.content).toBe('NO_REPLY')
      const home = tmpDir('adapter-home-')
      await promisify(execFile)('python3', ['-B', '-m', 'tests.install.agents_loopback'], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          REPLY_MODE: mode,
          HERMES_HOME: home,
          AIRA_CORE_URL: f.baseUrl,
          AIRA_HOST_DATA_DIR: f.dataDir
        },
        timeout: 12000
      })
      expect(f.value("SELECT count(*) FROM agent_message WHERE state='waiting'")).toBe(1)
      expect(f.value("SELECT count(*) FROM agent_native WHERE native_mid IN ('native-1','native-2')")).toBe(2)
      expect(f.value("SELECT count(*) FROM agent_outbox WHERE state='confirmed'")).toBe(2)
      expect(f.value('SELECT count(*) FROM agent_inbound')).toBe(1)
      expect(model.requests).toHaveLength(1)
      for (const file of readdirSync(home, { recursive: true, withFileTypes: true })) {
        if (file.isFile()) expect(readFileSync(join(file.parentPath, file.name)).includes(instruction)).toBe(false)
      }
      expect(JSON.stringify(f.logs)).not.toContain(instruction)
    },
    20000
  )

  it('can explain a /dev example in chat without sending private data or making a draft', async () => {
    const model = queueModel([
      { toolCalls: [{ name: 'agents_lookup', id: 'guide', args: { topic: 'help' } }] },
      { text: 'You still see the status. New reports and questions stay on your machine.' }
    ])
    const f = await setup(model)
    const text = 'hi what does /dev status-only mean'
    await f.gateway.send({ chat, mid: 'explain', sender: owner, text })
    expect(model.requests[0]!.tools.map((tool) => tool.name)).not.toContain('agents_prepare')
    const turn = JSON.stringify(model.requests[1]?.messages)
    expect(turn).toContain('/dev status-only* `session-number` *off*')
    expect(turn).toContain('new reports and questions')
    expect(turn).not.toContain('payroll fix')
    expect(f.value('SELECT count(*) FROM agent_outbox')).toBe(0)
    expect(f.value('SELECT status_only FROM agent_session')).toBe(0)
    expect(f.value('SELECT count(*) FROM receipt')).toBe(0)
    expect(lastTurn(f.app)).toMatchObject({ source: 'chat', state: 'delivered' })
  })

  it('can explain sharing to a group without revealing DM sessions or the names of other groups', async () => {
    const model = queueModel([
      { toolCalls: [{ name: 'agents_lookup', id: 'guide', args: { topic: 'help' } }] },
      { text: 'DM me /dev, then use the number and letter from your list.' }
    ])
    const f = await setup(model)
    const group = { waId: 'room@g.us', kind: 'group' as const }
    const { chatId } = ensureChat(f.storage, { waId: group.waId, type: 'group' })
    setChatStatus(f.storage, { chatId, status: 'active', actor: 'fixture' })
    setSetting(f.storage, { level: 'chat', scope: chatId, key: 'features.agents', value: true, actor: 'fixture' })
    const text = 'How do I share my agent session to my other group chat?'
    await f.gateway.send({ chat: group, sender: owner, mid: 'sharing', text })
    const turn = JSON.stringify(model.requests[1]?.messages)
    expect(turn).toContain('/dev share* `session-number` to `group-letter`')
    expect(turn).toContain('name and status')
    expect(turn).not.toContain('payroll fix')
    expect(f.value('SELECT count(*) FROM agent_share')).toBe(0)
    expect(f.value('SELECT count(*) FROM agent_outbox')).toBe(0)
  })

  it('skips memory on a scoped lookup, protects session spelling and keeps plain chat separate', async () => {
    const model = queueModel([
      { toolCalls: [{ name: 'agents_lookup', id: 'look', args: { topic: 'sessions' } }] },
      { text: 'payroll fix is running.' }
    ])
    const f = await setup(model)
    const result = await f.gateway.send({ chat, mid: 'check', sender: owner, text: 'Which session is working?' })
    expect(result.content).toContain('payroll fix')
    expect(model.requests).toHaveLength(2)
    expect(f.value('SELECT count(*) FROM session_message WHERE memory_skip=0')).toBe(0)
    expect(f.value('SELECT count(*) FROM tool_result')).toBe(0)
    expect(lastTurn(f.app)).toMatchObject({ source: 'chat', state: 'delivered' })
  })
  it('deduplicates slash commands before intake, without a window, a model call or a canary in the WAL', async () => {
    const f = await setup(queueModel([]))
    const nonce = 'private-' + randomUUID()
    const message = '/dev disconnect ' + nonce
    expect(await f.ingress('once', message)).toEqual({ accepted: true })
    expect(await f.ingress('once', message)).toEqual({ accepted: true })
    expect(await f.claim('result')).toBeTruthy()
    for (const table of ['session_message', 'inbound_message', 'model_call'])
      expect(f.value('SELECT count(*) FROM ' + table)).toBe(0)
    expect(f.value('SELECT count(*) FROM turn')).toBe(1)
    expect(lastTurn(f.app)).toMatchObject({ kind: 'command', source: 'agents', request_chars: message.length })
    for (const file of ['aira.db', 'aira.db-wal'])
      expect(readFileSync(join(f.dataDir, file)).includes(nonce)).toBe(false)
    expect(JSON.stringify(f.logs)).not.toContain(nonce)
    for (const table of ['agent_message', 'agent_outbox', 'agent_token', 'agent_future'])
      await expect(writeParquet(f.dataDir, table, '2031-01', [], 'stamp')).rejects.toThrow(/refusing/)
  })
})
