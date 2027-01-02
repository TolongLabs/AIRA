import { FORGOTTEN_MESSAGE } from '../memory/types.js'
import type { Db } from './database.js'

/**
 * Clears each quote whose message is not stored with its text since `since`. A quote is a copy of that text, and a
 * later forget finds the copy only through its message. A reply of AIRA can also be found by its delivery receipts.
 */
export function clearUnsourcedQuotes(db: Db, since: string): void {
  db.prepare(
    `UPDATE session_message SET quote = NULL WHERE quote IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM session_message s WHERE s.chat_id = session_message.chat_id AND s.created_at >= @since
         AND s.content <> @removed AND (s.mid = session_message.quote_mid
           OR s.id IN (SELECT session_message_id FROM assistant_native_quote q
             WHERE q.chat_id = session_message.chat_id AND q.native_mid = session_message.quote_mid)
           OR s.id IN (SELECT session_message_id FROM ordinary_text_receipt o
             WHERE o.chat_id = session_message.chat_id AND o.native_mid = session_message.quote_mid))
       UNION ALL
       SELECT 1 FROM group_context g WHERE g.chat_id = session_message.chat_id AND g.mid = session_message.quote_mid
         AND g.created_at >= @since AND g.content IS NOT NULL)`
  ).run({ since, removed: FORGOTTEN_MESSAGE })
}
