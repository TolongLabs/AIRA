import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { expect, it, onTestFinished } from 'vitest'
import { createGatewayServer } from '../../src/gateway/server.js'
import { finishDeliveryRow } from '../../src/gateway/standalone-delivery.js'
import { createPhotoDelivery, issueOwnedFinal } from '../../src/gateway/web-photo-delivery.js'
import { createPhotoGateway } from '../../src/gateway/web-photo-gateway.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { pruneRecords } from '../../src/records/retention.js'
import { ensureChat, ensureSubject, setChatStatus } from '../../src/settings/chats.js'
import { writeParquet } from '../../src/storage/archive.js'
import { readVerifiedAssistantQuote } from '../../src/storage/assistant-quote.js'
import { closeTurn, openTurn, receiveInbound } from '../../src/storage/turns.js'
import {
  admitPhotoIngress,
  claimPhotoAttempt,
  type PhotoDecision,
  photoQuoteHash,
  photoQuoteIdentityHash
} from '../../src/storage/web-photo.js'
import type { TurnService } from '../../src/turn/pipeline.js'
import { claimPending, storeUserMessage } from '../../src/turn/window.js'
import {
  acceptAssistantTextEvidence as ack8496700,
  readVerifiedAssistantQuote as read8496700
} from '../fixtures/retention/8496700/assistant-quote.js'
import { pruneRecords as prune8496700 } from '../fixtures/retention/8496700/retention.js'
import { pruneRecords as prunePriorRecords } from '../fixtures/retention/cf09ec6/retention.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const routeId = '00000000-0000-4000-8000-000000000001'
const wire = {
  schemaVersion: 3,
  platform: 'whatsapp',
  profile: 'fixture',
  kind: 'group',
  chat: 'fixture-group',
  sender: 'fixture-member',
  mid: 'question',
  routeId
} as const
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const question = 'Tell me about the fixture.'
const source = '**Fixture** ' + '🌱'.repeat(492) + ' retained ending.'
const native = '*Fixture* ' + '🌱'.repeat(492) + ' retained ending.'
const preview = '*Fixture* ' + '🌱'.repeat(490)
const receipt = {
  ...wire,
  nativeMid: 'native-answer',
  bubbleIndex: 0,
  sourceSha256: sha(source),
  textSha256: sha(native),
  previewSha256: sha(preview)
}

async function fixture(legacy = true) {
  const storage = tmpStorage()
  let at = new Date('2030-01-03T12:00:00Z')
  const now = () => at
  const { chatId } = ensureChat(storage, { waId: wire.chat, type: wire.kind }, now)
  const senderId = ensureSubject(storage, wire.sender, now)
  setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' }, now)
  const binding = { chatId, senderId, routeId, mid: wire.mid }
  function pass() {
    admitPhotoIngress(
      storage,
      { ...binding, evidenceHash: sha(question) },
      { kind: 'pass', authoredText: question },
      now
    )
  }
  function answer(reply = source) {
    receiveInbound(
      storage,
      { ...binding, onNew: (db) => storeUserMessage(db, { ...binding, content: question }, now) },
      now
    )
    openTurn(
      storage,
      {
        ...binding,
        kind: 'reply',
        mids: [binding.mid],
        turnId: 'answer',
        also: (db) => claimPending(db, chatId, 'answer')
      },
      now
    )
    closeTurn(storage, { turnId: 'answer', state: 'delivered', reply }, now)
  }
  const delivery = createPhotoDelivery(storage, {
    filesDir: tmpDir(),
    currentRoute: () => routeId,
    mayDeliverPhoto: () => true,
    photoMimes: () => ['image/png'],
    now
  })
  const history = { windowDays: 2, now }
  const photoGateway = createPhotoGateway({
    storage,
    delivery,
    authenticated: (token) => token === 'Bearer test',
    authorized: (_token, route, profile) => route === routeId && profile === wire.profile,
    ...(legacy ? { ordinaryReceipt: history } : {}),
    admit: async () => 'conflict',
    resumeOwned: () => {
      throw new Error('unexpected resume')
    }
  })
  const server = createGatewayServer({
    turns: {} as TurnService,
    storage,
    photoGateway,
    ready: () => true,
    logger: createLogger({ module: 'fixture', level: 'error', sink: () => {} }),
    redactor: createRedactor()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    delivery.closeTimers()
  })
  function post(body: unknown = receipt, authorization = 'Bearer test', action = 'ordinary-text-receipt') {
    return fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v3/aira/photo/' + action, {
      method: 'POST',
      headers: { authorization },
      body: JSON.stringify(body)
    })
  }
  const read = (text: string, mid = receipt.nativeMid, chat = chatId, route = routeId) =>
    storage.read((db) => readVerifiedAssistantQuote(db, chat, mid, text, 0, route, now()))
  return {
    pass,
    answer,
    post,
    read,
    storage,
    binding,
    delivery,
    now,
    history,
    advance: (days: number) => {
      at = new Date(+at + days * 86400_000)
    }
  }
}

