import { describe, expect, it } from 'vitest'
import { BUBBLE_BREAK } from '../../src/gateway/response.js'
import { forgetBarrier } from '../../src/memory/store.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { acceptAssistantTextEvidence, captureAssistantTextClaim } from '../../src/storage/assistant-quote.js'
import { admitPhotoIngress, authoredHash, readPhotoRequest } from '../../src/storage/web-photo.js'
import {
  cancelPendingPhoto,
  confirmedPhotoSubject,
  savePhotoClarification,
  scopedPhotoDialogue,
  scopedPhotoResolutionDialogue,
  verifySelectedPhotoClarification,
  verifySelectedPhotoContext,
  verifySelectedPhotoRetry
} from '../../src/turn/photo-context.js'
import type { AuthorizedPhotoPlan } from '../../src/turn/photo-resolution-types.js'
import { resolveSelectedFrozenPhotoRetry, resolveSelectedPhotoClarification } from '../../src/turn/photo-resolver.js'
import { storeUserMessage } from '../../src/turn/window.js'
import { tmpStorage } from '../support/tmp.js'

type Quote = { id?: string; text: string; ofAira: boolean }
const history = { historyEnabled: true, maxMessages: 40, windowDays: 30 }

function fixture() {
  const storage = tmpStorage()
  const { chatId } = ensureChat(storage, { waId: 'fake-chat@lid', type: 'dm' })
  setChatStatus(storage, { chatId, status: 'active', actor: 'test' })
  const now = () => new Date('2026-01-01T00:00:00Z')
  const attempt = { chatId, mid: 'new', senderId: 'member-a', routeId: 'route-a', turnId: 'turn-a', fence: 'fence-a' }
  const add = (mid: string, text: string, verified: boolean, quote?: Quote, senderId = attempt.senderId) => {
    if (verified)
      admitPhotoIngress(
        storage,
        { ...attempt, mid, senderId, evidenceHash: 'a'.repeat(64) },
        { kind: 'pass', authoredText: text, ...(quote ? { quote } : {}) },
        now
      )
    storage.tx((db) => storeUserMessage(db, { chatId, mid, senderId, content: text, ...(quote ? { quote } : {}) }, now))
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
  const select = (quote: Quote | undefined, text = 'Show me her.', selectedClarificationOriginMid?: string) => {
    const selected = { ...attempt, mid: 'selected' }
    admitPhotoIngress(
      storage,
      { ...selected, evidenceHash: 'c'.repeat(64) },
      {
        kind: 'owned',
        origin: 'natural',
        text,
        actionText: text,
        deadline: '2026-01-01T00:00:45.000Z',
        ...(selectedClarificationOriginMid
          ? {
              selectedClarificationOriginMid,
              gateKind: 'clarification_candidate' as const,
              intent: 'ambiguous' as const
            }
          : {}),
        ...(quote ? { quote } : {})
      },
      now
    )
    return (limits = history, clock = now) =>
      storage.read((db) => scopedPhotoResolutionDialogue(db, selected, text, limits, clock))
  }
  return { storage, attempt, now, scope, add, select }
}
function ownedReply(
  f: ReturnType<typeof fixture>,
  extraInbound = false,
  confirm = true,
  firstBubble = 'She appears in the storybook.',
  request = 'Show me a picture of that driver.',
  owner: Partial<Pick<ReturnType<typeof fixture>['attempt'], 'chatId' | 'routeId' | 'senderId'>> = {}
) {
  const binding = { ...f.attempt, ...owner, mid: 'origin', turnId: 'origin-turn' }
  const bubbles = [firstBubble, 'Unselected bubble.']
  admitPhotoIngress(
    f.storage,
    { ...binding, evidenceHash: 'd'.repeat(64) },
    {
      kind: 'owned',
      origin: 'natural',
      text: request,
      deadline: '2026-01-01T00:00:45.000Z',
      quote: { id: 'prior', text: 'Driver Kestrel', ofAira: false }
    },
    f.now
  )
  f.storage.tx((db) => {
    const at = f.now().toISOString()
    db.prepare(
      "INSERT INTO turn(turn_id,chat_id,sender_id,kind,state,stage,received_at,ended_at) VALUES (?,?,?,'reply','delivered','reply',?,?)"
    ).run(binding.turnId, binding.chatId, binding.senderId, at, at)
    db.prepare("UPDATE inbound_message SET turn_id=?,state='answered',closed_at=? WHERE chat_id=? AND mid=?").run(
      binding.turnId,
      at,
      binding.chatId,
      binding.mid
    )
    db.prepare('UPDATE session_message SET turn_id=? WHERE chat_id=? AND mid=?').run(
      binding.turnId,
      binding.chatId,
      binding.mid
    )
    db.prepare('UPDATE web_photo_ingress SET attempt_turn_id=? WHERE chat_id=? AND inbound_mid=?').run(
      binding.turnId,
      binding.chatId,
      binding.mid
    )
    if (extraInbound) {
      db.prepare(
        "INSERT INTO inbound_message(chat_id,mid,sender_id,state,turn_id,received_at,closed_at) VALUES (?,?,?,'answered',?,?,?)"
      ).run(binding.chatId, 'prior', binding.senderId, binding.turnId, at, at)
      db.prepare("UPDATE session_message SET turn_id=? WHERE chat_id=? AND mid='prior'").run(
        binding.turnId,
        binding.chatId
      )
    }
    db.prepare("INSERT INTO session_message(chat_id,turn_id,role,content,created_at) VALUES (?,?,'assistant',?,?)").run(
      binding.chatId,
      binding.turnId,
      bubbles.join(`
${BUBBLE_BREAK}
`),
      at
    )
    db.prepare(
      `INSERT INTO standalone_delivery(delivery_id,route_id,chat_id,inbound_mid,turn_id,position,kind,state,
        created_at,expires_at,claimed_at) VALUES ('text-delivery',?,?,?,?,0,'text','claimed',?,?,?)`
    ).run(binding.routeId, binding.chatId, binding.mid, binding.turnId, at, at, at)
    captureAssistantTextClaim(db, 'text-delivery', bubbles)
    if (confirm) {
      expect(
        acceptAssistantTextEvidence(
          db,
          'text-delivery',
          bubbles.map((text, bubbleIndex) => ({
            nativeMid: 'native-bubble-' + bubbleIndex,
            bubbleIndex,
            textSha256: authoredHash(text)
          }))
        )
      ).toBe(true)
      db.prepare(
        "UPDATE standalone_delivery SET state='confirmed',finished_at=? WHERE delivery_id='text-delivery'"
      ).run(at)
    }
  })
  return { request, quote: { id: 'native-bubble-0', text: bubbles[0]!, ofAira: true } }
}

describe('pre-intake photo subject context', () => {
  it('includes verified same-chat dialogue, not unverified or context-disabled passages', () => {
    const f = fixture()
    expect(f.scope(null).passages.map((p) => p.text)).toEqual(['Driver Kestrel'])
    expect(f.scope(null, false).passages).toEqual([])
    f.storage.tx((db) => forgetBarrier(db, f.attempt.chatId, f.now))
    expect(f.scope(null).passages).toEqual([])
  })
  it('does not pin a quote by text alone in the legacy subject scope', () => {
    const f = fixture()
    const binding = { ...f.attempt, mid: 'selected' }
    f.select({ id: 'nonexistent', text: 'Driver Kestrel', ofAira: false })
    const scope = f.storage.read((db) =>
      scopedPhotoDialogue(db, binding, readPhotoRequest(db, binding)!, null, history, f.now)
    )
    expect(scope.mode).toBe('prior')
    expect(scope.passages.every((p) => p.kind === 'prior')).toBe(true)
  })
  it('does not pin a substituted exact current quote in the legacy subject scope', () => {
    const f = fixture()
    const binding = { ...f.attempt, mid: 'selected' }
    f.select({ id: 'unverified', text: 'Driver Falcon', ofAira: false })
    f.storage.tx((db) =>
      db
        .prepare("UPDATE session_message SET quote='Driver Kestrel',quote_mid='prior' WHERE chat_id=? AND mid=?")
        .run(binding.chatId, binding.mid)
    )
    const scope = f.storage.read((db) =>
      scopedPhotoDialogue(db, binding, readPhotoRequest(db, binding)!, null, history, f.now)
    )
    expect(scope.mode).toBe('prior')
    expect(scope.passages.every((p) => p.kind === 'prior')).toBe(true)
  })
  it('pins a verified current quote but not an older current row with missing quote evidence', () => {
    const f = fixture()
    const binding = { ...f.attempt, mid: 'selected' }
    f.select({ id: 'prior', text: 'Driver Kestrel', ofAira: false })
    const scope = () =>
      f.storage.read((db) => scopedPhotoDialogue(db, binding, readPhotoRequest(db, binding)!, null, history, f.now))
    expect(scope().mode).toBe('quoted')
    expect(scope().passages.map((p) => p.text)).toEqual(['Driver Kestrel'])
    f.storage.tx((db) =>
      db
        .prepare('UPDATE web_photo_ingress SET quote_hash=NULL WHERE chat_id=? AND inbound_mid=?')
        .run(binding.chatId, binding.mid)
    )
    expect(scope().mode).toBe('prior')
    expect(scope().passages).toContainEqual(expect.objectContaining({ kind: 'prior', text: 'Driver Kestrel' }))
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
  it('does not trust a substituted exact current quote at replay', () => {
    const f = fixture()
    const visual = 'Show me a picture of Duchess Moth.'
    f.add('visual', visual, true)
    const read = f.select({ id: 'prior', text: 'Driver Kestrel', ofAira: false }, 'Try that again.')
    f.storage.tx((db) =>
      db
        .prepare("UPDATE session_message SET quote=?,quote_mid='visual' WHERE chat_id=? AND mid='selected'")
        .run(visual, f.attempt.chatId)
    )
    expect(read().quotedRetry).toBeUndefined()
    expect(read().passages.filter((p) => p.kind === 'quote')).toEqual([])
  })

  it('keeps a three-hop verified quote chain in selection order, without duplicate prior rows', () => {
    const f = fixture()
    f.add('chain-1', 'First link', true, { id: 'prior', text: 'Driver Kestrel', ofAira: false })
    f.add('chain-2', 'Second link', true, { id: 'chain-1', text: 'First link', ofAira: false })
    f.add('chain-3', 'Third link', true, { id: 'chain-2', text: 'Second link', ofAira: false })
    const read = f.select({ id: 'chain-3', text: 'Third link', ofAira: false })
    expect(
      read()
        .passages.filter((p) => p.kind === 'quote')
        .map((p) => p.text)
    ).toEqual(['Third link', 'Second link', 'First link'])
    expect(
      read()
        .passages.filter((p) => p.kind === 'prior')
        .map((p) => p.text)
    ).toEqual(['Driver Kestrel', 'Show me what they look like'])
  })
  it('follows a confirmed native assistant bubble to its unique authored inbound and that inbound’s quote', () => {
    const f = fixture()
    const { request, quote } = ownedReply(f)
    const read = f.select(quote)
    expect(
      read()
        .passages.filter((p) => p.kind === 'quote')
        .map((p) => [p.role, p.text])
    ).toEqual([
      ['assistant', quote.text],
      ['user', request],
      ['user', 'Driver Kestrel']
    ])
    const selected = read()
    const [answer, topic] = selected.passages.filter((p) => p.kind === 'quote')
    expect(selected.selectedTopic).toEqual({ answerPosition: answer!.position, topicPosition: topic!.position })
    expect(
      read()
        .passages.filter((p) => p.kind === 'prior')
        .map((p) => p.text)
    ).toEqual(['Show me what they look like'])
    expect(
      read({ ...history, maxMessages: 1 })
        .passages.filter((p) => p.kind === 'quote')
        .map((p) => p.text)
    ).toEqual([quote.text])
    expect(read({ ...history, historyEnabled: false }).passages.map((p) => p.kind)).toEqual(['current'])
    expect(read({ ...history, maxMessages: 1 }).selectedTopic).toBeUndefined()
    expect(read(history, () => new Date('2026-02-01T00:00:00Z')).passages.map((p) => p.kind)).toEqual(['current'])
  })

  it('binds a bare selection to one live clarification and exactly the same verified exchange', () => {
    const f = fixture()
    const { quote } = ownedReply(
      f,
      false,
      true,
      'They climb trees and have long tails.',
      'Tell me about tree kangaroos.'
    )
    const origin = { ...f.attempt, mid: 'appearance-clarification' }
    const older = { ...origin, mid: 'older-clarification' }
    const text = 'What do they look like?'
    admitPhotoIngress(
      f.storage,
      { ...older, evidenceHash: 'e'.repeat(64) },
      {
        kind: 'owned',
        origin: 'natural',
        text,
        actionText: text,
        quote,
        deadline: '2026-01-01T00:00:45.000Z'
      },
      f.now
    )
    admitPhotoIngress(
      f.storage,
      { ...origin, evidenceHash: 'f'.repeat(64) },
      {
        kind: 'owned',
        origin: 'natural',
        text,
        actionText: text,
        quote,
        deadline: '2026-01-01T00:00:45.000Z'
      },
      f.now
    )
    const scope = f.scope(null)
    f.storage.tx((db) => {
      db.prepare("UPDATE web_photo_ingress SET resolution_state='clarify' WHERE chat_id=? AND inbound_mid=?").run(
        older.chatId,
        older.mid
      )
      db.prepare("UPDATE web_photo_ingress SET resolution_state='clarify' WHERE chat_id=? AND inbound_mid=?").run(
        origin.chatId,
        origin.mid
      )
      savePhotoClarification(db, origin, scope, f.now)
    })
    const selected = { ...f.attempt, mid: 'selected' }
    const verify = (binding = selected, selectedQuote = quote, limits = history, clock = f.now) =>
      f.storage.read((db) => verifySelectedPhotoClarification(db, binding, selectedQuote, limits, clock))
    const grant = verify()
    expect(grant).toMatchObject({ originMid: origin.mid, originPosition: expect.any(Number) })
    expect(verify({ ...selected, senderId: 'member-b' })).toBeUndefined()
    expect(verify({ ...selected, routeId: 'route-b' })).toBeUndefined()
    expect(verify(selected, { ...quote, id: 'different-native-bubble' })).toBeUndefined()
    expect(verify(selected, { ...quote, text: 'Different text' })).toBeUndefined()
    expect(verify(selected, { ...quote, ofAira: false })).toBeUndefined()
    expect(verify(selected, quote, { ...history, historyEnabled: false })).toBeUndefined()
    expect(verify(selected, quote, history, () => new Date('2026-01-01T00:11:00Z'))).toBeUndefined()
    const read = f.select(quote, 'This', origin.mid)
    expect(read().selectedClarification).toEqual(grant)
    // An earlier queued turn can publish a replacement while the selection waits.
    f.storage.tx((db) => savePhotoClarification(db, older, scope, f.now))
    expect(read().selectedClarification).toBeUndefined()
    f.storage.tx((db) => savePhotoClarification(db, origin, scope, f.now))
    expect(read().selectedClarification).toEqual(grant)
    const plan = resolveSelectedPhotoClarification(read(), { kind: 'clarification', originMid: origin.mid })
    expect(plan).toMatchObject({ decision: 'photo', continuation: { originMid: origin.mid } })
    // The frozen plan's same-current replay may read the consumed grant. A new request cannot.
    f.storage.tx((db) => {
      db.prepare(
        "UPDATE web_photo_ingress SET resolution_state='authorized',resolution_source='policy',requested_count=1,resolution_plan=? WHERE chat_id=? AND inbound_mid=?"
      ).run(JSON.stringify(plan), selected.chatId, selected.mid)
      // The successful turn also clears all older outstanding origins. Both get the same consumer.
      db.prepare('UPDATE web_photo_ingress SET continuation_consumed_by=? WHERE chat_id=? AND inbound_mid=?').run(
        selected.mid,
        older.chatId,
        older.mid
      )
      db.prepare('UPDATE web_photo_ingress SET continuation_consumed_by=? WHERE chat_id=? AND inbound_mid=?').run(
        selected.mid,
        origin.chatId,
        origin.mid
      )
      db.prepare('DELETE FROM web_photo_clarification WHERE chat_id=? AND sender_id=?').run(
        origin.chatId,
        origin.senderId
      )
    })
    expect(read().selectedClarification).toEqual(grant)
    expect(verify({ ...selected, mid: 'different-selection' })).toBeUndefined()
    f.storage.tx((db) => forgetBarrier(db, selected.chatId, f.now))
    expect(read().selectedClarification).toBeUndefined()
  })

  it('follows the verified inbound even when the selected assistant bubble contains only delivery narration', () => {
    const f = fixture()
    const { request, quote } = ownedReply(f, false, true, 'Here is a picture of her.')
    const scope = f.select(quote)()
    expect(scope.passages.filter((p) => p.kind === 'quote').map((p) => p.text)).toEqual([request, 'Driver Kestrel'])
    expect(scope.passages.some((p) => p.text.includes('Unselected bubble'))).toBe(false)
  })

  it('does not guess an inbound source when a selected assistant turn answered multiple messages', () => {
    const f = fixture()
    const { quote } = ownedReply(f, true)
    expect(
      f
        .select(quote)()
        .passages.filter((p) => p.kind === 'quote')
        .map((p) => p.text)
    ).toEqual([quote.text])
  })

  it.each([
    { id: 'missing-native', text: 'She appears in the storybook.', ofAira: true },
    { id: 'native-bubble-0', text: 'Unselected bubble.', ofAira: true },
    { id: 'native-bubble-0', text: 'She appears in the storybook.', ofAira: false }
  ])('rejects an assistant quote with mismatched native identity, content or role ($id, $text, $ofAira)', (quote) => {
    const f = fixture()
    ownedReply(f)
    expect(
      f
        .select(quote)()
        .passages.filter((p) => p.kind === 'quote')
    ).toEqual([])
  })

  it('does not use an assistant native quote before evidence is confirmed', () => {
    const f = fixture()
    const { quote } = ownedReply(f, false, false)
    // A raw session MID and matching prose do not prove that this native bubble was delivered.
    f.storage.tx((db) =>
      db
        .prepare("UPDATE session_message SET mid=?,content=? WHERE chat_id=? AND role='assistant'")
        .run(quote.id, quote.text, f.attempt.chatId)
    )
    const scope = f.select(quote)
    expect(scope().passages.filter((p) => p.kind === 'quote')).toEqual([])
  })

  it('requires each successive user quote’s exact identity and content', () => {
    const f = fixture()
    f.add('link', 'Which driver?', true, { id: 'prior', text: 'Driver Falcon', ofAira: false })
    const scope = f.select({ id: 'link', text: 'Which driver?', ofAira: false })()
    expect(scope.passages.filter((p) => p.kind === 'quote').map((p) => p.text)).toEqual(['Which driver?'])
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

function frozenRetryOrigin(f: ReturnType<typeof fixture>, origin = f.attempt, distractorCount = 14) {
  const text = 'Show me what they look like'
  const original = f.storage.read((db) => scopedPhotoResolutionDialogue(db, origin, text, history, f.now))
  const source = original.passages.find((p) => p.text === 'Driver Kestrel')!
  const current = original.passages.find((p) => p.kind === 'current')!
  const plan: AuthorizedPhotoPlan = {
    decision: 'photo',
    primary: {
      position: source.position,
      kind: source.kind,
      role: 'user',
      verbatim: 'Driver Kestrel',
      range: { start: 0, end: 14 },
      passageHash: authoredHash('Driver Kestrel')
    },
    intent: {
      position: current.position,
      kind: 'current',
      role: 'user',
      verbatim: text,
      range: { start: 0, end: [...text].length },
      passageHash: authoredHash(text)
    },
    depiction: 'photo',
    requestedCount: 1,
    replyMode: 'photo_only'
  }
  f.storage.tx((db) =>
    db
      .prepare(
        `UPDATE web_photo_ingress SET resolution_state='authorized',resolution_source='model',resolution_plan=?,
        requested_count=1,subject='Driver Kestrel',depiction='photo' WHERE chat_id=? AND inbound_mid=?`
      )
      .run(JSON.stringify(plan), origin.chatId, origin.mid)
  )
  for (let index = 0; index < distractorCount; index++) f.add('distractor-' + index, 'Unrelated topic ' + index, true)
  return { quote: { id: origin.mid, text, ofAira: false }, position: source.position, plan }
}

describe('selected photo retry', () => {
  const positive = 'Show me three pictures of a puffin.'
  const quote: Quote = { id: 'visual', text: positive, ofAira: false }
  const verify = (f: ReturnType<typeof fixture>, selected = quote, limits = history, clock = f.now) =>
    f.storage.read((db) => verifySelectedPhotoRetry(db, { ...f.attempt, mid: 'selected' }, selected, limits, clock))

  it('binds ingress and replay to the same verified authored request, not the latest photo topic', () => {
    const f = fixture()
    f.add('visual', positive, true)
    for (let index = 0; index < 14; index++) f.add('later-' + index, 'Unrelated topic ' + index, true)
    f.add('later', 'Show me a picture of a pelican.', true)
    const verified = verify(f)
    expect(verified).toEqual({ position: expect.any(Number) })
    const scope = f.select(quote, 'Try that again.')()
    expect(scope.quotedRetry).toEqual(verified)
    expect(scope.passages.filter((p) => p.kind === 'quote')).toMatchObject([
      { ...verified, text: positive, role: 'user' }
    ])
    expect(scope.passages.some((p) => p.kind === 'prior' && p.position === verified?.position)).toBe(false)
    expect(scope.passages.filter((p) => p.kind === 'prior')).toHaveLength(12)
    expect(verify(f, quote, { ...history, maxMessages: 12 })).toBeUndefined()
  })
  it('reserves an older frozen plan source for a verified selected retry within the prior budget', () => {
    const f = fixture()
    const { quote, position, plan } = frozenRetryOrigin(f)
    expect(f.storage.read((db) => readPhotoRequest(db, f.attempt)?.resolutionPlan)).toEqual(plan)
    const scope = f.select(quote, 'Try that again.')()
    expect(scope.quotedRetry).toBeDefined()
    expect(scope.passages.filter((p) => p.position === position)).toMatchObject([
      { kind: 'prior', role: 'user', text: 'Driver Kestrel' }
    ])
    expect(scope.passages.filter((p) => p.kind === 'quote').map((p) => p.text)).toEqual([quote.text])
    expect(scope.passages.filter((p) => p.kind === 'prior')).toHaveLength(12)
    expect(scope.passages.some((p) => p.text === 'Unrelated topic 13')).toBe(true)
    expect(resolveSelectedFrozenPhotoRetry(scope, plan)).toMatchObject({
      primary: { position, verbatim: 'Driver Kestrel' },
      requestedCount: plan.requestedCount
    })
  })

  it.each([0, 14])(
    'retains only independently verified original quote-chain spans with %i intervening messages',
    (distractorCount) => {
      const f = fixture()
      f.add('link-1', 'First link', true, { id: 'prior', text: 'Driver Kestrel', ofAira: false })
      f.add('link-2', 'Second link', true, { id: 'link-1', text: 'First link', ofAira: false })
      const origin = { ...f.attempt, mid: 'origin-frozen' }
      admitPhotoIngress(
        f.storage,
        { ...origin, evidenceHash: 'd'.repeat(64) },
        {
          kind: 'owned',
          origin: 'natural',
          text: 'Show me what they look like',
          deadline: '2026-01-01T00:00:45.000Z',
          quote: { id: 'link-2', text: 'Second link', ofAira: false }
        },
        f.now
      )
      const { quote, position, plan } = frozenRetryOrigin(f, origin, distractorCount)
      expect(plan.primary.kind).toBe('quote')
      const read = f.select(quote, 'Try that again.')
      const scope = read()
      expect(scope.passages.filter((p) => p.kind === 'quote').map((p) => p.text)).toEqual([
        quote.text,
        'Second link',
        'First link'
      ])
      expect(scope.passages.find((p) => p.position === position)).toMatchObject({
        kind: 'prior',
        text: 'Driver Kestrel'
      })
      expect(resolveSelectedFrozenPhotoRetry(scope, plan)).toBeDefined()
      f.storage.tx((db) =>
        db
          .prepare("UPDATE web_photo_ingress SET quote_hash=NULL WHERE chat_id=? AND inbound_mid='link-1'")
          .run(f.attempt.chatId)
      )
      const revoked = read()
      expect(revoked.quotedRetry).toEqual(scope.quotedRetry)
      expect(revoked.passages.some((p) => p.position === position)).toBe(false)
      expect(resolveSelectedFrozenPhotoRetry(revoked, plan)).toBeUndefined()
    }
  )

  it('does not reserve frozen sources outside the retained window or without history', () => {
    const f = fixture()
    const { quote, position, plan } = frozenRetryOrigin(f)
    const read = f.select(quote, 'Try that again.')
    const limited = read({ ...history, maxMessages: 15 })
    expect(limited.quotedRetry).toBeDefined()
    expect(limited.passages.some((p) => p.position === position)).toBe(false)
    expect(resolveSelectedFrozenPhotoRetry(limited, plan)).toBeUndefined()
    expect(read({ ...history, historyEnabled: false }).passages.map((p) => p.kind)).toEqual(['current'])
  })

  it('does not reserve a frozen source with mismatching passage hashes', () => {
    const f = fixture()
    const { quote, position, plan } = frozenRetryOrigin(f)
    const altered = { ...plan, primary: { ...plan.primary, passageHash: authoredHash('Driver Falcon') } }
    f.storage.tx((db) =>
      db
        .prepare('UPDATE web_photo_ingress SET resolution_plan=? WHERE chat_id=? AND inbound_mid=?')
        .run(JSON.stringify(altered), f.attempt.chatId, f.attempt.mid)
    )
    const scope = f.select(quote, 'Try that again.')()
    expect(scope.quotedRetry).toBeDefined()
    expect(scope.passages.some((p) => p.position === position)).toBe(false)
    expect(resolveSelectedFrozenPhotoRetry(scope, altered)).toBeUndefined()
  })

  it('does not reserve a frozen plan whose original intent no longer matches the selected authored request', () => {
    const f = fixture()
    const { quote, position, plan } = frozenRetryOrigin(f)
    const altered = { ...plan, intent: { ...plan.intent!, passageHash: authoredHash('Unrelated request') } }
    f.storage.tx((db) =>
      db
        .prepare('UPDATE web_photo_ingress SET resolution_plan=? WHERE chat_id=? AND inbound_mid=?')
        .run(JSON.stringify(altered), f.attempt.chatId, f.attempt.mid)
    )
    const scope = f.select(quote, 'Try that again.')()
    expect(scope.quotedRetry).toBeDefined()
    expect(scope.passages.some((p) => p.position === position)).toBe(false)
    expect(resolveSelectedFrozenPhotoRetry(scope, altered)).toBeUndefined()
  })

  it('does not prioritize frozen plan sources for an ordinary new quote follow-up', () => {
    const f = fixture()
    const { quote, position } = frozenRetryOrigin(f)
    const scope = f.select(quote, 'Show me her.')()
    expect(scope.quotedRetry).toBeUndefined()
    expect(scope.passages.some((p) => p.position === position)).toBe(false)
  })

  it.each([
    { id: 'missing', text: positive, ofAira: false },
    { text: positive, ofAira: false },
    { id: 'visual', text: 'Show me two pictures of a puffin.', ofAira: false },
    { id: 'visual', text: positive, ofAira: true },
    { id: 'factual', text: 'What do puffins eat?', ofAira: false },
    { id: 'other-member', text: positive, ofAira: false },
    { id: 'unverified-visual', text: positive, ofAira: false }
  ])('does not grant retry authority for the wrong selection ($id, $text, $ofAira)', (selected) => {
    const f = fixture()
    f.add('visual', positive, true)
    f.add('factual', 'What do puffins eat?', true)
    f.add('other-member', positive, true, undefined, 'member-b')
    f.add('unverified-visual', positive, false)
    expect(verify(f, selected)).toBeUndefined()
    const scope = f.select(selected, 'Try that again.')()
    expect(scope.quotedRetry).toBeUndefined()
    expect(scope.passages.filter((p) => p.kind === 'quote')).toHaveLength(
      selected.id === 'factual' || selected.id === 'other-member' ? 1 : 0
    )
  })

  it('rejects foreign-chat quotes despite a matching authored hash and content', () => {
    const f = fixture()
    const { chatId } = ensureChat(f.storage, { waId: 'fixture-foreign@lid', type: 'dm' })
    admitPhotoIngress(
      f.storage,
      { ...f.attempt, chatId, mid: 'foreign-visual', evidenceHash: 'a'.repeat(64) },
      { kind: 'pass', authoredText: positive },
      f.now
    )
    f.storage.tx((db) =>
      storeUserMessage(
        db,
        {
          chatId,
          mid: 'foreign-visual',
          senderId: f.attempt.senderId,
          content: positive
        },
        f.now
      )
    )
    const selected = { ...quote, id: 'foreign-visual' }
    expect(verify(f, selected)).toBeUndefined()
    expect(
      f
        .select(selected, 'Try that again.')()
        .passages.filter((p) => p.kind === 'quote')
    ).toEqual([])
  })

  it('rejects exact quoted content when the stored authored hash does not match', () => {
    const f = fixture()
    f.add('visual', 'What do puffins eat?', true)
    f.storage.tx((db) =>
      db
        .prepare("UPDATE session_message SET content=? WHERE chat_id=? AND mid='visual'")
        .run(positive, f.attempt.chatId)
    )
    expect(verify(f)).toBeUndefined()
    const scope = f.select(quote, 'Try that again.')()
    expect(scope.quotedRetry).toBeUndefined()
    expect(scope.passages.filter((p) => p.kind === 'quote')).toEqual([])
  })

  it('rechecks cancellation, retained history and the current retry cue at replay', () => {
    const f = fixture()
    f.add('visual', positive, true)
    const next = () => new Date('2026-02-01T00:00:00Z')
    expect(verify(f, quote, { ...history, historyEnabled: false })).toBeUndefined()
    expect(verify(f, quote, { ...history, maxMessages: 0 })).toBeUndefined()
    expect(verify(f, quote, history, next)).toBeUndefined()
    const scope = f.select(quote, 'Try that again.')
    expect(scope({ ...history, historyEnabled: false }).quotedRetry).toBeUndefined()
    expect(scope(history, next).quotedRetry).toBeUndefined()
    f.add('later', 'Unrelated topic', true)
    f.storage.tx((db) =>
      db
        .prepare("UPDATE web_photo_ingress SET cancelled_at=? WHERE chat_id=? AND inbound_mid='visual'")
        .run(f.now().toISOString(), f.attempt.chatId)
    )
    expect(verify(f)).toBeUndefined()
    expect(scope().quotedRetry).toBeUndefined()
  })

  it('does not mark a selected visual request without a current explicit retry cue', () => {
    const f = fixture()
    f.add('visual', positive, true)
    expect(f.select(quote, 'Show me another one.')().quotedRetry).toBeUndefined()
  })

  it('does not renew a provisional factual show request as a photo', () => {
    const f = fixture()
    const factual = 'Show me the latest race results for Driver Kestrel.'
    f.add('visual', factual, true)
    const selected = { id: 'visual', text: factual, ofAira: false }
    expect(verify(f, selected)).toBeUndefined()
    expect(f.select(selected, 'Can you retry that again?')().quotedRetry).toBeUndefined()
  })

  it('renews a physical merchandise example request across clauses', () => {
    const f = fixture()
    const visual = 'Ok what about an Emberling figure? Looking to buy one. Show me some examples would u.'
    f.add('visual', visual, true)
    const selected = { id: 'visual', text: visual, ofAira: false }
    expect(verify(f, selected)).toEqual({ position: expect.any(Number) })
    expect(f.select(selected, 'Can you retry that again?')().quotedRetry).toBeDefined()
  })

  it('does not let a later message become selected retry evidence at replay', () => {
    const f = fixture()
    const scope = f.select(quote, 'Try that again.')
    f.add('visual', positive, true)
    expect(verify(f)).toBeUndefined()
    expect(scope().passages.filter((p) => p.kind === 'quote')).toEqual([])
    expect(scope().quotedRetry).toBeUndefined()
  })

  it('rejects old-epoch quote evidence even when its authored text is still present', () => {
    const f = fixture()
    f.add('visual', positive, true)
    f.storage.tx((db) => forgetBarrier(db, f.attempt.chatId, f.now))
    expect(verify(f)).toBeUndefined()
    const scope = f.select(quote, 'Try that again.')()
    expect(scope.quotedRetry).toBeUndefined()
    expect(scope.passages.map((p) => p.kind)).toEqual(['current'])
  })
})

describe('selected contextual photo item', () => {
  const text = 'And a couple of her plush toys?'
  const verify = (f: ReturnType<typeof fixture>, quote: Quote | undefined, limits = history, clock = f.now) =>
    f.storage.read((db) => verifySelectedPhotoContext(db, { ...f.attempt, mid: 'selected' }, quote, limits, clock))

  it('binds the contextual item cue to the original visual request through a verified assistant reply', () => {
    const f = fixture()
    const { quote, request } = ownedReply(
      f,
      false,
      true,
      'Here is a picture of her in the storybook.',
      'Can you show me a picture of the fictional character Duchess Moth?'
    )
    f.add('unrelated', 'Show me a picture of Baron Beetle.', true)
    const verified = verify(f, quote)
    expect(verified).toEqual({ position: expect.any(Number) })
    const scope = f.select(quote, text)()
    expect(scope.contextualPhoto).toEqual(verified)
    expect(scope.quotedRetry).toBeUndefined()
    expect(scope.passages.filter((p) => p.position === verified?.position)).toMatchObject([
      { kind: 'quote', role: 'user', text: request }
    ])
  })

  it('can follow a selected authored question to its earlier verified authored visual request', () => {
    const f = fixture()
    const request = 'Show me a picture of Duchess Moth.'
    f.add('visual', request, true)
    f.add('follow-up', 'Does she appear in the storybook?', true, { id: 'visual', text: request, ofAira: false })
    const quote = { id: 'follow-up', text: 'Does she appear in the storybook?', ofAira: false }
    const verified = verify(f, quote)
    expect(verified).toEqual({ position: expect.any(Number) })
    const scope = f.select(quote, text)()
    expect(scope.contextualPhoto).toEqual(verified)
    expect(scope.passages.find((p) => p.position === verified?.position)).toMatchObject({
      kind: 'quote',
      text: request
    })
  })

  it.each([
    { id: 'missing-native', text: 'She appears in the storybook.', ofAira: true },
    { id: 'native-bubble-0', text: 'Unselected bubble.', ofAira: true },
    { id: 'native-bubble-0', text: 'She appears in the storybook.', ofAira: false },
    undefined
  ])('does not grant context from an invalid or missing selection (%j)', (selected) => {
    const f = fixture()
    ownedReply(f)
    expect(verify(f, selected)).toBeUndefined()
    expect(f.select(selected, text)().contextualPhoto).toBeUndefined()
  })

  it('does not grant context from a visual request beyond the three-hop chain', () => {
    const f = fixture()
    const request = 'Show me a picture of Duchess Moth.'
    f.add('visual', request, true)
    f.add('link-1', 'First link', true, { id: 'visual', text: request, ofAira: false })
    f.add('link-2', 'Second link', true, { id: 'link-1', text: 'First link', ofAira: false })
    f.add('link-3', 'Third link', true, { id: 'link-2', text: 'Second link', ofAira: false })
    const quote = { id: 'link-3', text: 'Third link', ofAira: false }
    expect(verify(f, quote)).toBeUndefined()
    expect(f.select(quote, text)().contextualPhoto).toBeUndefined()
  })

  it('rejects a modified inbound request even when the selected assistant identity is still valid', () => {
    const f = fixture()
    const { quote } = ownedReply(f)
    f.storage.tx((db) =>
      db
        .prepare("UPDATE session_message SET content=? WHERE chat_id=? AND mid='origin'")
        .run('Show me a picture of an unrelated character.', f.attempt.chatId)
    )
    expect(verify(f, quote)).toBeUndefined()
    expect(f.select(quote, text)().contextualPhoto).toBeUndefined()
  })

  it('rejects a quote edge attached later to an admitted pass without quote evidence', () => {
    const f = fixture()
    const request = 'Show me a picture of Duchess Moth.'
    f.add('visual', request, true)
    f.add('follow-up', 'Does she appear in the storybook?', true)
    f.storage.tx((db) =>
      db
        .prepare("UPDATE session_message SET quote=?,quote_mid='visual' WHERE chat_id=? AND mid='follow-up'")
        .run(request, f.attempt.chatId)
    )
    const quote = { id: 'follow-up', text: 'Does she appear in the storybook?', ofAira: false }
    expect(verify(f, quote)).toBeUndefined()
    const scope = f.select(quote, text)()
    expect(scope.contextualPhoto).toBeUndefined()
    expect(scope.passages.filter((p) => p.kind === 'quote').map((p) => p.text)).toEqual([quote.text])
    expect(scope.passages).toContainEqual(expect.objectContaining({ kind: 'prior', text: request }))
  })

  it('rejects a substituted prior quote edge even when the replacement is an exact verified visual request', () => {
    const f = fixture()
    const request = 'Show me a picture of Duchess Moth.'
    f.add('visual', request, true)
    f.add('follow-up', 'Does she appear in the storybook?', true, {
      id: 'prior',
      text: 'Driver Kestrel',
      ofAira: false
    })
    f.storage.tx((db) =>
      db
        .prepare("UPDATE session_message SET quote=?,quote_mid='visual' WHERE chat_id=? AND mid='follow-up'")
        .run(request, f.attempt.chatId)
    )
    const quote = { id: 'follow-up', text: 'Does she appear in the storybook?', ofAira: false }
    expect(verify(f, quote)).toBeUndefined()
    const scope = f.select(quote, text)()
    expect(scope.contextualPhoto).toBeUndefined()
    expect(scope.passages.filter((p) => p.kind === 'quote').map((p) => p.text)).toEqual([quote.text])
  })

  it('does not traverse a modified quote from a verified assistant reply’s authored inbound', () => {
    const f = fixture()
    const request = 'Show me a picture of Duchess Moth.'
    f.add('visual', request, true)
    const { quote } = ownedReply(f, false, true, 'She appears in the storybook.', 'Which storybook is she in?')
    f.storage.tx((db) =>
      db
        .prepare("UPDATE session_message SET quote=?,quote_mid='visual' WHERE chat_id=? AND mid='origin'")
        .run(request, f.attempt.chatId)
    )
    expect(verify(f, quote)).toBeUndefined()
    const scope = f.select(quote, text)()
    expect(scope.contextualPhoto).toBeUndefined()
    expect(scope.passages.filter((p) => p.kind === 'quote').map((p) => p.text)).toEqual([
      quote.text,
      'Which storybook is she in?'
    ])
  })

  it('keeps a direct authored visual source usable without granting authority to its old unbound quote edge', () => {
    const f = fixture()
    const request = 'Show me a picture of Duchess Moth.'
    f.add('visual', request, true, { id: 'prior', text: 'Driver Kestrel', ofAira: false })
    f.storage.tx((db) =>
      db
        .prepare("UPDATE web_photo_ingress SET quote_hash=NULL WHERE chat_id=? AND inbound_mid='visual'")
        .run(f.attempt.chatId)
    )
    const quote = { id: 'visual', text: request, ofAira: false }
    const verified = verify(f, quote)
    expect(verified).toEqual({ position: expect.any(Number) })
    const scope = f.select(quote, text)()
    expect(scope.contextualPhoto).toEqual(verified)
    expect(scope.passages.filter((p) => p.kind === 'quote').map((p) => p.text)).toEqual([request])
  })

  it('does not treat an unrelated past photo request as selected context for a factual reply', () => {
    const f = fixture()
    const { quote } = ownedReply(f, false, true, 'She appears in the storybook.', 'Which storybook is she in?')
    expect(verify(f, quote)).toBeUndefined()
    expect(f.select(quote, text)().contextualPhoto).toBeUndefined()
  })

  it('does not guess which inbound request an assistant reply answers', () => {
    const f = fixture()
    const { quote } = ownedReply(f, true)
    expect(verify(f, quote)).toBeUndefined()
    expect(f.select(quote, text)().contextualPhoto).toBeUndefined()
  })

  it.each([{ senderId: 'member-b' }, { routeId: 'route-b' }])(
    'requires same-member and same-route visual context (%j)',
    (owner) => {
      const f = fixture()
      const { quote } = ownedReply(f, false, true, undefined, undefined, owner)
      expect(verify(f, quote)).toBeUndefined()
      expect(f.select(quote, text)().contextualPhoto).toBeUndefined()
    }
  )

  it('rejects a foreign-chat confirmed assistant quote', () => {
    const f = fixture()
    const { chatId } = ensureChat(f.storage, { waId: 'foreign-context@lid', type: 'dm' })
    const { quote } = ownedReply(f, false, true, undefined, undefined, { chatId })
    expect(verify(f, quote)).toBeUndefined()
    expect(f.select(quote, text)().contextualPhoto).toBeUndefined()
  })

  it('rechecks history limits and the original visual request at replay', () => {
    const f = fixture()
    const { quote } = ownedReply(f)
    const expired = () => new Date('2026-02-01T00:00:00Z')
    const noHistory = { ...history, historyEnabled: false }
    const noInbound = { ...history, maxMessages: 1 }
    expect(verify(f, quote, noHistory)).toBeUndefined()
    expect(verify(f, quote, noInbound)).toBeUndefined()
    expect(verify(f, quote, history, expired)).toBeUndefined()
    const scope = f.select(quote, text)
    expect(scope().contextualPhoto).toBeDefined()
    expect(scope(noHistory).contextualPhoto).toBeUndefined()
    expect(scope(noInbound).contextualPhoto).toBeUndefined()
    expect(scope(history, expired).contextualPhoto).toBeUndefined()
    f.storage.tx((db) =>
      db
        .prepare("UPDATE web_photo_ingress SET cancelled_at=? WHERE chat_id=? AND inbound_mid='origin'")
        .run(f.now().toISOString(), f.attempt.chatId)
    )
    expect(verify(f, quote)).toBeUndefined()
    expect(scope().contextualPhoto).toBeUndefined()
  })

  it('does not restore quote authority after a forget barrier', () => {
    const f = fixture()
    const { quote } = ownedReply(f)
    f.storage.tx((db) => forgetBarrier(db, f.attempt.chatId, f.now))
    expect(verify(f, quote)).toBeUndefined()
    expect(f.select(quote, text)().contextualPhoto).toBeUndefined()
  })

  it('requires a contextual current item cue at replay', () => {
    const f = fixture()
    const { quote } = ownedReply(f)
    expect(verify(f, quote)).toBeDefined()
    expect(f.select(quote, 'What are plush toys made of?')().contextualPhoto).toBeUndefined()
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
