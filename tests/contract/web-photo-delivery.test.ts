import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStandaloneDeliveryLedger } from '../../src/gateway/standalone-delivery.js'
import { createPhotoDelivery, recoverPhotoCheckpoints } from '../../src/gateway/web-photo-delivery.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { putFile } from '../../src/storage/files.js'
import { openTurn } from '../../src/storage/turns.js'
import {
  admitPhotoIngress,
  bindPreparedPhoto,
  claimPhotoAttempt,
  freezePhotoSubject
} from '../../src/storage/web-photo.js'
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
function fixture() {
  const storage = tmpStorage()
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
    senderId: 'member-a',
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
    photoMimes: () => ['image/jpeg', 'image/png']
  })
  cleanup.push(delivery.closeTimers)
  admitPhotoIngress(
    storage,
    { ...attempt, evidenceHash: 'a'.repeat(64) },
    {
      kind: 'owned',
      origin: 'natural',
      deadline,
      text: 'Which place? Send a photo of Driver Kestrel.'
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
        expect(
          freezePhotoSubject(db, attempt, { text: 'Driver Kestrel', depiction: 'portrait', evidence: {} }, now)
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
  const seal = () => delivery.publish(attempt, { ...reply, dispatchDeadline: new Date(start + 12_000).toISOString() })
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
