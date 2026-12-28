import { once } from 'node:events'
import { request } from 'node:http'
import { expect, it } from 'vitest'
import type { AgentsService } from '../../src/agents/types.js'
import { gatewayToken } from '../../src/gateway/token.js'
import { ensureChat, ensureSubject, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { openReader } from '../../src/storage/database.js'
import { queueModel, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'

const chat = 'drain-fixture@lid'

async function heldClaim(graceMs: number) {
  const dataDir = tmpDir('agents-drain-')
  const token = gatewayToken(dataDir, 'warn')!
  const { app, baseUrl, logs } = await startApp(queueModel([]), {
    dataDir,
    config(c) {
      c.shutdown.graceMs = graceMs
      c.gateway.requireToken = 'on'
      Object.assign(c.agents, { enabled: 'on', port: 0, publicUrl: 'https://fixture.invalid' })
    }
  })
  const { storage } = app
  const { chatId } = ensureChat(storage, { waId: chat, type: 'dm' })
  setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' })
  setSetting(storage, { level: 'chat', scope: chatId, key: 'features.agents', value: true, actor: 'fixture' })
  const subject = ensureSubject(storage, chat)
  const at = new Date().toISOString()
  storage.tx((db) => {
    db.prepare("INSERT INTO agent_person VALUES (?,'allowed',?,'fixture',?)").run(subject, chatId, at)
  })

  const url = baseUrl + '/v1/aira/agents/'
  const authorization = 'Bearer ' + token
  function post(action: string, body: unknown, credential = authorization) {
    return fetch(url + action, {
      method: 'POST',
      headers: { authorization: credential, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  }
  for (const mid of ['first', 'second']) {
    const ingress = await post('ingress', {
      kind: 'dm',
      chat,
      sender: chat,
      mid,
      text: '/dev help',
      provenance: 'authored',
      mentionsBot: false
    })
    expect(await ingress.json()).toEqual({ accepted: true })
  }
  const poll = await post('poll', { capabilities: { send: true, mentions: false, groups: false, resolveLid: false } })
  const { deliveries } = (await poll.json()) as ReturnType<AgentsService['poll']>
  expect(deliveries).toHaveLength(2)
  const id = deliveries[0]!.id
  expect(await (await post('claim', { id })).json()).toMatchObject({ id, chat })
  return { app, post, url, authorization, logs, id, pending: { id: deliveries[1]!.id } }
}

it('refuses new and partial claims but persists the last authenticated ack before closing', async () => {
  const { app, post, url, authorization, logs, id, pending } = await heldClaim(5000)
  const received = once(app.server, 'request')
  const partial = request(url + 'claim', { method: 'POST', headers: { authorization } })
  const response = once(partial, 'response')
  partial.write('{')
  await received

  const start = performance.now()
  const closing = app.close()
  expect(app.close()).toBe(closing)
  partial.end(JSON.stringify(pending).slice(1))
  const [res] = await response
  res.resume()
  expect(res.statusCode).toBe(503)
  expect((await post('claim', pending)).status).toBe(503)
  const ack = { id, chat, outcome: 'confirmed', nativeIds: ['fixture-native'] }
  expect((await post('ack', ack, 'Bearer invalid')).status).toBe(401)
  expect(logs).toContainEqual(expect.objectContaining({ event: 'gateway.token_missing', route: '/v1/aira/agents/ack' }))
  expect((await post('ack', { ...ack, ...pending })).status).toBe(503)
  const accepted = await post('ack', ack)
  expect(await accepted.json()).toEqual({ accepted: true })
  expect(accepted.headers.get('connection')).toBe('close')
  await closing
  expect(performance.now() - start).toBeLessThan(4000)

  const db = openReader(app.storage.file)
  try {
    expect(db.prepare('SELECT native_mid FROM agent_native').pluck().all()).toEqual(ack.nativeIds)
    expect(db.prepare('SELECT state FROM agent_outbox WHERE delivery_id=?').pluck().get(pending.id)).toBe('pending')
  } finally {
    db.close()
  }
})

it('waits only through the shutdown grace period for a lost claim', async () => {
  const { app } = await heldClaim(300)
  const start = performance.now()
  await app.close()
  const elapsed = performance.now() - start
  expect(elapsed).toBeGreaterThanOrEqual(280)
  expect(elapsed).toBeLessThan(1000)
  expect(app.server.listening).toBe(false)
})

it('flushes a committed acknowledgement even if shutdown starts just before the write', async () => {
  const { app, post, id } = await heldClaim(4000)
  const pending = Promise.withResolvers<() => void>()
  app.server.once('request', (_, res) => {
    const end = res.end.bind(res)
    res.end = ((body: string) => {
      pending.resolve(() => end(body))
      return res
    }) as typeof res.end
  })
  const result = post('ack', { id, chat, outcome: 'failed', nativeIds: [] })
    .then((res) => res.json())
    .catch(() => null)
  const flush = await pending.promise
  const closing = app.close()
  await new Promise<void>((resolve) => setImmediate(resolve))
  flush()
  expect(await result).toEqual({ accepted: true })
  await closing
})

it('drains even when the sender disconnects before the acknowledgement writes', async () => {
  const { app, post, id } = await heldClaim(1800)
  app.server.once('request', (req, res) => req.once('end', () => res.destroy()))
  const start = performance.now()
  const closing = app.close()
  await post('ack', { id, chat, outcome: 'failed', nativeIds: [] }).catch(() => null)
  await closing
  expect(performance.now() - start).toBeLessThan(1400)
  const db = openReader(app.storage.file)
  try {
    expect(db.prepare('SELECT state FROM agent_outbox WHERE delivery_id=?').pluck().get(id)).toBe('failed')
  } finally {
    db.close()
  }
})
