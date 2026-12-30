import { request } from 'node:http'
import { expect, it, vi } from 'vitest'
import { createAgentsGateway } from '../../src/agents/gateway.js'
import type { Outbox } from '../../src/agents/types.js'
import { gatewayToken } from '../../src/gateway/token.js'
import { queueModel, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'

it('requires the gateway credential before reading any agents body, even in warn mode', async () => {
  const { baseUrl, logs } = await startApp(queueModel([]))
  for (const action of ['poll', 'claim', 'ack', 'members', 'ingress', 'quote']) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const call = request(
        baseUrl + '/v1/aira/agents/' + action,
        { method: 'POST', headers: { 'content-length': 500 } },
        (res) => {
          res.resume()
          resolve(res.statusCode)
          call.destroy()
        }
      )
      call.setTimeout(1500, () => call.destroy(new Error('Gateway waited for the body')))
      call.on('error', reject)
      call.flushHeaders()
    })
    expect(status).toBe(401)
    expect(
      logs.some((line) => line.event === 'gateway.token_missing' && line.route === '/v1/aira/agents/' + action)
    ).toBe(true)
  }
})

it('cannot enable the public listener without a strict gateway and existing key', async () => {
  for (const mode of ['on', 'warn', 'off'] as const) {
    await expect(
      startApp(queueModel([]), {
        config(c) {
          c.gateway.requireToken = mode
          c.agents.enabled = 'on'
          c.agents.publicUrl = 'https://fixture.invalid'
        }
      })
    ).rejects.toThrow(/gateway/)
  }
  const dataDir = tmpDir()
  gatewayToken(dataDir, 'warn')
  await expect(
    startApp(queueModel([]), {
      dataDir,
      config(c) {
        c.gateway.requireToken = 'on'
        c.agents.enabled = 'on'
      }
    })
  ).rejects.toThrow(/publicUrl/)
})

it('parses only typed fields from the adapter and returns only the expected result', async () => {
  const service = {
    ingress: vi.fn(async () => true),
    poll: vi.fn(() => ({ deliveries: [], members: [], chats: [], requests: [] }))
  }
  const outbox = {
    quoted: vi.fn<Outbox['quoted']>(() => 'other'),
    sessionless: vi.fn(() => true),
    claim: vi.fn(() => null),
    ack: vi.fn(() => true)
  }
  const membership = { put: vi.fn(() => true) }
  const now = new Date()
  const gateway = createAgentsGateway(service, outbox, membership, () => now)
  const chat = 'fixture@lid'
  const sender = 'author@lid'
  const inbound = {
    kind: 'dm',
    chat,
    sender,
    mid: 'fixture-id',
    text: 'example',
    provenance: 'authored',
    mentionsBot: false
  }
  expect(await gateway('ingress', { ...inbound, subjectId: 'untrusted' })).toBeUndefined()
  expect(await gateway('ingress', { ...inbound, kind: 'group' })).toBeUndefined()
  expect(await gateway('ingress', { ...inbound, provenance: 'quoted' })).toBeUndefined()
  expect(service.ingress).not.toHaveBeenCalled()
  expect(await gateway('ingress', inbound)).toEqual({ accepted: true })
  expect(service.ingress).toHaveBeenCalledWith(inbound)
  expect(await gateway('claim', { id: 'opaque' })).toBeNull()
  expect(outbox.claim).toHaveBeenCalledWith('opaque', now)
  expect(await gateway('quote', { chat, quotedMid: 'm', quotedHash: 'x' })).toBeUndefined()
  const quote = { chat, quotedMid: 'm', quotedHash: 'a'.repeat(64) }
  expect(await gateway('quote', quote)).toEqual({ is: 'other' })
  outbox.quoted.mockReturnValue('agent')
  expect(await gateway('quote', quote)).toEqual({ is: 'agent', ordinary: true })
  outbox.sessionless.mockReturnValue(false)
  expect(await gateway('quote', quote)).toEqual({ is: 'agent' })
  expect(await gateway('ack', { id: 'opaque', chat, outcome: 'confirmed', nativeIds: [] })).toBeUndefined()
  expect(await gateway('ack', { id: 'opaque', chat, outcome: 'confirmed', nativeIds: ['mid'] })).toEqual({
    accepted: true
  })
  expect(await gateway('members', { chat, name: 'group', members: [] })).toBeUndefined()
  expect(await gateway('members', { chat: 'example@g.us', name: 'group', members: [{ id: sender }] })).toEqual({
    accepted: true
  })
  expect(
    await gateway('poll', { capabilities: { send: true, mentions: true, groups: false, resolveLid: false } })
  ).toEqual({ deliveries: [], members: [], chats: [], requests: [] })
  expect(await gateway('poll', { capabilities: { send: 1 } })).toBeUndefined()
})
