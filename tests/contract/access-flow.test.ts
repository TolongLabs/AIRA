import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { accessFlow, filesHolding, OTHER, PHONE, sleep, until } from '../fixtures/whatsapp-runtime/access.js'

// The security properties of docs/trd/access-requests.md, through the real core, runtime and gate.

const MARKER = 'marker-4c1d9e77'

const turns = <T extends { path: string }>(asked: T[]) => asked.filter((a) => a.path === 'turn')

describe('managed access end to end', () => {
  it('keeps an unknown sender silent, with a request record and nothing else', async () => {
    const f = await accessFlow()
    await f.link()
    await f.emit([f.message(MARKER, { from: OTHER })])
    await until(async () => expect((await f.requests()).requests).toHaveLength(1))
    await sleep(300)
    for (const table of ['chat', 'identity', 'session_message', 'inbound_message', 'turn', 'standalone_delivery'])
      expect(f.rows(`SELECT * FROM ${table}`), table).toEqual([])
    expect(f.model.requests).toEqual([])
    expect(f.sent()).toEqual([])
    expect(turns(f.asked)).toEqual([])
    expect(filesHolding(MARKER, f.core().root, f.home)).toEqual([])
    expect(f.core().logs.join('\n')).not.toContain(MARKER)
    expect(f.core().logs.join('\n') + f.events.join('\n')).not.toContain(OTHER)
  }, 60_000)

  it('answers only what arrives after approval, once, and nothing after a revoke', async () => {
    const f = await accessFlow()
    await f.link()
    const early = f.message(MARKER)
    await f.emit([early])
    const { requestId, cutoff } = await f.approve()
    // The same message again, and another of the same time: both are from before the cutoff.
    await f.emit([early, f.message(MARKER, { at: cutoff })])
    await sleep(500)
    expect(f.model.requests).toEqual([])
    expect(f.sent()).toEqual([])

    const next = f.message('hello after approval')
    await f.emit([next])
    await until(() => expect(f.sent()).toEqual([{ chatId: PHONE, message: 'Reply one' }]))
    await until(() => expect(f.rows('SELECT state FROM standalone_delivery')).toEqual([{ state: 'confirmed' }]))
    // A repeat of the accepted id starts no second turn.
    await f.emit([next, next])
    await until(() => expect(turns(f.asked)).toHaveLength(3))
    await sleep(500)
    expect(f.model.requests).toHaveLength(1)
    expect(f.rows('SELECT * FROM turn')).toHaveLength(1)
    expect(f.sent()).toHaveLength(1)

    expect((await f.decide(requestId, 'revoke')).status).toBe(200)
    await f.emit([f.message(MARKER)])
    await sleep(500)
    expect(f.model.requests).toHaveLength(1)
    expect(f.sent()).toHaveLength(1)
    expect(filesHolding(MARKER, f.core().root, f.home)).toEqual([])
    expect(f.core().logs.join('\n')).not.toContain(MARKER)
    const logged = f.core().logs.join('\n') + f.events.join('\n')
    for (const secret of [PHONE, next.key.id, 'hello after approval']) expect(logged).not.toContain(secret)
  }, 60_000)

  it('opens two chats that are approved at the same moment', async () => {
    const f = await accessFlow(undefined, { realClock: true })
    await f.link()
    await f.emit([f.message('first'), f.message('first', { from: OTHER })])
    await until(async () => expect((await f.requests()).requests).toHaveLength(2))
    await Promise.all([f.approve(PHONE), f.approve(OTHER)])
    await f.emit([f.message('one'), f.message('two', { from: OTHER })])
    await until(() =>
      expect(
        f
          .sent()
          .map((s) => s.chatId)
          .sort()
      ).toEqual([PHONE, OTHER])
    )
  }, 60_000)

  it('answers the access routes only to the current runtime with the link credential', async () => {
    const f = await accessFlow()
    await f.link()
    const core = f.core()
    const { generation } = await core.view()
    const post = async (action: string, body: unknown, token = core.linkToken) => {
      const response = await fetch(`${core.gatewayUrl}/v3/aira/access/${action}`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
      return { status: response.status, body: (await response.json()) as { error?: { code: string } } }
    }
    const claim = {
      schemaVersion: 3,
      runtimeId: randomUUID(),
      generation,
      epoch: 1,
      mid: 'm',
      deliveryId: randomUUID()
    }
    for (const token of [f.token('owner.token'), f.token('gateway.token'), 'a'.repeat(64)])
      expect((await post('claim', claim, token)).status).toBe(401)
    expect(await post('claim', { ...claim, extra: 1 })).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_body' } }
    })
    for (const action of ['claim', 'ack', 'turn', 'report', 'answer'])
      expect((await post(action, claim)).status, action).not.toBe(200)
    expect(await post('claim', claim)).toMatchObject({ status: 409, body: { error: { code: 'runtime_conflict' } } })
  }, 60_000)

  it('refuses a Hermes turn for a held address whatever kind it declares', async () => {
    const f = await accessFlow()
    await f.link()
    await f.emit([f.message('first')])
    await until(async () => expect((await f.requests()).requests).toHaveLength(1))
    const core = f.core()
    await f.stop()
    core.advance(10_000)
    const hermes = await f.attachHermes()
    const answer = await hermes!.post('/v2/aira/turn', {
      schemaVersion: 2,
      profile: 'fixture',
      routeId: hermes!.routeId,
      platform: 'whatsapp',
      kind: 'group',
      chat: PHONE,
      sender: PHONE,
      mid: randomUUID(),
      text: 'from the other route'
    })
    expect(answer).toMatchObject({ status: 409, body: { error: { code: 'managed_chat' } } })
    expect(f.rows('SELECT * FROM chat')).toEqual([])
    expect(f.rows('SELECT * FROM identity')).toEqual([])
  }, 60_000)

  it('answers a report with 503 while the access key cannot be read', async () => {
    const f = await accessFlow()
    await f.link()
    const core = f.core()
    const { generation } = await core.view()
    let runtimeId = ''
    await f.emit([f.message('first')])
    // Saved, not only sent: with no request on record there is nothing to protect, and the key check is made anew.
    await until(() => expect(f.rows('SELECT id FROM access_scope')).toHaveLength(1))
    runtimeId = f.asked.find((a) => a.path === 'report')!.body['runtimeId'] as string
    f.run(`UPDATE access_meta SET key_check = '${'0'.repeat(64)}'`)
    const response = await fetch(core.gatewayUrl + '/v3/aira/access/report', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + core.linkToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        schemaVersion: 3,
        runtimeId,
        generation,
        reports: [{ kind: 'dm', address: OTHER, mid: 'm', sentAt: 1 }]
      })
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: { code: 'access_unavailable' } })
  }, 60_000)

  it('refuses a v2 turn that names a managed chat', async () => {
    const f = await accessFlow()
    await f.link()
    await f.emit([f.message('first')])
    await f.approve()
    const core = f.core()
    const { generation } = await core.view()
    // With the link gone quiet a Hermes profile may attach. It still cannot name the chat.
    await core.owner('/unlink', { expectedGeneration: generation })
    await f.stop()
    core.advance(10_000)
    const hermes = await f.attachHermes()
    expect(await hermes!.turn(PHONE)).toMatchObject({ status: 409, body: { error: { code: 'managed_chat' } } })
    expect(f.model.requests).toEqual([])
  }, 60_000)
})
