import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from '../storage/database.js'
import { agentPath, privateDirectory, syncDirectory, unlinkIfPresent, writePrivate } from './spool.js'
import type { AgentRuntime, EndAccess, EndScope, Spool } from './types.js'

function epoch(db: Db): number {
  return db.prepare('SELECT epoch FROM agent_state WHERE id=1').pluck().get() as number
}

function diskEpoch(runtime: AgentRuntime): number | null {
  try {
    const value = readFileSync(join(runtime.root, 'agents', 'epoch'), 'utf8').trim()
    return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : -1
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function publish(runtime: AgentRuntime, value: number): void {
  if (!Number.isSafeInteger(value)) throw new Error('Invalid agent epoch')
  const dir = privateDirectory(join(runtime.root, 'agents'))
  const temporary = join(dir, '.' + randomUUID())
  writePrivate(temporary, String(value))
  try {
    renameSync(temporary, join(dir, 'epoch'))
    syncDirectory(dir)
    syncDirectory(runtime.root)
  } finally {
    unlinkIfPresent(temporary)
  }
}

export function recoverEpoch(runtime: AgentRuntime, endAccess: EndAccess): void {
  const disk = diskEpoch(runtime)
  const { current, populated } = runtime.storage.read((db) => ({
    current: epoch(db),
    populated: db
      .prepare(
        `SELECT 1 FROM agent_connection UNION ALL SELECT 1 FROM agent_login
      UNION ALL SELECT 1 FROM agent_person WHERE state='allowed'
      UNION ALL SELECT 1 FROM agent_request WHERE state<>'blocked' LIMIT 1`
      )
      .get()
  }))
  if (disk === current) return
  if (disk === null && current === 0 && !populated) {
    publish(runtime, 0)
    return
  }
  endAccess('everything', 'restore')
  runtime.alert('agents_keys_reset')
}

interface Cleanup {
  texts: Set<string>
  files: Set<string>
}

function cancel(db: Db, scope: EndScope, reason: string, now: Date): Cleanup {
  const at = now.toISOString()
  const texts = new Set<string>()
  const files = new Set<string>()
  const groups = scope === 'groups'
  const all = typeof scope === 'string' && !groups
  const one = typeof scope === 'string' ? undefined : scope
  const share = one && 'share' in one ? one.share : undefined
  const person = one && 'person' in one ? one.person : null
  const connection = one && 'connection' in one ? one.connection : null
  const session = one && 'session' in one ? one.session : share?.session
  const group = share?.chatId ?? null
  const connections =
    person !== null
      ? 'SELECT connection_id FROM agent_connection WHERE subject_id=@person'
      : connection !== null
        ? 'SELECT @connection'
        : 'SELECT connection_id FROM agent_connection'
  const sessions =
    session !== undefined
      ? 'SELECT @session'
      : `SELECT session_id FROM agent_session WHERE connection_id IN (${connections})`
  const params = { person, connection, session: session ?? null, group, at }
  const target = `session_id IN (${sessions})`
  const groupChats = "(SELECT chat_id FROM chat WHERE type='group')"
  const drafts = groups
    ? `(chat_id IN ${groupChats} OR target_chat_id IN ${groupChats})`
    : `${target} AND (@group IS NULL OR chat_id=@group OR target_chat_id=@group)`
  const messages = groups
    ? `(origin_chat_id IN ${groupChats} OR message_id IN
    (SELECT message_id FROM agent_file WHERE target_chat_id IN ${groupChats}))`
    : `${target} AND (@group IS NULL OR origin_chat_id=@group OR message_id IN
    (SELECT message_id FROM agent_file WHERE target_chat_id=@group))`
  const uploads = `message_id IN (SELECT message_id FROM agent_message WHERE ${messages})`
  const deliveries = all
    ? '1'
    : groups
      ? `chat_id IN ${groupChats}
    OR about IN (SELECT draft_id FROM agent_draft WHERE ${drafts})
    OR about IN (SELECT message_id FROM agent_message WHERE ${messages})
    OR file_id IN (SELECT file_id FROM agent_file WHERE ${uploads})`
      : `(${target} AND (@group IS NULL OR chat_id=@group))
    OR about IN (SELECT draft_id FROM agent_draft WHERE ${drafts})
    OR about IN (SELECT message_id FROM agent_message WHERE ${messages})
    OR file_id IN (SELECT file_id FROM agent_file WHERE ${uploads})
    OR for_subject_id=@person`

  // A claim may already have reached the bridge. Never let a late refusal reopen it.
  const cancelled = db
    .prepare(
      `UPDATE agent_outbox SET finished_at=@at,
    state=CASE WHEN state='claimed' THEN 'unknown' ELSE 'cancelled' END
    WHERE state IN ('pending','failed','claimed') AND (${deliveries}) RETURNING delivery_id`
    )
    .pluck()
    .all(params) as string[]
  for (const id of cancelled) texts.add(id)

  db.prepare(
    `UPDATE agent_group_post SET state='cancelled'
    WHERE state='armed' AND ${groups ? `chat_id IN ${groupChats}` : `${target} AND (@group IS NULL OR chat_id=@group)`}`
  ).run(params)
  db.prepare(`UPDATE agent_draft SET state='cancelled' WHERE state='open' AND ${drafts}`).run(params)
  for (const id of db.prepare(`SELECT draft_id FROM agent_draft WHERE ${drafts}`).pluck().all(params) as string[]) {
    texts.add(id)
  }

  const waiting = db
    .prepare(
      `UPDATE agent_message SET state='cancelled', reserved_by=NULL, settled_at=@at
    WHERE state IN ('waiting','reserved') AND ${messages}
    RETURNING message_id, sender_subject_id, session_id`
    )
    .all(params) as {
    message_id: string
    sender_subject_id: string
    session_id: string
  }[]
  const outcome = db.prepare(`INSERT INTO agent_outcome (message_id,subject_id,session_name,outcome,at)
    SELECT ?, ?, name, 'cancelled', ? FROM agent_session WHERE session_id=?`)
  for (const row of waiting) outcome.run(row.message_id, row.sender_subject_id, at, row.session_id)
  for (const id of db
    .prepare(`SELECT message_id FROM agent_message WHERE ${messages}`)
    .pluck()
    .all(params) as string[]) {
    texts.add(id)
  }
  db.prepare(
    `UPDATE agent_file SET state='cancelled', upload_hash=NULL, upload_expires_at=NULL
    WHERE state IN ('requested','issued','uploading','stored') AND ${uploads}`
  ).run(params)
  for (const id of db.prepare(`SELECT file_id FROM agent_file WHERE ${uploads}`).pluck().all(params) as string[]) {
    files.add(id)
  }

  if (share) {
    db.prepare('DELETE FROM agent_share WHERE session_id=? AND chat_id=?').run(share.session, share.chatId)
  } else if (groups) {
    db.prepare(`DELETE FROM agent_share WHERE chat_id IN ${groupChats}`).run()
  } else if (scope !== 'cards' && scope !== 'route') {
    const until = new Date(now.getTime() + 365 * 86_400_000).toISOString()
    db.prepare(`UPDATE agent_native SET kept_until=@until WHERE ${target}`).run({ ...params, until })
    db.prepare(`DELETE FROM agent_session WHERE ${target}`).run(params)
    if (session === undefined) {
      db.prepare(`DELETE FROM agent_token WHERE connection_id IN (${connections})`).run(params)
      const endReason =
        scope === 'everything'
          ? 'restore'
          : ['user', 'operator', 'client', 'key_reuse', 'restore'].includes(reason)
            ? reason
            : 'operator'
      db.prepare(
        `UPDATE agent_connection SET state='ended', ended_at=@at, end_reason=@endReason
        WHERE state='active' AND connection_id IN (${connections})`
      ).run({ ...params, endReason })
    }
  }
  if (scope === 'cards' || scope === 'route') {
    db.prepare("UPDATE agent_message SET state='closed',settled_at=? WHERE state='open'").run(at)
  }
  if (scope === 'route') {
    // Nothing handed over is handed over again, and no sign-in finishes on a later route.
    db.prepare("UPDATE agent_message SET picked_up_at=NULL WHERE state='picked_up'").run()
    db.prepare(
      `UPDATE agent_login SET state='expired', expires_at=?, grant_hash=NULL
      WHERE state IN ('coded','claimed','approved','issued')`
    ).run(at)
  }
  if (all || person !== null) {
    db.prepare(
      `UPDATE agent_login SET state='expired', expires_at=@at, grant_hash=NULL
      WHERE state IN ('coded','claimed','approved','issued') AND (@person IS NULL OR subject_id=@person)`
    ).run(params)
    db.prepare('DELETE FROM agent_listing WHERE @person IS NULL OR subject_id=@person').run(params)
  }
  if (scope === 'everything') {
    // An old allowlist could resurrect a removed person through a fresh login.
    db.prepare(
      `UPDATE agent_person SET state='removed', changed_at=?, changed_by='restore'
      WHERE state='allowed'`
    ).run(at)
    db.prepare("DELETE FROM agent_request WHERE state<>'blocked'").run()
    db.prepare('DELETE FROM agent_alias').run()
    db.prepare('DELETE FROM agent_member').run()
  }
  return { texts, files }
}

function alreadyEnded(db: Db, scope: EndScope): boolean {
  if (typeof scope === 'string' || 'person' in scope) return false
  if ('connection' in scope) {
    return !db.prepare("SELECT 1 FROM agent_connection WHERE connection_id=? AND state='active'").get(scope.connection)
  }
  if ('session' in scope) return !db.prepare('SELECT 1 FROM agent_session WHERE session_id=?').get(scope.session)
  return !db
    .prepare('SELECT 1 FROM agent_share WHERE session_id=? AND chat_id=?')
    .get(scope.share.session, scope.share.chatId)
}

export function createEndAccess(runtime: AgentRuntime, spool: Spool): EndAccess {
  return (scope, reason, change) => {
    const result = runtime.storage.tx((db) => {
      if (!change && alreadyEnded(db, scope)) return null
      const current = epoch(db)
      const disk = diskEpoch(runtime)
      if (scope !== 'everything' && disk !== current && !(disk === null && current === 0)) {
        throw new Error('Agent epoch recovery required')
      }
      const next = Math.max(current, disk ?? 0) + 1
      publish(runtime, next)
      db.prepare('UPDATE agent_state SET epoch=? WHERE id=1').run(next)
      change?.(db)
      return { db, next, cleanup: cancel(db, scope, reason, runtime.now()) }
    })
    if (!result) return
    const { db, next, cleanup } = result
    function unlink(): void {
      for (const id of cleanup.texts) {
        try {
          spool.remove(id)
        } catch {
          runtime.alert('agents_spool_overdue')
        }
      }
      for (const id of cleanup.files) {
        try {
          unlinkIfPresent(agentPath(join(runtime.root, 'agents', 'files'), id))
        } catch {
          runtime.alert('agents_spool_overdue')
        }
      }
    }
    // A nested tx only released a savepoint. The synchronous outer transaction
    // will have committed or rolled back by the next microtask.
    if (!db.inTransaction) unlink()
    else
      queueMicrotask(() => {
        if (db.open && epoch(db) >= next) unlink()
      })
  }
}
