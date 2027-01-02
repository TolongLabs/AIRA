import { pruneAccess } from '../access/managed.js'
import { pruneFeedbackAnswers } from '../feedback/store.js'
import { FORGOTTEN_MESSAGE } from '../memory/types.js'
import { type Db, type Storage } from '../storage/database.js'
import { prunePhotoEvidence, retirePhotoIngress } from '../storage/web-photo-retention.js'

// Retention pruning by table (docs/trd/records.md#retention).

const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000

export interface RetentionConfig {
  retentionDays: number
  diagnosticsHours: number
  windowDays: number
  feedbackDays?: number
}

export interface RetentionResult {
  counts: Record<string, number>
  jobRunId: number
}

function deleteRows(
  db: Db,
  table: string,
  whereSql: string,
  params: unknown[],
  beforeDelete?: (table: string, rows: Record<string, unknown>[]) => void
): number {
  const rows = db.prepare(`SELECT * FROM ${table} WHERE ${whereSql}`).all(...params) as Record<string, unknown>[]
  if (rows.length === 0) return 0
  beforeDelete?.(table, rows)
  return db.prepare(`DELETE FROM ${table} WHERE ${whereSql}`).run(...params).changes
}

const cutoff = (now: Date, ms: number) => new Date(now.getTime() - ms).toISOString()

/**
 * Removes the text people wrote, by its own lifetime. None of it is ever archived, so this also runs while the archive
 * is paused or fails.
 */
export function prunePrivateText(db: Db, config: RetentionConfig, nowDate: Date): Record<string, number> {
  const nowIso = nowDate.toISOString()
  const windowCutoff = cutoff(nowDate, config.windowDays * MS_PER_DAY)
  const retentionCutoff = cutoff(nowDate, config.retentionDays * MS_PER_DAY)
  const ordinaryReceipts = db.prepare('SELECT count(*) FROM ordinary_text_receipt').pluck()
  const receiptsBefore = ordinaryReceipts.get() as number
  const remove = (sql: string, ...params: string[]) => db.prepare(sql).run(...params).changes

  const counts: Record<string, number> = {
    feedback_answers: pruneFeedbackAnswers(db, cutoff(nowDate, (config.feedbackDays ?? 90) * MS_PER_DAY)),
    failure_diagnostics: remove(
      'DELETE FROM failure_diagnostics WHERE created_at < ?',
      cutoff(nowDate, config.diagnosticsHours * MS_PER_HOUR)
    )
  }

  // A quote is a copy of its message's text. Once the message is gone, a forget could not find the copy.
  db.prepare(
    `UPDATE session_message SET quote = NULL WHERE quote IS NOT NULL AND EXISTS (
       SELECT 1 FROM session_message s WHERE s.chat_id = session_message.chat_id
         AND s.mid = session_message.quote_mid AND s.created_at < ?
       UNION ALL
       SELECT 1 FROM group_context g WHERE g.chat_id = session_message.chat_id
         AND g.mid = session_message.quote_mid AND g.created_at < ?)`
  ).run(windowCutoff, windowCutoff)
  // The newest window row always stays. Its id is the high-water mark the memory cursors count from: an empty
  // table would hand out the same ids again, and memory would skip the new messages. Only its text goes.
  counts['session_message'] = remove(
    'DELETE FROM session_message WHERE created_at < ? AND id < (SELECT max(id) FROM session_message)',
    windowCutoff
  )
  db.prepare('UPDATE session_message SET content = ?, quote = NULL WHERE created_at < ?').run(
    FORGOTTEN_MESSAGE,
    windowCutoff
  )
  counts['group_context'] = remove('DELETE FROM group_context WHERE created_at < ?', windowCutoff)
  prunePhotoEvidence(db, nowIso, windowCutoff)

  // Older releases stored what a forget search found. One of those facts may be forgotten by now.
  db.prepare(
    `UPDATE tool_result SET result = json_set(result, '$.data.candidates', json('[]'))
     WHERE tool = 'forget' AND json_array_length(result, '$.data.candidates') > 0`
  ).run()
  // The row stays: its receipt refers to it, and a repeated call id must not run the tool again.
  counts['tool_result'] = remove(
    `UPDATE tool_result SET result = json_set(result, '$.data', NULL, '$.expired', json('true'))
     WHERE created_at < ? AND json_extract(result, '$.expired') IS NULL`,
    windowCutoff
  )
  counts['reminder'] = remove(
    "DELETE FROM reminder WHERE state IN ('fired', 'cancelled') AND updated_at < ?",
    windowCutoff
  )
  // `updated_at` also moves when a PDF offer expires, so a delivered job ages from its delivery.
  counts['research_job'] = remove(
    `DELETE FROM research_job WHERE state IN ('done', 'failed') AND (
       (delivered_at < ? AND NOT (offer = 'open' AND coalesce(offer_expires_at, '') > ?))
       OR (delivered_at IS NULL AND coalesce(ended_at, updated_at) < ?))`,
    windowCutoff,
    nowIso,
    retentionCutoff
  )
  counts['ordinary_text_receipt'] = receiptsBefore - (ordinaryReceipts.get() as number)
  return counts
}

/**
 * Prunes by table and writes its own job_run row with the counts. `beforeDelete` is called inside the
 * transaction with each table's rows before they are deleted, so a later archive job can export them.
 */
