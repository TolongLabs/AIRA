import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ModelClient, ModelRequest } from '../../src/models/types.js'
import { accessFlow, filesHolding, OTHER, PHONE, sleep, until } from '../fixtures/whatsapp-runtime/access.js'
import { type Answer, queueModel } from '../support/app.js'

// The security properties of docs/trd/access-requests.md, through the real core, runtime and gate.

const MARKER = 'marker-4c1d9e77'

/** A model whose first answer waits until the test releases it. */
function heldModel(answers: Answer[] = [{ text: 'late reply' }]) {
  const requests: ModelRequest[] = []
  const signals: (AbortSignal | undefined)[] = []
  let release = () => {}
  const held = new Promise<void>((done) => (release = done))
  const inner = queueModel(answers)
  const model: ModelClient & { requests: ModelRequest[] } = {
    requests,
    async call(request, signal) {
      requests.push(request)
      signals.push(signal)
      await held
      return inner.call(request, signal)
    }
  }
  return { model, signals, release }
}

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

  it('never answers text from before the cutoff, also after a restart of either side', async () => {
    const f = await accessFlow()
    await f.link()
    const early = f.message(MARKER)
    await f.emit([early])
    const { cutoff } = await f.approve()
    await f.restartRuntime()
    await f.online()
    await until(() => expect(f.bridgeStarted()).toBe(true))
    await sleep(500)
    await f.emit([early, f.message(MARKER, { at: cutoff })])
    await f.restartCore()
    await sleep(500)
    await f.emit([early, f.message(MARKER, { at: cutoff })])
    await sleep(500)
    expect(turns(f.asked)).toEqual([])
    expect(f.model.requests).toEqual([])
    expect(f.sent()).toEqual([])
    expect(filesHolding(MARKER, f.core().root, f.home)).toEqual([])
    // And the grant still works for what arrives now.
    await f.emit([f.message('after both restarts')])
    await until(() => expect(f.sent()).toHaveLength(1))
  }, 60_000)

  it.each(['revoke', 'unlink', 'another account'])(
    'ends a running turn on %s, and no claim or send succeeds',
    async (how) => {
      const held = heldModel()
      const f = await accessFlow(held.model)
      await f.link()
      await f.emit([f.message('first')])
      const { requestId } = await f.approve()
      await f.emit([f.message('slow question')])
      await until(() => expect(held.model.requests).toHaveLength(1))

      if (how === 'revoke') expect((await f.decide(requestId, 'revoke')).status).toBe(200)
      if (how === 'unlink') {
        const { generation } = await f.core().view()
        expect((await f.core().owner('/unlink', { expectedGeneration: generation })).status).toBe(200)
      }
      if (how === 'another account') {
        writeFileSync(join(f.control, 'account'), '1234567890123456')
        f.trigger('reconnect')
        await until(async () => expect((await f.core().view()).reason).toBe('wrong_account'))
      }
      // The turn is aborted, not only silenced.
      await until(() => expect(held.signals[0]?.aborted).toBe(true))
      held.release()
      await sleep(800)
      expect(f.sent()).toEqual([])
      expect(f.asked.filter((a) => a.path === 'claim')).toEqual([])
      expect(f.rows("SELECT * FROM standalone_delivery WHERE state <> 'pending'")).toEqual([])
      expect(f.rows("SELECT * FROM session_message WHERE role = 'assistant'")).toEqual([])
      expect(f.rows('SELECT state FROM access_scope')).toEqual([{ state: 'revoked' }])
      expect(f.rows('SELECT status FROM chat')).toEqual([{ status: 'pending' }])
    },
    60_000
  )

  it.each([
    ['claim', 0],
    ['send drop', 1],
    ['send error', 1],
    ['ack', 1]
  ])(
    'never sends twice when the %s answer is lost',
    async (lost, count) => {
      const f = await accessFlow(queueModel([{ text: 'reply one' }]))
      await f.link()
      await f.emit([f.message('first')])
      await f.approve()
      if (lost.startsWith('send')) writeFileSync(join(f.control, 'send'), lost.slice(5))
      else f.faults.lose = lost
      const next = f.message('question')
      await f.emit([next])
      await until(() => expect(f.asked.some((a) => a.path === 'claim')).toBe(true))
      await sleep(500)
      await f.emit([next])
      await sleep(500)
      expect(f.sent()).toHaveLength(count)
      expect(f.asked.filter((a) => a.path === 'claim')).toHaveLength(1)
      expect(f.model.requests).toHaveLength(1)
      if (lost.startsWith('send'))
        expect(f.rows('SELECT state FROM standalone_delivery')).toEqual([{ state: 'unknown' }])
    },
    60_000
  )

  it('runs no tool and keeps no reply once the owner sets the chat to pending', async () => {
    const tool = { id: 'call-1', name: 'search_history', args: { query: 'words' } }
    const held = heldModel([{ toolCalls: [tool] }, { text: 'late reply' }])
    const f = await accessFlow(held.model)
    await f.link()
    await f.emit([f.message('first')])
    await f.approve()
    await f.emit([f.message('question')])
    await until(() => expect(held.model.requests).toHaveLength(1))
    const [chat] = f.rows<{ chat_id: string }>('SELECT chat_id FROM chat')
    expect(await f.core().setStatus(chat!.chat_id, 'pending')).toBe(200)
    held.release()
    await sleep(800)
    expect(f.rows('SELECT * FROM tool_call')).toEqual([])
    expect(f.rows("SELECT * FROM session_message WHERE role = 'assistant'")).toEqual([])
    expect(f.rows('SELECT state FROM access_scope')).toEqual([{ state: 'revoked' }])
    expect(f.sent()).toEqual([])
  }, 60_000)

  it.each(['before', 'after'] as const)(
    'sends nothing when the grant ends right %s the claim',
    async (moment) => {
      const f = await accessFlow()
      await f.link()
      await f.emit([f.message('first')])
      const { requestId } = await f.approve()
      f.faults[moment] = async (action) => {
        if (action !== 'claim') return
        expect((await f.decide(requestId, 'revoke')).status).toBe(200)
        // Long enough for the runtime to hold the newer, empty list.
        await sleep(300)
      }
      await f.emit([f.message('question')])
      await until(() => expect(f.asked.some((a) => a.path === 'claim')).toBe(true))
      await sleep(1000)
      // Revoked before the claim, the core refuses it; after, only the runtime's newest list can stop the send.
      if (moment === 'before') expect(f.asked.find((a) => a.path === 'claim')!.answer).toBeUndefined()
      expect(f.sent()).toEqual([])
      expect(f.rows("SELECT * FROM standalone_delivery WHERE state = 'confirmed'")).toEqual([])
    },
    60_000
  )

  it('opens two chats that are approved at the same moment', async () => {
    const f = await accessFlow()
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
    const token = f.token('gateway.token')
    const post = async (path: string, body: unknown) => {
      const response = await fetch(core.gatewayUrl + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
      return { status: response.status, body: (await response.json()) as { hermes: { routeId: string } } }
    }
    const attached = await post('/v2/aira/attach-check', {
      schemaVersion: 2,
      adapterVersion: 'hermes-v0.23.4',
      profile: 'fixture',
      action: 'connect',
      capabilities: ['text'],
      deadlineMs: Date.now() + 19_000
    })
    expect(attached.status).toBe(200)
    const answer = await post('/v2/aira/turn', {
      schemaVersion: 2,
      profile: 'fixture',
      routeId: attached.body.hermes.routeId,
      platform: 'whatsapp',
      kind: 'dm',
      chat: PHONE,
      sender: PHONE,
      mid: 'v2-mid',
      text: 'from the other route'
    })
    expect(answer).toMatchObject({ status: 409, body: { error: { code: 'managed_chat' } } })
    expect(f.model.requests).toEqual([])
  }, 60_000)
})
