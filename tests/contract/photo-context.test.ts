import { describe, expect, it } from 'vitest'
import { forgetBarrier } from '../../src/memory/store.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { admitPhotoIngress, readPhotoRequest } from '../../src/storage/web-photo.js'
import {
  cancelPendingPhoto,
  confirmedPhotoSubject,
  savePhotoClarification,
  scopedPhotoDialogue,
  scopedPhotoResolutionDialogue
} from '../../src/turn/photo-context.js'
import { storeUserMessage } from '../../src/turn/window.js'
import { tmpStorage } from '../support/tmp.js'

function fixture() {
  const storage = tmpStorage()
  const { chatId } = ensureChat(storage, { waId: 'fake-chat@lid', type: 'dm' })
  setChatStatus(storage, { chatId, status: 'active', actor: 'test' })
  const now = () => new Date('2026-01-01T00:00:00Z')
  const attempt = { chatId, mid: 'new', senderId: 'member-a', routeId: 'route-a', turnId: 'turn-a', fence: 'fence-a' }
  const add = (mid: string, text: string, verified: boolean) => {
    if (verified)
      admitPhotoIngress(
        storage,
        { ...attempt, mid, evidenceHash: 'a'.repeat(64) },
        { kind: 'pass', authoredText: text },
        now
      )
    storage.tx((db) => storeUserMessage(db, { chatId, mid, senderId: attempt.senderId, content: text }, now))
  }
  add('prior', 'Driver Kestrel', true)
  add('unverified', 'Driver Falcon', false)
  admitPhotoIngress(
    storage,
    { ...attempt, evidenceHash: 'b'.repeat(64) },
    { kind: 'owned', origin: 'natural', text: 'Show me what they look like', deadline: '2026-01-01T00:00:45.000Z' },
    now
  )
  const scope = (target: string | null, historyEnabled = true) =>
    storage.read((db) =>
      scopedPhotoDialogue(
        db,
        attempt,
        readPhotoRequest(db, attempt)!,
        target,
        { historyEnabled, maxMessages: 40, windowDays: 30 },
        now
      )
    )
  return { storage, attempt, now, scope }
}
describe('pre-intake photo subject context', () => {
  it('includes verified same-chat dialogue, not unverified or context-disabled passages', () => {
    const f = fixture()
    expect(f.scope(null).passages.map((p) => p.text)).toEqual(['Driver Kestrel'])
    expect(f.scope(null, false).passages).toEqual([])
    f.storage.tx((db) => forgetBarrier(db, f.attempt.chatId, f.now))
    expect(f.scope(null).passages).toEqual([])
  })
  it('resolves a single-member pending confirmation only against retained exact source evidence', () => {
    const f = fixture()
    const scope = f.scope(null)
    f.storage.tx((db) => savePhotoClarification(db, f.attempt, scope, f.now))
    const get = (text: string, senderId = f.attempt.senderId) =>
      f.storage.read((db) => confirmedPhotoSubject(db, { ...f.attempt, senderId }, text, f.now))
    expect(get('Driver Kestrel')).toMatchObject({ originMid: 'new', subject: { text: 'Driver Kestrel' } })
    expect(get('Driver Falcon')).toBeUndefined()
    expect(get('Driver Kestrel', 'other')).toBeUndefined()
    expect(get('yes')).toBeUndefined()
    const limited = (historyEnabled: boolean, maxMessages: number, windowDays: number) =>
      f.storage.read((db) =>
        confirmedPhotoSubject(db, f.attempt, 'Driver Kestrel', f.now, { historyEnabled, maxMessages, windowDays })
      )
    expect(limited(false, 40, 30)).toBeUndefined()
    expect(limited(true, 1, 30)).toBeUndefined()
    f.storage.tx((db) => forgetBarrier(db, f.attempt.chatId, f.now))
    expect(get('Driver Kestrel')).toBeUndefined()
  })
})

