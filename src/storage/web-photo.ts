import { createHash } from 'node:crypto'
import { forgetEpoch } from '../memory/store.js'
import { FORGOTTEN_MESSAGE } from '../memory/types.js'
import { isDeicticPhotoSelection } from '../turn/photo-intent.js'
import {
  type PhotoContinuation,
  type PhotoResolutionGate,
  type PhotoResolutionPlan,
  type PhotoResolutionSource,
  type PhotoResolutionState,
  photoPreparationFailureSchema,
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
      gateKind?: PhotoResolutionGate
      selectedQuoteRetry?: boolean
      selectedClarificationOriginMid?: string
      confirmation?: { originMid: string; subject: FrozenPhotoSubject }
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
    const selectedOrigin = owned ? decision.selectedClarificationOriginMid : undefined
    if (
      selectedOrigin !== undefined &&
      (!owned ||
        decision.gateKind !== 'clarification_candidate' ||
        decision.confirmation !== undefined ||
        !isDeicticPhotoSelection(decision.actionText ?? decision.text) ||
        selectedOrigin.length === 0 ||
        selectedOrigin.length > 256 ||
        selectedOrigin === input.mid)
    )
      return { kind: 'conflict' }
    const quote = (owned || decision.authoredText !== undefined) && decision.quote?.id ? decision.quote : undefined
    db.prepare(
      `INSERT INTO web_photo_ingress
       (chat_id, inbound_mid, sender_id, route_id, evidence_hash, disposition, origin, created_at, deadline, forget_epoch, authored_hash, action_hash, think, intent_kind, gate_kind, resolution_state, quote_hash, quote_identity_hash, selected_quote_retry, ordinary_receipt_eligible, selected_clarification_origin_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      owned ? (decision.gateKind ?? (decision.intent === 'ambiguous' ? 'candidate' : 'fast_path')) : null,
      owned ? 'pending' : null,
      quote ? photoQuoteHash(quote) : null,
      quote?.ofAira ? photoQuoteIdentityHash(quote) : null,
      Number(owned && !!decision.selectedQuoteRetry),
      Number(!owned && decision.authoredText !== undefined && inbound === undefined),
      selectedOrigin === undefined ? null : authoredHash(selectedOrigin)
    )
    if (owned) {
      if (decision.confirmation) {
        const { originMid, subject } = decision.confirmation
        const removed = db
          .prepare(
            'DELETE FROM web_photo_clarification WHERE chat_id=? AND sender_id=? AND origin_mid=? AND route_id=? AND expires_at>? AND forget_epoch=?'
          )
          .run(input.chatId, input.senderId, originMid, input.routeId, at, forgetEpoch(db, input.chatId))
        if (removed.changes !== 1 || !consumeContinuation(db, input, originMid))
          throw new Error('photo clarification expired')
        db.prepare(
          `UPDATE web_photo_ingress SET subject=?,depiction=?,subject_evidence=?,
             resolution_state='authorized',resolution_source='policy',requested_count=1
           WHERE chat_id=? AND inbound_mid=?`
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
  const request = readPhotoRequest(db, attempt)
  if (!request) return false
  const fastPath =
    request.gateKind === 'fast_path' && request.intent === 'positive' && request.resolutionState === 'pending'
  if (request.resolutionState != null && request.resolutionState !== 'authorized' && !fastPath) return false
  const evidence = JSON.stringify(subject.evidence)
  if (evidence.length > 2048) return false
  return (
    db
      .prepare(
        `UPDATE web_photo_ingress SET subject = ?, depiction = ?, subject_evidence = ?,
       resolution_state = CASE WHEN ? THEN 'authorized' ELSE resolution_state END,
       resolution_source = CASE WHEN ? THEN 'policy' ELSE resolution_source END,
       requested_count = CASE WHEN ? THEN 1 ELSE requested_count END
     WHERE chat_id = ? AND inbound_mid = ? AND subject IS NULL`
      )
      .run(
        subject.text,
        subject.depiction,
        evidence,
        Number(fastPath),
        Number(fastPath),
        Number(fastPath),
        attempt.chatId,
        attempt.mid
      ).changes === 1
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
  gateKind?: PhotoResolutionGate | null
  selectedQuoteRetry?: boolean
  selectedClarificationOriginHash: string | null
  resolutionState?: PhotoResolutionState | null
  resolutionPlan?: PhotoResolutionPlan | null
  resolutionSource?: PhotoResolutionSource | null
  requestedCount?: number | null
}
export function readPhotoRequest(db: Db, input: PhotoBinding): StoredPhotoRequest | undefined {
  const row = db
    .prepare(
      `SELECT origin,intent_kind,deadline,think,forget_epoch,action_hash,subject,depiction,subject_evidence,
       gate_kind,resolution_state,resolution_plan,resolution_source,requested_count,cancelled_at,selected_quote_retry,selected_clarification_origin_hash FROM web_photo_ingress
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
        gate_kind: PhotoResolutionGate | null
        resolution_state: PhotoResolutionState | null
        resolution_plan: string | null
        resolution_source: PhotoResolutionSource | null
        requested_count: number | null
        cancelled_at: string | null
        selected_quote_retry: number
        selected_clarification_origin_hash: string | null
      }
    | undefined
  if (!row) return undefined
  let plan: PhotoResolutionPlan | null = null
  if (row.resolution_plan !== null) {
    try {
      const parsed = photoResolutionPlanSchema.safeParse(JSON.parse(row.resolution_plan))
      if (!parsed.success) return undefined
      plan = parsed.data
    } catch {
      return undefined
    }
    if (
      !matchesSelectedClarification(plan, row.selected_clarification_origin_hash) ||
      row.resolution_state !== resolutionState(plan) ||
      (row.resolution_source !== 'policy' && row.resolution_source !== 'model') ||
      (row.subject !== null && (plan.decision !== 'photo' || row.depiction !== plan.depiction)) ||
      row.requested_count !== (plan.decision === 'photo' ? plan.requestedCount : null)
    )
      return undefined
  } else if (row.resolution_state === null || row.resolution_state === 'pending') {
    if (row.resolution_source !== null || row.requested_count !== null) return undefined
  } else if (row.cancelled_at === null) {
    // The only live terminal state allowed without a plan is the deterministic frozen subject.
    if (
      row.resolution_state !== 'authorized' ||
      row.gate_kind !== 'fast_path' ||
      row.intent_kind !== 'positive' ||
      row.resolution_source !== 'policy' ||
      row.requested_count !== 1 ||
      row.subject === null
    )
      return undefined
  }
  return {
    origin: row.origin,
    intent: row.intent_kind ?? 'ambiguous',
    deadline: row.deadline,
    think: row.think === 1,
    forgetEpoch: row.forget_epoch,
    actionHash: row.action_hash,
    subject: row.subject,
    depiction: row.depiction,
    subjectEvidence: row.subject_evidence,
    gateKind: row.gate_kind,
    ...(row.selected_quote_retry === 1 ? { selectedQuoteRetry: true } : {}),
    selectedClarificationOriginHash: row.selected_clarification_origin_hash,
    resolutionState: row.resolution_state,
    resolutionPlan: plan,
    resolutionSource: row.resolution_source,
    requestedCount: row.requested_count
  }
}