export function pruneRecords(
  storage: Storage,
  config: RetentionConfig,
  options?: { beforeDelete?: (table: string, rows: Record<string, unknown>[]) => void; now?: () => Date }
): RetentionResult {
  const nowDate = (options?.now ?? (() => new Date()))()
  const nowIso = nowDate.toISOString()
  const retentionCutoff = cutoff(nowDate, config.retentionDays * MS_PER_DAY)
  const windowCutoff = cutoff(nowDate, config.windowDays * MS_PER_DAY)
  const beforeDelete = options?.beforeDelete

  return storage.tx((db) => {
    const ordinaryReceiptCount = db.prepare('SELECT count(*) FROM ordinary_text_receipt').pluck()
    const receiptsBefore = ordinaryReceiptCount.get() as number
    const text = prunePrivateText(db, config, nowDate)
    const counts = {
      feedback_answers: 0,
      failure_diagnostics: 0,
      session_message: 0,
      ...text,
      ordinary_text_receipt: 0,
      inbound_message: 0,
      model_call: 0,
      tool_call: 0,
      failure: 0,
      turn: 0,
      job_run: 0,
      social_turn_lookup: 0,
      social_lookup: 0,
      autofetch_delivery: 0
    }

    // The retained user row must stay claimed until the window high-water mark advances. Text that is still here is
    // within its own lifetime, and its turn stays with it. The newest row only loses its link.
    const oldTurnsWhere = `state <> 'running' AND received_at < ? AND turn_id IS NOT (
      SELECT turn_id FROM session_message WHERE id = (SELECT max(id) FROM session_message) AND role = 'user'
    ) AND NOT EXISTS (SELECT 1 FROM failure_diagnostics d WHERE d.turn_id = turn.turn_id)
      AND NOT EXISTS (SELECT 1 FROM session_message m WHERE m.turn_id = turn.turn_id
        AND m.created_at >= '${windowCutoff}' AND m.id < (SELECT max(id) FROM session_message))`
    const oldTurnSubquery = `turn_id IN (SELECT turn_id FROM turn WHERE ${oldTurnsWhere})`

    // Jobs go before turns: deleting a turn clears `job_run.turn_id`, and the archive must keep it. A job's notice turn
    // opens after the job starts, so an old turn's job is old too.
    const oldJob = 'job_run_id IN (SELECT id FROM job_run WHERE started_at < ?)'
    db.prepare(`DELETE FROM autofetch_delivery_key WHERE ${oldJob}`).run(retentionCutoff)
    counts.social_lookup += deleteRows(db, 'social_lookup', oldJob, [retentionCutoff], beforeDelete)
    counts.autofetch_delivery += deleteRows(db, 'autofetch_delivery', oldJob, [retentionCutoff], beforeDelete)
    counts.job_run += deleteRows(db, 'job_run', 'started_at < ?', [retentionCutoff], beforeDelete)

    counts.inbound_message += deleteRows(db, 'inbound_message', oldTurnSubquery, [retentionCutoff], beforeDelete)
    counts.model_call += deleteRows(db, 'model_call', oldTurnSubquery, [retentionCutoff], beforeDelete)
    counts.social_turn_lookup += deleteRows(
      db,
      'social_turn_lookup',
      `${oldTurnSubquery} OR tool_call_id IN (
      SELECT id FROM tool_call WHERE ${oldTurnSubquery}
    )`,
      [retentionCutoff, retentionCutoff],
      beforeDelete
    )
    counts.tool_call += deleteRows(db, 'tool_call', oldTurnSubquery, [retentionCutoff], beforeDelete)
    counts.failure += deleteRows(db, 'failure', oldTurnSubquery, [retentionCutoff], beforeDelete)
    // Preserve tool idempotency and the window high-water row after their old turns are gone.
    db.prepare(`UPDATE receipt SET turn_id = NULL WHERE ${oldTurnSubquery}`).run(retentionCutoff)
    db.prepare(`UPDATE tool_result SET turn_id = NULL WHERE ${oldTurnSubquery}`).run(retentionCutoff)
    db.prepare(`UPDATE session_message SET turn_id = NULL WHERE ${oldTurnSubquery}`).run(retentionCutoff)
    counts.turn += deleteRows(db, 'turn', oldTurnsWhere, [retentionCutoff], beforeDelete)

    counts.failure += deleteRows(db, 'failure', 'turn_id IS NULL AND created_at < ?', [retentionCutoff], beforeDelete)
    counts.model_call += deleteRows(
      db,
      'model_call',
      'turn_id IS NULL AND started_at < ?',
      [retentionCutoff],
      beforeDelete
    )
    db.prepare('DELETE FROM autofetch_delivery_key WHERE expires_at <= ?').run(nowIso)
    db.prepare('DELETE FROM autofetch_repeat WHERE expires_at <= ?').run(nowIso)
    counts.inbound_message += deleteRows(
      db,
      'inbound_message',
      "state <> 'received' AND turn_id IS NULL AND received_at < ?",
      [retentionCutoff],
      beforeDelete
    )

    counts.inbound_message += retirePhotoIngress(db, retentionCutoff, (where, params) =>
      deleteRows(db, 'inbound_message', where, params, beforeDelete)
    )
    pruneAccess(db, nowDate)
    // Include receipt rows removed by source cascades as well as the explicit expiry sweep.
    // The key also attests that this pruner understood the new receipt lifetime.
    counts.ordinary_text_receipt = receiptsBefore - (ordinaryReceiptCount.get() as number)

    const inserted = db
      .prepare(
        `INSERT INTO job_run (kind, started_at, ended_at, outcome, counts)
         VALUES ('retention', ?, ?, 'ok', ?)`
      )
      .run(nowIso, nowIso, JSON.stringify(counts))

    return { counts, jobRunId: Number(inserted.lastInsertRowid) }
  })
}
