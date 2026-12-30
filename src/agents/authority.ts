import { createHash } from 'node:crypto'
import type { Db } from '../storage/database.js'
import { allowedDm, resolvePerson } from './membership.js'
import { requestAnswer } from './requests.js'
import { type Actor, AgentError, type AgentRuntime, type Authority, type Membership } from './types.js'

type Speaker = Exclude<Actor, { door: 'mcp' }>
const shareAge = 600_000
const sendAge = 10_000

function requireAccess(ok: unknown): asserts ok {
  if (!ok) throw new AgentError('not_allowed', 'Action unavailable.')
}

function owns(db: Db, subject: string, session: string) {
  requireAccess(
    db
      .prepare(
        `SELECT 1 FROM agent_session JOIN agent_connection USING(connection_id)
    WHERE session_id=? AND subject_id=? AND agent_connection.state='active'`
      )
      .get(session, subject)
  )
}

export function createAuthority(runtime: AgentRuntime, membership: Membership): Authority {
  function active(db: Db, chat: string, type: Speaker['chatType']) {
    requireAccess(
      db.prepare("SELECT 1 FROM chat WHERE chat_id=? AND type=? AND status='active'").get(chat, type) &&
        runtime.enabledHere(chat)
    )
  }

  function shared(db: Db, session: string, chat: string) {
    requireAccess(db.prepare('SELECT 1 FROM agent_share WHERE session_id=? AND chat_id=?').get(session, chat))
  }

  function scope(db: Db, actor: Speaker, session: string, age?: number) {
    owns(db, actor.subjectId, session)
    if (actor.chatType === 'group') {
      shared(db, session, actor.chatId)
      if (age !== undefined) requireAccess(membership.has(db, actor.chatId, actor.subjectId, age))
    }
  }

  function draft(db: Db, actor: Speaker, id: string, dm: string, age: number) {
    const row = db
      .prepare<
        [string, string, string],
        {
          session_id: string
          created_at: string
          expires_at: string
          target_chat_id: string
          want: string
        }
      >(
        `SELECT session_id, created_at, expires_at, target_chat_id, want FROM agent_draft
      WHERE draft_id=? AND sender_subject_id=? AND chat_id=? AND state='open'`
      )
      .get(id, actor.subjectId, actor.chatId)
    const now = runtime.now().getTime()
    requireAccess(row && Date.parse(row.created_at) <= now && now < Date.parse(row.expires_at))
    scope(db, actor, row.session_id, age)
    if (row.want === 'group_post') requireAccess(row.target_chat_id !== dm)
    if (row.target_chat_id !== dm && row.target_chat_id !== actor.chatId) {
      active(db, row.target_chat_id, 'group')
      shared(db, row.session_id, row.target_chat_id)
      requireAccess(membership.has(db, row.target_chat_id, actor.subjectId, age))
    }
    return row
  }

  function delivery(db: Db, actor: Speaker, id: string, dm: string | null) {
    const row = db
      .prepare<
        [string, string, string, string],
        {
          class: string
          moment: string
          session_id: string | null
          about: string | null
          file_id: string | null
        }
      >(
        `SELECT class,moment,session_id,about,file_id FROM agent_outbox
      WHERE delivery_id=? AND chat_id=? AND for_subject_id=? AND text_expires_at>?
      AND state IN ('pending','claimed','failed')`
      )
      .get(id, actor.chatId, actor.subjectId, runtime.now().toISOString())
    requireAccess(row && actor.subjectId.trim())
    if (!row.session_id) {
      requireAccess(row.class === 'reply' && !row.file_id)
      // A group slash list is rebuilt from current shares by the renderer at claim.
      if (['slash', 'notAllowed', 'notOwner', 'gone', 'trouble'].includes(row.moment)) {
        requireAccess(!dm || actor.chatType === 'group' || actor.chatId === dm)
        return
      }
      requireAccess(dm === actor.chatId && ['connect', 'connected', 'cancelled'].includes(row.moment))
      return
    }
    requireAccess(dm && (actor.chatType === 'group' || actor.chatId === dm))
    if (row.moment === 'confirm') {
      requireAccess(!row.file_id && row.about && draft(db, actor, row.about, dm, sendAge).session_id === row.session_id)
      return
    }
    scope(db, actor, row.session_id, sendAge)
    if (row.file_id || row.moment === 'file') {
      requireAccess(
        row.file_id &&
          db
            .prepare(
              `SELECT 1 FROM agent_file f JOIN agent_message m USING(message_id)
        JOIN agent_session s USING(session_id) WHERE f.file_id=? AND f.state='stored' AND f.expires_at>?
        AND f.target_chat_id=? AND m.session_id=? AND f.connection_id=s.connection_id
        AND m.sender_subject_id=?`
            )
            .get(row.file_id, runtime.now().toISOString(), actor.chatId, row.session_id, actor.subjectId)
      )
    }
  }

  return {
    person: (db, id) => resolvePerson(runtime, db, id),
    check(db, actor, action) {
      const dm = allowedDm(runtime, db, actor.subjectId)
      if (actor.door === 'mcp') {
        requireAccess(
          dm && action.do === 'call' && typeof action.clientSessionId === 'string' && action.clientSessionId
        )
        const key = createHash('sha256').update(action.clientSessionId).digest('hex')
        const row = db
          .prepare<[string, string, string], { client_key: string }>(
            `SELECT client_key FROM agent_session JOIN agent_connection USING(connection_id)
          WHERE session_id=? AND connection_id=? AND subject_id=? AND agent_connection.state='active'`
          )
          .get(action.session, actor.connectionId, actor.subjectId)
        if (!row) throw new AgentError('unknown_session', 'Check in first.')
        if (row.client_key !== key) throw new AgentError('session_mismatch', 'Check the client session id.')
        return
      }
      if (actor.door === 'turn') requireAccess(action.do === 'list' || action.do === 'draft')
      else requireAccess(actor.door === 'whatsapp' && actor.provenance === 'authored')
      if (action.do === 'deliver') {
        const row = db
          .prepare<[string], { reason: string | null; created_at: string; type: string; status: string }>(
            'SELECT reason,agent_outbox.created_at,type,status FROM agent_outbox JOIN chat USING(chat_id) WHERE delivery_id=?'
          )
          .get(action.delivery)
        const answer = row ? requestAnswer(runtime, db, row, actor.subjectId, runtime.now()) : null
        // Agents is still off here. The delivery checks below still bind the row, chat and person.
        if (answer === null) active(db, actor.chatId, actor.chatType)
        else requireAccess(answer && row?.type === 'dm' && row.status === 'active')
        return delivery(db, actor, action.delivery, dm)
      }
      active(db, actor.chatId, actor.chatType)
      requireAccess(dm && (actor.chatType === 'group' || actor.chatId === dm))
      switch (action.do) {
        case 'list':
          return
        case 'link':
        case 'manage':
          requireAccess(actor.chatType === 'dm')
          return
        case 'share':
          requireAccess(actor.chatType === 'dm')
          owns(db, actor.subjectId, action.session)
          active(db, action.chatId, 'group')
          requireAccess(membership.has(db, action.chatId, actor.subjectId, shareAge))
          return
        case 'draft':
        case 'answer':
        case 'explain':
          return scope(db, actor, action.session)
        case 'confirm': {
          const row = draft(db, actor, action.draft, dm, shareAge)
          const stamp = actor.eventAtMs
          requireAccess(
            stamp !== undefined &&
              Number.isSafeInteger(stamp) &&
              stamp % 1000 === 0 &&
              stamp > Date.parse(row.created_at) &&
              stamp < Date.parse(row.expires_at) &&
              stamp <= runtime.now().getTime()
          )
          if (actor.quotedMid !== undefined) {
            requireAccess(
              db
                .prepare(
                  `SELECT 1 FROM agent_native WHERE chat_id=? AND native_mid=? AND moment='confirm'
              AND about=? AND session_id=? AND for_subject_id=?`
                )
                .get(actor.chatId, actor.quotedMid, action.draft, row.session_id, actor.subjectId)
            )
          }
          return
        }
        default:
          throw new AgentError('not_allowed', 'Action unavailable.')
      }
    }
  }
}
