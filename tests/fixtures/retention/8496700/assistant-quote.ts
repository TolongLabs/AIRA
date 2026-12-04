// Frozen source from 8496700:src/storage/assistant-quote.ts. Only imports are relocated.
import { createHash } from 'node:crypto'
import { photoReplyBubbles } from '../../../../src/format/photo-bubbles.js'
import { PORTABLE_REMINDER_PREFIX } from '../../../../src/gateway/reminder-scope.js'
import { FORGOTTEN_MESSAGE } from '../../../../src/memory/types.js'
import type { Db } from '../../../../src/storage/database.js'

export interface NativeTextReceipt {
  nativeMid: string
  bubbleIndex: number
  textSha256: string
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const hashes = (values: readonly string[]) => sha(JSON.stringify(values))
const nativeMid = /^[A-Za-z0-9@._:+-]{1,256}$/
const digest = /^[0-9a-f]{64}$/

function epoch(db: Db, chatId: string): number {
  return (db.prepare('SELECT forget_epoch FROM memory_cursor WHERE chat_id=?').pluck().get(chatId) as number) ?? 0
}

/** Freeze the exact native text projection in the same transaction that claims the delivery. */
export function captureAssistantTextClaim(db: Db, deliveryId: string, bubbles: readonly string[]): void {
  db.prepare(
    `UPDATE standalone_delivery SET text_claim_hash=?, text_quote_source_id=(
      SELECT s.id FROM session_message s JOIN web_photo_ingress p ON p.chat_id=s.chat_id
        AND p.attempt_turn_id=s.turn_id AND p.disposition='owned'
      WHERE s.chat_id=standalone_delivery.chat_id AND s.turn_id=standalone_delivery.turn_id AND s.role='assistant'
        AND p.inbound_mid=standalone_delivery.inbound_mid AND p.route_id=standalone_delivery.route_id
        AND (p.cancelled_at IS NULL OR p.subject IS NOT NULL OR p.depiction IS NOT NULL OR p.subject_evidence IS NOT NULL))
    WHERE delivery_id=? AND kind='text' AND state='claimed'`
  ).run(hashes(bubbles.map(sha)), deliveryId)
}

/** Validate the complete receipt, without changing delivery outcome. Call only inside the bound v3 ack transaction. */
export function acceptAssistantTextEvidence(
  db: Db,
  deliveryId: string,
  receipts?: readonly NativeTextReceipt[]
): boolean {
  const row = db
    .prepare(
      `SELECT d.chat_id,d.turn_id,d.state,d.text_claim_hash,d.text_ack_hash,
    d.text_quote_source_id,p.forget_epoch,s.content FROM standalone_delivery d
    JOIN web_photo_ingress p ON p.chat_id=d.chat_id AND p.inbound_mid=d.inbound_mid
      AND p.route_id=d.route_id AND p.attempt_turn_id=d.turn_id AND p.disposition='owned'
    LEFT JOIN session_message s ON s.id=d.text_quote_source_id AND s.chat_id=d.chat_id
      AND s.turn_id=d.turn_id AND s.role='assistant'
    WHERE d.delivery_id=? AND d.kind='text' AND d.web_photo_receipt_id IS NULL`
    )
    .get(deliveryId) as
    | {
        chat_id: string
        turn_id: string
        state: string
        text_claim_hash: string | null
        text_ack_hash: string | null
        text_quote_source_id: number | null
        forget_epoch: number
        content: string | null
      }
    | undefined
  if (!row) return false
  if (!receipts) return row.text_ack_hash === null
  if (
    !receipts.length ||
    receipts.length > 32 ||
    new Set(receipts.map((r) => r.nativeMid)).size !== receipts.length ||
    receipts.some(
      (r, index) =>
        r.bubbleIndex !== index ||
        !nativeMid.test(r.nativeMid) ||
        r.nativeMid.startsWith(PORTABLE_REMINDER_PREFIX) ||
        !digest.test(r.textSha256)
    )
  )
    return false
  const receiptHash = sha(JSON.stringify(receipts.map((r) => [r.nativeMid, r.bubbleIndex, r.textSha256])))
  if (row.state === 'confirmed') return row.text_ack_hash === receiptHash
  if (row.state !== 'claimed' || row.text_claim_hash !== hashes(receipts.map((r) => r.textSha256))) return false

  // A late ack can settle transport even if its source has been forgotten or pruned. Never recreate identity.
  if (
    row.text_quote_source_id !== null &&
    row.content !== null &&
    row.content !== FORGOTTEN_MESSAGE &&
    row.forget_epoch === epoch(db, row.chat_id)
  ) {
    const bubbles = photoReplyBubbles(row.content)
    if (!bubbles || hashes(bubbles.map(sha)) !== row.text_claim_hash) return false
    const collision = db.prepare(`SELECT 1 FROM session_message WHERE chat_id=? AND mid=?
      UNION ALL SELECT 1 FROM assistant_native_quote WHERE chat_id=? AND native_mid=?
      UNION ALL SELECT 1 FROM inbound_message WHERE chat_id=? AND mid=?
      UNION ALL SELECT 1 FROM web_photo_ingress WHERE chat_id=? AND inbound_mid=?
      UNION ALL SELECT 1 FROM standalone_delivery WHERE chat_id=? AND web_photo_native_id_hash=? LIMIT 1`)
    for (const { nativeMid: mid } of receipts) {
      if (collision.get(row.chat_id, mid, row.chat_id, mid, row.chat_id, mid, row.chat_id, mid, row.chat_id, sha(mid)))
        return false
    }
    const insert = db.prepare(`INSERT INTO assistant_native_quote
      (chat_id,native_mid,session_message_id,delivery_id,bubble_index,text_sha256,forget_epoch) VALUES (?,?,?,?,?,?,?)`)
    for (const r of receipts) {
      insert.run(
        row.chat_id,
        r.nativeMid,
        row.text_quote_source_id,
        deliveryId,
        r.bubbleIndex,
        r.textSha256,
        row.forget_epoch
      )
    }
    if (receipts.length === 1)
      db.prepare('UPDATE session_message SET mid=? WHERE id=? AND mid IS NULL').run(
        receipts[0]!.nativeMid,
        row.text_quote_source_id
      )
  }
  db.prepare('UPDATE standalone_delivery SET text_ack_hash=? WHERE delivery_id=?').run(receiptHash, deliveryId)
  return true
}

/** Read a verified exact bubble; callers also enforce their own history cutoff and message count. */
export function readVerifiedAssistantQuote(
  db: Db,
  chatId: string,
  nativeMid: string,
  exactQuoteText: string,
  forgetEpoch: number
): { position: number; turnId: string; text: string } | undefined {
  if (forgetEpoch !== epoch(db, chatId)) return
  const row = db
    .prepare(
      `SELECT s.id AS position,s.turn_id AS turnId,s.content,q.bubble_index,q.text_sha256
    FROM assistant_native_quote q JOIN session_message s ON s.id=q.session_message_id AND s.chat_id=q.chat_id
    JOIN standalone_delivery d ON d.delivery_id=q.delivery_id AND d.chat_id=q.chat_id AND d.turn_id=s.turn_id
      AND d.text_quote_source_id=s.id AND d.kind='text' AND d.state='confirmed' AND d.text_ack_hash IS NOT NULL
    WHERE q.chat_id=? AND q.native_mid=? AND q.forget_epoch=? AND s.role='assistant'
      AND NOT EXISTS (SELECT 1 FROM session_message u WHERE u.chat_id=q.chat_id AND u.mid=q.native_mid AND u.role='user')
      AND NOT EXISTS (SELECT 1 FROM inbound_message i WHERE i.chat_id=q.chat_id AND i.mid=q.native_mid)
      AND NOT EXISTS (SELECT 1 FROM web_photo_ingress p WHERE p.chat_id=q.chat_id AND p.inbound_mid=q.native_mid)`
    )
    .get(chatId, nativeMid, forgetEpoch) as
    { position: number; turnId: string; content: string; bubble_index: number; text_sha256: string } | undefined
  if (!row || row.content === FORGOTTEN_MESSAGE) return
  const text = photoReplyBubbles(row.content)?.[row.bubble_index]
  if (text === undefined || text !== exactQuoteText || sha(text) !== row.text_sha256) return
  return { position: row.position, turnId: row.turnId, text }
}

/** The preserved high-water row is not an exception to native quote retention. */
export function pruneAssistantQuotes(db: Db, windowCutoff: string): void {
  db.prepare(
    `DELETE FROM assistant_native_quote WHERE session_message_id IN (
    SELECT id FROM session_message WHERE created_at<?)`
  ).run(windowCutoff)
  db.prepare(
    `UPDATE standalone_delivery SET text_quote_source_id=NULL WHERE text_quote_source_id IN (
    SELECT id FROM session_message WHERE created_at<?)`
  ).run(windowCutoff)
}
