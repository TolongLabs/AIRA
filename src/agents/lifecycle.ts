import type { Db } from '../storage/database.js'
import { recoverEpoch } from './end-access.js'
import { sweepDeliveries } from './outbox.js'
import type { AgentRuntime, EndAccess, Spool } from './types.js'

const day = 86400_000
const minute = 60_000

function purge(db: Db, now: Date) {
  const before = (days: number) => new Date(+now - days * day).toISOString()
  const week = before(7)
  const month = before(30)
  let purged = 0
  function prune(sql: string, ...args: string[]) {
    purged += db.prepare(sql).run(...args).changes
  }
  // Metadata only. No export callback, and no removal of a live permission.
  prune('DELETE FROM agent_native WHERE kept_until<=?', before(0))
  prune('DELETE FROM agent_inbound WHERE created_at<=?', week)
  prune('DELETE FROM agent_outcome WHERE at<=?', month)
  prune('DELETE FROM agent_event WHERE at<=?', before(1))
  prune('DELETE FROM agent_listing WHERE created_at<=?', before(1))
  prune("DELETE FROM agent_request WHERE state='pending' AND requested_at<=?", week)
  prune("DELETE FROM agent_request WHERE state='declined' AND decided_at<=?", before(1))
  prune("DELETE FROM agent_draft WHERE state<>'open' AND created_at<=?", before(1))
  prune("DELETE FROM agent_login WHERE state IN ('expired','denied','redeemed') AND expires_at<=?", before(1))
  prune('DELETE FROM agent_token WHERE expires_at<=?', week)
  prune("DELETE FROM agent_connection WHERE state='ended' AND ended_at<=?", month)
  prune(
    `DELETE FROM agent_client WHERE last_used_at<=?
    AND NOT EXISTS (SELECT 1 FROM agent_connection WHERE client_id=agent_client.client_id)
    AND NOT EXISTS (SELECT 1 FROM agent_login WHERE client_id=agent_client.client_id)`,
    before(90)
  )
  prune("DELETE FROM agent_group_post WHERE state<>'armed' AND expires_at<=?", week)
  prune("DELETE FROM agent_file WHERE state IN ('sent','cancelled','expired') AND expires_at<=?", week)
  prune(
    `DELETE FROM agent_outbox WHERE (state IN ('confirmed','cancelled','failed') AND finished_at<=?)
    OR (state='unknown' AND finished_at<=?)`,
    week,
    before(365)
  )
  prune("DELETE FROM agent_message WHERE settled_at<=? AND state NOT IN ('open','waiting','reserved')", week)
  return purged
}

function lapse(db: Db, at: string) {
  let expired = 0
  for (const sql of [
    "UPDATE agent_login SET state='expired',grant_hash=NULL WHERE state IN ('coded','claimed','approved','issued') AND expires_at<=?",
    "UPDATE agent_draft SET state='lapsed' WHERE state='open' AND expires_at<=?",
    "UPDATE agent_group_post SET state='expired' WHERE state='armed' AND expires_at<=?",
    "UPDATE agent_file SET state='expired',upload_hash=NULL,upload_expires_at=NULL WHERE state IN ('requested','issued','stored') AND expires_at<=?",
    "UPDATE agent_file SET state='requested',upload_hash=NULL,upload_expires_at=NULL WHERE state='issued' AND upload_expires_at<=?"
  ])
    expired += db.prepare(sql).run(at).changes
  expired += db
    .prepare("UPDATE agent_message SET state='expired',settled_at=? WHERE state='open' AND expires_at<=?")
    .run(at, at).changes
  db.prepare(
    `UPDATE agent_session SET state='idle',state_at=? WHERE state='needs_you'
    AND NOT EXISTS (SELECT 1 FROM agent_message WHERE session_id=agent_session.session_id AND state='open')`
  ).run(at)
  // The saved order of a group list holds session ids, and no later page uses it after 30 minutes.
  db.prepare(
    `UPDATE agent_outbox SET reason=NULL WHERE moment='slash' AND page IS NOT NULL AND reason IS NOT NULL
    AND CASE WHEN json_valid(reason) THEN coalesce(json_extract(reason,'$.at'),'') ELSE '' END<=?
    AND chat_id IN (SELECT chat_id FROM chat WHERE type='group')`
  ).run(new Date(Date.parse(at) - 30 * minute).toISOString())
  db.prepare(
    `UPDATE agent_outbox SET state='cancelled',finished_at=? WHERE state IN ('pending','failed')
    AND (text_expires_at<=? OR (moment='confirm' AND NOT EXISTS (
      SELECT 1 FROM agent_draft WHERE draft_id=agent_outbox.about AND state='open'
    )) OR (file_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM agent_file WHERE file_id=agent_outbox.file_id AND state='stored'
    )))`
  ).run(at, at)
  return expired
}

function keepTexts(db: Db, now: Date) {
  const pickup = new Date(+now - 10 * minute).toISOString()
  return new Set(
    db
      .prepare<[string], string>(
        `
    SELECT draft_id FROM agent_draft WHERE state='open'
    UNION ALL SELECT message_id FROM agent_message WHERE
      state IN ('waiting','reserved','noted','open','answered','closed')
      OR (state='picked_up' AND picked_up_at>?)
      OR (state='expired' AND EXISTS (SELECT 1 FROM agent_outbox o
        WHERE o.about=agent_message.message_id AND o.moment='expired' AND o.state IN ('pending','claimed','failed')))
    UNION ALL SELECT delivery_id FROM agent_outbox WHERE state IN ('pending','claimed') OR (state='failed' AND attempts<=5)
  `
      )
      .pluck()
      .all(pickup)
  )
}

