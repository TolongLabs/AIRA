import { createHash, randomUUID } from 'node:crypto'
import { photoReplyBubbles } from '../format/photo-bubbles.js'
import { markStage, updateTurnRecord } from '../records/turn-record.js'
import {
  acceptAssistantTextEvidence,
  captureAssistantTextClaim,
  hasNativeIdCollision,
  type NativeTextReceipt
} from '../storage/assistant-quote.js'
import { type Db, type Storage } from '../storage/database.js'
import { readOwnedFile } from '../storage/files.js'
import { closeTurn } from '../storage/turns.js'
import {
  hasPhotoAuthority,
  type PhotoAttempt,
  type PhotoBinding,
  photoReplyEpochCurrent,
  readPhotoRequest
} from '../storage/web-photo.js'
import { MAX_PHOTO_BYTES, validatePhotoSignature } from '../tools/photo-candidates.js'
import { photoFenceValid } from '../turn/photo-window.js'
import { claimDeliveryRow, type DeliveryOutcome, finishDeliveryRow } from './standalone-delivery.js'
import { type ReportDocumentMetadata, readStandaloneReport } from './standalone-document.js'

const FINAL_LIFETIME_MS = 10 * 60_000
export type PhotoDeliveryDescriptor = { id: string; kind: 'image' | 'text' | 'document' }
export type PhotoManifest = {
  phase: 'pending' | 'prepared' | 'final'
  deliveries: PhotoDeliveryDescriptor[]
}
export type PhotoClaim = PhotoBinding & { id: string }
export type ClaimedPhotoDelivery =
  | { id: string; kind: 'image'; mime: string; sha256: string; base64: string }
  | { id: string; kind: 'text'; bubbles: string[]; sticker?: { sha256: string; base64: string } }
  | ({ id: string; kind: 'document'; base64: string } & ReportDocumentMetadata)

export interface SealedPhotoReply {
  confirmed: string
  unsent: string
  uncertain: string
  dispatchDeadline: string
}
interface PhotoDeliveryOptions {
  now?: () => Date
  filesDir: string
  currentRoute: () => string | null
  mayDeliverPhoto: (routeId: string, chatId: string, senderId?: string) => boolean
  photoHistoryEnabled?: (chatId: string) => boolean
  mayDeliverReply?: (routeId: string, chatId: string, senderId: string) => boolean
  replySticker?: (routeId: string, chatId: string, characterId: string, stickerId: string) => Buffer | undefined
  photoMimes: (routeId: string) => readonly string[]
  mayDeliverDocument?: (routeId: string, chatId: string) => boolean
  onSettleError?: (error: unknown) => void
}
interface PreparedRow {
  receipt_id: string
  sha256: string
  path: string
  bytes: number
  deadline: string
}
interface DeliveryRow {
  turn_id: string
  kind: 'text' | 'document'
  state: 'pending' | 'claimed' | DeliveryOutcome
  expires_at: string
  web_photo_receipt_id: string | null
  web_photo_native_id_hash: string | null
  file_sha256: string | null
  report_receipt_id: string | null
}

export { photoReplyBubbles } from '../format/photo-bubbles.js'

function owner(
  db: Db,
  input: PhotoBinding
): { attempt_turn_id: string | null; attempt_fence: string | null } | undefined {
  return db
    .prepare(
      `SELECT p.attempt_turn_id, p.attempt_fence FROM web_photo_ingress p
     JOIN chat c ON c.chat_id = p.chat_id
     WHERE p.chat_id = ? AND p.inbound_mid = ? AND p.sender_id = ? AND p.route_id = ?
       AND p.disposition = 'owned' AND c.status = 'active'`
    )
    .get(input.chatId, input.mid, input.senderId, input.routeId) as ReturnType<typeof owner>
}

