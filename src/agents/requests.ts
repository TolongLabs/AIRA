import { randomUUID } from 'node:crypto'
import { ensureSubject } from '../settings/chats.js'
import type { Db } from '../storage/database.js'
import { allowedDm } from './membership.js'
import { renderSlash } from './render.js'
import { type AgentRuntime, type InboundEvent, type Outbox, TEXT_TTL_MS } from './types.js'

const day = 86_400_000
const before = (now: Date, days: number) => new Date(+now - days * day).toISOString()

/** Marks the fixed answer to a request in the outbox. Nothing else may use these reasons. */
export const ACCESS_APPROVED = 'access_approved'
const answers = { pending: 'access_pending', refused: 'access_refused' }

export interface AccessRequest {
  dm_chat_id: string
  state: 'pending' | 'declined' | 'blocked'
  requested_at: string
}

/**
 * The live request. An unanswered one lapses after seven days, and a declined one after a day. One from a DM that is
 * no longer active is hidden, so the owner never decides on a chat that cannot be opened.
 */
export function accessRequest(db: Db, subject: string, now: Date) {
  return db
    .prepare<[string, string, string], AccessRequest>(
      `SELECT dm_chat_id,state,requested_at FROM agent_request WHERE subject_id=?
      AND (state='blocked' OR (state='pending' AND requested_at>?
        AND EXISTS (SELECT 1 FROM chat WHERE chat_id=dm_chat_id AND status='active')) OR (state='declined' AND decided_at>?))`
    )
    .get(subject, before(now, 7), before(now, 1))
}

/** These two say nothing about a session, so a reply to one is ordinary chat. */
export function isReceipt(reason: string | null) {
  return reason === answers.pending || reason === answers.refused
}

/**
 * Whether an outbox row is the fixed answer to a request, and still true. Null for every other row. Agents is off in
 * that DM, so this is the only text that may leave it. A decision makes an unsent answer false, also for a later request.
 */
export function requestAnswer(
  runtime: AgentRuntime,
  db: Db,
  row: { reason: string | null; created_at: string },
  subject: string,
  now: Date
): boolean | null {
  // Access can end, or be approved again, before an approval is sent.
  if (row.reason === ACCESS_APPROVED) {
    const since = db.prepare<[string], string>('SELECT changed_at FROM agent_person WHERE subject_id=?').pluck()
    return !!allowedDm(runtime, db, subject) && row.created_at >= since.get(subject)!
  }
  if (!isReceipt(row.reason)) return null
  const open = accessRequest(db, subject, now)
  return (
    !!open && row.created_at >= open.requested_at && (open.state === 'pending') === (row.reason === answers.pending)
  )
}

/** The person has no working agent access, in this DM or in another one. */
export function mayRequest(runtime: AgentRuntime, db: Db, waId: string) {
  const subject = db.prepare<[string], string>('SELECT subject_id FROM identity WHERE wa_id=?').pluck().get(waId)
  return !subject || !allowedDm(runtime, db, subject)
}

/** The bridge has tied this id to somebody else, or to two people. */
export function contested(db: Db, waId: string, subject: string) {
  return !!db.prepare('SELECT 1 FROM agent_alias WHERE wa_id=? AND (conflicted=1 OR subject_id<>?)').get(waId, subject)
}

/** A plain /dev in a DM whose person has no working access. */
export function isRequest(runtime: AgentRuntime, db: Db, event: InboundEvent) {
  return (
    event.kind === 'dm' &&
    !event.quotedMid &&
    !event.approvalOnly &&
    event.provenance === 'authored' &&
    /^\s*\/dev(?=$|\s|[.,!?;:](?=\s|$))/i.test(event.text) &&
    mayRequest(runtime, db, event.chat)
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
  const now = runtime.now()
  const at = now.toISOString()
  const subject = ensureSubject(runtime.storage, event.chat, runtime.now)
  // The sender must be the person this DM belongs to.
  const sender = db.prepare('SELECT subject_id FROM identity WHERE wa_id=?').pluck().get(event.sender)
  if (event.sender !== event.chat && (sender !== subject || contested(db, event.sender, subject))) return false
  const open = accessRequest(db, subject, now)
  if (!open)
    db.prepare(
      `INSERT INTO agent_request VALUES (?,?,'pending',?,NULL) ON CONFLICT(subject_id) DO UPDATE SET
      dm_chat_id=excluded.dm_chat_id, state='pending', requested_at=excluded.requested_at, decided_at=NULL`
    ).run(subject, chat, at)
  // The same answer for a declined and a blocked request reveals neither.
  const waiting = !open || open.state === 'pending'
  outbox.queue(db, {
    class: 'reply',
    chatId: chat,
    forSubject: subject,
    moment: 'slash',
    reason: waiting ? answers.pending : answers.refused,
    replyTo: event.mid,
    text: {
      body: renderSlash({ kind: waiting ? 'requestSent' : 'notAllowed' }),
      deadline: new Date(+now + TEXT_TTL_MS)
    }
  })
  db.prepare('INSERT INTO agent_inbound VALUES (?,?,?,?)').run(chat, event.mid, subject, at)
  db.prepare(
    `INSERT INTO turn(turn_id,chat_id,sender_id,kind,source,state,outcome,stage,received_at,ended_at,request_chars)
    VALUES(?,?,?,'command','agents','delivered','delivered','returned',?,?,?)`
  ).run(randomUUID(), chat, subject, at, at, event.text.length)
  return true
}
