import { z } from 'zod'
import { factualPhotoEvidenceSchema } from './photo-identification.js'
import { PHOTO_DEPICTIONS, type PhotoDepiction, type PhotoPassage, type PhotoSubjectFence } from './photo-subject.js'

export type PhotoResolutionGate = 'fast_path' | 'candidate' | 'clarification_candidate'
export type PhotoResolutionState = 'pending' | 'facts_only' | 'clarify' | 'authorized'
export type PhotoResolutionSource = 'policy' | 'model'

export const photoPreparationFailureSchema = z.enum([
  'provider_timeout',
  'provider_http_error',
  'provider_network_error',
  'no_eligible_candidates',
  'all_downloads_failed',
  'all_decodes_failed',
  'budget_exhausted'
])
export type PhotoPreparationFailure = z.infer<typeof photoPreparationFailureSchema>

export const photoProviderDiagnosticsSchema = z
  .array(
    z.strictObject({
      provider: z.enum(['dedicated', 'exa']),
      elapsedMs: z.int().nonnegative().max(30_000),
      candidateCount: z.int().nonnegative().max(100),
      eligibleCount: z.int().nonnegative().max(3),
      outcome: z.union([z.enum(['eligible', 'cancelled']), photoPreparationFailureSchema])
    })
  )
  .max(2)
export type PhotoProviderDiagnostics = z.infer<typeof photoProviderDiagnosticsSchema>

export const photoContinuationSchema = z.strictObject({
  originMid: z.string().min(1).max(256),
  kind: z.enum(['clarification', 'unavailable'])
})
export type PhotoContinuation = z.infer<typeof photoContinuationSchema>

/** Durable source coordinate. Source IDs on a resolver prompt are attempt-local, not replay authority. */
export const resolvedPhotoSpanSchema = z.strictObject({
  position: z.int().nonnegative(),
  kind: z.enum(['current', 'quote', 'prior']),
  role: z.enum(['user', 'assistant']),
  verbatim: z.string().min(1).max(512),
  range: z.strictObject({ start: z.int().nonnegative(), end: z.int().positive() }),
  passageHash: z.string().regex(/^[a-f0-9]{64}$/u)
})
export type ResolvedPhotoSpan = z.infer<typeof resolvedPhotoSpanSchema>

export const photoResolutionPlanSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('facts_only') }),
  z.strictObject({
    decision: z.literal('clarify'),
    reason: z.enum(['competing_referents', 'missing_subject', 'role_mismatch', 'uncertain_consent', 'resolver_failed'])
  }),
  z.strictObject({
    decision: z.literal('photo'),
    primary: resolvedPhotoSpanSchema,
    qualifier: resolvedPhotoSpanSchema.optional(),
    intent: resolvedPhotoSpanSchema.nullable(),
    depiction: z.enum(PHOTO_DEPICTIONS),
    requestedCount: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    countEvidence: resolvedPhotoSpanSchema.optional(),
    replyMode: z.enum(['photo_only', 'mixed']),
    stripRequest: resolvedPhotoSpanSchema.optional(),
    continuation: photoContinuationSchema.optional(),
    selectedSubject: z
      .strictObject({
        topicPosition: z.int().positive(),
        answerPosition: z.int().positive(),
        originPlanHash: z.string().regex(/^[a-f0-9]{64}$/u),
        excludeImageSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional()
      })
      .optional(),
    retryQuote: z
      .strictObject({
        position: z.int().positive(),
        passageHash: z.string().regex(/^[a-f0-9]{64}$/u),
        originPlanHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional()
      })
      .optional(),
    identified: z
      .strictObject({
        evidence: factualPhotoEvidenceSchema,
        originIntent: resolvedPhotoSpanSchema,
        exclusion: resolvedPhotoSpanSchema.optional()
      })
      .optional()
  })
])
export type PhotoResolutionPlan = z.infer<typeof photoResolutionPlanSchema>
export type AuthorizedPhotoPlan = Extract<PhotoResolutionPlan, { decision: 'photo' }>

/** Not delivery authority. A validated current descriptor permits only bounded factual lookup. */
export interface PhotoIdentificationRequest {
  decision: 'identify'
  descriptor: ResolvedPhotoSpan
  intent: ResolvedPhotoSpan
  exclusion?: ResolvedPhotoSpan
  depiction: PhotoDepiction
  requestedCount: 1 | 2 | 3
  countEvidence?: ResolvedPhotoSpan
  replyMode: 'photo_only' | 'mixed'
}

export type PhotoResolutionDecision = PhotoResolutionPlan | PhotoIdentificationRequest

export interface PhotoResolutionScope {
  readonly fence: PhotoSubjectFence
  readonly passages: readonly PhotoPassage[]
  /** Code-verified selected authored request, renewed by the current explicit retry. */
  readonly quotedRetry?: { readonly position: number }
  /** Verified same-member visual request grounding the current affirmative item follow-up. */
  readonly contextualPhoto?: { readonly position: number }
  /** Immediately preceding retained user/assistant rows from one verified answered inbound turn. */
  readonly pairedTopic?: { readonly topicPosition: number; readonly answerPosition: number }
  /** A selected assistant quote has priority even when its proof no longer survives. */
  readonly selectedAssistantQuote?: true
  /** Unmapped native quote text exactly matches the immediate verified answer. */
  readonly pairedTopicMatchesQuote?: true
  /** The unique answered authored topic of the independently verified selected assistant bubble. */
  readonly selectedTopic?: { readonly topicPosition: number; readonly answerPosition: number }
  /** Exact subject coordinates verified against the selected native delivery and its frozen plan. */
  readonly selectedSubject?: {
    readonly reference: NonNullable<AuthorizedPhotoPlan['selectedSubject']>
    readonly primary: ResolvedPhotoSpan
    readonly qualifier?: ResolvedPhotoSpan
  }
  /** The still-retained original visual request bound to this selected exchange and one-use clarification. */
  readonly selectedClarification?: { readonly originMid: string; readonly originPosition: number }
}
