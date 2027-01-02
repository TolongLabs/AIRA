import { pruneAssistantQuotes } from './assistant-quote.js'
import type { Db } from './database.js'

/** Scrub drafts before the same-chat forget transaction commits. Never reopen a native claim. */
export function forgetPhotoEvidence(db: Db, chatId: string, at: string): void {
  db.prepare(
    `UPDATE web_photo_ingress SET subject = NULL, depiction = NULL, subject_evidence = NULL, resolution_plan = NULL,
       cancelled_at = coalesce(cancelled_at, ?)
     WHERE chat_id = ? AND disposition = 'owned'`
  ).run(at, chatId)
  db.prepare('DELETE FROM web_photo_clarification WHERE chat_id = ?').run(chatId)
  db.prepare(
    `UPDATE standalone_delivery SET expires_at = min(expires_at, ?)
     WHERE chat_id = ? AND state = 'pending' AND EXISTS (SELECT 1 FROM web_photo_ingress p
       WHERE p.chat_id=standalone_delivery.chat_id AND p.inbound_mid=standalone_delivery.inbound_mid AND p.disposition='owned')`
  ).run(at, chatId)
  db.prepare(
    `UPDATE web_photo_checkpoint SET confirmed_reply = '', unsent_reply = '', uncertain_reply = '',
       close_metadata = '{"forgotten":true}', dispatch_deadline = min(dispatch_deadline, ?)
     WHERE chat_id = ?`
  ).run(at, chatId)
}

/** Private verbatim data follows the window lifetime. */
export function prunePhotoEvidence(db: Db, at: string, windowCutoff: string): void {
  pruneAssistantQuotes(db, windowCutoff)
  // Source rows cascade on deletion. A delayed ordinary turn can have older ingress than either source row.
  db.prepare(
    `DELETE FROM ordinary_text_receipt WHERE expires_at<? OR EXISTS (
    SELECT 1 FROM web_photo_ingress p WHERE p.chat_id=ordinary_text_receipt.chat_id
      AND p.inbound_mid=ordinary_text_receipt.inbound_mid AND p.created_at<?)`
  ).run(at, windowCutoff)
  db.prepare('UPDATE web_photo_ingress SET quote_hash=NULL WHERE created_at<? AND quote_hash IS NOT NULL').run(
    windowCutoff
  )
  db.prepare(
    `UPDATE web_photo_ingress SET subject = NULL, depiction = NULL, subject_evidence = NULL, resolution_plan = NULL,
       cancelled_at = coalesce(cancelled_at, ?)
     WHERE created_at < ? AND disposition = 'owned'`
  ).run(at, windowCutoff)
  db.prepare(
    `UPDATE standalone_delivery SET expires_at = min(expires_at, ?)
     WHERE state = 'pending' AND web_photo_receipt_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM web_photo_ingress p WHERE p.chat_id = standalone_delivery.chat_id
         AND p.inbound_mid = standalone_delivery.inbound_mid AND p.created_at < ?)`
  ).run(at, windowCutoff)
  db.prepare(
    `UPDATE web_photo_checkpoint SET confirmed_reply = '', unsent_reply = '', uncertain_reply = '',
       close_metadata = '{"forgotten":true}', dispatch_deadline = min(dispatch_deadline, ?)
     WHERE created_at < ?`
  ).run(at, windowCutoff)
  db.prepare(
    'DELETE FROM web_photo_clarification WHERE expires_at <= ? OR EXISTS (SELECT 1 FROM web_photo_ingress p WHERE p.chat_id = web_photo_clarification.chat_id AND p.inbound_mid = web_photo_clarification.origin_mid AND p.created_at < ?)'
  ).run(at, windowCutoff)
}

/** Dedup bindings follow the inbound lifetime. `deleteInbound` archives the inbound rows before it deletes them. */
export function retirePhotoIngress(
  db: Db,
  retentionCutoff: string,
  deleteInbound: (where: string, params: string[]) => number
): number {
  // Retire abandoned, never-started ingress after the dedup horizon. Preserve a reserved
  // high-water window row until the ordinary window pruner removes it.
  const retired = deleteInbound(
    `received_at < ? AND turn_id IS NULL AND EXISTS (
      SELECT 1 FROM web_photo_ingress p WHERE p.chat_id = inbound_message.chat_id
        AND p.inbound_mid = inbound_message.mid AND p.disposition = 'owned')
      AND NOT EXISTS (SELECT 1 FROM session_message s WHERE s.chat_id = inbound_message.chat_id
        AND s.mid = inbound_message.mid)`,
    [retentionCutoff]
  )
  // Don't orphan still-running ownership or a dedup binding with an extant inbound row.
  db.prepare(
    `DELETE FROM web_photo_ingress WHERE created_at < ?
      AND NOT EXISTS (SELECT 1 FROM web_photo_checkpoint c WHERE c.chat_id = web_photo_ingress.chat_id
        AND c.inbound_mid = web_photo_ingress.inbound_mid)
      AND NOT EXISTS (SELECT 1 FROM inbound_message i WHERE i.chat_id = web_photo_ingress.chat_id
        AND i.mid = web_photo_ingress.inbound_mid)
      AND NOT EXISTS (SELECT 1 FROM session_message s WHERE s.chat_id = web_photo_ingress.chat_id
        AND s.mid = web_photo_ingress.inbound_mid)`
  ).run(retentionCutoff)
  return retired
}
