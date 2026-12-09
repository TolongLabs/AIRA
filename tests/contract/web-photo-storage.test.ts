import { describe, expect, it } from 'vitest'
import { forgetBarrier } from '../../src/memory/store.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import type { Storage } from '../../src/storage/database.js'
import { openTurn, receiveInbound } from '../../src/storage/turns.js'
import {
  admitPhotoIngress,
  bindPreparedPhoto,
  claimPhotoAttempt,
  hasPhotoAuthority,
  persistPhotoResolution
} from '../../src/storage/web-photo.js'
import { scopedPhotoWindow } from '../../src/turn/photo-window.js'
import { claimPending, storeUserMessage } from '../../src/turn/window.js'
import { tmpStorage } from '../support/tmp.js'

const NOW = '2026-01-01T00:00:00.000Z'
const DEADLINE = '2026-01-01T00:00:45.000Z'

function fixture() {
  const storage = tmpStorage()
  const { chatId } = ensureChat(storage, { waId: 'fixture@lid', type: 'dm' })
  setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' })
  const senderId = 'fixture-member'
  function receive(mid: string) {
    receiveInbound(storage, {
      chatId,
      mid,
      senderId,
      onNew: (db) => storeUserMessage(db, { chatId, mid, senderId, content: 'fixture request' })
    })
  }
  function open(mid: string, turnId: string) {
    openTurn(storage, { chatId, senderId, turnId, kind: 'reply', mids: [mid] })
  }
  return { storage, chatId, senderId, receive, open }
}
function own(storage: Storage, chatId: string, mid: string, senderId: string) {
  storage.tx((db) =>
    db
      .prepare(
        `INSERT INTO web_photo_ingress
         (chat_id, inbound_mid, sender_id, route_id, evidence_hash, disposition, origin, created_at, deadline, forget_epoch)
         VALUES (?, ?, ?, 'route-a', ?, 'owned', 'natural', ?, ?, 0)`
      )
      .run(chatId, mid, senderId, 'a'.repeat(64), NOW, DEADLINE)
  )
}

function image(storage: Storage, chatId: string, turnId: string, mid: string, id: string, position = 2) {
  return storage.tx((db) =>
    db
      .prepare(
        `INSERT INTO standalone_delivery
         (delivery_id, route_id, chat_id, inbound_mid, turn_id, position, kind, file_sha256,
          web_photo_receipt_id, state, created_at, expires_at)
         VALUES (?, 'route-a', ?, ?, ?, ?, 'document', ?, 'receipt-a', 'pending', ?, ?)`
      )
      .run(id, chatId, mid, turnId, position, 'a'.repeat(64), NOW, DEADLINE)
  )
}

describe('requested image schema and ownership', () => {
  it('adds one logical image per native MID, even across distinct attempts', () => {
    const { storage, chatId, senderId, receive, open } = fixture()
    receive('photo')
    open('photo', 'turn-a')
    receive('other')
    open('other', 'turn-b')
    own(storage, chatId, 'photo', senderId)
    expect(image(storage, chatId, 'turn-a', 'photo', 'image-a').changes).toBe(1)
    expect(() => image(storage, chatId, 'turn-b', 'photo', 'image-b')).toThrow(/UNIQUE/)
    expect(() => image(storage, chatId, 'turn-b', 'other', 'wrong-position', 1)).toThrow(/CHECK/)
    expect(() =>
      storage.tx((db) =>
        db.prepare("UPDATE standalone_delivery SET report_receipt_id = 'report-a' WHERE delivery_id = 'image-a'").run()
      )
    ).toThrow(/CHECK/)
    storage.check()
  })

  it('never merges a reserved photo MID into a later ordinary turn', () => {
    const { storage, chatId, senderId, receive, open } = fixture()
    receive('photo')
    own(storage, chatId, 'photo', senderId)
    receive('ordinary')
    open('ordinary', 'turn-ordinary')
    expect(storage.tx((db) => claimPending(db, chatId, 'turn-ordinary', 'ordinary'))).toBe(1)
    expect(
      storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE turn_id = 'turn-ordinary'").pluck().all())
    ).toEqual(['ordinary'])
  })
})

