import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Db } from '../storage/database.js'
import { hasPhotoAuthority, type PhotoAttempt, readPhotoRequest } from '../storage/web-photo.js'
import type { AuthorizedPhotoPlan, PhotoProviderDiagnostics } from './photo-resolution-types.js'
import {
  type PhotoDepiction,
  type PhotoSubjectFence,
  type PhotoSubjectScope,
  photoChoiceNominationSchema,
  photoPriorNominationSchema
} from './photo-subject.js'
import type { TurnContext } from './types.js'

/** Code-owned preparation grant, shared by both phases of one isolated inbound turn. */
export interface PhotoTurnControl {
  readonly attempt: PhotoAttempt
  readonly scope: PhotoSubjectScope
  phase: 'prepare' | 'facts'
  slot: 'unused' | 'used'
  outcome: 'unresolved' | 'prepared' | 'failed' | 'clarify' | 'disabled'
  /** Current delivery capability, membership and settings (the runners own the shared budget). */
  readonly mayPrepare: () => boolean
  readonly allowedMimes: readonly string[]
  /** Exact code-selected nomination, never supplied by a model. */
  readonly policyNomination?: { choiceId: string; depiction: PhotoDepiction }
  /** Immutable semantic grant, validated against the live dialogue before each preparation step. */
  readonly resolvedPlan?: AuthorizedPhotoPlan
  readonly photoOnly?: boolean
  /** Code-owned, redacted discovery measurements; never part of the persona prompt. */
  discoveryDiagnostics?: PhotoProviderDiagnostics
  /** Current scope fence; absent when the frozen dialogue is no longer eligible. */
  readonly liveFence: () => PhotoSubjectFence | undefined
}

/** The static registry catalog is independent of this turn's executable capabilities. */
export function photoPhaseAllows(name: string, context: TurnContext): boolean {
  if (context.photo?.phase === 'prepare') return name === 'send_photo'
  return name !== 'send_photo' || (!context.photo && !context.nativePhotoMode)
}

export function photoNominationSchema(scope: PhotoSubjectScope, frozenDepiction?: string | null) {
  const depiction = z.enum(
    frozenDepiction == null ? scope.depictions : scope.depictions.filter((value) => value === frozenDepiction)
  )
  if (scope.mode === 'prior') {
    const sources = scope.passages.map((passage) => passage.sourceId)
    return photoPriorNominationSchema.extend({ depiction, sourceId: sources.length ? z.enum(sources) : z.string() })
  }
  const choices = scope.choices.map((choice) => choice.choiceId)
  return photoChoiceNominationSchema.extend({ depiction, choiceId: choices.length ? z.enum(choices) : z.string() })
}

export function photoPolicyNominationSchema(nomination: NonNullable<PhotoTurnControl['policyNomination']>) {
  return z.strictObject({ choiceId: z.literal(nomination.choiceId), depiction: z.literal(nomination.depiction) })
}

/** A single current pinned subject may be prepared by code, but not an alternative or compound request. */
export function pinnedPhotoNomination(scope: PhotoSubjectScope, depiction: PhotoDepiction = 'photo') {
  if (scope.mode !== 'explicit' || scope.choices.length !== 1 || !scope.depictions.includes(depiction)) return undefined
  const choice = scope.choices[0]!
  if (
    /\b(?:and|or|either|versus|vs|between|whichever|whoever|whatever|someone|anyone|somebody|something|this|that)\b|[&/;:]/iu.test(
      choice.verbatim
    )
  )
    return undefined
  return { choiceId: choice.choiceId, depiction }
}

/** Rechecked synchronously at dispatch, before freezing, and in the receipt transaction. */
export function currentPhotoGrant(db: Db, context: TurnContext, control: PhotoTurnControl, now: () => Date): boolean {
  const { attempt, scope } = control
  if (
    context.photo !== control ||
    control.phase !== 'prepare' ||
    control.outcome !== 'unresolved' ||
    context.portableReminder ||
    context.kind === 'scheduled' ||
    context.sources.readThisTurn() ||
    context.turnId !== attempt.turnId ||
    context.chat.chatId !== attempt.chatId ||
    context.senderId !== attempt.senderId ||
    (context.typedRouteId !== undefined && context.typedRouteId !== attempt.routeId) ||
    scope.fence.chatId !== attempt.chatId ||
    scope.fence.requestId !== attempt.mid ||
    now().getTime() >= context.deadline ||
    control.allowedMimes.length === 0 ||
    scope.depictions.length === 0
  )
    return false
  try {
    const live = control.liveFence()
    const frozen = scope.fence
    const request = readPhotoRequest(db, attempt)
    return (
      !!live &&
      live.chatId === frozen.chatId &&
      live.requestId === frozen.requestId &&
      live.cutoff === frozen.cutoff &&
      live.forgetEpoch === frozen.forgetEpoch &&
      live.historyEnabled === frozen.historyEnabled &&
      request?.forgetEpoch === scope.fence.forgetEpoch &&
      control.mayPrepare() &&
      hasPhotoAuthority(db, attempt, attempt.turnId, attempt.fence, now) &&
      (control.resolvedPlan
        ? request.resolutionState === 'authorized' && isDeepStrictEqual(request.resolutionPlan, control.resolvedPlan)
        : request.intent === 'positive' &&
          (request.resolutionState == null ||
            request.resolutionState === 'pending' ||
            (request.resolutionState === 'authorized' &&
              !request.resolutionPlan &&
              request.gateKind === 'fast_path'))) &&
      request.origin !== 'command' &&
      (request.depiction === null || scope.depictions.some((value) => value === request.depiction))
    )
  } catch {
    return false
  }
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

/** Created only by the registry after grounding and freezing, never by model schema parsing. */
export interface PhotoPreparationArgs {
  query: string
  subject: string
  /** Exact grounded components for merchandise discovery; subject remains the composed query label. */
  primarySubject?: string
  qualifier?: string
  product?: boolean
  photoOnly?: boolean
  depiction: PhotoDepiction
  excludeImageSha256?: string
  reuse?: BoundPhoto
}
