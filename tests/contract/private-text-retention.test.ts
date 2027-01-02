import { describe, expect, it } from 'vitest'
import { prunePrivateText, pruneRecords } from '../../src/records/retention.js'
import { ensureChat } from '../../src/settings/chats.js'
import type { Storage } from '../../src/storage/database.js'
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
        "INSERT INTO tool_result (call_id, chat_id, tool, result, created_at) VALUES (?, ?, 'forget', ?, ?)"
      )
      const result = JSON.stringify({ ok: true, data: { candidates: [{ text: 'likes tea' }] }, receiptId: 'r_1' })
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
