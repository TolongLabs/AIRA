import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createGatewayServer } from '../../src/gateway/server.js'
import { createPhotoDelivery, issueOwnedFinal } from '../../src/gateway/web-photo-delivery.js'
import { createPhotoGateway, type NativePhotoIngress } from '../../src/gateway/web-photo-gateway.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { ensureChat, ensureSubject, setChatStatus } from '../../src/settings/chats.js'
import { readVerifiedAssistantQuote } from '../../src/storage/assistant-quote.js'
import { putFile } from '../../src/storage/files.js'
import { closeTurn, openTurn } from '../../src/storage/turns.js'
import {
  admitPhotoIngress,
  bindPreparedPhoto,
  claimPhotoAttempt,
  persistPhotoResolution
} from '../../src/storage/web-photo.js'
import { scopedPhotoWindow } from '../../src/turn/photo-window.js'
import type { TurnService } from '../../src/turn/pipeline.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const routeId = '00000000-0000-4000-8000-000000000001'
const binding = {
  schemaVersion: 3,
  routeId,
  profile: 'fixture',
  platform: 'whatsapp',
  kind: 'group',
  chat: 'fixture-group',
  sender: 'fixture-member',
  mid: 'event-a'
} as const
const auth = 'Bearer fixture-only'
const ingress = { ...binding, text: '/photo fixture', provenance: 'authored' } as const
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

