import { randomUUID } from 'node:crypto'
import { ensureSubject } from '../settings/chats.js'
import type { Db } from '../storage/database.js'
import { renderSlash } from './render.js'
import { type AgentRuntime, type InboundEvent, type Outbox, TEXT_TTL_MS } from './types.js'

const day = 86_400_000
const before = (now: Date, days: number) => new Date(+now - days * day).toISOString()

export interface AccessRequest {
  dm_chat_id: string
  state: 'pending' | 'declined' | 'blocked'
  requested_at: string
}

/** The live request. An unanswered one lapses after seven days, and a declined one after a day. */
export function accessRequest(db: Db, subject: string, now: Date) {
  return db
    .prepare<[string, string, string], AccessRequest>(
      `SELECT dm_chat_id,state,requested_at FROM agent_request WHERE subject_id=?
      AND (state='blocked' OR (state='pending' AND requested_at>?) OR (state='declined' AND decided_at>?))`
    )
    .get(subject, before(now, 7), before(now, 1))
}

/** Agents is off in this DM until approval. Only the fixed answer to its own request may still leave. */
export function answersRequest(db: Db, chat: string, subject: string, moment: string) {
  return (
    moment === 'slash' &&
    !!db.prepare('SELECT 1 FROM agent_request WHERE subject_id=? AND dm_chat_id=?').get(subject, chat)
  )
}

/** Records one request from a DM without access. It grants nothing. False leaves the event to the normal path. */
export function requestAccess(
  runtime: AgentRuntime,
  outbox: Pick<Outbox, 'queue'>,
  db: Db,
  chat: string,
  event: InboundEvent
): boolean {
  if (event.kind !== 'dm' || event.quotedMid || event.approvalOnly || event.provenance !== 'authored') return false
  if (!/^\s*\/dev(?=$|\s|[.,!?;:](?=\s|$))/i.test(event.text)) return false
  const now = runtime.now()
  const at = now.toISOString()
  const subject = ensureSubject(runtime.storage, event.chat, runtime.now)
  if (db.prepare("SELECT 1 FROM agent_person WHERE subject_id=? AND state='allowed'").get(subject)) return false
  if (db.prepare('SELECT 1 FROM agent_inbound WHERE chat_id=? AND mid=?').get(chat, event.mid)) return true
  const open = accessRequest(db, subject, now)
  if (!open)
    db.prepare(
      `INSERT INTO agent_request VALUES (?,?,'pending',?,NULL) ON CONFLICT(subject_id) DO UPDATE SET
      dm_chat_id=excluded.dm_chat_id, state='pending', requested_at=excluded.requested_at, decided_at=NULL`
    ).run(subject, chat, at)
  // The same answer for a declined and a blocked request reveals neither.
  const kind = !open || open.state === 'pending' ? 'requestSent' : 'notAllowed'
  outbox.queue(db, {
    class: 'reply',
    chatId: chat,
    forSubject: subject,
    moment: 'slash',
    replyTo: event.mid,
    text: { body: renderSlash({ kind }), deadline: new Date(+now + TEXT_TTL_MS) }
  })
  db.prepare('INSERT INTO agent_inbound VALUES (?,?,?,?)').run(chat, event.mid, subject, at)
  db.prepare(
    `INSERT INTO turn(turn_id,chat_id,sender_id,kind,source,state,outcome,stage,received_at,ended_at,request_chars)
    VALUES(?,?,?,'command','agents','delivered','delivered','returned',?,?,?)`
  ).run(randomUUID(), chat, subject, at, at, event.text.length)
  return true
}
