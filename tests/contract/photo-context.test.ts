import { describe, expect, it } from 'vitest'
import { forgetBarrier } from '../../src/memory/store.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { admitPhotoIngress, readPhotoRequest } from '../../src/storage/web-photo.js'
import { confirmedPhotoSubject, savePhotoClarification, scopedPhotoDialogue } from '../../src/turn/photo-context.js'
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
