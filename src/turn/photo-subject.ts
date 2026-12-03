import { createHash } from 'node:crypto'
import { z } from 'zod'

export const PHOTO_DEPICTIONS = ['photo', 'portrait', 'full-body', 'aerial'] as const
export type PhotoDepiction = (typeof PHOTO_DEPICTIONS)[number]

export interface PhotoSubjectFence {
  chatId: string
  requestId: string
  /** Position of the admitted inbound message in the caller's ordered dialogue. */
  cutoff: number
  forgetEpoch: number
  historyEnabled: boolean
}

export interface PhotoPassage {
  /** Caller-issued, request-local opaque ID, not a model-selected identifier. */
  sourceId: string
  chatId: string
  position: number
  forgetEpoch: number
  kind: 'current' | 'quote' | 'prior'
  role: 'user' | 'assistant' | 'system' | 'tool'
  provenance: 'dialogue' | 'external' | 'uncertain'
  /** Sanitized conversational data only, with external excerpts and private mentions removed. */
  text: string
}

const rangeSchema = z.strictObject({ start: z.int().nonnegative(), end: z.int().nonnegative() })
const depictionSchema = z.enum(PHOTO_DEPICTIONS)

export const photoChoiceNominationSchema = z.strictObject({
  choiceId: z.string(),
  depiction: depictionSchema
})
export const photoPriorNominationSchema = z.strictObject({
  sourceId: z.string(),
  verbatim: z.string(),
  depiction: depictionSchema,
  range: rangeSchema.optional()
})

export type PhotoSubjectNomination =
  z.infer<typeof photoChoiceNominationSchema> | z.infer<typeof photoPriorNominationSchema>

/** Half-open offsets in Unicode code points, not UTF-16 units. */
export type PhotoSubjectRange = Readonly<z.infer<typeof rangeSchema>>

export interface PhotoChoiceRange {
  readonly sourceId: string
  readonly range: PhotoSubjectRange
}

/** Chosen by core, never by the model. Prefer explicit target, then selected quote, then prior dialogue. */
export type PhotoSubjectSelection =
  { kind: 'explicit' | 'quoted'; choices: readonly PhotoChoiceRange[] } | { kind: 'prior' }

export interface PhotoSubjectChoice extends PhotoChoiceRange {
  readonly kind: 'explicit' | 'quoted'
  readonly choiceId: string
  readonly verbatim: string
}

export interface PhotoSubjectScope {
  readonly fence: Readonly<PhotoSubjectFence>
  readonly mode: PhotoSubjectSelection['kind']
  readonly passages: readonly Readonly<PhotoPassage>[]
  readonly choices: readonly PhotoSubjectChoice[]
  readonly depictions: readonly PhotoDepiction[]
}

export type PhotoSubjectResult =
  | Readonly<{
      kind: 'grounded'
      subject: string
      depiction: PhotoDepiction
      sourceId: string
      range: PhotoSubjectRange
    }>
  | {
      kind: 'ambiguous'
      reason:
        | 'stale-scope'
        | 'ineligible-source'
        | 'invalid-span'
        | 'invalid-nomination'
        | 'depiction-not-allowed'
        | 'invalid-choice'
    }

