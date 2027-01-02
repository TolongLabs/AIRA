import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BUBBLE_BREAK } from '../../src/gateway/response.js'
import { createStandaloneDeliveryLedger } from '../../src/gateway/standalone-delivery.js'
import { createPhotoDelivery, recoverPhotoCheckpoints } from '../../src/gateway/web-photo-delivery.js'
import { forgetBarrier } from '../../src/memory/store.js'
import { pruneRecords } from '../../src/records/retention.js'
import { ensureChat, ensureSubject, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { readVerifiedAssistantQuote, recordOrdinaryTextReceipt } from '../../src/storage/assistant-quote.js'
import { putFile } from '../../src/storage/files.js'
import { closeTurn, openTurn, receiveInbound } from '../../src/storage/turns.js'
import {
  admitPhotoIngress,
  bindPreparedPhoto,
  claimPhotoAttempt,
  persistPhotoResolution
} from '../../src/storage/web-photo.js'
import { plainCleaner } from '../../src/turn/defaults.js'
import { scopedPhotoWindow } from '../../src/turn/photo-window.js'
import { claimPending, storeUserMessage } from '../../src/turn/window.js'
import { pruneRecords as prunePriorRecords } from '../fixtures/retention/cf09ec6/retention.js'
import { scriptedRunner, startTestCore } from '../support/core.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
})
const start = Date.parse('2026-01-01T00:00:00Z')
const deadline = new Date(start + 45_000).toISOString()
const reply = {
  confirmed: 'Driver Kestrel finished fourth. Photo attached.',
  unsent: 'Driver Kestrel finished fourth. No photo sent.',
  uncertain: 'Driver Kestrel finished fourth. Photo delivery could not be confirmed.'
}
function fixture(storage = tmpStorage(), authoredCount?: 2 | 3 | 5) {
  const requestedCount = authoredCount === 5 ? 3 : authoredCount
  const filesDir = tmpDir()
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
  const file = putFile(storage, filesDir, { data, ext: '.png', kind: 'photo' })
  const { chatId } = ensureChat(storage, { waId: 'fixture@lid', type: 'dm' })
  setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' })
  const attempt = {
    chatId,
    mid: 'inbound-a',
    senderId: ensureSubject(storage, 'member-a'),
    routeId: 'route-a',
    turnId: 'turn-a',
    fence: 'fence-a'
  }
  let time = start
  let enabled = true
  let senderAllowed = true
  let route: string | null = attempt.routeId
  const now = () => new Date(time)
  const delivery = createPhotoDelivery(storage, {
    now,
    filesDir,
    currentRoute: () => route,
    mayDeliverPhoto: () => enabled && senderAllowed,
    mayDeliverReply: () => senderAllowed,
    photoMimes: () => ['image/jpeg', 'image/png'],
    photoHistoryEnabled: () => true
  })
  cleanup.push(delivery.closeTimers)
  const text = requestedCount
    ? `Send me ${authoredCount} photos of Driver Kestrel.`
    : 'Which place? Send a photo of Driver Kestrel.'
  admitPhotoIngress(
    storage,
    { ...attempt, evidenceHash: 'a'.repeat(64) },
    {
      kind: 'owned',
      origin: 'natural',
      deadline,
      text
    },
    now
  )
  openTurn(
    storage,
    {
      ...attempt,
      kind: 'reply',
      mids: [attempt.mid],
      photoRouteId: attempt.routeId,
      also(db) {
        expect(claimPhotoAttempt(db, attempt, attempt.turnId, attempt.fence, now)).toBe(true)
        const { fence } = scopedPhotoWindow(
          db,
          attempt,
          text,
          { historyEnabled: true, maxMessages: 40, windowDays: 1 },
          now()
        )
        expect(
          persistPhotoResolution(
            db,
            attempt,
            { decision: 'photo', subject: 'Driver Kestrel', count: requestedCount ?? 1, source: 'forced' },
            now,
            fence
          )
        ).toBe(true)
        db.prepare(
          "INSERT INTO tool_result (call_id,turn_id,chat_id,tool,result,created_at) VALUES ('call-a',?,?,'send_photo',?,?)"
        ).run(attempt.turnId, chatId, JSON.stringify({ ok: true, data: { prepared: true } }), now().toISOString())
        db.prepare(
          "INSERT INTO receipt (receipt_id,call_id,turn_id,chat_id,tool,kind,target,state,created_at) VALUES ('receipt-a','call-a',?,?,'send_photo','photo.found',?,?,?)"
        ).run(attempt.turnId, chatId, file.sha256, JSON.stringify({ attachment: file.path }), now().toISOString())
        expect(
          bindPreparedPhoto(db, attempt, { callId: 'call-a', receiptId: 'receipt-a', sha256: file.sha256 }, now)
        ).toBe(true)
      }
    },
    now
  )
  const seal = (replies = reply) =>
    delivery.publish(attempt, { ...replies, dispatchDeadline: new Date(start + 12_000).toISOString() })
  const content = () =>
    storage.read((db) => db.prepare("SELECT content FROM session_message WHERE role='assistant'").pluck().get())
  return {
    storage,
    filesDir,
    delivery,
    attempt,
    data,
    file,
    seal,
    content,
    now,
    advance: (ms: number) => {
      time += ms
    },
    disable: () => {
      enabled = false
    },
    removeSender: () => {
      senderAllowed = false
    },
    revoke: () => {
      route = null
    }
  }
}
describe('one native photo attempt and immutable reply', () => {
  const complaint = 'I requested several, but you only sent one'
  const ordinary = "Passing pictures along isn't a thing I can do in this chat."
  async function countFixture(count: 2 | 3 | 5, confirmed = true, draft = "I didn't send you anything.") {
    const runner = scriptedRunner((input) => (input.phase === 'photo-resolve' ? '{"wants_photo":false}' : draft))
    let route = 'route-a'
    let f: ReturnType<typeof fixture>
    const core = await startTestCore({
      runner,
      deps: {
        now: () => f.now(),
        nativePhotos: {
          currentRoute: () => route,
          mayPrepare: () => true,
          mimes: () => ['image/png'],
          cleaner: plainCleaner,
          get delivery() {
            return f.delivery
          }
        }
      }
    })
    f = fixture(core.storage, count)
    const claim = { ...f.attempt, id: f.seal()!.id }
    expect(f.delivery.claim(claim)?.kind).toBe('image')
    expect(
      f.delivery.ack(
        confirmed ? { ...claim, outcome: 'confirmed', nativeId: 'native-image' } : { ...claim, outcome: 'unknown' }
      )
    ).toBe(true)
    const send = async (
      text = complaint,
      sender = 'member-a',
      chat = 'fixture@lid',
      mid = 'count-complaint',
      owned = false
    ) => {
      const event = { mid, text, kind: 'dm' as const, chat, sender }
      expect(
        await core.turns.handlePhotoIngress!({
          ...event,
          schemaVersion: 3,
          routeId: route,
          profile: 'test',
          platform: 'whatsapp',
          provenance: 'authored'
        })
      ).toBe(owned ? 'owned' : 'pass')
      if (owned) {
        const binding = { ...f.attempt, mid }
        await vi.waitFor(() => expect(f.delivery.resume(binding)?.phase).toBe('final'))
        const id = f.delivery.resume(binding)!.deliveries[0]!.id
        const delivery = f.delivery.claim({ ...binding, id })
        expect(delivery?.kind).toBe('text')
        expect(f.delivery.ack({ ...binding, id, outcome: 'confirmed' })).toBe(true)
        return delivery?.kind === 'text' ? delivery.bubbles.join('\n') : ''
      }
      return (await core.gateway.send({ ...event, chat: { waId: chat, kind: event.kind } })).content
    }
    return {
      ...f,
      core,
      runner,
      send,
      changeRoute: () => {
        route = 'route-b'
      }
    }
  }

  it.each([5, 3, 2] as const)(
    'corrects the ordinary count complaint from %i requested and one native confirmation',
    async (count) => {
      const f = await countFixture(count)
      expect(await f.send(count === 2 ? 'You just sent one photo.' : complaint)).toBe(
        'You asked for multiple photos. I sent 1.'
      )
      expect(f.runner.inputs).toEqual([])
      expect(
        f.storage.read((db) =>
          db.prepare('SELECT count(*) FROM standalone_delivery WHERE web_photo_receipt_id IS NOT NULL').pluck().get()
        )
      ).toBe(1)
    }
  )

  it.each([
    'unknown delivery',
    'other chat',
    'other member',
    'other route',
    'forget',
    'time',
    'history off',
    'short window',
    'intervening turn',
    'separate factual clause'
  ] as const)('keeps the ordinary reply for a count complaint with %s', async (reason) => {
    const f = await countFixture(3, reason !== 'unknown delivery', ordinary)
    if (reason === 'forget') f.storage.tx((db) => forgetBarrier(db, f.attempt.chatId, f.now))
    if (reason === 'time') f.advance(120_001)
    if (reason === 'other route') f.changeRoute()
    if (reason === 'other chat') f.core.activate('fixture-other', 'dm')
    if (reason === 'history off' || reason === 'short window')
      setSetting(f.storage, {
        level: 'chat',
        scope: f.attempt.chatId,
        actor: 'test',
        ...(reason === 'history off'
          ? { key: 'features.context', value: false }
          : { key: 'context.maxMessages', value: 2 })
      })
    if (reason === 'intervening turn')
      await f.send('Explain the archive policy.', 'member-b', 'fixture@lid', 'other-turn')
    const text = reason === 'separate factual clause' ? complaint + '. Who drew the map?' : complaint
    const result = await f.send(
      text,
      reason === 'other member' ? 'member-b' : 'member-a',
      reason === 'other chat' ? 'fixture-other' : 'fixture@lid',
      'count-complaint',
      reason === 'separate factual clause'
    )
    if (reason === 'separate factual clause') expect(result).not.toMatch(/You asked for multiple photos|I sent 1/)
    else expect(result).toBe(ordinary)
    expect(f.runner.inputs.at(-1)?.messages.at(-1)?.content).toContain(text)
  })

  function claimedText(f: ReturnType<typeof fixture>) {
    const image = f.seal()!
    expect(f.delivery.claim({ ...f.attempt, id: image.id })).not.toBeNull()
    expect(f.delivery.ack({ ...f.attempt, id: image.id, outcome: 'confirmed', nativeId: 'native-image' })).toBe(true)
    const claim = { ...f.attempt, id: f.delivery.resume(f.attempt)!.deliveries[0]!.id }
    expect(f.delivery.claim(claim)).toMatchObject({ kind: 'text', bubbles: [reply.confirmed] })
    const textReceipts = [
      {
        nativeMid: 'native-text',
        bubbleIndex: 0,
        textSha256: createHash('sha256').update(reply.confirmed).digest('hex')
      }
    ]
    return { ...claim, outcome: 'confirmed' as const, textReceipts }
  }

  it.each(['ordinary', 'image'])('preserves the first native identity when %s confirms first', (first) => {
    const f = fixture()
    const binding = { ...f.attempt, mid: 'ordinary-inbound' }
    const question = 'Tell me about the fixture.'
    const answer = 'Ordinary fixture answer.'
    const sha = (text: string) => createHash('sha256').update(text).digest('hex')
    admitPhotoIngress(
      f.storage,
      { ...binding, evidenceHash: sha(question) },
      { kind: 'pass', authoredText: question },
      f.now
    )
    receiveInbound(
      f.storage,
      {
        ...binding,
        onNew: (db) => storeUserMessage(db, { ...binding, content: question }, f.now)
      },
      f.now
    )
    openTurn(
      f.storage,
      {
        ...binding,
        kind: 'reply',
        turnId: 'ordinary-turn',
        mids: [binding.mid],
        also: (db) => claimPending(db, binding.chatId, 'ordinary-turn')
      },
      f.now
    )
    closeTurn(f.storage, { turnId: 'ordinary-turn', state: 'delivered', reply: answer }, f.now)
    const nativeMid = 'native-collision'
    const record = () =>
      f.storage.tx((db) =>
        recordOrdinaryTextReceipt(
          db,
          binding,
          {
            nativeMid,
            bubbleIndex: 0,
            sourceSha256: sha(answer),
            textSha256: sha(answer),
            previewSha256: sha(answer)
          },
          2,
          f.now()
        )
      )
    const read = () =>
      f.storage.read((db) =>
        readVerifiedAssistantQuote(db, binding.chatId, nativeMid, answer, 0, binding.routeId, f.now())
      )
    const image = f.seal()!
    const claim = { ...f.attempt, id: image.id }
    expect(f.delivery.claim(claim)).toMatchObject({ kind: 'image' })
    const confirm = (nativeId: string) => f.delivery.ack({ ...claim, outcome: 'confirmed', nativeId })
    if (first === 'ordinary') {
      expect(record()).toBe(true)
      expect(confirm(nativeMid)).toBe(false)
      expect(record()).toBe(true)
      expect(read()?.text).toBe(answer)
      // A rejected collision cannot settle the image or invalidate the text.
      expect(f.delivery.resume(f.attempt)).toMatchObject({ phase: 'prepared', deliveries: [] })
      expect(confirm('different-image')).toBe(true)
      expect(confirm('different-image')).toBe(true)
      expect(confirm(nativeMid)).toBe(false)
      expect(read()?.text).toBe(answer)
    } else {
      expect(confirm(nativeMid)).toBe(true)
      expect(record()).toBe(false)
      expect(confirm(nativeMid)).toBe(true)
      expect(confirm('different-image')).toBe(false)
      expect(read()).toBeUndefined()
    }
    f.storage.check()
  })

  it('forgets verified assistant identity and every retained quote copy without restoring it on repeated ack', () => {
    const f = fixture()
    const ack = claimedText(f)
    expect(f.delivery.ack(ack)).toBe(true)
    expect(
      f.storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE role='assistant'").pluck().get())
    ).toBe('native-text')
    f.storage.tx((db) => {
      expect(
        storeUserMessage(
          db,
          {
            chatId: f.attempt.chatId,
            senderId: f.attempt.senderId,
            mid: 'quoting',
            content: 'Who?',
            quote: { id: 'native-text', ofAira: true, text: reply.confirmed }
          },
          f.now
        )
      ).toBe(true)
      forgetBarrier(db, f.attempt.chatId, f.now)
    })
    expect(f.delivery.ack(ack)).toBe(true)
    expect(
      f.storage.read((db) => readVerifiedAssistantQuote(db, f.attempt.chatId, 'native-text', reply.confirmed, 1))
    ).toBeUndefined()
    expect(
      f.storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE role='assistant'").pluck().get())
    ).toBeNull()
    expect(
      f.storage.read((db) => db.prepare("SELECT quote FROM session_message WHERE mid='quoting'").pluck().get())
    ).toBeNull()
  })

  it('a late confirmed ack does not restore a window-expired high-water assistant row', () => {
    const f = fixture()
    const ack = claimedText(f)
    f.advance(2 * 86400000)
    pruneRecords(f.storage, { retentionDays: 90, diagnosticsHours: 72, windowDays: 1 }, { now: f.now })
    expect(f.content()).toBe('[removed]') // the high-water row survives pruning, its text does not
    expect(f.delivery.ack(ack)).toBe(true)
    expect(f.storage.read((db) => db.prepare('SELECT count(*) FROM assistant_native_quote').pluck().get())).toBe(0)
    expect(
      f.storage.read((db) =>
        db.prepare('SELECT text_quote_source_id FROM standalone_delivery WHERE delivery_id=?').pluck().get(ack.id)
      )
    ).toBeNull()
    expect(
      f.storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE role='assistant'").pluck().get())
    ).toBeNull()
    expect(
      f.storage.read((db) => readVerifiedAssistantQuote(db, f.attempt.chatId, 'native-text', reply.confirmed, 0))
    ).toBeUndefined()
  })

  it('expires confirmed identity even when its assistant row is the preserved high-water row', () => {
    const f = fixture()
    const ack = claimedText(f)
    expect(f.delivery.ack(ack)).toBe(true)
    f.advance(2 * 86400000)
    pruneRecords(f.storage, { retentionDays: 90, diagnosticsHours: 72, windowDays: 1 }, { now: f.now })
    expect(f.content()).toBe('[removed]')
    expect(f.delivery.ack(ack)).toBe(true)
    expect(f.storage.read((db) => db.prepare('SELECT count(*) FROM assistant_native_quote').pluck().get())).toBe(0)
    expect(
      f.storage.read((db) =>
        db.prepare('SELECT text_quote_source_id FROM standalone_delivery WHERE delivery_id=?').pluck().get(ack.id)
      )
    ).toBeNull()
    expect(
      f.storage.read((db) => readVerifiedAssistantQuote(db, f.attempt.chatId, 'native-text', reply.confirmed, 0))
    ).toBeUndefined()
    expect(
      f.storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE role='assistant'").pluck().get())
    ).toBeNull()
  })

  it.each([true, false])(
    'scrubs the high-water identity on cf09ec6 rollback (confirmed before pruning: %s)',
    (confirmed) => {
      const f = fixture()
      const ack = claimedText(f)
      if (confirmed) expect(f.delivery.ack(ack)).toBe(true)
      // An already-cancelled origin must still be scrubbed by the old pruner's coalesce write.
      f.storage.tx((db) =>
        db
          .prepare('UPDATE web_photo_ingress SET cancelled_at=?, selected_quote_retry=1 WHERE chat_id=?')
          .run(f.now().toISOString(), f.attempt.chatId)
      )
      if (confirmed)
        expect(
          f.storage.read((db) => readVerifiedAssistantQuote(db, f.attempt.chatId, 'native-text', reply.confirmed, 0))
        ).toBeDefined()
      f.advance(2 * 86400000)
      prunePriorRecords(f.storage, { retentionDays: 90, diagnosticsHours: 72, windowDays: 1 }, { now: f.now })
      expect(f.content()).toBe(reply.confirmed)
      expect(f.storage.read((db) => db.prepare('SELECT count(*) FROM assistant_native_quote').pluck().get())).toBe(0)
      expect(
        f.storage.read((db) =>
          db.prepare('SELECT text_quote_source_id FROM standalone_delivery WHERE delivery_id=?').pluck().get(ack.id)
        )
      ).toBeNull()
      expect(
        f.storage.read((db) =>
          db.prepare('SELECT selected_quote_retry FROM web_photo_ingress WHERE chat_id=?').pluck().get(f.attempt.chatId)
        )
      ).toBe(1)
      expect(f.delivery.ack(ack)).toBe(true)
      expect(f.delivery.ack(ack)).toBe(true)
      expect(
        f.storage.read((db) => readVerifiedAssistantQuote(db, f.attempt.chatId, 'native-text', reply.confirmed, 0))
      ).toBeUndefined()
      expect(
        f.storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE role='assistant'").pluck().get())
      ).toBeNull()
      f.storage.check()
    }
  )

  it('cannot capture new quote identity from an ingress already scrubbed by the prior pruner', () => {
    const f = fixture()
    const image = f.seal()!
    expect(f.delivery.claim({ ...f.attempt, id: image.id })).not.toBeNull()
    expect(f.delivery.ack({ ...f.attempt, id: image.id, outcome: 'confirmed', nativeId: 'native-image' })).toBe(true)
    const claim = { ...f.attempt, id: f.delivery.resume(f.attempt)!.deliveries[0]!.id }
    // Ingress lies just before the cutoff; the assistant row and pending delivery lie after it.
    f.storage.tx((db) =>
      db
        .prepare('UPDATE web_photo_ingress SET created_at=? WHERE chat_id=?')
        .run(new Date(start - 86400001).toISOString(), f.attempt.chatId)
    )
    prunePriorRecords(f.storage, { retentionDays: 90, diagnosticsHours: 72, windowDays: 1 }, { now: f.now })
    expect(f.delivery.claim(claim)).toMatchObject({ kind: 'text', bubbles: [reply.confirmed] })
    const ack = {
      ...claim,
      outcome: 'confirmed' as const,
      textReceipts: [
        {
          nativeMid: 'native-text',
          bubbleIndex: 0,
          textSha256: createHash('sha256').update(reply.confirmed).digest('hex')
        }
      ]
    }
    expect(f.delivery.ack(ack)).toBe(true)
    expect(
      f.storage.read((db) => readVerifiedAssistantQuote(db, f.attempt.chatId, 'native-text', reply.confirmed, 0))
    ).toBeUndefined()
  })

  it('rejects incomplete, wrong or colliding text receipts without consuming the claimed send', () => {
    const f = fixture()
    const ack = claimedText(f)
    const [receipt] = ack.textReceipts
    for (const textReceipts of [
      [],
      [{ ...receipt!, bubbleIndex: 1 }],
      [{ ...receipt!, textSha256: '0'.repeat(64) }],
      [{ ...receipt!, nativeMid: f.attempt.mid }],
      [{ ...receipt!, nativeMid: 'native-image' }]
    ]) {
      expect(f.delivery.ack({ ...ack, textReceipts })).toBe(false)
    }
    expect(f.delivery.ack({ ...ack, outcome: 'unknown' })).toBe(false)
    expect(f.delivery.ack({ ...ack, senderId: 'other' })).toBe(false)
    expect(f.delivery.ack(ack)).toBe(true)
    expect(f.delivery.ack({ ...ack, textReceipts: undefined })).toBe(false)
  })

  it('settles a legacy helper ack without identity and never upgrades terminal evidence', () => {
    const f = fixture()
    const { textReceipts: _receipts, ...ack } = claimedText(f)
    expect(f.delivery.ack(ack)).toBe(true)
    expect(f.delivery.ack({ ...ack, nativeId: 'native-image' })).toBe(false)
    expect(f.delivery.ack(ack)).toBe(true)
    expect(f.delivery.ack({ ...ack, textReceipts: _receipts })).toBe(false)
    expect(
      f.storage.read((db) => readVerifiedAssistantQuote(db, f.attempt.chatId, 'native-text', reply.confirmed, 0))
    ).toBeUndefined()
  })

  it('rejects image-only nativeId on a pending text acknowledgement without consuming the claim', () => {
    const f = fixture()
    const { textReceipts: _receipts, ...ack } = claimedText(f)
    expect(f.delivery.ack({ ...ack, nativeId: 'native-image' })).toBe(false)
    expect(f.delivery.ack(ack)).toBe(true)
  })

  it('allows late transport settlement after forget but records no identity', () => {
    const f = fixture()
    const ack = claimedText(f)
    f.storage.tx((db) => forgetBarrier(db, f.attempt.chatId, f.now))
    expect(f.delivery.ack(ack)).toBe(true)
    expect(f.delivery.ack(ack)).toBe(true)
    expect(
      f.storage.read((db) => readVerifiedAssistantQuote(db, f.attempt.chatId, 'native-text', reply.confirmed, 1))
    ).toBeUndefined()
    expect(
      f.storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE role='assistant'").pluck().get())
    ).toBeNull()
  })

  it('clears native identity when an older core writes the same forget epoch barrier', () => {
    const f = fixture()
    expect(f.delivery.ack(claimedText(f))).toBe(true)
    f.storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO memory_cursor (chat_id,through_message_id,forget_epoch,updated_at)
      VALUES (?,2,1,?)`
        )
        .run(f.attempt.chatId, f.now().toISOString())
    )
    expect(
      f.storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE role='assistant'").pluck().get())
    ).toBeNull()
    expect(
      f.storage.read((db) => readVerifiedAssistantQuote(db, f.attempt.chatId, 'native-text', reply.confirmed, 1))
    ).toBeUndefined()
  })

  it('binds each confirmed native text bubble to the sole assistant reply by exact identity', () => {
    const f = fixture()
    const bubbles = ['Driver Kestrel finished fourth. 🏁', 'The second bubble.\nMore details.']
    const image = f.seal({ ...reply, confirmed: bubbles.join(`\n${BUBBLE_BREAK}\n`) })!
    expect(f.delivery.claim({ ...f.attempt, id: image.id })).not.toBeNull()
    expect(f.delivery.ack({ ...f.attempt, id: image.id, outcome: 'confirmed', nativeId: 'native-image' })).toBe(true)
    const item = f.delivery.resume(f.attempt)!.deliveries[0]!
    const claim = { ...f.attempt, id: item.id }
    expect(f.delivery.claim(claim)).toEqual({ ...item, bubbles })
    const textReceipts = bubbles.map((text, bubbleIndex) => ({
      nativeMid: `native-text-${bubbleIndex}`,
      bubbleIndex,
      textSha256: createHash('sha256').update(text).digest('hex')
    }))
    const read = (mid: string, text: string, chat = f.attempt.chatId) =>
      f.storage.read((db) => readVerifiedAssistantQuote(db, chat, mid, text, 0))
    expect(read('native-text-0', bubbles[0]!)).toBeUndefined()
    expect(f.delivery.ack({ ...claim, outcome: 'confirmed', textReceipts: textReceipts.slice(0, 1) })).toBe(false)
    expect(
      f.delivery.ack({
        ...claim,
        outcome: 'confirmed',
        textReceipts: textReceipts.map((receipt) => ({ ...receipt, nativeMid: 'duplicate' }))
      })
    ).toBe(false)
    expect(f.delivery.ack({ ...claim, outcome: 'confirmed', textReceipts })).toBe(true)
    const position = f.storage.read((db) =>
      db.prepare("SELECT id FROM session_message WHERE role='assistant'").pluck().get()
    )
    expect(read('native-text-0', bubbles[0]!)).toEqual({ position, turnId: f.attempt.turnId, text: bubbles[0] })
    expect(read('native-text-1', bubbles[1]!)).toEqual({ position, turnId: f.attempt.turnId, text: bubbles[1] })
    expect(read('native-text-0', bubbles[1]!)).toBeUndefined()
    expect(read('native-text-0', bubbles[0]! + ' ')).toBeUndefined()
    expect(
      f.storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE role='assistant'").pluck().get())
    ).toBeNull()
    expect(read('native-text-0', bubbles[0]!, 'foreign-chat')).toBeUndefined()
    expect(read('native-image', bubbles[0]!)).toBeUndefined()
    expect(f.delivery.ack({ ...claim, outcome: 'confirmed', textReceipts })).toBe(true)
    expect(f.delivery.ack({ ...claim, outcome: 'confirmed', textReceipts: [...textReceipts].reverse() })).toBe(false)
    f.storage.check()
  })

  it('exposes the prepared image only once and closes on positive native evidence', () => {
    const f = fixture()
    expect(f.content()).toBeUndefined()
    const descriptor = f.seal()
    expect(descriptor).toMatchObject({ kind: 'image' })
    expect(f.seal()).toBeNull()
    if (!descriptor) throw new Error('missing photo')
    const claim = { ...f.attempt, id: descriptor.id }
    expect(f.delivery.resume(f.attempt)).toMatchObject({ phase: 'prepared', deliveries: [descriptor] })
    expect(f.delivery.claim({ ...claim, senderId: 'other' })).toBeNull()
    expect(f.delivery.claim(claim)).toEqual({
      ...descriptor,
      mime: 'image/png',
      sha256: f.file.sha256,
      base64: f.data.toString('base64')
    })
    expect(f.delivery.claim(claim)).toBeNull()
    expect(f.delivery.ack({ ...claim, outcome: 'confirmed' })).toBe(false)
    expect(f.delivery.ack({ ...claim, outcome: 'confirmed', nativeId: 'accepted-1' })).toBe(true)
    expect(f.delivery.ack({ ...claim, outcome: 'confirmed', nativeId: 'accepted-1' })).toBe(true)
    expect(f.delivery.ack({ ...claim, outcome: 'confirmed', nativeId: 'different' })).toBe(false)
    expect(f.content()).toBe(reply.confirmed)
    const final = f.delivery.resume(f.attempt)!
    expect(final.phase).toBe('final')
    expect(final.deliveries).toHaveLength(1)
    expect(final.deliveries[0]?.kind).toBe('text')
    const text = final.deliveries[0]!
    expect(f.delivery.claim({ ...f.attempt, id: text.id })).toEqual({ ...text, bubbles: [reply.confirmed] })
    expect(f.delivery.claim({ ...f.attempt, id: text.id })).toBeNull()
    expect(f.content()).toBe(reply.confirmed)
    f.storage.check()
  })

  it('retains the factual text when disabled before claim, without issuing image bytes', () => {
    const f = fixture()
    const image = f.seal()!
    f.disable()
    expect(f.delivery.claim({ ...f.attempt, id: image.id })).toBeNull()
    expect(f.delivery.resume(f.attempt)!.phase).toBe('final')
    expect(f.content()).toBe(reply.unsent)
    const text = f.delivery.resume(f.attempt)!.deliveries[0]!
    expect(f.delivery.claim({ ...f.attempt, id: text.id })).toMatchObject({ kind: 'text' })
  })

  it.each(['publish', 'claim'])('refuses to %s an image whose stored plan lost its fence', (stage) => {
    const f = fixture()
    const image = stage === 'claim' ? f.seal() : null
    f.storage.tx((db) => {
      db.prepare('UPDATE web_photo_ingress SET subject_evidence=NULL WHERE inbound_mid=?').run(f.attempt.mid)
    })
    if (stage === 'publish') expect(f.seal()).toBeNull()
    else {
      expect(image).not.toBeNull()
      expect(f.delivery.claim({ ...f.attempt, id: image!.id })).toBeNull()
    }
  })

  it('does not dispatch final text when the member loses reply permission', () => {
    const f = fixture()
    const image = f.seal()!
    f.removeSender()
    expect(f.delivery.claim({ ...f.attempt, id: image.id })).toBeNull()
    const text = f.delivery.resume(f.attempt)!.deliveries[0]!
    expect(f.delivery.claim({ ...f.attempt, id: text.id })).toBeNull()
    expect(f.delivery.resume(f.attempt)!.deliveries).toEqual([])
  })

  it('retries a transient failed final close from the same sealed checkpoint', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      const image = f.seal()!
      expect(f.delivery.claim({ ...f.attempt, id: image.id })).not.toBeNull()
      const tx = vi.spyOn(f.storage, 'tx').mockImplementationOnce(() => {
        throw new Error('fixture write failure')
      })
      f.advance(12_000)
      await vi.advanceTimersByTimeAsync(12_000)
      expect(f.content()).toBeUndefined()
      tx.mockRestore()
      await vi.advanceTimersByTimeAsync(250)
      expect(f.content()).toBe(reply.uncertain)
      expect(f.delivery.claim({ ...f.attempt, id: image.id })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('recovers an interrupted ambiguous native attempt as unknown without another image', () => {
    const f = fixture()
    const image = f.seal()!
    expect(f.delivery.claim({ ...f.attempt, id: image.id })).not.toBeNull()
    recoverPhotoCheckpoints(f.storage, f.now)
    expect(f.content()).toBe(reply.uncertain)
    expect(f.delivery.claim({ ...f.attempt, id: image.id })).toBeNull()
    expect(f.delivery.ack({ ...f.attempt, id: image.id, outcome: 'confirmed', nativeId: 'late-accepted' })).toBe(true)
    expect(f.content()).toBe(reply.uncertain)
    expect(f.delivery.resume(f.attempt)!.deliveries.every((x) => x.kind !== 'image')).toBe(true)
  })

  it('retires unclaimed image on timeout, and old readers cannot take owned text or image', () => {
    const f = fixture()
    const image = f.seal()!
    const old = createStandaloneDeliveryLedger(f.storage, {
      currentRoute: () => f.attempt.routeId,
      now: f.now,
      filesDir: f.filesDir,
      mayDeliverDocument: () => true
    })
    expect(old.claim({ ...f.attempt, id: image.id })).toBeNull()
    f.advance(12_001)
    expect(f.delivery.resume(f.attempt)!.phase).toBe('final')
    expect(f.content()).toBe(reply.unsent)
    const text = f.delivery.resume(f.attempt)!.deliveries[0]!
    expect(old.claim({ ...f.attempt, id: text.id })).toBeNull()
    expect(old.ack({ ...f.attempt, id: image.id, outcome: 'confirmed' })).toBe(false)
    expect(f.delivery.claim({ ...f.attempt, id: image.id })).toBeNull()
  })
})
