import { z } from 'zod'
import { photoSubjectSchema } from './photo-decision.js'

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

export const photoFenceSchema = z.strictObject({
  chatId: z.string(),
  requestId: z.string(),
  cutoff: z.int().positive(),
  forgetEpoch: z.int().nonnegative(),
  historyEnabled: z.boolean()
})
export type PhotoFence = z.infer<typeof photoFenceSchema>

const source = z.enum(['forced', 'persona'])
const photoCountSchema = z.union([z.literal(1), z.literal(2), z.literal(3)])

export const photoResolutionPlanSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('none'), source }),
  z.strictObject({
    decision: z.literal('photo'),
    subject: photoSubjectSchema,
    count: photoCountSchema,
    source
  })
])
export type PhotoResolutionPlan = z.infer<typeof photoResolutionPlanSchema>
export type AuthorizedPhotoPlan = Extract<PhotoResolutionPlan, { decision: 'photo' }>