it('binds one ordinary native send and resolves its full body and Unicode marker preview to the retained source', async () => {
  const f = await fixture()
  f.pass()
  f.answer()
  const response = await f.post()
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ schemaVersion: 3, accepted: true })
  expect(f.read(native)).toMatchObject({ turnId: 'answer', text: source })
  expect(f.read(preview)).toEqual(f.read(native))
})

it('verifies the pretransport text when the configured sticker follows it in stored content', async () => {
  const f = await fixture()
  f.pass()
  const stored = source + '\nMEDIA:/fixture/characters/example/stickers/leaf.webp'
  f.answer(stored)
  expect((await f.post({ ...receipt, sourceSha256: sha(stored) })).status).toBe(409)
  expect((await f.post()).status).toBe(200)
  expect(f.read(preview)).toMatchObject({ text: source })
  expect(f.read(stored)).toBeUndefined()
})

it('binds only authenticated authored assistant quote IDs independently of their displayed preview', async () => {
  const f = await fixture()
  const quote = { id: receipt.nativeMid, ofAira: true, text: native }
  const store = (mid: string, decision: PhotoDecision) => {
    admitPhotoIngress(f.storage, { ...f.binding, mid, evidenceHash: sha(mid) }, decision, f.now)
    return f.storage.read((db) =>
      db
        .prepare('SELECT quote_hash,quote_identity_hash FROM web_photo_ingress WHERE chat_id=? AND inbound_mid=?')
        .get(f.binding.chatId, mid)
    )
  }
  expect(store('authored', { kind: 'pass', authoredText: question, quote })).toEqual({
    quote_hash: photoQuoteHash(quote),
    quote_identity_hash: photoQuoteIdentityHash({ ...quote, text: preview })
  })
  expect(store('unknown', { kind: 'pass', quote })).toEqual({ quote_hash: null, quote_identity_hash: null })
  expect(store('no-id', { kind: 'pass', authoredText: question, quote: { ofAira: true, text: native } })).toEqual({
    quote_hash: null,
    quote_identity_hash: null
  })
  const userQuote = { ...quote, ofAira: false }
  expect(store('user-quote', { kind: 'pass', authoredText: question, quote: userQuote })).toEqual({
    quote_hash: photoQuoteHash(userQuote),
    quote_identity_hash: null
  })
})

function quoting(f: Awaited<ReturnType<typeof fixture>>) {
  const quote = { id: receipt.nativeMid, text: preview, ofAira: true }
  const binding = { ...f.binding, mid: 'quoting' }
  admitPhotoIngress(
    f.storage,
    { ...binding, evidenceHash: sha(quote.text) },
    { kind: 'pass', authoredText: question, quote },
    f.now
  )
  f.storage.tx((db) => storeUserMessage(db, { ...binding, content: question, quote }, f.now))
}

