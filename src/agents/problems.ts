import type { Db } from '../storage/database.js'

interface Problem {
  code: string
  at: string | null
  reason: string | null
}

export function problems(db: Db, subject: string, now: Date) {
  // Outcomes survive session deletion, while messages survive acknowledgement of an outcome.
  // A pickup that failed before its deadline had already lost its text.
  const rows = db
    .prepare<{ subject: string; since: string }, Problem>(
      `WITH live AS (
        SELECT connection_id, created_at FROM agent_connection WHERE subject_id=@subject AND state='active'
      ), history(code, at, reason, seq) AS (
        SELECT 'not_connected', NULL, NULL, 0 WHERE NOT EXISTS (SELECT 1 FROM live)
        UNION ALL
        SELECT 'never_checked_in', created_at, NULL, 0 FROM live
        WHERE NOT EXISTS (SELECT 1 FROM agent_session s WHERE s.connection_id=live.connection_id)
        UNION ALL
        SELECT 'disconnected', ended_at, end_reason, 0 FROM agent_connection
        WHERE subject_id=@subject AND state='ended'
        UNION ALL
        SELECT 'delivery_unknown', finished_at, NULL, 0 FROM agent_outbox
        WHERE for_subject_id=@subject AND state='unknown' AND finished_at IS NOT NULL
        UNION ALL
        SELECT CASE WHEN settled_at<expires_at THEN 'text_gone' ELSE 'expired' END, settled_at, NULL, 0
        FROM agent_message WHERE sender_subject_id=@subject AND state='expired' AND settled_at IS NOT NULL
        UNION ALL
        SELECT 'expired', at, NULL, 0 FROM agent_outcome o WHERE subject_id=@subject AND outcome='expired'
        AND NOT EXISTS (SELECT 1 FROM agent_message m WHERE m.message_id=o.message_id AND m.sender_subject_id=@subject)
        UNION ALL
        SELECT CASE WHEN kind='link_error' THEN 'code_expired' ELSE kind END, at, NULL, rowid
        FROM agent_event WHERE subject_id=@subject AND at>@since
        AND kind IN ('link_error','code_expired','text_gone','status_only','expired','delivery_unknown','disconnected')
      )
      SELECT code, at, CASE WHEN count(DISTINCT reason)=1 THEN min(reason) END AS reason
      FROM history GROUP BY code, at ORDER BY at IS NULL DESC, at DESC, max(seq) DESC, code LIMIT 3`
    )
    .all({ subject, since: new Date(+now - 86_400_000).toISOString() })
  return rows.map(({ code, at, reason }) => {
    if (!at) return { code }
    return reason ? { code, at, by: reason } : { code, at }
  })
}
