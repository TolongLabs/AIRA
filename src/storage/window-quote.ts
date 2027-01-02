import { FORGOTTEN_MESSAGE } from '../memory/types.js'
import type { Db } from './database.js'

/**
 * Clears each quote whose message is not stored with its text since `since`. A quote is a copy of that text, and a
 * later forget finds the copy only through its message. A quote of AIRA's own words stays until its message is known
 * to be older, because a reply can be stored without its message id.
 */
export function clearUnsourcedQuotes(db: Db, since: string): void {
  const source = `SELECT 1 FROM session_message s WHERE s.chat_id = session_message.chat_id
    AND s.mid = session_message.quote_mid`
  db.prepare(
    `UPDATE session_message SET quote = NULL WHERE quote IS NOT NULL AND CASE quote_of_aira WHEN 1 THEN EXISTS (${source} AND s.created_at < @since)
         ELSE NOT EXISTS (${source} AND s.created_at >= @since AND s.content <> @removed
           UNION ALL SELECT 1 FROM group_context g WHERE g.chat_id = session_message.chat_id
             AND g.mid = session_message.quote_mid AND g.created_at >= @since AND g.content IS NOT NULL) END`
  ).run({ since, removed: FORGOTTEN_MESSAGE })
}