function prepared(db: Db, attempt: PhotoAttempt, now: () => Date): PreparedRow | undefined {
  if (!hasPhotoAuthority(db, attempt, attempt.turnId, attempt.fence, now)) return
  return db
    .prepare(
      `SELECT r.receipt_id, f.sha256, f.path, f.bytes, p.deadline FROM web_photo_ingress p
     JOIN receipt r ON r.receipt_id = p.preparation_receipt_id AND r.call_id = p.preparation_call_id
       AND r.turn_id = p.preparation_turn_id AND r.chat_id = p.chat_id AND r.target = p.file_sha256
       AND r.tool = 'send_photo' AND r.kind = 'photo.found'
     JOIN tool_result tr ON tr.call_id = r.call_id AND tr.turn_id = r.turn_id AND tr.chat_id = r.chat_id
       AND tr.tool = r.tool AND json_extract(tr.result, '$.ok') = 1 AND json_extract(tr.result, '$.data.prepared') = 1
     JOIN file f ON f.sha256 = p.file_sha256 AND f.kind = 'photo'
       AND json_extract(r.state, '$.attachment') = f.path
     WHERE p.chat_id = ? AND p.inbound_mid = ? AND p.subject IS NOT NULL`
    )
    .get(attempt.chatId, attempt.mid) as PreparedRow | undefined
}

function imageBytes(row: PreparedRow, filesDir: string, allowed: readonly string[]) {
  const data = readOwnedFile(filesDir, row, MAX_PHOTO_BYTES)
  const ext = row.path.split('.').at(-1)
  const mime =
    ext === 'jpg' || ext === 'jpeg'
      ? 'image/jpeg'
      : ext === 'png'
        ? 'image/png'
        : ext === 'webp'
          ? 'image/webp'
          : ext === 'gif'
            ? 'image/gif'
            : ''
  if (!data) return null
  const format = validatePhotoSignature({ data, contentType: mime }, allowed)
  return format && row.path.endsWith(format.ext) ? { data, mime: format.mime } : null
}

/** Issue a final text item in the same transaction as the sole close. Never issue from reply prose alone. */
export function issueOwnedFinal(
  db: Db,
  input: PhotoBinding & { turnId: string },
  now: () => Date,
  report?: { sha256: string; receiptId: string }
): void {
  const binding = owner(db, input)
  if (binding?.attempt_turn_id !== input.turnId || !photoReplyEpochCurrent(db, input)) return
  const reply = db
    .prepare(
      `SELECT s.content FROM inbound_message i JOIN turn t ON t.turn_id = i.turn_id
       JOIN session_message s ON s.turn_id = t.turn_id AND s.chat_id = t.chat_id AND s.role = 'assistant'
     WHERE i.chat_id = ? AND i.mid = ? AND i.sender_id = ? AND i.turn_id = ? AND i.state = 'answered'
       AND t.state IN ('delivered','failed')`
    )
    .pluck()
    .get(input.chatId, input.mid, input.senderId, input.turnId)
  if (typeof reply !== 'string' || !photoReplyBubbles(reply)) return
  const at = now()
  const expiry = new Date(at.getTime() + FINAL_LIFETIME_MS).toISOString()
  const insert = db.prepare(
    `INSERT INTO standalone_delivery
     (delivery_id,route_id,chat_id,inbound_mid,turn_id,position,kind,file_sha256,report_receipt_id,state,created_at,expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT DO NOTHING`
  )
  insert.run(
    randomUUID(),
    input.routeId,
    input.chatId,
    input.mid,
    input.turnId,
    0,
    'text',
    null,
    null,
    at.toISOString(),
    expiry
  )
  if (report)
    insert.run(
      randomUUID(),
      input.routeId,
      input.chatId,
      input.mid,
      input.turnId,
      1,
      'document',
      report.sha256,
      report.receiptId,
      at.toISOString(),
      expiry
    )
}

interface Checkpoint {
  turn_id: string
  chat_id: string
  inbound_mid: string
  route_id: string
  sender_id: string
  dispatch_deadline: string
  confirmed_reply: string
  unsent_reply: string
  uncertain_reply: string
  close_metadata: string
  delivery_id: string
  state: DeliveryRow['state']
  expires_at: string
  active: number
}