interface Options {
  spool: Spool
  handoff: { expire: (now: Date) => number }
  endAccess: EndAccess
}

export function createLifecycle(runtime: AgentRuntime, { spool, handoff, endAccess }: Options) {
  const { storage } = runtime
  function sweep(now: Date) {
    const at = now.toISOString()
    sweepDeliveries(runtime, now)
    const due = storage.read((db) => ({
      sessions: db
        .prepare<[string], string>('SELECT session_id FROM agent_session WHERE last_seen_at<=?')
        .pluck()
        .all(new Date(+now - 7 * day).toISOString()),
      connections: db
        .prepare<[string], string>(
          `SELECT connection_id FROM agent_connection c WHERE state='active'
        AND (SELECT max(expires_at) FROM agent_token WHERE connection_id=c.connection_id)<=?`
        )
        .pluck()
        .all(at)
    }))
    for (const connection of due.connections) endAccess({ connection }, 'expired')
    for (const session of due.sessions) endAccess({ session }, 'expired')
    const messages = handoff.expire(now)
    const { expired, purged, keep } = storage.tx((db) => {
      const expired = lapse(db, at) + messages
      return { expired, purged: purge(db, now), keep: keepTexts(db, now) }
    })
    const removed = spool.sweep(keep, now)
    runtime.log('agents.sweep', { expired, purged, removed })
    return { expired, purged: purged + removed }
  }

  function recover() {
    recoverEpoch(runtime, endAccess)
    const now = runtime.now()
    if (runtime.held) {
      // A legacy host's database can hold group work. A standalone install never serves it.
      const groups = storage.read(
        (db) =>
          db
            .prepare(
              `WITH g AS (SELECT chat_id FROM chat WHERE type='group')
        SELECT (SELECT count(*) FROM agent_message WHERE origin_chat_id IN g) AS messages,
          (SELECT count(*) FROM agent_share WHERE chat_id IN g) AS shares,
          (SELECT count(*) FROM agent_outbox WHERE chat_id IN g AND state IN ('pending','failed','claimed')) AS cards,
          (SELECT count(*) FROM agent_draft WHERE state='open' AND (chat_id IN g OR target_chat_id IN g)) AS drafts,
          (SELECT count(*) FROM agent_group_post WHERE state='armed') AS posts`
            )
            .get() as { messages: number; shares: number; cards: number; drafts: number; posts: number }
      )
      const live = storage.read((db) =>
        db
          .prepare(
            `SELECT 1 FROM agent_message m JOIN chat c ON c.chat_id=m.origin_chat_id WHERE c.type='group'
          AND (m.state IN ('waiting','reserved') OR (m.state='picked_up' AND m.picked_up_at>?))`
          )
          .get(new Date(+now - 10 * minute).toISOString())
      )
      if (live || groups.shares || groups.cards || groups.drafts || groups.posts) {
        endAccess('groups', 'disabled')
        runtime.log('agents.group_work_cancelled', groups)
      }
    }
    if (runtime.config.enabled === 'off') {
      const pending = storage.read((db) =>
        db
          .prepare(
            `SELECT 1 FROM agent_outbox WHERE state IN ('pending','failed','claimed')
        UNION ALL SELECT 1 FROM agent_draft WHERE state='open'
        UNION ALL SELECT 1 FROM agent_file WHERE state IN ('requested','issued','uploading','stored')
        UNION ALL SELECT 1 FROM agent_group_post WHERE state='armed'
        UNION ALL SELECT 1 FROM agent_login WHERE state IN ('coded','claimed','approved','issued')
        UNION ALL SELECT 1 FROM agent_message WHERE state IN ('waiting','reserved','open') LIMIT 1`
          )
          .get()
      )
      if (pending) endAccess('cards', 'disabled')
    } else {
      const resource = runtime.config.publicUrl + '/mcp'
      const stale = storage.read((db) =>
        db
          .prepare<[string], string>("SELECT connection_id FROM agent_connection WHERE state='active' AND resource<>?")
          .pluck()
          .all(resource)
      )
      for (const connection of stale) endAccess({ connection }, 'address_change')
      storage.tx((db) =>
        db
          .prepare(
            `UPDATE agent_login SET state='expired', grant_hash=NULL
        WHERE state IN ('coded','claimed','approved','issued') AND resource IS NOT NULL AND resource<>?`
          )
          .run(resource)
      )
    }
    storage.tx((db) => {
      db.exec(`UPDATE agent_message SET state='waiting',reserved_by=NULL WHERE state='reserved';
        UPDATE agent_file SET state=CASE WHEN tries>=3 THEN 'cancelled' ELSE 'requested' END,upload_hash=NULL,upload_expires_at=NULL
          WHERE state='uploading';
        DELETE FROM agent_group;`)
    })
    // The sweep is a retention pass, not recovery: a candidate core leaves it to the core that replaces it.
    if (!runtime.standby) sweep(now)
  }
  return { recover, sweep }
}
