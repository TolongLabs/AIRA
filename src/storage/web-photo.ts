import { createHash } from 'node:crypto'
import { forgetEpoch } from '../memory/store.js'
import {
  type PhotoFence,
  type PhotoResolutionPlan,
  photoFenceSchema,
  photoResolutionPlanSchema
} from '../turn/photo-resolution-types.js'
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
export type PhotoQuote = { text: string; id?: string; ofAira: boolean }
/** Bind exactly the normalized native quote edge, independently of authored message text. */
export function photoQuoteHash(quote: PhotoQuote): string {
  return createHash('sha256')
    .update(JSON.stringify([quote.id ?? null, quote.ofAira, quote.text]))
    .digest('hex')
}
/** Bind native ID and authorship even when the ordinary marker projects only the quoted preview. */
export function photoQuoteIdentityHash(quote: PhotoQuote): string {
  return createHash('sha256')
    .update(JSON.stringify([quote.id ?? null, quote.ofAira]))
    .digest('hex')
}
export type PhotoDecision =
  | { kind: 'pass'; authoredText?: string; actionText?: string; quote?: PhotoQuote }
  | {
      kind: 'owned'
      origin: PhotoOrigin
      deadline: string
      text: string
      actionText?: string
      think?: boolean
      intent?: 'positive' | 'ambiguous'
      quote?: PhotoQuote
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
    const quote = (owned || decision.authoredText !== undefined) && decision.quote?.id ? decision.quote : undefined
    db.prepare(
      `INSERT INTO web_photo_ingress
       (chat_id, inbound_mid, sender_id, route_id, evidence_hash, disposition, origin, created_at, deadline, forget_epoch, authored_hash, action_hash, think, intent_kind, gate_kind, resolution_state, quote_hash, quote_identity_hash, ordinary_receipt_eligible)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      owned ? (decision.intent ?? 'positive') : null,
      owned ? (decision.intent === 'ambiguous' ? 'candidate' : 'fast_path') : null,
      owned ? 'pending' : null,
      quote ? photoQuoteHash(quote) : null,
      quote?.ofAira ? photoQuoteIdentityHash(quote) : null,
      Number(!owned && decision.authoredText !== undefined && inbound === undefined)
    )
    if (owned) {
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
export interface PreparedPhoto {
  callId: string
  receiptId: string
  sha256: string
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
  deadline: string
  think: boolean
  forgetEpoch: number
  actionHash: string | null
  resolutionPlan: PhotoResolutionPlan | null
  retiredPlan: boolean
  photoFence?: PhotoFence
}

export function readPhotoRequest(db: Db, input: PhotoBinding): StoredPhotoRequest | undefined {
  const row = db
    .prepare(
      `SELECT origin,deadline,think,forget_epoch,action_hash,subject,depiction,subject_evidence,
       resolution_state,resolution_plan,resolution_source,requested_count FROM web_photo_ingress
     WHERE chat_id=? AND inbound_mid=? AND sender_id=? AND route_id=? AND disposition='owned'`
    )
    .get(input.chatId, input.mid, input.senderId, input.routeId) as
    | {
        origin: PhotoOrigin
        deadline: string
        think: number
        forget_epoch: number
        action_hash: string | null
        subject: string | null
        depiction: string | null
        subject_evidence: string | null
        resolution_state: string | null
        resolution_plan: string | null
        resolution_source: 'policy' | 'model' | null
        requested_count: number | null
      }
    | undefined
  if (!row) return undefined
  let plan: PhotoResolutionPlan | null = null
  if (row.resolution_plan !== null) {
    const parsed = photoResolutionPlanSchema.safeParse(JSON.parse(row.resolution_plan))
    if (parsed.success && row.resolution_source === 'model') {
      const decision = parsed.data
      if (
        decision.decision === 'photo'
          ? row.resolution_state === 'authorized' &&
            row.requested_count === decision.count &&
            row.subject === decision.subject &&
            row.depiction === 'photo'
          : row.resolution_state === 'facts_only' && row.requested_count === null && row.subject === null
      ) {
        plan = decision
      }
    }
  }
  const fence =
    row.subject_evidence && plan?.decision === 'photo'
      ? photoFenceSchema.safeParse(JSON.parse(row.subject_evidence))
      : undefined
  if (fence && !fence.success) plan = null
  return {
    origin: row.origin,
    deadline: row.deadline,
    think: row.think === 1,
    forgetEpoch: row.forget_epoch,
    actionHash: row.action_hash,
    resolutionPlan: plan,
    ...(fence?.success ? { photoFence: fence.data } : {}),
    retiredPlan:
      !plan &&
      (row.resolution_plan !== null ||
        row.subject !== null ||
        row.resolution_source !== null ||
        row.requested_count !== null ||
        (row.resolution_state !== null && row.resolution_state !== 'pending'))
  }
}

/** Commit one decision. A deferred persona nomination can replace an unprepared forced decision. */
export function persistPhotoResolution(
  db: Db,
  attempt: PhotoAttempt,
  plan: PhotoResolutionPlan,
  now: () => Date,
  replaceForcedDecision = false,
  fence?: PhotoFence
): boolean {
  const parsed = photoResolutionPlanSchema.safeParse(plan)
  if (!parsed.success || !hasPhotoAuthority(db, attempt, attempt.turnId, attempt.fence, now)) return false
  const request = readPhotoRequest(db, attempt)
  const decision = parsed.data
  if (
    !request ||
    request.retiredPlan ||
    (request.resolutionPlan &&
      !(
        replaceForcedDecision &&
        request.resolutionPlan.source === 'forced' &&
        decision.decision === 'photo' &&
        decision.source === 'persona'
      ))
  )
    return false
  const photo = decision.decision === 'photo' ? decision : undefined
  return (
    db
      .prepare(
        `UPDATE web_photo_ingress SET resolution_state=?,resolution_plan=?,resolution_source='model',
       requested_count=?,subject=?,depiction=?,subject_evidence=? WHERE chat_id=? AND inbound_mid=? AND attempt_fence=? AND preparation_receipt_id IS NULL`
      )
      .run(
        photo ? 'authorized' : 'facts_only',
        JSON.stringify(decision),
        photo?.count ?? null,
        photo?.subject ?? null,
        photo ? 'photo' : null,
        photo && fence ? JSON.stringify(fence) : null,
        attempt.chatId,
        attempt.mid,
        attempt.fence
      ).changes === 1
  )
}

function continuationConsumer(mid: string): string {
  return authoredHash(mid)
}

export function clearPhotoContinuation(db: Db, binding: PhotoBinding, now: () => Date): void {
  const epoch = forgetEpoch(db, binding.chatId)
  const current = db
    .prepare(
      'SELECT rowid AS ordinal,sender_id,route_id,forget_epoch FROM web_photo_ingress WHERE chat_id=? AND inbound_mid=?'
    )
    .get(binding.chatId, binding.mid) as
    { ordinal: number; sender_id: string; route_id: string; forget_epoch: number } | undefined
  if (
    current &&
    (current.sender_id !== binding.senderId || current.route_id !== binding.routeId || current.forget_epoch !== epoch)
  )
    return

  // Ingress insertion order breaks equal-clock ties and bounds delayed decisions to
  // their own predecessors. The time fallback supports a caller without an ingress row.
  const older = `p.chat_id=@chatId AND p.sender_id=@senderId AND p.route_id=@routeId
    AND p.forget_epoch=@epoch AND p.disposition='owned' AND p.inbound_mid<>@mid
    AND ${current ? 'p.rowid<@ordinal' : 'p.created_at<=@at'}`
  const params = {
    ...binding,
    epoch,
    ordinal: current?.ordinal ?? 0,
    at: isoNow(now),
    consumedBy: continuationConsumer(binding.mid)
  }
  db.prepare(
    `UPDATE web_photo_ingress AS p SET continuation_consumed_by=@consumedBy
     WHERE ${older} AND p.cancelled_at IS NULL AND p.continuation_consumed_by IS NULL`
  ).run(params)
  db.prepare(
    `DELETE FROM web_photo_clarification
     WHERE chat_id=@chatId AND sender_id=@senderId AND route_id=@routeId AND forget_epoch=@epoch
       AND EXISTS (SELECT 1 FROM web_photo_ingress p
         WHERE p.inbound_mid=web_photo_clarification.origin_mid AND ${older})`
  ).run(params)
}