/** Finish from durable evidence, including after a process dies. This never releases image bytes. */
function settleCheckpoint(
  storage: Storage,
  turnId: string,
  now: () => Date,
  force = false,
  routeLost = false
): boolean {
  return storage.tx((db) => {
    const row = db
      .prepare(
        `SELECT c.*, p.route_id, p.sender_id, d.delivery_id, d.state, d.expires_at,
        CASE WHEN ch.status = 'active' THEN 1 ELSE 0 END AS active
       FROM web_photo_checkpoint c JOIN web_photo_ingress p ON p.chat_id = c.chat_id AND p.inbound_mid = c.inbound_mid
       JOIN standalone_delivery d ON d.turn_id = c.turn_id AND d.web_photo_receipt_id IS NOT NULL
       JOIN chat ch ON ch.chat_id = c.chat_id WHERE c.turn_id = ?`
      )
      .get(turnId) as Checkpoint | undefined
    if (!row) return false
    const at = now().toISOString()
    const elapsed = force || routeLost || row.dispatch_deadline <= at || row.expires_at <= at
    if (!elapsed && (row.state === 'pending' || row.state === 'claimed')) return false
    if (row.state === 'pending')
      db.prepare(
        "UPDATE standalone_delivery SET expires_at = min(expires_at, ?) WHERE delivery_id = ? AND state = 'pending'"
      ).run(at, row.delivery_id)
    const metadata = JSON.parse(row.close_metadata) as {
      forgotten?: boolean
      report?: { sha256: string; receiptId: string }
    }
    const selected =
      row.state === 'confirmed'
        ? row.confirmed_reply
        : row.state === 'failed' || row.state === 'pending'
          ? row.unsent_reply
          : row.uncertain_reply
    const binding = { chatId: row.chat_id, mid: row.inbound_mid, senderId: row.sender_id, routeId: row.route_id }
    const content =
      row.active &&
      !routeLost &&
      !metadata.forgotten &&
      photoReplyEpochCurrent(db, binding) &&
      photoReplyBubbles(selected)
        ? selected
        : undefined
    return closeTurn(
      storage,
      {
        turnId,
        state: content ? 'delivered' : 'declined',
        reply: content,
        replyMid: row.inbound_mid,
        also(writer) {
          markStage(writer, turnId, 'returned', now)
          updateTurnRecord(writer, turnId, {
            outcome: content ? 'delivered' : 'declined',
            replyChars: content?.length ?? 0,
            bubbleCount: content ? (photoReplyBubbles(content)?.length ?? 0) : 0
          })
          if (content)
            issueOwnedFinal(
              writer,
              { chatId: row.chat_id, mid: row.inbound_mid, senderId: row.sender_id, routeId: row.route_id, turnId },
              now,
              metadata.report
            )
          writer.prepare('DELETE FROM web_photo_checkpoint WHERE turn_id = ?').run(turnId)
        }
      },
      now
    )
  })
}

export function recoverPhotoCheckpoints(storage: Storage, now: () => Date = () => new Date(), routeId?: string): void {
  const ids = storage.read(
    (db) =>
      db
        .prepare(
          `SELECT c.turn_id FROM web_photo_checkpoint c JOIN web_photo_ingress p
    ON p.chat_id=c.chat_id AND p.inbound_mid=c.inbound_mid WHERE (? IS NULL OR p.route_id=?)`
        )
        .pluck()
        .all(routeId ?? null, routeId ?? null) as string[]
  )
  for (const id of ids) settleCheckpoint(storage, id, now, true)
}