/** A selected grant may expire or be replaced, but cannot authorize a different photo. */
function matchesSelectedClarification(plan: PhotoResolutionPlan, hash: string | null): boolean {
  return (
    hash === null ||
    plan.decision !== 'photo' ||
    (plan.continuation?.kind === 'clarification' && authoredHash(plan.continuation.originMid) === hash)
  )
}

function resolutionState(plan: PhotoResolutionPlan): PhotoResolutionState {
  return plan.decision === 'photo' ? 'authorized' : plan.decision
}

/** The caller validates live scope and exact spans; storage commits a single immutable decision. */
export function persistPhotoResolution(
  db: Db,
  attempt: PhotoAttempt,
  plan: PhotoResolutionPlan,
  source: PhotoResolutionSource,
  now: () => Date
): boolean {
  const parsed = photoResolutionPlanSchema.safeParse(plan)
  if (!parsed.success || (source !== 'policy' && source !== 'model')) return false
  const at = now()
  const clock = () => at
  if (!hasPhotoAuthority(db, attempt, attempt.turnId, attempt.fence, clock)) return false
  const request = readPhotoRequest(db, attempt)
  if (
    !request ||
    request.subject !== null ||
    (request.resolutionState != null && request.resolutionState !== 'pending')
  )
    return false
  const decision = parsed.data
  if (!matchesSelectedClarification(decision, request.selectedClarificationOriginHash)) return false
  const continuation = decision.decision === 'photo' ? decision.continuation : undefined
  if (
    continuation &&
    !photoContinuations(db, attempt, at).some(
      (origin) => origin.originMid === continuation.originMid && origin.kind === continuation.kind
    )
  )
    return false

  // A nested transaction is a savepoint inside storage.tx. Undo both writes if either loses its conditional update.
  const rejected = Symbol('photo resolution transition rejected')
  try {
    return db.transaction(() => {
      const changed = db
        .prepare(
          `UPDATE web_photo_ingress SET resolution_state=?,resolution_plan=?,resolution_source=?,requested_count=?
         WHERE chat_id=? AND inbound_mid=? AND (resolution_state IS NULL OR resolution_state='pending')`
        )
        .run(
          resolutionState(decision),
          JSON.stringify(decision),
          source,
          decision.decision === 'photo' ? decision.requestedCount : null,
          attempt.chatId,
          attempt.mid
        )
      if (changed.changes !== 1) return false
      if (continuation) {
        if (!consumeContinuation(db, attempt, continuation.originMid)) throw rejected
        const removed = db
          .prepare(
            'DELETE FROM web_photo_clarification WHERE chat_id=? AND sender_id=? AND route_id=? AND origin_mid=?'
          )
          .run(attempt.chatId, attempt.senderId, attempt.routeId, continuation.originMid)
        if (continuation.kind === 'clarification' && removed.changes !== 1) throw rejected
      }
      return true
    })()
  } catch (error) {
    if (error === rejected) return false
    throw error
  }
}

