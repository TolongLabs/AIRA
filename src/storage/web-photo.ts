import { createHash } from 'node:crypto'
import { forgetEpoch } from '../memory/store.js'
import { storeUserMessage } from '../turn/window.js'
import { type Db, isoNow, type Storage } from './database.js'

export interface PhotoBinding {
  chatId: string
  mid: string
  senderId: string
  routeId: string
}
export type PhotoIngress = PhotoBinding & { evidenceHash: string }
export type PhotoOrigin = 'command' | 'natural' | 'clarification'
export type PhotoDecision =
  | { kind: 'pass'; authoredText?: string; actionText?: string }
  | {
      kind: 'owned'
      origin: PhotoOrigin
      deadline: string
      text: string
      actionText?: string
      think?: boolean
      intent?: 'positive' | 'ambiguous'
      confirmation?: { originMid: string; subject: FrozenPhotoSubject }
      quote?: { text: string; id?: string; ofAira: boolean }
    }
export type PhotoDisposition = { kind: 'pass' | 'owned'; fresh: boolean } | { kind: 'conflict' }

/** The gateway has checked admission and supplied normalized text and immutable event evidence. */
export function admitPhotoIngress(
  storage: Storage,
  input: PhotoIngress,
  decision: PhotoDecision,
  now: () => Date = () => new Date(),
  onFresh?: (db: Db) => void
): PhotoDisposition {
  return storage.tx((db) => {
    const existing = db
      .prepare(
        'SELECT sender_id, route_id, evidence_hash, disposition FROM web_photo_ingress WHERE chat_id = ? AND inbound_mid = ?'
      )
      .get(input.chatId, input.mid) as
      { sender_id: string; route_id: string; evidence_hash: string; disposition: 'pass' | 'owned' } | undefined
    if (existing) {
      if (
        existing.sender_id !== input.senderId ||
        existing.route_id !== input.routeId ||
        existing.evidence_hash !== input.evidenceHash
      )
        return { kind: 'conflict' }
      return { kind: existing.disposition, fresh: false }
    }
    const inbound = db
      .prepare('SELECT sender_id FROM inbound_message WHERE chat_id = ? AND mid = ?')
      .pluck()
      .get(input.chatId, input.mid)
    if (inbound !== undefined && (decision.kind === 'owned' || inbound !== input.senderId)) {
      return { kind: 'conflict' }
    }
    const at = isoNow(now)
    const owned = decision.kind === 'owned'
    if (owned && decision.deadline <= at) return { kind: 'conflict' }
    db.prepare(
      `INSERT INTO web_photo_ingress
       (chat_id, inbound_mid, sender_id, route_id, evidence_hash, disposition, origin, created_at, deadline, forget_epoch, authored_hash, action_hash, think, intent_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.chatId,
      input.mid,
      input.senderId,
      input.routeId,
      input.evidenceHash,
      decision.kind,
      owned ? decision.origin : null,
      at,
      owned ? decision.deadline : at,
      forgetEpoch(db, input.chatId),
      owned
        ? authoredHash(decision.text)
        : decision.authoredText === undefined
          ? null
          : authoredHash(decision.authoredText),
      decision.actionText === undefined ? null : authoredHash(decision.actionText),
      Number(owned && !!decision.think),
      owned ? (decision.intent ?? 'positive') : null
    )
    if (owned) {
      if (decision.confirmation) {
        const { originMid, subject } = decision.confirmation
        const removed = db
          .prepare(
            'DELETE FROM web_photo_clarification WHERE chat_id=? AND sender_id=? AND origin_mid=? AND route_id=? AND expires_at>? AND forget_epoch=?'
          )
          .run(input.chatId, input.senderId, originMid, input.routeId, at, forgetEpoch(db, input.chatId))
        if (removed.changes !== 1) throw new Error('photo clarification expired')
        db.prepare(
          'UPDATE web_photo_ingress SET subject=?,depiction=?,subject_evidence=? WHERE chat_id=? AND inbound_mid=?'
        ).run(subject.text, subject.depiction, JSON.stringify(subject.evidence), input.chatId, input.mid)
      }
      db.prepare(
        `INSERT INTO inbound_message (chat_id, mid, sender_id, state, received_at)
         VALUES (?, ?, ?, 'received', ?)`
      ).run(input.chatId, input.mid, input.senderId, at)
      if (
        !storeUserMessage(
          db,
          { ...input, content: decision.text, ...(decision.quote ? { quote: decision.quote } : {}) },
          now
        )
      ) {
        throw new Error('owned photo event has an existing window message')
      }
    }
    onFresh?.(db)
    return { kind: decision.kind, fresh: true }
  })
}

/** Called inside the isolated turn-opening transaction, after binding inbound_message to this turn. */
export function claimPhotoAttempt(
  db: Db,
  input: PhotoBinding,
  turnId: string,
  fence: string,
  _now: () => Date
): boolean {
  const row = db
    .prepare(
      `SELECT p.attempt_turn_id, s.id
       FROM web_photo_ingress p
       JOIN inbound_message i ON i.chat_id = p.chat_id AND i.mid = p.inbound_mid AND i.sender_id = p.sender_id
       JOIN turn t ON t.turn_id = i.turn_id AND t.chat_id = i.chat_id AND t.sender_id = i.sender_id
       JOIN session_message s ON s.chat_id = i.chat_id AND s.mid = i.mid AND s.sender_id = i.sender_id AND s.role = 'user'
       JOIN chat c ON c.chat_id = p.chat_id AND c.status = 'active'
       WHERE p.chat_id = ? AND p.inbound_mid = ? AND p.sender_id = ? AND p.route_id = ?
         AND p.disposition = 'owned'
         AND i.state = 'received' AND t.state = 'running' AND t.turn_id = ?
         AND (s.turn_id IS NULL OR s.turn_id IN (SELECT turn_id FROM turn WHERE state IN ('interrupted','failed')))
         AND (p.attempt_turn_id IS NULL OR p.attempt_turn_id IN (SELECT turn_id FROM turn WHERE state IN ('interrupted','failed')))
         AND NOT EXISTS (SELECT 1 FROM standalone_delivery d WHERE d.chat_id=p.chat_id
           AND d.inbound_mid=p.inbound_mid AND d.web_photo_receipt_id IS NOT NULL)
         AND (SELECT count(*) FROM inbound_message WHERE turn_id = t.turn_id) = 1`
    )
    .get(input.chatId, input.mid, input.senderId, input.routeId, turnId) as
    { attempt_turn_id: string | null; id: number } | undefined
  if (!row) return false
  db.prepare('UPDATE session_message SET turn_id = ? WHERE id = ?').run(turnId, row.id)
  db.prepare(
    'UPDATE web_photo_ingress SET attempt_turn_id = ?, attempt_fence = ? WHERE chat_id = ? AND inbound_mid = ?'
  ).run(turnId, fence, input.chatId, input.mid)
  return true
}

/** Check final reply authority in the same transaction that will persist it. Cancellation
 * only revokes the image; forgetting invalidates the factual draft as well. */
export function photoReplyEpochCurrent(db: Db, input: PhotoBinding): boolean {
  const request = readPhotoRequest(db, input)
  return request !== undefined && request.forgetEpoch === forgetEpoch(db, input.chatId)
}

/** Recheck durable authority before any preparation or its commit. Callers also check current route and policy. */
export function hasPhotoAuthority(
  db: Db,
  input: PhotoBinding,
  turnId: string,
  fence: string,
  now: () => Date
): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM web_photo_ingress p
         JOIN inbound_message i ON i.chat_id = p.chat_id AND i.mid = p.inbound_mid AND i.sender_id = p.sender_id
         JOIN turn t ON t.turn_id = i.turn_id AND t.chat_id = i.chat_id AND t.sender_id = i.sender_id
         JOIN chat c ON c.chat_id = p.chat_id AND c.status = 'active'
         WHERE p.chat_id = ? AND p.inbound_mid = ? AND p.sender_id = ? AND p.route_id = ?
           AND p.disposition = 'owned' AND p.cancelled_at IS NULL AND p.deadline > ? AND p.forget_epoch = ?
           AND p.attempt_turn_id = ? AND p.attempt_fence = ?
           AND i.state = 'received' AND t.state = 'running' AND t.turn_id = p.attempt_turn_id
           AND (SELECT count(*) FROM inbound_message WHERE turn_id = t.turn_id) = 1`
      )
      .pluck()
      .get(
        input.chatId,
        input.mid,
        input.senderId,
        input.routeId,
        isoNow(now),
        forgetEpoch(db, input.chatId),
        turnId,
        fence
      ) === 1
  )
}

export type PhotoAttempt = PhotoBinding & { turnId: string; fence: string }
export interface FrozenPhotoSubject {
  text: string
  depiction: string
  evidence: object
}
export interface PreparedPhoto {
  callId: string
  receiptId: string
  sha256: string
}
/** Only the scoped subject validator calls this before image discovery. An existing subject is immutable. */
export function freezePhotoSubject(
  db: Db,
  attempt: PhotoAttempt,
  subject: FrozenPhotoSubject,
  now: () => Date
): boolean {
  if (!hasPhotoAuthority(db, attempt, attempt.turnId, attempt.fence, now)) return false
  if (subject.text.trim() === '' || [...subject.text].length > 100) return false
  const evidence = JSON.stringify(subject.evidence)
  if (evidence.length > 2048) return false
  return (
    db
      .prepare(
        `UPDATE web_photo_ingress SET subject = ?, depiction = ?, subject_evidence = ?
     WHERE chat_id = ? AND inbound_mid = ? AND subject IS NULL`
      )
      .run(subject.text, subject.depiction, evidence, attempt.chatId, attempt.mid).changes === 1
  )
}

/** Registry calls this inside the same transaction as its successful tool result and receipt insert. */
export function bindPreparedPhoto(db: Db, attempt: PhotoAttempt, prepared: PreparedPhoto, now: () => Date): boolean {
  if (!hasPhotoAuthority(db, attempt, attempt.turnId, attempt.fence, now)) return false
  if (!/^[a-f0-9]{64}$/.test(prepared.sha256)) return false
  const exact = db
    .prepare(
      `SELECT 1 FROM receipt r
     JOIN tool_result tr ON tr.call_id = r.call_id AND tr.chat_id = r.chat_id AND tr.turn_id = r.turn_id AND tr.tool = r.tool
     JOIN file f ON f.sha256 = r.target AND f.kind = 'photo'
     WHERE r.receipt_id = ? AND r.call_id = ? AND r.chat_id = ? AND r.turn_id = ?
       AND r.tool = 'send_photo' AND r.kind = 'photo.found' AND r.target = ?
       AND json_extract(tr.result, '$.ok') = 1 AND json_extract(tr.result, '$.data.prepared') = 1
       AND json_extract(r.state, '$.attachment') = f.path
       AND f.bytes > 0 AND f.bytes <= 5000000
       AND substr(f.path, 1, 68) = substr(f.sha256, 1, 2) || '/' || f.sha256 || '.'
       AND substr(f.path, 69) IN ('jpg', 'jpeg', 'png', 'webp', 'gif')`
    )
    .pluck()
    .get(prepared.receiptId, prepared.callId, attempt.chatId, attempt.turnId, prepared.sha256)
  if (exact !== 1) return false
  return (
    db
      .prepare(
        `UPDATE web_photo_ingress
     SET preparation_turn_id = ?, preparation_call_id = ?, preparation_receipt_id = ?, file_sha256 = ?
     WHERE chat_id = ? AND inbound_mid = ? AND subject IS NOT NULL AND preparation_receipt_id IS NULL`
      )
      .run(attempt.turnId, prepared.callId, prepared.receiptId, prepared.sha256, attempt.chatId, attempt.mid)
      .changes === 1
  )
}

export function authoredHash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export interface StoredPhotoRequest {
  origin: PhotoOrigin
  intent: 'positive' | 'ambiguous'
  deadline: string
  think: boolean
  forgetEpoch: number
  actionHash: string | null
  subject: string | null
  depiction: string | null
  subjectEvidence: string | null
}
export function readPhotoRequest(db: Db, input: PhotoBinding): StoredPhotoRequest | undefined {
  const row = db
    .prepare(
      `SELECT origin,intent_kind,deadline,think,forget_epoch,action_hash,subject,depiction,subject_evidence FROM web_photo_ingress
     WHERE chat_id=? AND inbound_mid=? AND sender_id=? AND route_id=? AND disposition='owned'`
    )
    .get(input.chatId, input.mid, input.senderId, input.routeId) as
    | {
        origin: PhotoOrigin
        intent_kind: 'positive' | 'ambiguous' | null
        deadline: string
        think: number
        forget_epoch: number
        action_hash: string | null
        subject: string | null
        depiction: string | null
        subject_evidence: string | null
      }
    | undefined
  return row
    ? {
        origin: row.origin,
        intent: row.intent_kind ?? 'ambiguous',
        deadline: row.deadline,
        think: row.think === 1,
        forgetEpoch: row.forget_epoch,
        actionHash: row.action_hash,
        subject: row.subject,
        depiction: row.depiction,
        subjectEvidence: row.subject_evidence
      }
    : undefined
}