describe('native ingress bindings', () => {
  const clock = () => new Date(NOW)
  it('persists a pass without consuming ordinary ingress', () => {
    const { storage, chatId, senderId, receive } = fixture()
    const input = { chatId, mid: 'pass', senderId, routeId: 'route-a', evidenceHash: 'b'.repeat(64) }
    expect(admitPhotoIngress(storage, input, { kind: 'pass' }, clock)).toEqual({ kind: 'pass', fresh: true })
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM inbound_message').pluck().get())).toBe(0)
    expect(admitPhotoIngress(storage, input, { kind: 'pass' }, clock)).toEqual({ kind: 'pass', fresh: false })
    receive(input.mid)
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM session_message').pluck().get())).toBe(1)
  })

  it('binds owned events on first arrival and refuses changed evidence, sender or route', () => {
    const { storage, chatId, senderId } = fixture()
    const input = { chatId, mid: 'owned', senderId, routeId: 'route-a', evidenceHash: 'b'.repeat(64) }
    const decision = { kind: 'owned', origin: 'natural', deadline: DEADLINE, text: 'show the fixture' } as const
    expect(admitPhotoIngress(storage, input, decision, clock)).toEqual({ kind: 'owned', fresh: true })
    expect(admitPhotoIngress(storage, input, { kind: 'pass' }, clock)).toEqual({ kind: 'owned', fresh: false })
    for (const changed of [
      { ...input, senderId: 'other' },
      { ...input, routeId: 'route-b' },
      { ...input, evidenceHash: 'c'.repeat(64) }
    ]) {
      expect(admitPhotoIngress(storage, changed, decision, clock)).toEqual({ kind: 'conflict' })
    }
    expect(storage.read((db) => db.prepare('SELECT content FROM session_message').pluck().all())).toEqual([
      decision.text
    ])
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM inbound_message').pluck().get())).toBe(1)
  })

  it('does not take ownership of an event that entered the ordinary path earlier', () => {
    const { storage, chatId, senderId, receive } = fixture()
    receive('ordinary')
    const input = { chatId, mid: 'ordinary', senderId, routeId: 'route-a', evidenceHash: 'b'.repeat(64) }
    expect(
      admitPhotoIngress(storage, input, { kind: 'owned', origin: 'natural', deadline: DEADLINE, text: 'photo' }, clock)
    ).toEqual({ kind: 'conflict' })
  })
})

describe('isolated attempt fence', () => {
  const clock = () => new Date(NOW)
  it('claims the reserved MID alone and never by mismatched sender', () => {
    const { storage, chatId, senderId, receive } = fixture()
    receive('older')
    const input = { chatId, mid: 'owned', senderId, routeId: 'route-a', evidenceHash: 'b'.repeat(64) }
    admitPhotoIngress(
      storage,
      input,
      { kind: 'owned', origin: 'natural', text: 'show fixture', deadline: DEADLINE },
      clock
    )
    receive('newer')
    openTurn(
      storage,
      {
        turnId: 'turn-owned',
        chatId,
        senderId,
        kind: 'reply',
        mids: [input.mid],
        photoRouteId: input.routeId,
        also: (db) => {
          expect(claimPhotoAttempt(db, { ...input, senderId: 'other' }, 'turn-owned', 'fence-a', clock)).toBe(false)
          expect(claimPhotoAttempt(db, input, 'turn-owned', 'fence-a', clock)).toBe(true)
        }
      },
      clock
    )
    expect(
      storage.read((db) => db.prepare("SELECT mid FROM session_message WHERE turn_id = 'turn-owned'").pluck().all())
    ).toEqual(['owned'])
    expect(storage.read((db) => hasPhotoAuthority(db, input, 'turn-owned', 'fence-a', clock))).toBe(true)
    expect(storage.read((db) => hasPhotoAuthority(db, input, 'turn-owned', 'fence-b', clock))).toBe(false)
    storage.tx((db) => forgetBarrier(db, chatId, clock))
    expect(storage.read((db) => hasPhotoAuthority(db, input, 'turn-owned', 'fence-a', clock))).toBe(false)
  })
})

describe('exact preparation binding', () => {
  const clock = () => new Date(NOW)
  it('freezes one subject and binds only that attempt’s successful receipt', () => {
    const { storage, chatId, senderId } = fixture()
    const input = { chatId, mid: 'owned', senderId, routeId: 'route-a', evidenceHash: 'b'.repeat(64) }
    admitPhotoIngress(
      storage,
      input,
      { kind: 'owned', origin: 'natural', text: 'show fixture', deadline: DEADLINE },
      clock
    )
    openTurn(
      storage,
      {
        turnId: 'turn-owned',
        chatId,
        senderId,
        kind: 'reply',
        mids: [input.mid],
        photoRouteId: input.routeId,
        also: (db) => {
          expect(claimPhotoAttempt(db, input, 'turn-owned', 'fence-a', clock)).toBe(true)
        }
      },
      clock
    )
    const attempt = { ...input, turnId: 'turn-owned', fence: 'fence-a' }
    const sha256 = 'd'.repeat(64)
    const path = `dd/${sha256}.png`
    const prepared = { callId: 'call-a', receiptId: 'receipt-a', sha256 }
    storage.tx((db) => {
      const { fence } = scopedPhotoWindow(
        db,
        attempt,
        'show fixture',
        { historyEnabled: true, maxMessages: 40, windowDays: 1 },
        clock()
      )
      expect(
        persistPhotoResolution(
          db,
          attempt,
          { decision: 'photo', subject: 'Fixture subject', count: 1, source: 'forced' },
          clock,
          fence
        )
      ).toBe(true)
      expect(
        persistPhotoResolution(
          db,
          attempt,
          { decision: 'photo', subject: 'Other subject', count: 1, source: 'forced' },
          clock,
          fence
        )
      ).toBe(false)
      db.prepare("INSERT INTO file (sha256,path,bytes,kind,created_at) VALUES (?, ?, 100, 'photo', ?)").run(
        sha256,
        path,
        NOW
      )
      db.prepare(
        "INSERT INTO tool_result (call_id,turn_id,chat_id,tool,result,created_at) VALUES (?, ?, ?, 'send_photo', ?, ?)"
      ).run(prepared.callId, attempt.turnId, chatId, JSON.stringify({ ok: true, data: { prepared: true } }), NOW)
      db.prepare(
        "INSERT INTO receipt (receipt_id,call_id,turn_id,chat_id,tool,kind,target,state,created_at) VALUES (?, ?, ?, ?, 'send_photo', 'photo.found', ?, ?, ?)"
      ).run(
        prepared.receiptId,
        prepared.callId,
        attempt.turnId,
        chatId,
        sha256,
        JSON.stringify({ attachment: path }),
        NOW
      )
      expect(bindPreparedPhoto(db, { ...attempt, fence: 'stale' }, prepared, clock)).toBe(false)
      expect(bindPreparedPhoto(db, attempt, { ...prepared, receiptId: 'not-the-receipt' }, clock)).toBe(false)
      expect(bindPreparedPhoto(db, attempt, prepared, clock)).toBe(true)
      expect(bindPreparedPhoto(db, attempt, prepared, clock)).toBe(false)
    })
    expect(
      storage.read((db) =>
        db.prepare('SELECT subject, preparation_call_id, preparation_receipt_id FROM web_photo_ingress').get()
      )
    ).toEqual({
      subject: 'Fixture subject',
      preparation_call_id: 'call-a',
      preparation_receipt_id: 'receipt-a'
    })
  })
})

