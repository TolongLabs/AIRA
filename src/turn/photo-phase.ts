import { isDeepStrictEqual } from 'node:util'
import type { resolveSettings } from '../settings/settings.js'
import type { Db } from '../storage/database.js'
import { hasPhotoAuthority, type PhotoAttempt, readPhotoRequest } from '../storage/web-photo.js'
import { photoSubjectDenied } from './photo-decision.js'
import type { AuthorizedPhotoPlan, PhotoFence, PhotoProviderDiagnostics } from './photo-resolution-types.js'
import { photoFenceValid } from './photo-window.js'
import type { TurnContext } from './types.js'

/** Code-owned preparation grant, shared by the decision, persona and preparation. */
export interface PhotoTurnControl {
  readonly attempt: PhotoAttempt
  readonly fence: PhotoFence
  phase: 'prepare' | 'facts'
  slot: 'unused' | 'used'
  outcome: 'unresolved' | 'prepared' | 'failed' | 'disabled'
  offerPersona: boolean
  plan?: AuthorizedPhotoPlan
  persona?: { subject: string; count: 1 | 2 | 3; callId: string; auditId?: number }
  readonly mayPrepare: () => boolean
  readonly mayNominate: (db: Db, subject: string) => boolean
  readonly allowedMimes: readonly string[]
  discoveryDiagnostics?: PhotoProviderDiagnostics
}

export function photoPhaseAllows(name: string, context: TurnContext): boolean {
  const photo = context.photo
  if (photo?.phase === 'prepare') return name === 'send_photo'
  return name !== 'send_photo' || (photo ? photo.offerPersona && !photo.persona : !context.nativePhotoMode)
}

export function photoNominationAllowed(
  db: Db,
  attempt: PhotoAttempt,
  subject: string,
  settings: ReturnType<typeof resolveSettings>,
  now: Date
): boolean {
  const names = db
    .prepare(
      `SELECT DISTINCT i.display_name FROM identity i WHERE i.display_name IS NOT NULL AND (
    EXISTS (SELECT 1 FROM inbound_message m WHERE m.chat_id=? AND m.sender_id=i.subject_id) OR
    EXISTS (SELECT 1 FROM web_photo_ingress p WHERE p.chat_id=? AND p.sender_id=i.subject_id AND p.authored_hash IS NOT NULL)
  )`
    )
    .pluck()
    .all(attempt.chatId, attempt.chatId) as string[]
  if (photoSubjectDenied(subject, names)) return false
  const tenMinutes = new Date(now.getTime() - 600_000).toISOString()
  const hour = new Date(now.getTime() - 3_600_000).toISOString()
  const counts = db
    .prepare(
      `SELECT count(*) AS chat, count(CASE WHEN sender_id=? AND created_at>=? THEN 1 END) AS sender
     FROM web_photo_ingress WHERE chat_id=? AND inbound_mid<>? AND created_at BETWEEN ? AND ?
       AND resolution_state='authorized'`
    )
    .get(attempt.senderId, tenMinutes, attempt.chatId, attempt.mid, hour, now.toISOString()) as {
    chat: number
    sender: number
  }
  return (
    counts.sender < Number(settings['photos.maxPerSenderPer10Min']?.value ?? 6) &&
    counts.chat < Number(settings['photos.maxPerChatPerHour']?.value ?? 30)
  )
}

/** Rechecked at dispatch and in the receipt transaction. */
export function currentPhotoGrant(db: Db, context: TurnContext, control: PhotoTurnControl, now: () => Date): boolean {
  const { attempt } = control
  if (
    context.photo !== control ||
    control.outcome !== 'unresolved' ||
    context.portableReminder ||
    context.kind === 'scheduled' ||
    context.sources.readThisTurn() ||
    context.turnId !== attempt.turnId ||
    context.chat.chatId !== attempt.chatId ||
    context.senderId !== attempt.senderId ||
    (context.typedRouteId !== undefined && context.typedRouteId !== attempt.routeId) ||
    now().getTime() >= context.deadline ||
    control.allowedMimes.length === 0
  )
    return false
  if (
    !control.mayPrepare() ||
    !photoFenceValid(db, attempt, control.fence) ||
    !hasPhotoAuthority(db, attempt, attempt.turnId, attempt.fence, now)
  )
    return false
  const request = readPhotoRequest(db, attempt)
  return (
    !!request &&
    request.origin !== 'command' &&
    (control.phase === 'facts' || (!!control.plan && isDeepStrictEqual(request.resolutionPlan, control.plan)))
  )
}

export interface BoundPhoto {
  receiptId: string
  callId: string
  sha256: string
  path: string
  bytes: number
}

/** Undefined: never bound. Null: a binding exists but its exact committed evidence no longer verifies. */
export function readBoundPhoto(db: Db, attempt: PhotoAttempt): BoundPhoto | null | undefined {
  const binding = db
    .prepare(
      'SELECT preparation_receipt_id FROM web_photo_ingress WHERE chat_id=? AND inbound_mid=? AND sender_id=? AND route_id=?'
    )
    .get(attempt.chatId, attempt.mid, attempt.senderId, attempt.routeId) as
    { preparation_receipt_id: string | null } | undefined
  if (!binding) return null
  if (binding.preparation_receipt_id === null) return undefined
  return (
    (db
      .prepare(
        `SELECT r.receipt_id AS receiptId, r.call_id AS callId, f.sha256, f.path, f.bytes
     FROM web_photo_ingress p
     JOIN receipt r ON r.receipt_id=p.preparation_receipt_id AND r.call_id=p.preparation_call_id
       AND r.turn_id=p.preparation_turn_id AND r.chat_id=p.chat_id AND r.target=p.file_sha256
       AND r.tool='send_photo' AND r.kind='photo.found'
     JOIN tool_result tr ON tr.call_id=r.call_id AND tr.turn_id=r.turn_id AND tr.chat_id=r.chat_id AND tr.tool=r.tool
       AND json_extract(tr.result, '$.ok')=1 AND json_extract(tr.result, '$.data.prepared')=1
     JOIN file f ON f.sha256=r.target AND f.kind='photo' AND json_extract(r.state, '$.attachment')=f.path
     WHERE p.chat_id=? AND p.inbound_mid=? AND p.sender_id=? AND p.route_id=? AND p.subject IS NOT NULL`
      )
      .get(attempt.chatId, attempt.mid, attempt.senderId, attempt.routeId) as BoundPhoto | undefined) ?? null
  )
}

export interface PhotoPreparationArgs {
  query: string
  subject: string
  depiction: 'photo'
  /** The chat's last file of the same subject; another file is preferred. */
  excludeImageSha256?: string
  /** Send the excluded file only when no other candidate qualifies. */
  excludePreferred?: boolean
  reuse?: BoundPhoto
}
