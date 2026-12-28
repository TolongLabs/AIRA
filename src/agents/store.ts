import { createHash, randomUUID } from 'node:crypto'
import type { Db } from '../storage/database.js'
import { AgentError, type AgentRuntime, type EndAccess, type Kind, type SessionRow, type Store } from './types.js'

const tables = {
  message: ['agent_message', 'message_id'],
  draft: ['agent_draft', 'draft_id'],
  post: ['agent_group_post', 'post_id'],
  file: ['agent_file', 'file_id'],
  login: ['agent_login', 'login_id'],
  delivery: ['agent_outbox', 'delivery_id'],
  outcome: ['agent_outcome', 'message_id']
} as const

const transitions: Record<Kind, Record<string, string[]>> = {
  draft: { open: ['confirmed', 'cancelled', 'lapsed'] },
  post: { armed: ['used', 'expired', 'cancelled'] },
  message: {
    waiting: ['reserved', 'expired', 'cancelled'],
    reserved: ['waiting', 'picked_up', 'cancelled', 'expired'],
    open: ['answered', 'closed', 'expired']
  },
  delivery: {
    pending: ['claimed', 'cancelled'],
    claimed: ['confirmed', 'failed', 'unknown'],
    failed: ['pending', 'cancelled']
  },
  login: {
    coded: ['claimed', 'expired', 'denied'],
    claimed: ['approved', 'denied', 'expired'],
    approved: ['issued', 'expired', 'denied'],
    issued: ['redeemed', 'expired', 'denied']
  },
  file: {
    requested: ['issued', 'cancelled', 'expired'],
    issued: ['uploading', 'requested', 'cancelled', 'expired'],
    uploading: ['stored', 'requested', 'cancelled', 'expired'],
    stored: ['sent', 'expired', 'cancelled']
  }
}

function columns(db: Db, table: string, fields: object): string[] {
  const names = Object.keys(fields)
  const allowed = db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table)
  if (names.some((name) => !allowed.includes(name))) throw new AgentError('invalid_request', 'Invalid field')
  return names
}

const selectSession = `SELECT s.session_id AS id, s.connection_id AS connectionId, c.subject_id AS subjectId,
  c.machine, c.app, s.name, s.project, s.state, s.status_only AS statusOnly, s.last_seen_at AS lastSeenAt
  FROM agent_session s JOIN agent_connection c USING(connection_id) JOIN agent_person p USING(subject_id)
  WHERE c.state='active' AND p.state='allowed'`

function rows(db: Db, condition: string, ...args: string[]): SessionRow[] {
  const sessions = db
    .prepare(`${selectSession} AND ${condition} ORDER BY s.last_seen_at DESC, s.session_id`)
    .all(...args) as Omit<SessionRow, 'shares'>[]
  const shares = db.prepare(`SELECT chat_id AS chatId, shown_name AS shownName FROM agent_share
    WHERE session_id=? ORDER BY chat_id`)
  return sessions.map((row) => ({
    ...row,
    statusOnly: Boolean(row.statusOnly),
    shares: shares.all(row.id) as SessionRow['shares']
  }))
}

function session(db: Db, id: string): SessionRow | null {
  return rows(db, 's.session_id=?', id)[0] ?? null
}