describe('semantic resolver scope', () => {
  it('binds current action and exact quoted MID, keeps retained prior rows and ignores unverified rows', () => {
    const f = fixture()
    const text = 'Show me her.'
    admitPhotoIngress(
      f.storage,
      { ...f.attempt, mid: 'semantic', evidenceHash: 'c'.repeat(64) },
      {
        kind: 'owned',
        origin: 'natural',
        text,
        actionText: text,
        deadline: '2026-01-01T00:00:45.000Z',
        quote: { text: 'Driver Kestrel', id: 'prior', ofAira: false }
      },
      f.now
    )
    const attempt = { ...f.attempt, mid: 'semantic' }
    const read = (action = text, historyEnabled = true, maxMessages = 40) =>
      f.storage.read((db) =>
        scopedPhotoResolutionDialogue(db, attempt, action, { historyEnabled, maxMessages, windowDays: 30 }, f.now)
      )
    expect(read().passages.map((p) => [p.kind, p.text])).toEqual([
      ['prior', 'Driver Kestrel'],
      ['prior', 'Show me what they look like'],
      ['quote', 'Driver Kestrel'],
      ['current', text]
    ])
    expect(read('Show me him.').passages).toEqual([])
    expect(read(text, false).passages.map((p) => p.kind)).toEqual(['current'])
    expect(read(text, true, 1).passages.map((p) => p.kind)).toEqual(['prior', 'current'])
    f.storage.tx((db) => forgetBarrier(db, attempt.chatId, f.now))
    expect(read().passages).toEqual([])
  })
  it('allows delivered search-assisted assistant prose but not raw tool or undelivered text', () => {
    const f = fixture()
    const text = 'Show me her.'
    f.storage.tx((db) => {
      db.prepare(
        "INSERT INTO turn(turn_id,chat_id,sender_id,kind,state,stage,received_at,ended_at) VALUES (?,?,?,'reply','delivered','reply',?,?)"
      ).run('delivered', f.attempt.chatId, f.attempt.senderId, f.now().toISOString(), f.now().toISOString())
      db.prepare(
        "INSERT INTO inbound_message(chat_id,mid,sender_id,state,turn_id,received_at,closed_at) VALUES (?,?,?,'answered',?,?,?)"
      ).run(f.attempt.chatId, 'prior', f.attempt.senderId, 'delivered', f.now().toISOString(), f.now().toISOString())
      db.prepare("UPDATE session_message SET turn_id='delivered' WHERE chat_id=? AND mid='prior'").run(f.attempt.chatId)
      db.prepare(
        "INSERT INTO session_message(chat_id,turn_id,role,content,created_at) VALUES (?,'delivered','assistant',?,?)"
      ).run(f.attempt.chatId, '*Kestrel* won.\nThe photo is attached.\n_🔍 searched web_', f.now().toISOString())
    })
    admitPhotoIngress(
      f.storage,
      { ...f.attempt, mid: 'semantic', evidenceHash: 'd'.repeat(64) },
      {
        kind: 'owned',
        origin: 'natural',
        text,
        actionText: text,
        deadline: '2026-01-01T00:00:45.000Z'
      },
      f.now
    )
    const s = f.storage.read((db) =>
      scopedPhotoResolutionDialogue(
        db,
        { ...f.attempt, mid: 'semantic' },
        text,
        { historyEnabled: true, maxMessages: 40, windowDays: 30 },
        f.now
      )
    )
    expect(s.passages.filter((p) => p.role === 'assistant').map((p) => p.text)).toEqual(['Kestrel won.'])
  })
})

it('bounds the semantic history payload and reserves verified quote and current text', () => {
  const f = fixture()
  for (let index = 0; index < 30; index++) {
    const mid = 'retained-' + index
    const text = 'Public object ' + index + ' ' + 'description '.repeat(90)
    admitPhotoIngress(
      f.storage,
      { ...f.attempt, mid, evidenceHash: 'a'.repeat(64) },
      { kind: 'pass', authoredText: text },
      f.now
    )
    f.storage.tx((db) =>
      storeUserMessage(db, { chatId: f.attempt.chatId, mid, senderId: f.attempt.senderId, content: text }, f.now)
    )
  }
  const text = 'Show me her.'
  admitPhotoIngress(
    f.storage,
    { ...f.attempt, mid: 'semantic', evidenceHash: 'c'.repeat(64) },
    {
      kind: 'owned',
      origin: 'natural',
      text,
      actionText: text,
      deadline: '2026-01-01T00:00:45.000Z',
      quote: { text: 'Driver Kestrel', id: 'prior', ofAira: false }
    },
    f.now
  )
  const scope = f.storage.read((db) =>
    scopedPhotoResolutionDialogue(
      db,
      { ...f.attempt, mid: 'semantic' },
      text,
      { historyEnabled: true, maxMessages: 100, windowDays: 30 },
      f.now
    )
  )
  expect(scope.passages.filter((p) => p.kind === 'prior').length).toBeLessThanOrEqual(12)
  expect(scope.passages.reduce((sum, p) => sum + p.text.length, 0)).toBeLessThanOrEqual(12000)
  expect(scope.passages.find((p) => p.kind === 'quote')?.text).toBe('Driver Kestrel')
  expect(scope.passages.at(-1)?.text).toBe(text)
  expect(scope.passages.some((p) => p.text.startsWith('Public object 29 '))).toBe(true)
})

it('scrubs persisted resolution plan on cancellation', () => {
  const f = fixture()
  f.storage.tx((db) => {
    db.prepare('UPDATE web_photo_ingress SET resolution_plan=? WHERE chat_id=? AND inbound_mid=?').run(
      '{"decision":"clarify","reason":"missing_subject"}',
      f.attempt.chatId,
      f.attempt.mid
    )
    cancelPendingPhoto(db, f.attempt, f.now)
    expect(
      db
        .prepare('SELECT resolution_plan,cancelled_at FROM web_photo_ingress WHERE chat_id=? AND inbound_mid=?')
        .get(f.attempt.chatId, f.attempt.mid)
    ).toMatchObject({ resolution_plan: null, cancelled_at: f.now().toISOString() })
  })
})