async function fixture() {
  const storage = tmpStorage()
  const { chatId } = ensureChat(storage, { waId: binding.chat, type: binding.kind })
  setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' })
  const senderId = ensureSubject(storage, binding.sender)
  let current: string | null = routeId
  let ready = true
  const filesDir = tmpDir()
  const delivery = createPhotoDelivery(storage, {
    filesDir,
    currentRoute: () => current,
    mayDeliverPhoto: () => true,
    photoMimes: () => ['image/png'],
    photoHistoryEnabled: () => true
  })
  const admit = vi.fn(async (_input: NativePhotoIngress): Promise<'pass' | 'owned' | 'conflict'> => 'conflict')
  const resumeOwned = vi.fn()
  const authorized = vi.fn(
    (authorization: string | undefined, route: string, profile: string) =>
      authorization === auth && route === current && profile === binding.profile
  )
  const photoGateway = createPhotoGateway({
    authenticated: (authorization) => authorization === auth,
    authorized,
    admit,
    resumeOwned,
    delivery,
    storage
  })
  const server = createGatewayServer({
    turns: {} as TurnService,
    storage,
    logger: createLogger({ level: 'error', module: 'test', sink: () => undefined }),
    redactor: createRedactor(),
    ready: () => ready,
    photoGateway
  })
  server.once('close', delivery.closeTimers)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v3/aira/photo/`
  function persist(input: NativePhotoIngress, disposition: 'pass' | 'owned') {
    const chat = ensureChat(storage, { waId: input.chat, type: input.kind })
    const result = admitPhotoIngress(
      storage,
      {
        chatId: chat.chatId,
        senderId: ensureSubject(storage, input.sender),
        routeId: input.routeId,
        mid: input.mid,
        evidenceHash: createHash('sha256').update(JSON.stringify(input)).digest('hex')
      },
      disposition === 'pass'
        ? { kind: 'pass' }
        : {
            kind: 'owned',
            origin: 'command',
            text: input.text,
            deadline: new Date(Date.now() + 60_000).toISOString()
          }
    )
    return result.kind
  }
  async function post(action: string, body: unknown, authorization = auth) {
    const response = await fetch(url + action, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() }
  }
  return {
    post,
    url,
    storage,
    chatId,
    senderId,
    admit,
    resumeOwned,
    authorized,
    delivery,
    filesDir,
    persist,
    revoke: () => {
      current = null
    },
    notReady: () => {
      ready = false
    }
  }
}

describe('authenticated v3 photo gateway', () => {
  it('authenticates before parsing or checking readiness', async () => {
    const f = await fixture()
    f.notReady()
    for (const action of ['ingress', 'resume', 'claim', 'ack']) {
      expect((await f.post(action, '{', 'invalid')).status).toBe(401)
      expect((await f.post(action, '{')).status).toBe(503)
    }
    expect(f.authorized).not.toHaveBeenCalled()
    expect(f.admit).not.toHaveBeenCalled()
    expect(f.resumeOwned).not.toHaveBeenCalled()
  })

  it('answers an unauthenticated request without waiting for its body', async () => {
    const f = await fixture()
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const client = request(
        f.url + 'ingress',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': 10 }
        },
        (response) => {
          response.resume()
          response.once('end', () => {
            resolve(response.statusCode)
            client.destroy()
          })
        }
      )
      client.once('error', reject)
      client.setTimeout(2000, () => client.destroy(new Error('no response before body')))
      client.flushHeaders()
    })
    expect(status).toBe(401)
    expect(f.authorized).not.toHaveBeenCalled()
    expect(f.admit).not.toHaveBeenCalled()
  })

  it('strictly parses per-operation schemas before passing anything to admission or delivery', async () => {
    const f = await fixture()
    const invalid: [string, unknown][] = [
      ['ingress', '{'],
      ['ingress', { ...ingress, schemaVersion: 2 }],
      ['ingress', { ...ingress, routeId: 'route-a' }],
      ['ingress', { ...ingress, profile: 'Fixture' }],
      ['ingress', { ...ingress, platform: 'telegram' }],
      ['ingress', { ...ingress, kind: 'broadcast' }],
      ['ingress', { ...ingress, sender: 'fixture member' }],
      ['ingress', { ...ingress, mid: 'portable-reminder-fixture' }],
      ['ingress', { ...ingress, text: 'x'.repeat(32769) }],
      ['ingress', { ...ingress, provenance: 'other' }],
      ['ingress', { ...ingress, quote: { text: 'fixture', ofAira: 'true' } }],
      ['ingress', { ...ingress, quote: { text: 'fixture', ofAira: false, extra: true } }],
      ['ingress', { ...ingress, extra: true }],
      ['resume', ingress],
      ['resume', null],
      ['claim', binding],
      ['claim', { ...binding, id: 'fixture-item', outcome: 'confirmed' }],
      ['ack', { ...binding, id: 'fixture-item', outcome: 'sent' }],
      ['ack', { ...binding, id: 'fixture-item', outcome: 'failed', nativeId: 'fixture-native' }],
      ['ack', { ...binding, id: 'fixture-item', outcome: 'confirmed', textReceipts: [] }],
      [
        'ack',
        {
          ...binding,
          id: 'fixture-item',
          outcome: 'confirmed',
          textReceipts: [{ nativeMid: 'native-text', bubbleIndex: 0, textSha256: 'short' }]
        }
      ],
      [
        'ack',
        {
          ...binding,
          id: 'fixture-item',
          outcome: 'unknown',
          textReceipts: [{ nativeMid: 'native-text', bubbleIndex: 0, textSha256: 'a'.repeat(64) }]
        }
      ]
    ]
    for (const [action, body] of invalid) {
      expect((await f.post(action, body)).status, action).toBe(400)
    }
    expect(f.authorized).not.toHaveBeenCalled()
    expect(f.admit).not.toHaveBeenCalled()
    expect(f.resumeOwned).not.toHaveBeenCalled()

    expect((await f.post('ingress', { ...ingress, quote: { text: 'fixture', ofAira: true } })).status).toBe(409)
    expect(f.authorized).toHaveBeenCalledWith(auth, routeId, binding.profile)
    expect(f.admit).toHaveBeenCalledWith({ ...ingress, quote: { text: 'fixture', ofAira: true } })
  })

  it('rejects duplicate JSON keys, invalid UTF-8 and a body exceeding the byte limit', async () => {
    const f = await fixture()
    const raw = JSON.stringify(ingress)
    for (const body of [
      raw.replace('"text":', '"text":"fixture","text":'),
      raw.replace('"text":', '"t\\u0065xt":"fixture","text":'),
      Buffer.concat([
        Buffer.from(raw.split('/photo fixture')[0]!),
        Buffer.from([255]),
        Buffer.from(raw.split('/photo fixture')[1]!)
      ]),
      raw + ' '.repeat(256 * 1024)
    ]) {
      expect((await f.post('ingress', body)).status).toBe(400)
    }
    expect(f.authorized).not.toHaveBeenCalled()
    expect(f.admit).not.toHaveBeenCalled()
  })

  it('returns only a durably bound pass, including when the same event is resumed', async () => {
    const f = await fixture()
    f.admit.mockImplementation(async (input) => f.persist(input, 'pass'))
    const event = { ...binding, sender: 'new-fixture-member', mid: 'event-pass' }
    const body = { ...event, text: '', provenance: 'unknown' }
    const pass = { status: 200, body: { schemaVersion: 3, disposition: 'pass', phase: 'final', deliveries: [] } }
    expect(await f.post('ingress', body)).toEqual(pass)
    expect(await f.post('resume', event)).toEqual(pass)
    expect((await f.post('claim', { ...event, id: 'fixture-item' })).status).toBe(409)
    expect((await f.post('ack', { ...event, id: 'fixture-item', outcome: 'failed' })).status).toBe(409)
    expect((await f.post('ingress', { ...body, text: 'changed' })).status).toBe(409)
    expect((await f.post('resume', { ...event, sender: binding.sender })).status).toBe(409)
    expect(f.resumeOwned).not.toHaveBeenCalled()
  })

  it('permits an explicit pass for a new or pending chat, but refuses kind conflicts and non-active ownership', async () => {
    const f = await fixture()
    f.admit.mockImplementation(async (input) => f.persist(input, 'pass'))
    const event = { ...binding, chat: 'new-fixture-chat', mid: 'event-new' }
    const body = { ...event, text: 'fixture', provenance: 'quoted' }
    const pass = { status: 200, body: { schemaVersion: 3, disposition: 'pass', phase: 'final', deliveries: [] } }
    expect(await f.post('ingress', body)).toEqual(pass)
    expect(f.admit).toHaveBeenLastCalledWith(body)
    expect(await f.post('resume', event)).toEqual(pass)
    expect(await f.post('ingress', body)).toEqual(pass)
    expect((await f.post('ingress', { ...body, kind: 'dm' })).status).toBe(409)
    expect(f.admit).toHaveBeenCalledTimes(2)
    f.admit.mockImplementation(async (input) => f.persist(input, 'owned'))
    const next = { ...body, mid: 'event-owned' }
    expect((await f.post('ingress', next)).status).toBe(409)
    expect((await f.post('resume', { ...event, mid: next.mid })).status).toBe(409)
    expect(f.resumeOwned).not.toHaveBeenCalled()
  })

  it('returns an owned pending manifest and kicks only an authenticated resume of that event', async () => {
    const f = await fixture()
    f.admit.mockImplementation(async (input) => f.persist(input, 'owned'))
    const pending = { status: 200, body: { schemaVersion: 3, disposition: 'owned', phase: 'pending', deliveries: [] } }
    expect(await f.post('ingress', ingress)).toEqual(pending)
    expect(f.resumeOwned).not.toHaveBeenCalled()
    expect(await f.post('resume', binding)).toEqual(pending)
    expect(f.resumeOwned).toHaveBeenCalledExactlyOnceWith({
      chatId: f.chatId,
      senderId: f.senderId,
      mid: binding.mid,
      routeId
    })
    expect(f.admit).toHaveBeenCalledTimes(1)
    expect((await f.post('resume', { ...binding, mid: 'unknown-event' })).status).toBe(409)
    expect((await f.post('resume', { ...binding, sender: 'unknown-member' })).status).toBe(409)
    expect((await f.post('resume', { ...binding, kind: 'dm' })).status).toBe(409)
    expect((await f.post('resume', { ...binding, profile: 'other' })).status).toBe(409)
    expect(f.resumeOwned).toHaveBeenCalledTimes(1)
  })

  it('refuses to return a pass or owned disposition without the durable event binding', async () => {
    const f = await fixture()
    f.admit.mockResolvedValueOnce('pass').mockResolvedValueOnce('owned')
    expect((await f.post('ingress', ingress)).status).toBe(409)
    expect((await f.post('ingress', ingress)).status).toBe(409)
    expect((await f.post('resume', binding)).status).toBe(409)
    expect(f.resumeOwned).not.toHaveBeenCalled()
  })

  it('refuses a route revoked during admission and never admits again on that route', async () => {
    const f = await fixture()
    f.admit.mockImplementationOnce(async (input) => {
      const disposition = f.persist(input, 'pass')
      f.revoke()
      return disposition
    })
    expect((await f.post('ingress', ingress)).status).toBe(409)
    expect((await f.post('resume', binding)).status).toBe(409)
    expect((await f.post('ingress', ingress)).status).toBe(409)
    expect(f.admit).toHaveBeenCalledTimes(1)
  })

  it('claims the bound final delivery only once and accepts repeat ack only for identical evidence', async () => {
    const f = await fixture()
    f.admit.mockImplementation(async (input) => f.persist(input, 'owned'))
    expect((await f.post('ingress', ingress)).status).toBe(200)
    const attempt = { chatId: f.chatId, senderId: f.senderId, mid: binding.mid, routeId, turnId: 'fixture-turn' }
    const now = () => new Date()
    openTurn(f.storage, {
      ...attempt,
      kind: 'reply',
      mids: [binding.mid],
      photoRouteId: routeId,
      also: (db) => expect(claimPhotoAttempt(db, attempt, attempt.turnId, 'fixture-fence', now)).toBe(true)
    })
    closeTurn(f.storage, {
      turnId: attempt.turnId,
      state: 'delivered',
      reply: 'Fixture answer.',
      replyMid: binding.mid,
      also: (db) => issueOwnedFinal(db, attempt, now)
    })
    const manifest = await f.post('resume', binding)
    expect(manifest).toEqual({
      status: 200,
      body: {
        schemaVersion: 3,
        disposition: 'owned',
        phase: 'final',
        deliveries: [{ id: expect.any(String), kind: 'text' }]
      }
    })
    expect(f.resumeOwned).not.toHaveBeenCalled()
    const { id } = z.object({ deliveries: z.tuple([z.object({ id: z.string() })]) }).parse(manifest.body).deliveries[0]
    const claim = { ...binding, id }
    const ack = {
      ...claim,
      outcome: 'confirmed',
      textReceipts: [
        {
          nativeMid: 'fixture-native-text',
          bubbleIndex: 0,
          textSha256: createHash('sha256').update('Fixture answer.').digest('hex')
        }
      ]
    }
    const otherSender = { sender: 'fixture-other-member' }
    ensureSubject(f.storage, otherSender.sender)
    for (const mismatch of [otherSender, { mid: 'wrong-event' }, { chat: 'wrong-chat' }, { profile: 'other' }]) {
      expect((await f.post('claim', { ...claim, ...mismatch })).status).toBe(409)
      expect((await f.post('ack', { ...ack, ...mismatch })).status).toBe(409)
    }
    expect((await f.post('ack', ack)).status).toBe(409)
    expect(await f.post('claim', claim)).toEqual({
      status: 200,
      body: { schemaVersion: 3, delivery: { id, kind: 'text', bubbles: ['Fixture answer.'] } }
    })
    expect((await f.post('claim', claim)).status).toBe(409)
    setChatStatus(f.storage, { chatId: f.chatId, status: 'pending', actor: 'fixture' })
    expect((await f.post('ack', ack)).status).toBe(409)
    expect((await f.post('resume', binding)).status).toBe(409)
    setChatStatus(f.storage, { chatId: f.chatId, status: 'active', actor: 'fixture' })
    const accepted = { status: 200, body: { schemaVersion: 3, accepted: true } }
    expect(await f.post('ack', ack)).toEqual(accepted)
    expect(await f.post('ack', ack)).toEqual(accepted)
    expect(
      f.storage.read((db) => readVerifiedAssistantQuote(db, f.chatId, 'fixture-native-text', 'Fixture answer.', 0))
    ).toMatchObject({ turnId: attempt.turnId, text: 'Fixture answer.' })
    expect((await f.post('ack', { ...claim, outcome: 'confirmed' })).status).toBe(409)
    expect((await f.post('ack', { ...claim, outcome: 'unknown' })).status).toBe(409)
    f.revoke()
    expect((await f.post('resume', binding)).status).toBe(409)
    expect((await f.post('ack', ack)).status).toBe(409)
  })

  it('returns a prepared image, a waitable manifest after claim, and final text after native confirmation', async () => {
    const f = await fixture()
    f.admit.mockImplementation(async (input) => f.persist(input, 'owned'))
    expect((await f.post('ingress', ingress)).status).toBe(200)
    const attempt = {
      chatId: f.chatId,
      senderId: f.senderId,
      mid: binding.mid,
      routeId,
      turnId: 'fixture-image-turn',
      fence: 'fixture-fence'
    }
    const now = () => new Date()
    const data = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x480:rate=1',
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1'
    ])
    const file = putFile(f.storage, f.filesDir, { data, ext: '.png', kind: 'photo' })
    openTurn(f.storage, {
      ...attempt,
      kind: 'reply',
      mids: [binding.mid],
      photoRouteId: routeId,
      also(db) {
        expect(claimPhotoAttempt(db, attempt, attempt.turnId, attempt.fence, now)).toBe(true)
        const { fence } = scopedPhotoWindow(
          db,
          attempt,
          ingress.text,
          { historyEnabled: true, maxMessages: 40, windowDays: 1 },
          now()
        )
        expect(
          persistPhotoResolution(
            db,
            attempt,
            { decision: 'photo', subject: 'Fixture subject', count: 1, source: 'forced' },
            now,
            fence
          )
        ).toBe(true)
        db.prepare(
          "INSERT INTO tool_result (call_id,turn_id,chat_id,tool,result,created_at) VALUES ('fixture-call',?,?,'send_photo',?,?)"
        ).run(attempt.turnId, f.chatId, JSON.stringify({ ok: true, data: { prepared: true } }), now().toISOString())
        db.prepare(
          "INSERT INTO receipt (receipt_id,call_id,turn_id,chat_id,tool,kind,target,state,created_at) VALUES ('fixture-receipt','fixture-call',?,?,'send_photo','photo.found',?,?,?)"
        ).run(attempt.turnId, f.chatId, file.sha256, JSON.stringify({ attachment: file.path }), now().toISOString())
        expect(
          bindPreparedPhoto(
            db,
            attempt,
            { callId: 'fixture-call', receiptId: 'fixture-receipt', sha256: file.sha256 },
            now
          )
        ).toBe(true)
      }
    })
    const item = f.delivery.publish(attempt, {
      confirmed: 'Fixture image sent.',
      unsent: 'Fixture image not sent.',
      uncertain: 'Fixture delivery uncertain.',
      dispatchDeadline: new Date(Date.now() + 30_000).toISOString()
    })
    expect(item).not.toBeNull()
    if (!item) throw new Error('missing fixture delivery')
    expect(await f.post('resume', binding)).toEqual({
      status: 200,
      body: { schemaVersion: 3, disposition: 'owned', phase: 'prepared', deliveries: [item] }
    })
    const claim = { ...binding, id: item.id }
    expect(await f.post('claim', claim)).toEqual({
      status: 200,
      body: {
        schemaVersion: 3,
        delivery: { ...item, mime: 'image/png', sha256: file.sha256, base64: data.toString('base64') }
      }
    })
    expect(await f.post('resume', binding)).toEqual({
      status: 200,
      body: { schemaVersion: 3, disposition: 'owned', phase: 'pending', deliveries: [] }
    })
    expect(f.resumeOwned).not.toHaveBeenCalled()
    expect((await f.post('ack', { ...claim, outcome: 'confirmed' })).status).toBe(409)
    expect(await f.post('ack', { ...claim, outcome: 'confirmed', nativeId: 'fixture-native' })).toEqual({
      status: 200,
      body: { schemaVersion: 3, accepted: true }
    })
    expect(await f.post('resume', binding)).toEqual({
      status: 200,
      body: {
        schemaVersion: 3,
        disposition: 'owned',
        phase: 'final',
        deliveries: [{ id: expect.any(String), kind: 'text' }]
      }
    })
  })
})