function label(value: string): string {
  const name = value.normalize('NFC')
  if (!name.trim() || name !== name.trim() || !/^[\p{L}\p{M}\p{Nd} _./#+()-]+$/u.test(name) || [...name].length > 40) {
    throw new AgentError('name_invalid', 'Use a plain name with at most 40 characters.')
  }
  return name
}

export function checkInLabels(input: { name: string; project: string }) {
  const name = label(input.name)
  const project = label(input.project)
  if (/(^|\/)\.{0,2}(\/|$)/.test(name) || project.includes('/') || project === '.' || project === '..')
    throw new AgentError('name_invalid', 'Use a plain name and a project folder without a path.')
  return { name, project }
}

export function createStore(runtime: AgentRuntime, endAccess: EndAccess): Store {
  return {
    session,
    sessions(db, { subjectId, sharedIn }) {
      if (sharedIn === undefined) return rows(db, 'c.subject_id=?', subjectId)
      return rows(
        db,
        `c.subject_id=? AND EXISTS (
        SELECT 1 FROM agent_share a WHERE a.session_id=s.session_id AND a.chat_id=?)`,
        subjectId,
        sharedIn
      )
    },
    add(db, kind, row) {
      if (!Object.hasOwn(tables, kind)) throw new AgentError('invalid_request', 'Invalid kind')
      const [table, key] = tables[kind]
      const id = row[key] ?? kind + '_' + randomUUID()
      if (typeof id !== 'string' || !id) throw new AgentError('invalid_request', 'Invalid id')
      if (kind === 'message' && (row.state === 'waiting' || row.state === 'reserved')) {
        const count = db
          .prepare(
            `SELECT count(*) FROM agent_message WHERE session_id=?
          AND state IN ('waiting','reserved')`
          )
          .pluck()
          .get(row.session_id) as number
        if (count >= 20) throw new AgentError('slow_down', 'Waiting message limit reached', 60)
      }
      const values = { ...row, [key]: id }
      const names = columns(db, table, values)
      db.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(
        ...Object.values(values)
      )
      return id
    },
    move(db, kind, id, from, to, set = {}) {
      if (
        !Object.hasOwn(transitions, kind) ||
        !Object.hasOwn(transitions[kind], from) ||
        !transitions[kind][from]?.includes(to)
      )
        return false
      const [table, key] = tables[kind]
      const names = columns(db, table, set)
      if (names.some((name) => [key, 'state', 'created_at', 'text_expires_at'].includes(name))) {
        throw new AgentError('invalid_request', 'Immutable field')
      }
      const assignments = ['state=?', ...names.map((name) => name + '=?')]
      return (
        db
          .prepare(`UPDATE ${table} SET ${assignments.join(',')} WHERE ${key}=? AND state=?`)
          .run(to, ...Object.values(set), id, from).changes === 1
      )
    },
    checkIn(db, connectionId, input) {
      const { name, project } = checkInLabels(input)
      if (!/^[A-Za-z0-9._:-]{8,128}$/.test(input.clientSessionId)) {
        throw new AgentError('session_mismatch', 'Use this session’s own id.')
      }
      if (
        !db
          .prepare(
            `SELECT 1 FROM agent_connection c JOIN agent_person p USING(subject_id)
        WHERE connection_id=? AND c.state='active' AND p.state='allowed'`
          )
          .get(connectionId)
      ) {
        throw new AgentError('not_allowed', 'Connection unavailable')
      }
      const clientKey = createHash('sha256').update(input.clientSessionId).digest('hex')
      const previous = rows(db, 's.connection_id=? AND s.client_key=?', connectionId, clientKey)[0]
      const now = runtime.now()
      const at = now.toISOString()
      const id = previous?.id ?? 'ses_' + randomUUID().replaceAll('-', '')
      const state = input.state ?? 'working'
      if (previous) {
        if (previous.project !== project) {
          for (const { chatId } of previous.shares) endAccess({ share: { session: id, chatId } }, 'project_change')
        }
        const open = db.prepare("SELECT 1 FROM agent_message WHERE session_id=? AND state='open'").get(id)
        const next = open ? 'needs_you' : state
        db.prepare(
          `UPDATE agent_session SET name=?, project=?, state=?, last_seen_at=?,
          state_at=CASE WHEN state=? THEN state_at ELSE ? END WHERE session_id=? AND state=?`
        ).run(name, project, next, at, next, at, id, previous.state)
      } else {
        const live = db
          .prepare(
            `SELECT session_id, last_seen_at FROM agent_session WHERE connection_id=?
          ORDER BY last_seen_at, rowid`
          )
          .all(connectionId) as { session_id: string; last_seen_at: string }[]
        const oldest = live[0]
        if (live.length >= 30 && oldest) {
          if (now.getTime() - Date.parse(oldest.last_seen_at) < 86_400_000) {
            throw new AgentError('slow_down', 'Session limit reached', 3600)
          }
          endAccess({ session: oldest.session_id }, 'replaced')
        }
        db.prepare(
          `INSERT INTO agent_session
          (session_id,connection_id,client_key,name,project,state,state_at,created_at,last_seen_at)
          VALUES (?,?,?,?,?,?,?,?,?)`
        ).run(id, connectionId, clientKey, name, project, state, at, at, at)
      }
      const result = session(db, id)
      if (!result) throw new AgentError('not_allowed', 'Session unavailable')
      return result
    }
  }
}