// The caller strips these from the snapshot. Reject a residual contaminated passage rather than allow
// a nomination to copy a substring inside a URL, markup block or substituted private mention.
const UNSAFE_PASSAGE =
  /[@<>[\]{}*`~\p{Cf}]|(?:^|[\s(])_\S|\b(?:https?|ftp|file|data|mailto|tel):|\/\/|(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,}/iu

function validFence(fence: PhotoSubjectFence): boolean {
  return (
    Boolean(fence.chatId && fence.requestId) &&
    Number.isSafeInteger(fence.cutoff) &&
    fence.cutoff >= 0 &&
    Number.isSafeInteger(fence.forgetEpoch) &&
    fence.forgetEpoch >= 0
  )
}

function eligible(passage: PhotoPassage, fence: PhotoSubjectFence, mode: PhotoSubjectScope['mode']): boolean {
  if (
    !validFence(fence) ||
    !passage.sourceId ||
    passage.chatId !== fence.chatId ||
    passage.forgetEpoch !== fence.forgetEpoch ||
    !Number.isFinite(passage.position) ||
    passage.position < 0 ||
    passage.position > fence.cutoff ||
    passage.provenance !== 'dialogue' ||
    !passage.text.isWellFormed() ||
    UNSAFE_PASSAGE.test(passage.text) ||
    (passage.role !== 'user' && passage.role !== 'assistant')
  )
    return false

  switch (mode) {
    case 'explicit':
      return passage.kind === 'current' && passage.role === 'user' && passage.position === fence.cutoff
    case 'quoted':
      return fence.historyEnabled && passage.kind === 'quote'
    case 'prior':
      return fence.historyEnabled && passage.kind === 'prior' && passage.position < fence.cutoff
  }
}

function sameFence(left: PhotoSubjectFence, right: PhotoSubjectFence): boolean {
  return (
    left.chatId === right.chatId &&
    left.requestId === right.requestId &&
    left.cutoff === right.cutoff &&
    left.forgetEpoch === right.forgetEpoch &&
    left.historyEnabled === right.historyEnabled
  )
}

function safeSubject(verbatim: string): boolean {
  const length = [...verbatim].length
  return (
    length >= 1 &&
    length <= 100 &&
    verbatim === verbatim.trim() &&
    verbatim.isWellFormed() &&
    !UNSAFE_PASSAGE.test(verbatim) &&
    !/[\p{Cc}\p{Cf}]/u.test(verbatim)
  )
}

function sliceAt(text: string, range: PhotoSubjectRange): string | undefined {
  const points = [...text]
  if (
    !Number.isSafeInteger(range.start) ||
    !Number.isSafeInteger(range.end) ||
    range.start < 0 ||
    range.end <= range.start ||
    range.end > points.length ||
    range.end - range.start > 100
  )
    return undefined
  return points.slice(range.start, range.end).join('')
}

function locate(text: string, verbatim: string, range?: PhotoSubjectRange): PhotoSubjectRange | undefined {
  if (!safeSubject(verbatim)) return undefined
  if (range) return sliceAt(text, range) === verbatim ? range : undefined
  const index = text.indexOf(verbatim)
  if (index < 0 || text.indexOf(verbatim, index + 1) >= 0) return undefined
  const start = [...text.slice(0, index)].length
  return { start, end: start + [...verbatim].length }
}

function pinChoice(
  fence: PhotoSubjectFence,
  passages: readonly PhotoPassage[],
  kind: PhotoSubjectChoice['kind'],
  reference: PhotoChoiceRange
): PhotoSubjectChoice | undefined {
  const passage = passages.find((item) => item.sourceId === reference.sourceId)
  if (!passage) return undefined
  const verbatim = sliceAt(passage.text, reference.range)
  if (verbatim === undefined || !safeSubject(verbatim)) return undefined
  const range = Object.freeze({ start: reference.range.start, end: reference.range.end })
  const choiceId = createHash('sha256')
    .update(
      JSON.stringify([
        fence.chatId,
        fence.requestId,
        fence.cutoff,
        fence.forgetEpoch,
        kind,
        passage.sourceId,
        range,
        verbatim
      ])
    )
    .digest('hex')
  return Object.freeze({ kind, choiceId, sourceId: passage.sourceId, range, verbatim })
}

/**
 * Freeze only caller-provided, bounded pre-intake dialogue. The caller decides which passage is the current
 * utterance or specifically selected quote, and supplies any explicit ranges. No storage or external reads.
 */
export function freezePhotoSubjectScope(
  fence: PhotoSubjectFence,
  passages: readonly PhotoPassage[],
  selection: PhotoSubjectSelection,
  depictions: readonly PhotoDepiction[]
): PhotoSubjectScope {
  const counts = new Map<string, number>()
  for (const passage of passages) counts.set(passage.sourceId, (counts.get(passage.sourceId) ?? 0) + 1)
  const eligiblePassages = passages
    .filter((passage) => counts.get(passage.sourceId) === 1 && eligible(passage, fence, selection.kind))
    .map(({ sourceId, chatId, position, forgetEpoch, kind, role, provenance, text }) =>
      Object.freeze({ sourceId, chatId, position, forgetEpoch, kind, role, provenance, text })
    )
  const choices: PhotoSubjectChoice[] = []
  if (selection.kind !== 'prior') {
    for (const reference of selection.choices) {
      const choice = pinChoice(fence, eligiblePassages, selection.kind, reference)
      if (!choice) {
        choices.length = 0
        break
      }
      choices.push(choice)
    }
  }
  return Object.freeze({
    fence: Object.freeze({
      chatId: fence.chatId,
      requestId: fence.requestId,
      cutoff: fence.cutoff,
      forgetEpoch: fence.forgetEpoch,
      historyEnabled: fence.historyEnabled
    }),
    mode: selection.kind,
    passages: Object.freeze(eligiblePassages),
    choices: Object.freeze(choices),
    depictions: Object.freeze([...depictions])
  })
}

/**
 * Validate one nomination against the frozen scope and current fence. Grounded proves a source slice only:
 * the caller must separately verify consent and require clarification for semantically competing or unsuited
 * referents. Neither a source span nor a choice ID grants preparation or delivery rights.
 */
export function groundPhotoSubject(
  scope: PhotoSubjectScope,
  nomination: unknown,
  liveFence: PhotoSubjectFence
): PhotoSubjectResult {
  if (!validFence(liveFence) || !sameFence(scope.fence, liveFence)) return { kind: 'ambiguous', reason: 'stale-scope' }

  let sourceId: string
  let verbatim: string
  let range: PhotoSubjectRange | undefined
  let depiction: PhotoDepiction
  if (scope.mode === 'prior') {
    const parsed = photoPriorNominationSchema.safeParse(nomination)
    if (!parsed.success) return { kind: 'ambiguous', reason: 'invalid-nomination' }
    ;({ sourceId, verbatim, range, depiction } = parsed.data)
  } else {
    const parsed = photoChoiceNominationSchema.safeParse(nomination)
    if (!parsed.success) return { kind: 'ambiguous', reason: 'invalid-nomination' }
    const choice = scope.choices[0]
    if (scope.choices.length !== 1 || !choice || choice.choiceId !== parsed.data.choiceId)
      return { kind: 'ambiguous', reason: 'invalid-choice' }
    ;({ sourceId, verbatim, range } = choice)
    depiction = parsed.data.depiction
  }

  if (!scope.depictions.includes(depiction)) return { kind: 'ambiguous', reason: 'depiction-not-allowed' }
  const passage = scope.passages.find((item) => item.sourceId === sourceId)
  if (!passage || !eligible(passage, liveFence, scope.mode)) return { kind: 'ambiguous', reason: 'ineligible-source' }
  const located = locate(passage.text, verbatim, range)
  if (!located) return { kind: 'ambiguous', reason: 'invalid-span' }
  return Object.freeze({ kind: 'grounded', subject: verbatim, depiction, sourceId, range: Object.freeze(located) })
}