/** A saved clarification takes precedence over a recent audited unavailable preparation.
 * At ingress, the origin must still be an authenticated user message in the retained conversation window.
 */
export function readPhotoContinuation(
  db: Db,
  binding: PhotoBinding,
  now: () => Date,
  limits = { historyEnabled: true, maxMessages: 100, windowDays: 30 }
): PhotoContinuation | undefined {
  const maxMessages = Math.floor(Math.min(limits.maxMessages, 100))
  if (
    !limits.historyEnabled ||
    !Number.isFinite(maxMessages) ||
    maxMessages <= 0 ||
    !Number.isFinite(limits.windowDays) ||
    limits.windowDays < 0
  )
    return undefined
  const at = now()
  const oldest = new Date(at.getTime() - limits.windowDays * 86_400_000)
  if (!Number.isFinite(oldest.getTime())) return undefined
  const rows = db
    .prepare(
      `SELECT s.mid,s.content,p.authored_hash FROM (
       SELECT mid,content,role,sender_id FROM session_message
       WHERE chat_id=? AND created_at>=? AND created_at<=? ORDER BY id DESC LIMIT ?
     ) s JOIN web_photo_ingress p ON p.chat_id=? AND p.inbound_mid=s.mid AND p.sender_id=s.sender_id
     WHERE s.role='user' AND s.sender_id=? AND p.route_id=? AND p.forget_epoch=? AND p.disposition='owned'`
    )
    .all(
      binding.chatId,
      oldest.toISOString(),
      at.toISOString(),
      maxMessages,
      binding.chatId,
      binding.senderId,
      binding.routeId,
      forgetEpoch(db, binding.chatId)
    ) as { mid: string; content: string; authored_hash: string | null }[]
  const retained = new Set(
    rows
      .filter((row) => row.content !== FORGOTTEN_MESSAGE && row.authored_hash === authoredHash(row.content))
      .map((row) => row.mid)
  )
  if (retained.size === 0) return undefined
  return photoContinuations(db, binding, at).find((origin) => retained.has(origin.originMid))
}