it.each(['insert', 'update'])(
  'scrubs ordinary identity, copied quotes and ingress hashes on an old-core forget %s',
  async (mode) => {
    const f = await fixture()
    if (mode === 'update')
      f.storage.tx((db) =>
        db
          .prepare('INSERT INTO memory_cursor (chat_id,through_message_id,forget_epoch,updated_at) VALUES (?,0,0,?)')
          .run(f.binding.chatId, f.now().toISOString())
      )
    f.pass()
    f.answer()
    expect((await f.post()).status).toBe(200)
    quoting(f)
    f.storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO memory_cursor (chat_id,through_message_id,forget_epoch,updated_at)
    VALUES (?,0,1,?) ON CONFLICT(chat_id) DO UPDATE SET forget_epoch=forget_epoch+1`
        )
        .run(f.binding.chatId, f.now().toISOString())
    )
    expect(f.read(preview)).toBeUndefined()
    expect((await f.post()).status).toBe(409)
    expect(f.storage.read((db) => db.prepare('SELECT count(*) FROM ordinary_text_receipt').pluck().get())).toBe(0)
    expect(
      f.storage.read((db) => db.prepare("SELECT quote FROM session_message WHERE mid='quoting'").pluck().get())
    ).toBeNull()
    expect(
      f.storage.read((db) =>
        db.prepare("SELECT quote_identity_hash FROM web_photo_ingress WHERE inbound_mid='quoting'").pluck().get()
      )
    ).toBeNull()
  }
)

it.each([
  ['current', pruneRecords],
  ['previous', prunePriorRecords]
] as const)(
  'expires before maintenance and erases mapping when the %s pruner preserves the last row',
  async (label, prune) => {
    const f = await fixture()
    f.pass()
    f.answer()
    expect((await f.post()).status).toBe(200)
    f.advance(3)
    expect(f.read(preview)).toBeUndefined()
    expect((await f.post()).status).toBe(409)
    prune(f.storage, { retentionDays: 90, diagnosticsHours: 72, windowDays: 2 }, { now: f.now })
    expect(f.storage.read((db) => db.prepare('SELECT count(*) FROM ordinary_text_receipt').pluck().get())).toBe(0)
    expect(
      f.storage.read((db) => db.prepare("SELECT content FROM session_message WHERE role='assistant'").pluck().get())
    ).toBe(label === 'current' ? '[removed]' : source)
    expect((await f.post()).status).toBe(409)
    f.storage.check()
  }
)

it('excludes ordinary native receipt identities and digests from the archive', async () => {
  await expect(writeParquet(tmpDir(), 'ordinary_text_receipt', '2030-01', [], 'test')).rejects.toThrow(
    'refusing to archive'
  )
})

it('binds each proven native ordinal to its own retained bubble even when receipts arrive out of order', async () => {
  const f = await fixture()
  const second = 'Second fixture paragraph.'
  const next = {
    ...receipt,
    bubbleIndex: 1,
    sourceSha256: sha(second),
    nativeMid: 'second-native',
    textSha256: sha(second),
    previewSha256: sha(second)
  }
  f.pass()
  f.answer(source + '\n\u2063\n' + second + '\nMEDIA:/fixture/characters/example/stickers/leaf.webp')
  expect((await f.post(next)).status).toBe(200)
  expect((await f.post(next)).status).toBe(200)
  expect((await f.post({ ...next, nativeMid: 'different' })).status).toBe(409)
  expect((await f.post({ ...receipt, nativeMid: next.nativeMid })).status).toBe(409)
  expect((await f.post({ ...receipt, sourceSha256: sha(second) })).status).toBe(409)
  expect((await f.post({ ...next, bubbleIndex: 2 })).status).toBe(409)
  expect((await f.post()).status).toBe(200)
  expect(f.read(second, next.nativeMid)?.text).toBe(second)
  expect(f.read(preview)?.text).toBe(source)
  expect(f.read(second)).toBeUndefined()
})

it('requires the active legacy route, exact bound event and a known successful text receipt', async () => {
  const f = await fixture()
  f.pass()
  f.answer()
  expect((await f.post({}, 'wrong')).status).toBe(401)
  for (const change of [
    { outcome: 'unknown' },
    { outcome: 'failed' },
    { sourceSha256: undefined },
    { previewSha256: 'short' },
    { nativeMid: 'portable-reminder-reserved' },
    { nativeMid: '' },
    { bubbleIndex: -1 },
    { bubbleIndex: 32 }
  ])
    expect((await f.post({ ...receipt, ...change })).status).toBe(400)
  for (const change of [
    { routeId: '00000000-0000-4000-8000-000000000002' },
    { profile: 'another' },
    { mid: 'unseen' },
    { sender: 'unknown-sender' },
    { chat: 'other-chat' },
    { kind: 'dm' },
    { nativeMid: wire.mid }
  ])
    expect((await f.post({ ...receipt, ...change })).status).toBe(409)
  expect(f.read(native)).toBeUndefined()
  setChatStatus(f.storage, { chatId: f.binding.chatId, status: 'pending', actor: 'fixture' }, f.now)
  expect((await f.post()).status).toBe(409)
  const standalone = await fixture(false)
  standalone.pass()
  standalone.answer()
  expect((await standalone.post()).status).toBe(409)
})

it('accepts only identical evidence on repeat and grants no native delivery or matching by prose', async () => {
  const f = await fixture()
  f.pass()
  f.answer()
  expect((await f.post()).status).toBe(200)
  expect((await f.post()).status).toBe(200)
  for (const change of [
    { sourceSha256: sha(native) },
    { nativeMid: 'another-id' },
    { textSha256: sha(source) },
    { previewSha256: sha('forged') }
  ]) {
    expect((await f.post({ ...receipt, ...change })).status).toBe(409)
  }
  for (const text of [source, preview.slice(0, -2), native + 'x', preview + 'x', ''])
    expect(f.read(text)).toBeUndefined()
  expect(f.read(native, 'another-id')).toBeUndefined()
  expect(f.read(native, receipt.nativeMid, 'other-chat')).toBeUndefined()
  expect(f.read(native, receipt.nativeMid, f.binding.chatId, 'different-route')).toBeUndefined()
  expect(f.read('  ' + preview + '\n')?.text).toBe(source)
  expect(await (await f.post(wire, 'Bearer test', 'resume')).json()).toMatchObject({
    disposition: 'pass',
    deliveries: []
  })
  expect((await f.post({ ...wire, id: receipt.nativeMid }, 'Bearer test', 'claim')).status).toBe(409)
  expect(f.storage.read((db) => db.prepare('SELECT count(*) FROM standalone_delivery').pluck().get())).toBe(0)
})

it.each([
  ['changed authored text', "UPDATE session_message SET content='rewritten' WHERE role='user'"],
  ['changed source', "UPDATE session_message SET content='rewritten' WHERE role='assistant'"],
  ['unverified provenance', 'UPDATE web_photo_ingress SET authored_hash=NULL'],
  ['different author', "UPDATE session_message SET sender_id='another' WHERE role='user'"],
  ['wrong role', "UPDATE session_message SET role='user' WHERE role='assistant'"],
  ['dropped inbound', "UPDATE inbound_message SET state='dropped'"],
  ['failed turn', "UPDATE turn SET state='failed'"],
  [
    'merged inbound',
    "INSERT INTO inbound_message SELECT chat_id,'merged',sender_id,'dropped',turn_id,received_at,closed_at FROM inbound_message"
  ],
  [
    'extra claimed user',
    "INSERT INTO session_message (chat_id,turn_id,role,sender_id,content,mid,created_at) SELECT chat_id,turn_id,role,sender_id,'extra','extra',created_at FROM session_message WHERE role='user'"
  ],
  [
    'later inbound ID collision',
    "INSERT INTO inbound_message SELECT chat_id,'native-answer',sender_id,'received',NULL,received_at,NULL FROM inbound_message"
  ]
])('refuses evidence after %s', async (_label, sql) => {
  const f = await fixture()
  f.pass()
  f.answer()
  expect((await f.post()).status).toBe(200)
  f.storage.tx((db) => db.exec(sql))
  expect((await f.post()).status).toBe(409)
  expect(f.read(native)).toBeUndefined()
})

it('requires an explicit pass before the answered ordinary turn', async () => {
  const f = await fixture()
  f.answer()
  expect((await f.post()).status).toBe(409)
  f.pass()
  expect((await f.post()).status).toBe(409)
})

it.each(['owned', 'ordinary', 'rollback-owned', 'rollback-owned-single'])(
  'enforces cross-ledger native identity when %s confirms',
  async (first) => {
    const f = await fixture()
    f.pass()
    f.answer()
    const owned = { ...f.binding, mid: 'owned', turnId: 'photo-turn' }
    const single = first === 'rollback-owned-single'
    const reply = single ? 'Owned first.' : 'Owned first.\n\u2063\nOwned second.'
    const textReceipts = [
      { bubbleIndex: 0, nativeMid: receipt.nativeMid, textSha256: sha('Owned first.') },
      ...(single ? [] : [{ bubbleIndex: 1, nativeMid: 'owned-second', textSha256: sha('Owned second.') }])
    ]
    admitPhotoIngress(
      f.storage,
      { ...owned, evidenceHash: sha(owned.mid) },
      {
        kind: 'owned',
        origin: 'command',
        text: 'Photo fixture',
        deadline: new Date(+f.now() + 60_000).toISOString()
      },
      f.now
    )
    openTurn(
      f.storage,
      {
        ...owned,
        kind: 'reply',
        mids: [owned.mid],
        photoRouteId: routeId,
        also: (db) => expect(claimPhotoAttempt(db, owned, owned.turnId, 'fence', f.now)).toBe(true)
      },
      f.now
    )
    closeTurn(
      f.storage,
      { turnId: owned.turnId, state: 'delivered', reply, also: (db) => issueOwnedFinal(db, owned, f.now) },
      f.now
    )
    expect((await f.post({ ...receipt, mid: owned.mid })).status).toBe(409)
    const claim = { ...owned, id: f.delivery.resume(owned)!.deliveries[0]!.id }
    expect(f.delivery.claim(claim)).toMatchObject({ kind: 'text' })
    const confirm = () =>
      f.delivery.ack({
        ...claim,
        outcome: 'confirmed',
        textReceipts
      })
    if (first === 'owned') {
      expect(confirm()).toBe(true)
      expect((await f.post()).status).toBe(409)
      expect(f.read(native)).toBeUndefined()
      expect(f.read('Owned first.')?.text).toBe('Owned first.')
    } else if (first === 'rollback-owned' || single) {
      expect((await f.post()).status).toBe(200)
      // Exercise the actual previous-core acknowledgement write, which did not know the sibling ordinary table.
      expect(
        f.storage.tx((db) => {
          if (!ack8496700(db, claim.id, textReceipts)) return false
          return finishDeliveryRow(db, claim.id, 'claimed', 'confirmed', f.now().toISOString())
        })
      ).toBe(true)
      expect(f.read(native)).toBeUndefined()
      expect(f.read('Owned first.')).toBeUndefined()
      expect(
        f.storage.read((db) => read8496700(db, f.binding.chatId, receipt.nativeMid, 'Owned first.', 0))
      ).toBeUndefined()
      if (!single) expect(f.read('Owned second.', 'owned-second')?.text).toBe('Owned second.')
      expect(
        f.storage.read((db) =>
          db.prepare("SELECT mid FROM session_message WHERE turn_id=? AND role='assistant'").pluck().get(owned.turnId)
        )
      ).toBeNull()
      // The rollback retention purge must not make the ambiguous owned MID trusted again.
      prune8496700(f.storage, { retentionDays: 90, diagnosticsHours: 72, windowDays: 2 }, { now: f.now })
      expect(f.read('Owned first.')).toBeUndefined()
      if (!single) expect(f.read('Owned second.', 'owned-second')?.text).toBe('Owned second.')
    } else {
      expect((await f.post()).status).toBe(200)
      expect(confirm()).toBe(false)
      expect(f.read('Owned first.')).toBeUndefined()
      expect(f.read(native)?.text).toBe(source)
    }
  }
)

it('cannot recreate an expired receipt after the configured history window grows', async () => {
  const f = await fixture()
  f.pass()
  f.answer()
  expect((await f.post()).status).toBe(200)
  f.advance(3)
  f.history.windowDays = 10
  pruneRecords(f.storage, { retentionDays: 90, diagnosticsHours: 72, windowDays: 10 }, { now: f.now })
  expect(f.read(native)).toBeUndefined()
  expect((await f.post()).status).toBe(409)
})

it('requires current route scope for an ordinary quote read', async () => {
  const f = await fixture()
  f.pass()
  f.answer()
  expect((await f.post()).status).toBe(200)
  expect(
    f.storage.read((db) =>
      readVerifiedAssistantQuote(db, f.binding.chatId, receipt.nativeMid, native, 0, undefined, f.now())
    )
  ).toBeUndefined()
})

it('matches the pinned gateway blank-line cleanup when it extracts a trailing pack sticker', async () => {
  const f = await fixture()
  f.pass()
  f.answer('First.\n\n\nSecond.\nMEDIA:/fixture/characters/example/stickers/leaf.webp')
  const projected = 'First.\n\nSecond.'
  const evidence = sha(projected)
  expect(
    (await f.post({ ...receipt, sourceSha256: evidence, textSha256: evidence, previewSha256: evidence })).status
  ).toBe(200)
  expect(f.read(projected)?.text).toBe(projected)
})

it('does not strip a trailing prose example as a native media directive', async () => {
  const f = await fixture()
  f.pass()
  f.answer(source + '\nMEDIA:just an example')
  expect((await f.post()).status).toBe(409)
})

it('scrubs a receipt and its copied quote on rollback to 8496700 while both delayed source rows remain', async () => {
  const f = await fixture()
  f.pass()
  f.advance(60 / 86400)
  f.answer()
  expect((await f.post()).status).toBe(200)
  quoting(f)
  const config = { retentionDays: 90, diagnosticsHours: 72, windowDays: 2 }
  expect(pruneRecords(f.storage, config, { now: f.now }).counts['ordinary_text_receipt']).toBe(0)
  expect(f.read(preview)?.text).toBe(source)
  expect(
    f.storage.read((db) => db.prepare("SELECT quote FROM session_message WHERE mid='quoting'").pluck().get())
  ).toBe(preview)
  // The ingress deadline passes 30 seconds before the window can remove either source row.
  f.advance(2 - 30 / 86400)
  expect(f.read(preview)).toBeUndefined()
  prune8496700(f.storage, config, { now: f.now })
  expect(
    f.storage.read((db) => db.prepare("SELECT count(*) FROM session_message WHERE turn_id='answer'").pluck().get())
  ).toBe(2)
  expect(f.storage.read((db) => db.prepare('SELECT count(*) FROM ordinary_text_receipt').pluck().get())).toBe(0)
  expect(
    f.storage.read((db) => db.prepare("SELECT quote FROM session_message WHERE mid='quoting'").pluck().get())
  ).toBeNull()
  f.history.windowDays = 10
  expect((await f.post()).status).toBe(409)
  f.storage.check()
})

it('clears all ordinary receipt evidence on rollback pruning with a shortened history window', async () => {
  const f = await fixture()
  f.pass()
  // A second pass was still awaiting the ordinary send at the time of rollback.
  const unreported = { ...f.binding, mid: 'unreported' }
  admitPhotoIngress(
    f.storage,
    { ...unreported, evidenceHash: sha(question) },
    { kind: 'pass', authoredText: question },
    f.now
  )
  f.advance(60 / 86400)
  f.answer()
  receiveInbound(
    f.storage,
    { ...unreported, onNew: (db) => storeUserMessage(db, { ...unreported, content: question }, f.now) },
    f.now
  )
  openTurn(
    f.storage,
    {
      ...unreported,
      turnId: 'unreported-answer',
      kind: 'reply',
      mids: [unreported.mid],
      also: (db) => claimPending(db, unreported.chatId, 'unreported-answer')
    },
    f.now
  )
  closeTurn(f.storage, { turnId: 'unreported-answer', state: 'delivered', reply: source }, f.now)
  expect((await f.post()).status).toBe(200)
  quoting(f)
  f.advance(1 - 30 / 86400)
  // The original two-day expiry is still in the future. Both source rows survive a one-day prune.
  expect(f.read(preview)?.text).toBe(source)
  const result = prune8496700(f.storage, { retentionDays: 90, diagnosticsHours: 72, windowDays: 1 }, { now: f.now })
  expect(result.counts['ordinary_text_receipt']).toBeUndefined()
  expect(
    f.storage.read((db) => db.prepare("SELECT count(*) FROM session_message WHERE turn_id='answer'").pluck().get())
  ).toBe(2)
  expect(f.storage.read((db) => db.prepare('SELECT count(*) FROM ordinary_text_receipt').pluck().get())).toBe(0)
  expect(
    f.storage.read((db) => db.prepare("SELECT quote FROM session_message WHERE mid='quoting'").pluck().get())
  ).toBeNull()
  expect(f.read(preview)).toBeUndefined()
  f.history.windowDays = 10
  expect((await f.post()).status).toBe(409)
  expect((await f.post({ ...receipt, mid: unreported.mid, nativeMid: 'unreported-native' })).status).toBe(409)
  f.storage.check()
})