export function createPhotoDelivery(storage: Storage, options: PhotoDeliveryOptions) {
  const now = options.now ?? (() => new Date())
  const current = (input: PhotoBinding) => options.currentRoute() === input.routeId
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  let stopped = false
  const settle = (turnId: string, routeId: string, force = false) => {
    const closed = settleCheckpoint(storage, turnId, now, force, options.currentRoute() !== routeId)
    if (closed) {
      clearTimeout(timers.get(turnId))
      timers.delete(turnId)
    }
    return closed
  }
  function scheduleSettle(attempt: PhotoAttempt, delay: number, retryDelay = 250) {
    if (stopped) return
    const timer = setTimeout(() => {
      timers.delete(attempt.turnId)
      try {
        settle(attempt.turnId, attempt.routeId, true)
      } catch (error) {
        options.onSettleError?.(error)
        // The sealed checkpoint remains authoritative after a failed write. Keep trying
        // at a bounded rate; a process restart can also recover it from the same ledger.
        scheduleSettle(attempt, retryDelay, Math.min(retryDelay * 2, 5000))
      }
    }, delay)
    timer.unref()
    timers.set(attempt.turnId, timer)
  }
  function publish(
    attempt: PhotoAttempt,
    sealed: SealedPhotoReply,
    also?: (db: Db) => void
  ): PhotoDeliveryDescriptor | null {
    if (
      !current(attempt) ||
      !options.mayDeliverPhoto(attempt.routeId, attempt.chatId, attempt.senderId) ||
      ![sealed.confirmed, sealed.unsent, sealed.uncertain].every((value) => photoReplyBubbles(value) !== null)
    )
      return null
    const at = now().toISOString()
    const result = storage.tx((db) => {
      const image = prepared(db, attempt, now)
      if (
        !image ||
        sealed.dispatchDeadline <= at ||
        sealed.dispatchDeadline > image.deadline ||
        !imageBytes(image, options.filesDir, options.photoMimes(attempt.routeId)) ||
        !current(attempt)
      )
        return null
      if (
        db
          .prepare(
            'SELECT 1 FROM standalone_delivery WHERE chat_id=? AND inbound_mid=? AND web_photo_receipt_id IS NOT NULL'
          )
          .pluck()
          .get(attempt.chatId, attempt.mid)
      )
        return null
      const report = options.mayDeliverDocument?.(attempt.routeId, attempt.chatId)
        ? readStandaloneReport(db, options.filesDir, attempt)
        : null
      db.prepare(
        `INSERT INTO web_photo_checkpoint
         (turn_id,chat_id,inbound_mid,created_at,dispatch_deadline,confirmed_reply,unsent_reply,uncertain_reply,close_metadata)
         VALUES (?,?,?,?,?,?,?,?,?)`
      ).run(
        attempt.turnId,
        attempt.chatId,
        attempt.mid,
        at,
        sealed.dispatchDeadline,
        sealed.confirmed,
        sealed.unsent,
        sealed.uncertain,
        JSON.stringify(report ? { report: { sha256: report.sha256, receiptId: report.receiptId } } : {})
      )
      const id = randomUUID()
      db.prepare(
        `INSERT INTO standalone_delivery
         (delivery_id,route_id,chat_id,inbound_mid,turn_id,position,kind,file_sha256,web_photo_receipt_id,state,created_at,expires_at)
         VALUES (?,?,?,?,?,2,'document',?,?,'pending',?,?)`
      ).run(
        id,
        attempt.routeId,
        attempt.chatId,
        attempt.mid,
        attempt.turnId,
        image.sha256,
        image.receipt_id,
        at,
        sealed.dispatchDeadline
      )
      also?.(db)
      return { id, kind: 'image' as const }
    })
    if (result) scheduleSettle(attempt, Math.max(0, Date.parse(sealed.dispatchDeadline) - now().getTime()))
    return result
  }
  function resume(input: PhotoBinding): PhotoManifest | null {
    if (!current(input)) return null
    const binding = storage.read((db) => owner(db, input))
    if (!binding) return null
    if (binding.attempt_turn_id) settle(binding.attempt_turn_id, input.routeId)
    return storage.read((db) => {
      const inbound = db
        .prepare(`SELECT state FROM inbound_message WHERE chat_id=? AND mid=? AND sender_id=?`)
        .pluck()
        .get(input.chatId, input.mid, input.senderId)
      const checkpoint = db
        .prepare('SELECT 1 FROM web_photo_checkpoint WHERE chat_id=? AND inbound_mid=?')
        .pluck()
        .get(input.chatId, input.mid)
      const phase = checkpoint ? 'prepared' : inbound === 'answered' || inbound === 'dropped' ? 'final' : 'pending'
      const rows = db
        .prepare(
          `SELECT delivery_id AS id, CASE WHEN web_photo_receipt_id IS NOT NULL THEN 'image' ELSE kind END AS kind
         FROM standalone_delivery WHERE chat_id=? AND inbound_mid=? AND route_id=? AND state='pending' AND expires_at>?
         AND ((?='prepared' AND web_photo_receipt_id IS NOT NULL) OR (?='final' AND web_photo_receipt_id IS NULL))
         AND reminder_id IS NULL ORDER BY position`
        )
        .all(input.chatId, input.mid, input.routeId, now().toISOString(), phase, phase) as PhotoDeliveryDescriptor[]
      return { phase, deliveries: rows }
    })
  }
  function rowFor(db: Db, input: PhotoClaim): DeliveryRow | undefined {
    return db
      .prepare(
        `SELECT d.* FROM standalone_delivery d JOIN web_photo_ingress p ON p.chat_id=d.chat_id AND p.inbound_mid=d.inbound_mid AND p.route_id=d.route_id
       WHERE d.delivery_id=? AND d.chat_id=? AND d.inbound_mid=? AND d.route_id=? AND p.sender_id=? AND p.disposition='owned'
         AND d.reminder_id IS NULL`
      )
      .get(input.id, input.chatId, input.mid, input.routeId, input.senderId) as DeliveryRow | undefined
  }
  function claim(input: PhotoClaim): ClaimedPhotoDelivery | null {
    if (!current(input)) return null
    let refusedTurn: string | undefined
    const claimed = storage.tx((db) => {
      const binding = owner(db, input)
      const row = rowFor(db, input)
      const at = now().toISOString()
      if (
        !binding ||
        !row ||
        row.state !== 'pending' ||
        row.expires_at <= at ||
        binding.attempt_turn_id !== row.turn_id
      )
        return null
      let payload: ClaimedPhotoDelivery
      if (row.web_photo_receipt_id) {
        const checkpoint = db
          .prepare('SELECT 1 FROM web_photo_checkpoint WHERE turn_id=? AND dispatch_deadline>?')
          .pluck()
          .get(row.turn_id, at)
        if (!checkpoint || !binding.attempt_fence) return null
        const attempt = { ...input, turnId: row.turn_id, fence: binding.attempt_fence }
        const image = prepared(db, attempt, now)
        const request = readPhotoRequest(db, input)
        const bytes =
          image &&
          request &&
          !request.retiredPlan &&
          (!request.photoFence ||
            (photoFenceValid(db, attempt, request.photoFence) &&
              options.photoHistoryEnabled?.(attempt.chatId) === request.photoFence.historyEnabled)) &&
          image.receipt_id === row.web_photo_receipt_id &&
          image.sha256 === row.file_sha256 &&
          options.mayDeliverPhoto(input.routeId, input.chatId, input.senderId)
            ? imageBytes(image, options.filesDir, options.photoMimes(input.routeId))
            : null
        if (!bytes || !image) {
          db.prepare(
            "UPDATE standalone_delivery SET expires_at=min(expires_at,?) WHERE delivery_id=? AND state='pending'"
          ).run(at, input.id)
          refusedTurn = row.turn_id
          return null
        }
        payload = {
          id: input.id,
          kind: 'image',
          mime: bytes.mime,
          sha256: image.sha256,
          base64: bytes.data.toString('base64')
        }
      } else {
        if (
          !photoReplyEpochCurrent(db, input) ||
          options.mayDeliverReply?.(input.routeId, input.chatId, input.senderId) === false
        ) {
          db.prepare(
            "UPDATE standalone_delivery SET expires_at=min(expires_at,?) WHERE delivery_id=? AND state='pending'"
          ).run(at, input.id)
          return null
        }
        const reply = db
          .prepare(
            `SELECT s.content FROM inbound_message i JOIN turn t ON t.turn_id=i.turn_id JOIN session_message s ON s.turn_id=t.turn_id AND s.role='assistant' AND s.chat_id=i.chat_id
           WHERE i.chat_id=? AND i.mid=? AND i.sender_id=? AND i.turn_id=? AND i.state='answered' AND t.state IN ('delivered','failed')`
          )
          .pluck()
          .get(input.chatId, input.mid, input.senderId, row.turn_id)
        if (typeof reply !== 'string') return null
        if (row.kind === 'text') {
          const bubbles = photoReplyBubbles(reply)
          if (!bubbles) return null
          const selection = options.replySticker
            ? (db.prepare('SELECT character_id, sticker_id FROM turn WHERE turn_id=?').get(row.turn_id) as
                { character_id: string | null; sticker_id: string | null } | undefined)
            : undefined
          const sticker =
            selection?.character_id && selection.sticker_id
              ? options.replySticker?.(input.routeId, input.chatId, selection.character_id, selection.sticker_id)
              : undefined
          payload = {
            id: input.id,
            kind: 'text',
            bubbles,
            ...(sticker
              ? {
                  sticker: {
                    sha256: createHash('sha256').update(sticker).digest('hex'),
                    base64: sticker.toString('base64')
                  }
                }
              : {})
          }
        } else {
          if (!row.file_sha256 || !row.report_receipt_id || !options.mayDeliverDocument?.(input.routeId, input.chatId))
            return null
          const document = readStandaloneReport(db, options.filesDir, {
            ...input,
            turnId: row.turn_id,
            sha256: row.file_sha256,
            receiptId: row.report_receipt_id
          })
          if (!document) return null
          const { data, receiptId: _receiptId, ...metadata } = document
          payload = { id: input.id, kind: 'document', ...metadata, base64: data.toString('base64') }
        }
      }
      if (!current(input) || !claimDeliveryRow(db, input.id, at)) return null
      if (payload.kind === 'text') captureAssistantTextClaim(db, input.id, payload.bubbles)
      return payload
    })
    if (refusedTurn) settle(refusedTurn, input.routeId, true)
    return claimed
  }
  function ack(
    input: PhotoClaim & { outcome: DeliveryOutcome; nativeId?: string; textReceipts?: readonly NativeTextReceipt[] }
  ): boolean {
    if (!current(input)) return false
    let photoTurn: string | undefined
    const accepted = storage.tx((db) => {
      const row = rowFor(db, input)
      if (!row) return false
      if (input.nativeId !== undefined && (!row.web_photo_receipt_id || input.outcome !== 'confirmed')) return false
      if (
        input.textReceipts !== undefined &&
        (input.outcome !== 'confirmed' ||
          row.kind !== 'text' ||
          row.web_photo_receipt_id ||
          input.nativeId !== undefined)
      )
        return false
      if (row.kind === 'text' && !acceptAssistantTextEvidence(db, input.id, input.textReceipts)) return false
      let nativeHash: string | null = null
      if (row.web_photo_receipt_id) {
        photoTurn = row.turn_id
        if (input.outcome === 'confirmed') {
          if (!input.nativeId?.trim() || input.nativeId.length > 256) return false
          // Only a fresh confirmation reserves identity. Terminal repeats compare their own hash below.
          if (row.state === 'claimed' && hasNativeIdCollision(db, input.chatId, input.nativeId)) return false
          nativeHash = createHash('sha256').update(input.nativeId).digest('hex')
        }
      }
      return finishDeliveryRow(
        db,
        input.id,
        row.state,
        input.outcome,
        now().toISOString(),
        nativeHash,
        row.web_photo_native_id_hash
      )
    })
    if (accepted && photoTurn) settle(photoTurn, input.routeId)
    return accepted
  }
  return {
    publish,
    resume,
    claim,
    ack,
    settle,
    issueFinal(db: Db, input: PhotoBinding & { turnId: string }) {
      if (!current(input)) return
      const report = options.mayDeliverDocument?.(input.routeId, input.chatId)
        ? readStandaloneReport(db, options.filesDir, input)
        : null
      issueOwnedFinal(db, input, now, report ? { sha256: report.sha256, receiptId: report.receiptId } : undefined)
    },
    closeTimers() {
      stopped = true
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }
}