describe('ordinary ingress cannot borrow owned photo work', () => {
  it('suppresses an ordinary retry or open, while allowing the same route and member to resume', () => {
    const clock = () => new Date(NOW)
    const { storage, chatId, senderId } = fixture()
    const input = { chatId, mid: 'owned', senderId, routeId: 'route-a', evidenceHash: 'b'.repeat(64) }
    admitPhotoIngress(
      storage,
      input,
      { kind: 'owned', origin: 'natural', text: 'show fixture', deadline: DEADLINE },
      clock
    )
    expect(receiveInbound(storage, input, clock)).toEqual({ status: 'dropped' })
    expect(receiveInbound(storage, { ...input, photoRouteId: 'route-b' }, clock)).toEqual({ status: 'dropped' })
    expect(receiveInbound(storage, { ...input, photoRouteId: input.routeId }, clock)).toEqual({ status: 'retry' })
    expect(() =>
      openTurn(storage, { chatId, senderId, turnId: 'ordinary', kind: 'reply', mids: [input.mid] }, clock)
    ).toThrow()
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM turn').pluck().get())).toBe(0)
  })
})

describe('private photo evidence retention', () => {
  it('forgets sealed variants, subject and clarification, without reopening a native claim', () => {
    const clock = () => new Date(NOW)
    const { storage, chatId, senderId, receive, open } = fixture()
    receive('photo')
    open('photo', 'turn-a')
    own(storage, chatId, 'photo', senderId)
    image(storage, chatId, 'turn-a', 'photo', 'image-a')
    storage.tx((db) => {
      db.prepare("UPDATE web_photo_ingress SET subject = 'Fixture subject', depiction = 'portrait'").run()
      db.prepare(
        `INSERT INTO web_photo_checkpoint (turn_id,chat_id,inbound_mid,created_at,dispatch_deadline,
        confirmed_reply,unsent_reply,uncertain_reply,close_metadata)
        VALUES ('turn-a',?,'photo',?,?,'private confirmed','private failed','private unknown','{}')`
      ).run(chatId, NOW, DEADLINE)
      db.prepare(
        `INSERT INTO web_photo_clarification (chat_id,sender_id,origin_mid,route_id,forget_epoch,expires_at,prompt,choices)
        VALUES (?,?,'photo','route-a',0,?,'private question','[]')`
      ).run(chatId, senderId, DEADLINE)
      forgetBarrier(db, chatId, clock)
    })
    expect(
      storage.read((db) => db.prepare('SELECT subject, depiction, cancelled_at FROM web_photo_ingress').get())
    ).toMatchObject({
      subject: null,
      depiction: null,
      cancelled_at: NOW
    })
    expect(
      storage.read((db) =>
        db.prepare('SELECT confirmed_reply, unsent_reply, uncertain_reply FROM web_photo_checkpoint').get()
      )
    ).not.toEqual({
      confirmed_reply: 'private confirmed',
      unsent_reply: 'private failed',
      uncertain_reply: 'private unknown'
    })
    expect(storage.read((db) => db.prepare('SELECT count(*) FROM web_photo_clarification').pluck().get())).toBe(0)
    expect(storage.read((db) => db.prepare('SELECT state, expires_at FROM standalone_delivery').get())).toEqual({
      state: 'pending',
      expires_at: NOW
    })
  })
})
