import { describe, expect, it } from 'vitest'
import { prunePrivateText, pruneRecords } from '../../src/records/retention.js'
import { ensureChat } from '../../src/settings/chats.js'
import type { Storage } from '../../src/storage/database.js'
import { closeTurn, openTurn, receiveInbound } from '../../src/storage/turns.js'
import { clearGroupContext } from '../../src/turn/group-context.js'
import { tmpStorage } from '../support/tmp.js'

const CONFIG = { retentionDays: 90, diagnosticsHours: 72, windowDays: 7, feedbackDays: 90 }
const NOW = new Date('2026-06-15T00:00:00.000Z')
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString()
const prune = (storage: Storage) => storage.tx((db) => prunePrivateText(db, CONFIG, NOW))
const column = (storage: Storage, sql: string) => storage.read((db) => db.prepare(sql).pluck().all())

function setup() {
  const storage = tmpStorage()
  const { chatId } = ensureChat(storage, { waId: 'fake-dm-private', type: 'dm' })
  return { storage, chatId }
}

/** Keeps a later row in the window, so the row under test is not the newest one. */
function message(
  storage: Storage,
  chatId: string,
  days: number,
  content: string,
  mid: string,
  quote?: [string, string]
) {
  storage.tx((db) =>
    db
      .prepare(
        `INSERT INTO session_message (chat_id, role, content, created_at, mid, quote, quote_mid)
         VALUES (?, 'user', ?, ?, ?, ?, ?)`
      )
      .run(chatId, content, daysAgo(days), mid, quote?.[0] ?? null, quote?.[1] ?? null)
  )
}