function photoContinuations(db: Db, binding: PhotoBinding, at: Date): PhotoContinuation[] {
  const params = {
    ...binding,
    epoch: forgetEpoch(db, binding.chatId),
    at: at.toISOString(),
    cutoff: new Date(at.getTime() - 120_000).toISOString(),
    failureReasons: JSON.stringify(photoPreparationFailureSchema.options)
  }
  const eligible = `p.chat_id=@chatId AND p.sender_id=@senderId AND p.route_id=@routeId
    AND p.inbound_mid<>@mid AND p.forget_epoch=@epoch AND p.disposition='owned'
    AND p.cancelled_at IS NULL AND p.continuation_consumed_by IS NULL`
  const clarification = db
    .prepare(
      `SELECT p.inbound_mid AS originMid, 'clarification' AS kind
     FROM web_photo_clarification c
     JOIN web_photo_ingress p ON p.chat_id=c.chat_id AND p.inbound_mid=c.origin_mid
       AND p.sender_id=c.sender_id AND p.route_id=c.route_id AND p.forget_epoch=c.forget_epoch
     WHERE ${eligible} AND c.expires_at>@at`
    )
    .get(params) as PhotoContinuation | undefined
  const unavailable = db
    .prepare(
      `SELECT p.inbound_mid AS originMid, 'unavailable' AS kind
     FROM web_photo_ingress p
     JOIN turn t ON t.turn_id=p.attempt_turn_id AND t.chat_id=p.chat_id AND t.sender_id=p.sender_id
     JOIN tool_call tc ON tc.turn_id=t.turn_id AND tc.tool='send_photo'
     WHERE ${eligible}
       AND t.state='delivered' AND t.ended_at<=@at
       AND (p.resolution_state='authorized' OR
         (p.resolution_state IS NULL AND p.gate_kind IS NULL AND p.intent_kind='positive'))
       AND (tc.outcome='unavailable' OR (tc.outcome IN ('timeout','error')
         AND tc.photo_failure_reason IN (SELECT value FROM json_each(@failureReasons))))
       AND p.preparation_receipt_id IS NULL AND tc.receipt_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM receipt r WHERE r.turn_id=t.turn_id AND r.chat_id=p.chat_id
         AND r.tool='send_photo')
       AND NOT EXISTS (SELECT 1 FROM standalone_delivery d WHERE d.chat_id=p.chat_id
         AND d.inbound_mid=p.inbound_mid AND d.web_photo_receipt_id IS NOT NULL)
       AND strftime('%Y-%m-%dT%H:%M:%fZ', tc.started_at, (tc.duration_ms / 1000.0) || ' seconds')>@cutoff
       AND strftime('%Y-%m-%dT%H:%M:%fZ', tc.started_at, (tc.duration_ms / 1000.0) || ' seconds')<=@at
     GROUP BY p.inbound_mid
     ORDER BY max(strftime('%Y-%m-%dT%H:%M:%fZ', tc.started_at, (tc.duration_ms / 1000.0) || ' seconds')) DESC,
       p.created_at DESC, p.inbound_mid DESC`
    )
    .all(params) as PhotoContinuation[]
  return clarification ? [clarification, ...unavailable] : unavailable
}

function continuationConsumer(mid: string): string {
  // Keep the tombstone bounded even if an older gateway supplied an unusually long MID.
  return mid.length > 0 && mid.length <= 256 ? mid : authoredHash(mid)
}

function consumeContinuation(db: Db, binding: PhotoBinding, originMid: string): boolean {
  const consumedBy = continuationConsumer(binding.mid)
  return (
    db
      .prepare(
        `UPDATE web_photo_ingress SET continuation_consumed_by=?
     WHERE chat_id=? AND sender_id=? AND route_id=? AND inbound_mid=? AND inbound_mid<>?
       AND disposition='owned' AND forget_epoch=? AND cancelled_at IS NULL AND continuation_consumed_by IS NULL`
      )
      .run(
        consumedBy,
        binding.chatId,
        binding.senderId,
        binding.routeId,
        originMid,
        binding.mid,
        forgetEpoch(db, binding.chatId)
      ).changes === 1
  )
}

/**
 * Withdraw continuation consent for every predecessor, including attempts still running.
 * Do not cancel their deliveries. A late tool result or clarification cannot reopen consent.
 */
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
