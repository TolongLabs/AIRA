import { expect, it } from 'vitest'
import { forgetBarrier } from '../../src/memory/store.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { closeTurn, openTurn } from '../../src/storage/turns.js'
import { admitPhotoIngress, authoredHash, claimPhotoAttempt, type PhotoQuote } from '../../src/storage/web-photo.js'
import { photoFenceValid, scopedPhotoWindow } from '../../src/turn/photo-window.js'
import { storeUserMessage } from '../../src/turn/window.js'
import { tmpStorage } from '../support/tmp.js'

const now = () => new Date('2026-01-01T00:00:00Z')
const limits = { historyEnabled: true, maxMessages: 40, windowDays: 1 }
const newest = 'Show me another photo.'

function fixture() {
  const storage = tmpStorage()
  const { chatId } = ensureChat(storage, { waId: 'photo-window-fixture', type: 'group' }, now)
  const foreign = ensureChat(storage, { waId: 'photo-window-other', type: 'group' }, now).chatId
  setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' }, now)
  const binding = { chatId, senderId: 'fixture-member', routeId: 'fixture-route' }

  function owned(mid: string, text: string, quote?: PhotoQuote) {
    const attempt = { ...binding, mid, turnId: 'turn-' + mid, fence: 'fence-' + mid }
    admitPhotoIngress(
      storage,
      { ...attempt, evidenceHash: authoredHash(mid) },
      {
        kind: 'owned',
        origin: 'natural',
        text,
        quote,
        deadline: '2026-01-01T00:01:00Z'
      },
      now
    )
    openTurn(
      storage,
      {
        ...attempt,
        kind: 'reply',
        mids: [mid],
        photoRouteId: attempt.routeId,
        also: (db) => {
          expect(claimPhotoAttempt(db, attempt, attempt.turnId, attempt.fence, now)).toBe(true)
        }
      },
      now
    )
    return attempt
  }

  function prior(mid: string, content: string, chat = chatId, verified = true) {
    if (verified)
      admitPhotoIngress(
        storage,
        { ...binding, chatId: chat, mid, evidenceHash: authoredHash(mid) },
        {
          kind: 'pass',
          authoredText: content
        },
        now
      )
    storage.tx((db) => storeUserMessage(db, { ...binding, chatId: chat, mid, content }, now))
  }
  return { storage, chatId, foreign, owned, prior }
}

it('keeps verified same-chat history before the current message and verifies the quote independently', () => {
  const { storage, foreign, owned, prior } = fixture()
  prior('historical', 'Tree kangaroos live in forests.')
  prior('foreign', 'Foreign chat', foreign)
  prior('unverified', 'Unverified body', undefined, false)
  const attempt = owned('current', newest, { id: 'historical', text: 'Tree kangaroos live in forests.', ofAira: false })
  prior('later', 'Later in the same chat')
  storage.read((db) => {
    const result = scopedPhotoWindow(db, attempt, newest, limits, now())
    expect(result.window).toEqual([{ role: 'member', text: 'Tree kangaroos live in forests.' }])
    expect(result.quote).toEqual(result.window[0])
    expect(photoFenceValid(db, attempt, result.fence)).toBe(true)
    expect(photoFenceValid(db, { ...attempt, chatId: foreign }, result.fence)).toBe(false)
    expect(photoFenceValid(db, { ...attempt, senderId: 'fixture-other' }, result.fence)).toBe(false)
    expect(scopedPhotoWindow(db, attempt, newest, { ...limits, historyEnabled: false }, now())).toEqual({
      newest,
      window: [],
      fence: { ...result.fence, historyEnabled: false }
    })
  })
  storage.tx((db) => {
    db.prepare("UPDATE session_message SET quote_mid='foreign',quote='Foreign chat' WHERE chat_id=? AND mid=?").run(
      attempt.chatId,
      attempt.mid
    )
    expect(scopedPhotoWindow(db, attempt, newest, limits, now()).quote).toBeUndefined()
  })
})

it('withdraws old messages, quote authority and the frozen cutoff after a forget epoch change', () => {
  const { storage, chatId, owned, prior } = fixture()
  prior('old', 'An old topic')
  const attempt = owned('old-current', newest, { id: 'old', text: 'An old topic', ofAira: false })
  const { fence } = storage.read((db) => scopedPhotoWindow(db, attempt, newest, limits, now()))
  storage.tx((db) => forgetBarrier(db, chatId, now))
  const current = owned('new-current', newest, { id: 'old', text: 'An old topic', ofAira: false })
  storage.read((db) => {
    expect(photoFenceValid(db, attempt, fence)).toBe(false)
    expect(scopedPhotoWindow(db, current, newest, limits, now())).toMatchObject({ window: [], newest })
    expect(scopedPhotoWindow(db, current, newest, limits, now()).quote).toBeUndefined()
  })
})

it('excludes an older assistant reply after a forget', () => {
  const { storage, chatId, owned } = fixture()
  const old = owned('old-inbound', 'Tell me about tree kangaroos.')
  const reply = 'Tree kangaroos live in forests.'
  expect(closeTurn(storage, { turnId: old.turnId, state: 'delivered', reply }, now)).toBe(true)
  const before = owned('before-forget', newest)
  expect(storage.read((db) => scopedPhotoWindow(db, before, newest, limits, now()).window)).toContainEqual({
    role: 'assistant',
    text: reply
  })
  storage.tx((db) => forgetBarrier(db, chatId, now))
  const after = owned('after-forget', newest)
  expect(storage.read((db) => scopedPhotoWindow(db, after, newest, limits, now()).window)).toEqual([])
})

it('shows only a natively confirmed subject and filters old delivery denials out of assistant prose', () => {
  const { storage, owned } = fixture()
  const origin = owned('origin', 'Show me a photo of Mount Fuji.')
  const time = now().toISOString()
  const denial = "I can't send a picture here. Mount Fuji is in Japan."
  expect(
    closeTurn(
      storage,
      {
        turnId: origin.turnId,
        state: 'delivered',
        reply: denial,
        also: (db) => {
          db.prepare(
            `UPDATE web_photo_ingress SET subject='Mount Fuji',depiction='photo',
        preparation_receipt_id='fixture-receipt',preparation_call_id='fixture-call',file_sha256=? WHERE inbound_mid=?`
          ).run('f'.repeat(64), origin.mid)
          db.prepare(
            `INSERT INTO standalone_delivery
        (delivery_id,route_id,chat_id,inbound_mid,turn_id,position,kind,file_sha256,web_photo_receipt_id,
          state,created_at,expires_at,claimed_at,finished_at)
        VALUES ('fixture-image',?,?,?,?,2,'document',?,'fixture-receipt','confirmed',?,?,?,?)`
          ).run(origin.routeId, origin.chatId, origin.mid, origin.turnId, 'f'.repeat(64), time, time, time, time)
        }
      },
      now
    )
  ).toBe(true)
  const attempt = owned('current', newest)
  storage.tx((db) => {
    const window = () => scopedPhotoWindow(db, attempt, newest, limits, now())
    expect(window().lastPhotoSubject).toBeUndefined()
    db.prepare("UPDATE standalone_delivery SET web_photo_native_id_hash=? WHERE delivery_id='fixture-image'").run(
      'a'.repeat(64)
    )
    expect(window().lastPhotoSubject).toBe('Mount Fuji')
    expect(window().window.at(-1)).toEqual({
      role: 'assistant',
      text: 'Mount Fuji is in Japan.',
      photoSubject: 'Mount Fuji'
    })
    expect(db.prepare("SELECT content FROM session_message WHERE role='assistant'").pluck().get()).toBe(denial)
  })
})