describe('private text retention (#762)', () => {
  it('clears an old tool result and keeps its row, receipt id and newer results', () => {
    const { storage, chatId } = setup()
    storage.tx((db) => {
      const add = db.prepare(
        "INSERT INTO tool_result (call_id, chat_id, tool, result, created_at) VALUES (?, ?, 'note', ?, ?)"
      )
      const result = JSON.stringify({ ok: true, data: { text: 'likes tea' }, receiptId: 'r_1' })
      add.run('old', chatId, result, daysAgo(8))
      add.run('new', chatId, result, daysAgo(6))
    })
    expect(prune(storage)['tool_result']).toBe(1)
    const rows = column(storage, 'SELECT result FROM tool_result ORDER BY created_at') as string[]
    expect(JSON.parse(rows[0]!)).toEqual({ ok: true, data: null, receiptId: 'r_1', expired: true })
    expect(rows[1]).toContain('likes tea')
    expect(prune(storage)['tool_result']).toBe(0)
  })

  it('deletes finished reminders after the window and keeps active ones', () => {
    const { storage, chatId } = setup()
    storage.tx((db) => {
      const add = db.prepare(
        `INSERT INTO reminder (reminder_id, chat_id, owner_id, target_id, state, due_at, text, created_at, updated_at)
         VALUES (?, ?, 's', 's', ?, ?, 'text', ?, ?)`
      )
      for (const [id, state, days] of [
        ['fired-old', 'fired', 8],
        ['cancelled-old', 'cancelled', 8],
        ['fired-new', 'fired', 6],
        ['active-old', 'active', 200]
      ] as const)
        add.run(id, chatId, state, daysAgo(days), daysAgo(days), daysAgo(days))
    })
    expect(prune(storage)['reminder']).toBe(2)
    expect(column(storage, 'SELECT reminder_id FROM reminder ORDER BY 1')).toEqual(['active-old', 'fired-new'])
  })

  it('ages a research job from its delivery, and an undelivered one by the record retention', () => {
    const { storage, chatId } = setup()
    storage.tx((db) => {
      const add = db.prepare(
        `INSERT INTO research_job (job_id, chat_id, requester_id, topic, state, payload, run_after, findings,
           created_at, updated_at, ended_at, delivered_at)
         VALUES (?, ?, 's', 'topic', ?, '{}', ?, '{}', ?, ?, ?, ?)`
      )
      const old = daysAgo(100)
      // Its PDF offer expired yesterday, which touched updated_at.
      add.run('delivered-old', chatId, 'done', old, old, daysAgo(1), old, daysAgo(8))
      add.run('delivered-new', chatId, 'done', old, old, daysAgo(6), old, daysAgo(6))
      add.run('waiting', chatId, 'done', old, old, daysAgo(20), daysAgo(20), null)
      add.run('never-delivered', chatId, 'failed', old, old, daysAgo(91), daysAgo(91), null)
      add.run('queued', chatId, 'queued', old, old, old, null, null)
    })
    expect(prune(storage)['research_job']).toBe(2)
    expect(column(storage, 'SELECT job_id FROM research_job ORDER BY 1')).toEqual([
      'delivered-new',
      'queued',
      'waiting'
    ])
  })

  it('clears the quotes of a message when the message leaves the window', () => {
    const { storage, chatId } = setup()
    message(storage, chatId, 8, 'my secret', 'm-source')
    message(storage, chatId, 2, 'about that', 'm-quoting', ['my secret', 'm-source'])
    message(storage, chatId, 1, 'and this', 'm-other', ['about that', 'm-quoting'])
    prune(storage)
    expect(column(storage, 'SELECT quote FROM session_message ORDER BY id')).toEqual([null, 'about that'])
  })

  it('removes the text of the newest message when it is old, and keeps the row', () => {
    const { storage, chatId } = setup()
    message(storage, chatId, 9, 'older', 'm-1')
    message(storage, chatId, 8, 'your reminders: dentist', 'm-2', ['older', 'm-1'])
    prune(storage)
    expect(storage.read((db) => db.prepare('SELECT id, content, quote FROM session_message').all())).toEqual([
      { id: 2, content: '[removed]', quote: null }
    ])
    expect(prune(storage)['session_message']).toBe(0)
  })

  it('keeps text for its own lifetime when turn records are kept for less time', () => {
    const { storage, chatId } = setup()
    storage.tx((db) => {
      db.prepare(
        `INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at, ended_at)
         VALUES ('t', ?, 's', 'reply', 'failed', 'receive', ?, ?)`
      ).run(chatId, daysAgo(2), daysAgo(2))
      db.prepare("INSERT INTO failure_diagnostics (turn_id, request, created_at) VALUES ('t', 'request', ?)").run(
        daysAgo(2)
      )
    })
    message(storage, chatId, 2, 'two days old', 'm-1')
    storage.tx((db) => db.prepare("UPDATE session_message SET turn_id = 't'").run())
    message(storage, chatId, 1, 'newest', 'm-2')
    pruneRecords(storage, { ...CONFIG, retentionDays: 1 }, { now: () => NOW })
    expect(column(storage, 'SELECT content FROM session_message ORDER BY id')).toEqual(['two days old', 'newest'])
    expect(column(storage, 'SELECT request FROM failure_diagnostics')).toEqual(['request'])
    expect(column(storage, 'SELECT turn_id FROM turn')).toEqual(['t'])
    pruneRecords(storage, { ...CONFIG, retentionDays: 1 }, { now: () => new Date(NOW.getTime() + 6 * 86_400_000) })
    expect(column(storage, 'SELECT turn_id FROM turn')).toEqual([])
  })

  it('leaves abandoned photo rows to the archive, which exports and counts them', () => {
    const { storage, chatId } = setup()
    storage.tx((db) => {
      db.prepare(
        "INSERT INTO inbound_message (chat_id, mid, sender_id, state, received_at) VALUES (?, 'photo', 's', 'received', ?)"
      ).run(chatId, daysAgo(100))
      db.prepare(
        `INSERT INTO web_photo_ingress (chat_id, inbound_mid, sender_id, route_id, evidence_hash, disposition, origin,
           created_at, deadline, forget_epoch, subject, depiction)
         VALUES (?, 'photo', 's', 'route', ?, 'owned', 'command', ?, ?, 0, 'a private subject', 'single')`
      ).run(chatId, 'a'.repeat(64), daysAgo(100), daysAgo(100))
    })
    prune(storage)
    expect(column(storage, 'SELECT mid FROM inbound_message')).toEqual(['photo'])
    expect(column(storage, 'SELECT subject FROM web_photo_ingress')).toEqual([null])
    const archived: string[] = []
    const { counts } = pruneRecords(storage, CONFIG, {
      now: () => NOW,
      beforeDelete: (table, rows) => archived.push(...rows.map((row) => `${table}:${String(row['mid'])}`))
    })
    expect(archived).toEqual(['inbound_message:photo'])
    expect(counts['inbound_message']).toBe(1)
    expect(column(storage, 'SELECT inbound_mid FROM web_photo_ingress')).toEqual([])
  })

  it('clears a quote of an expired group message that AIRA was not asked about', () => {
    const { storage, chatId } = setup()
    storage.tx((db) =>
      db
        .prepare(
          "INSERT INTO group_context (chat_id, mid, sender_id, content, created_at) VALUES (?, 'g-1', 's', 'my secret', ?)"
        )
        .run(chatId, daysAgo(8))
    )
    message(storage, chatId, 2, 'about that', 'm-quoting', ['my secret', 'g-1'])
    prune(storage)
    expect(column(storage, 'SELECT quote FROM session_message')).toEqual([null])
  })

  const groupRow = (storage: Storage, chatId: string, mid: string, days: number, content: string | null) =>
    storage.tx((db) =>
      db
        .prepare("INSERT INTO group_context (chat_id, mid, sender_id, content, created_at) VALUES (?, ?, 's', ?, ?)")
        .run(chatId, mid, content, daysAgo(days))
    )

  it('clears a quote whose message is no longer stored', () => {
    // The row limit of a group had already removed it, so nothing says how old the text is.
    const { storage, chatId } = setup()
    message(storage, chatId, 2, 'about that', 'm-quoting', ['my secret', 'evicted'])
    prune(storage)
    expect(column(storage, 'SELECT quote FROM session_message')).toEqual([null])
  })

  it('keeps a quote whose message is in the window, beside an older empty marker', () => {
    const { storage, chatId } = setup()
    groupRow(storage, chatId, 'm-source', 8, null)
    message(storage, chatId, 6, 'still here', 'm-source')
    message(storage, chatId, 2, 'about that', 'm-quoting', ['still here', 'm-source'])
    prune(storage)
    expect(column(storage, 'SELECT quote FROM session_message ORDER BY id')).toEqual([null, 'still here'])
  })

  it('clears the quotes of group messages that a forget removes', () => {
    const { storage, chatId } = setup()
    groupRow(storage, chatId, 'g-1', 2, 'my secret')
    message(storage, chatId, 2, 'kept', 'm-1')
    message(storage, chatId, 1, 'about that', 'm-2', ['my secret', 'g-1'])
    message(storage, chatId, 1, 'and this', 'm-3', ['kept', 'm-1'])
    storage.tx((db) => clearGroupContext(db, chatId, daysAgo(0)))
    expect(column(storage, 'SELECT quote FROM session_message ORDER BY id')).toEqual([null, null, 'kept'])
  })

  it('treats a quote of its own reply like any other', () => {
    // A reply can repeat a reminder, and can be stored without its message id.
    const { storage, chatId } = setup()
    const quoting = (mid: string, quoteMid: string | null) =>
      storage.tx((db) =>
        db
          .prepare(
            `INSERT INTO session_message (chat_id, role, content, created_at, mid, quote, quote_mid, quote_of_aira)
             VALUES (?, 'user', 'about that', ?, ?, 'your reminders: dentist', ?, 1)`
          )
          .run(chatId, daysAgo(1), mid, quoteMid)
      )
    message(storage, chatId, 2, 'your reminders: dentist', 'known')
    openTurn(storage, { turnId: 't', chatId, senderId: 's', kind: 'reply', mids: [] })
    storage.tx((db) => {
      db.prepare("UPDATE session_message SET role = 'assistant', turn_id = 't'").run()
      const { id } = db.prepare('SELECT id FROM session_message').get() as { id: number }
      db.prepare(
        `INSERT INTO standalone_delivery
           (delivery_id, route_id, chat_id, inbound_mid, turn_id, position, kind, state, created_at, expires_at)
         VALUES ('d', 'route', ?, 'm-0', 't', 0, 'text', 'pending', ?, ?)`
      ).run(chatId, daysAgo(2), daysAgo(-1))
      db.prepare(
        `INSERT INTO assistant_native_quote
           (chat_id, native_mid, session_message_id, delivery_id, bubble_index, text_sha256, forget_epoch)
         VALUES (?, 'bubble-2', ?, 'd', 1, ?, 0)`
      ).run(chatId, id, 'a'.repeat(64))
    })
    quoting('q-1', 'known')
    quoting('q-2', 'bubble-2')
    quoting('q-3', 'unknown')
    quoting('q-4', null)
    prune(storage)
    expect(column(storage, 'SELECT mid FROM session_message WHERE quote IS NOT NULL ORDER BY id')).toEqual([
      'q-1',
      'q-2'
    ])
  })

  it('keeps the turn of the newest reply while that reply is in the window', () => {
    const { storage, chatId } = setup()
    const key = { chatId, mid: 'm-1', senderId: 's' }
    receiveInbound(storage, key)
    openTurn(storage, { turnId: 't', chatId, senderId: 's', kind: 'reply', mids: ['m-1'] })
    closeTurn(storage, { turnId: 't', state: 'delivered', reply: 'the reply' })
    storage.tx((db) => {
      db.prepare('UPDATE turn SET received_at = ?').run(daysAgo(7.001))
      db.prepare('UPDATE inbound_message SET received_at = ?').run(daysAgo(7.001))
      db.prepare('UPDATE session_message SET created_at = ?').run(daysAgo(6.999))
    })
    pruneRecords(storage, { ...CONFIG, retentionDays: 1 }, { now: () => NOW })
    expect(receiveInbound(storage, key)).toMatchObject({ status: 'answered' })
  })

  it('clears the quote of an old newest message whose text is already gone', () => {
    const { storage, chatId } = setup()
    message(storage, chatId, 8, '[removed]', 'm-1', ['my secret', 'unknown'])
    prune(storage)
    expect(column(storage, 'SELECT quote FROM session_message')).toEqual([null])
  })

  it('clears the facts that an older release stored with a forget search, whatever their age', () => {
    const { storage, chatId } = setup()
    const stored = { ok: true, data: { forgotten: false, candidates: [{ itemId: 'm', text: 'likes tea' }] } }
    storage.tx((db) =>
      db
        .prepare("INSERT INTO tool_result (call_id, chat_id, tool, result, created_at) VALUES ('c', ?, 'forget', ?, ?)")
        .run(chatId, JSON.stringify({ ...stored, receiptId: 'r_1' }), daysAgo(0))
    )
    prune(storage)
    expect(JSON.parse(column(storage, 'SELECT result FROM tool_result')[0] as string)).toEqual({
      ok: true,
      data: { forgotten: false, candidates: [] },
      receiptId: 'r_1'
    })
  })

  it('keeps a delivered research job while its PDF offer is open', () => {
    const { storage, chatId } = setup()
    storage.tx((db) => {
      const add = db.prepare(
        `INSERT INTO research_job (job_id, chat_id, requester_id, topic, state, payload, run_after, offer,
           offer_expires_at, created_at, updated_at, ended_at, delivered_at)
         VALUES (?, ?, 's', 'topic', 'done', '{}', ?, 'open', ?, ?, ?, ?, ?)`
      )
      const old = daysAgo(8)
      add.run('open', chatId, old, daysAgo(-1), old, old, old, old)
      add.run('ended', chatId, old, daysAgo(1), old, old, old, old)
    })
    prune(storage)
    expect(column(storage, 'SELECT job_id FROM research_job')).toEqual(['open'])
  })

  it('does not send the removal mark when an answered message comes again', () => {
    const { storage, chatId } = setup()
    const key = { chatId, mid: 'm-1', senderId: 's' }
    receiveInbound(storage, key)
    openTurn(storage, { turnId: 't', chatId, senderId: 's', kind: 'reply', mids: ['m-1'] })
    closeTurn(storage, { turnId: 't', state: 'delivered', reply: 'the reply' })
    expect(receiveInbound(storage, key)).toMatchObject({ status: 'answered' })
    storage.tx((db) => db.prepare("UPDATE session_message SET content = '[removed]'").run())
    expect(receiveInbound(storage, key)).toEqual({ status: 'dropped' })
  })

  it('is part of the normal retention job', () => {
    const { storage, chatId } = setup()
    storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO reminder (reminder_id, chat_id, owner_id, target_id, state, due_at, text, created_at, updated_at)
           VALUES ('r', ?, 's', 's', 'fired', ?, 'text', ?, ?)`
        )
        .run(chatId, daysAgo(8), daysAgo(8), daysAgo(8))
    )
    expect(pruneRecords(storage, CONFIG, { now: () => NOW }).counts['reminder']).toBe(1)
  })
})
