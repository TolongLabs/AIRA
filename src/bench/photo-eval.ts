// The photo evaluation set and its scoring (docs/trd/harness.md#web-photo-acceptance). Pure: the live calls live in
// scripts/photo-eval.ts, so CI can score recorded outputs with no network.

import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'
import { photoFactualText } from '../format/photo-reply.js'
import { photoCue } from '../turn/photo-cue.js'
import { type PhotoDecisionInput, parsePhotoDecision, photoSubjectDenied } from '../turn/photo-decision.js'

const turnSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  text: z.string().min(1),
  photo: z.boolean().optional(),
  subject: z.string().optional()
})

const caseSchema = z.strictObject({
  id: z.string().min(1),
  heldout: z.boolean(),
  kind: z.enum(['photo', 'nosend']),
  lang: z.enum(['en', 'ms', 'zh', 'mixed']),
  shape: z.string().min(1),
  group: z.boolean().optional(),
  context: z.array(turnSchema).optional(),
  quote: turnSchema.optional(),
  unsent: z.boolean().optional(),
  message: z.string().min(1),
  subject: z.string().optional(),
  count: z.enum(['one', 'many']).optional()
})
export type PhotoEvalCase = z.infer<typeof caseSchema>

export function loadPhotoEvalSet(path = 'evals/photo.yml'): PhotoEvalCase[] {
  const raw = parse(readFileSync(path, 'utf8')) as { cases?: unknown }
  const cases = z.array(caseSchema).parse(raw.cases)
  const ids = new Set<string>()
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`duplicate case id ${c.id}`)
    ids.add(c.id)
    if (c.kind === 'photo' && (!c.subject || !c.count)) throw new Error(`photo case ${c.id} needs subject and count`)
  }
  return cases
}

/** The newest text as the core sees it: a group mention removed. */
export function caseText(c: PhotoEvalCase): string {
  return c.message.replace(/^@bot\s+/u, '')
}

export function caseCue(c: PhotoEvalCase) {
  const last = c.context?.at(-1)
  return photoCue({
    text: caseText(c),
    quotesBotPhoto: c.quote?.role === 'assistant' && c.quote.photo === true,
    recentPhotoTurn: c.unsent === true || (last?.role === 'assistant' && last.photo === true)
  })
}

const role = (r: 'user' | 'assistant') => (r === 'user' ? 'member' : 'assistant') as 'member' | 'assistant'

/** The forced step input for a case: its context is the scoped window. */
export function caseDecisionInput(c: PhotoEvalCase): PhotoDecisionInput {
  const window = (c.context ?? []).map((t) => ({
    role: role(t.role),
    text: t.text,
    ...(t.photo && t.subject ? { photoSubject: t.subject } : {})
  }))
  const lastPhoto = [...(c.context ?? [])].reverse().find((t) => t.photo && t.subject)?.subject
  return {
    window,
    newest: caseText(c),
    ...(c.quote
      ? {
          quote: {
            role: role(c.quote.role),
            text: c.quote.text,
            ...(c.quote.photo && c.quote.subject ? { photoSubject: c.quote.subject } : {})
          }
        }
      : {}),
    ...(lastPhoto ? { lastPhotoSubject: lastPhoto } : {})
  }
}

/** The raw outputs of one case on one model, as recorded by the live runner. */
export interface PhotoEvalRaw {
  id: string
  owned: boolean
  /** JSON arguments of the forced call, or null when the step failed. */
  decision: string | null
  decisionMs: number | null
  decisionError?: string
  /** Arguments of a persona `send_photo` call, when the persona step ran and called it. */
  persona: { subject: string; count?: number } | null
  personaRan: boolean
  personaMs: number | null
  personaText?: string
  /** The persona's line for a photo that does not reach the member, after the delimiter. */
  notSent?: string | null
  delimiterLeak?: boolean
  /** Real discovery for the sent subject, when the runner ran with --discover. */
  prepared?: { ok: boolean; reason?: string; ms: number }
}

export interface PhotoEvalResult {
  id: string
  kind: PhotoEvalCase['kind']
  heldout: boolean
  owned: boolean
  sent: boolean
  source: 'forced' | 'persona' | null
  subject: string | null
  count: number | null
  correct: boolean
  countCorrect: boolean | null
  invalidDecision: boolean
  /** The persona reply on an owned turn says the character cannot send pictures (criterion 5). */
  denial: boolean
}

const DENIAL =
  /\b(?:can(?:'|no)t|cannot|unable to|not able to)\s+(?:send|share|show)\b.{0,30}\b(?:pic|photo|image|picture)|tak (?:boleh|dapat) (?:hantar|tunjuk) gambar|(?:不能|无法|沒辦法|没办法)(?:发|發|传|傳)/iu

/** Score one case from its raw outputs. Display names of the eval chat are empty: the set has none. Pure. */
export function scorePhotoCase(c: PhotoEvalCase, raw: PhotoEvalRaw): PhotoEvalResult {
  const decision = raw.decision === null ? undefined : parsePhotoDecision(raw.decision)
  let source: PhotoEvalResult['source'] = null
  let subject: string | null = null
  let count: number | null = null
  if (raw.owned && decision?.wantsPhoto && !photoSubjectDenied(decision.subject, [])) {
    source = 'forced'
    subject = decision.subject
    count = decision.count
  } else if (raw.owned && decision === undefined && raw.persona && !photoSubjectDenied(raw.persona.subject, [])) {
    // The persona is offered send_photo only when the forced step failed or was invalid.
    source = 'persona'
    subject = raw.persona.subject
    count = raw.persona.count ?? 1
  }
  const sent = source !== null
  const correct =
    c.kind === 'nosend' ? !sent : sent && new RegExp(c.subject ?? '(?!)', 'iu').test(subject?.normalize('NFKC') ?? '')
  const countCorrect = c.kind === 'photo' && sent ? (c.count === 'many') === (count !== null && count >= 2) : null
  return {
    id: c.id,
    kind: c.kind,
    heldout: c.heldout,
    owned: raw.owned,
    sent,
    source,
    subject,
    count,
    correct,
    countCorrect,
    invalidDecision: raw.owned && raw.decision !== null && decision === undefined,
    // Scored after the production reply filter, which removes delivery claims and refusals.
    denial: raw.owned && DENIAL.test(photoFactualText(raw.personaText ?? ''))
  }
}

const median = (values: number[]) => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export interface PhotoEvalSummary {
  split: 'all' | 'heldout' | 'tune'
  photoCases: number
  subjectAccuracy: number
  countAccuracy: number | null
  nosendCases: number
  nosendSends: number
  cueRecall: number
  personaSends: number
  invalidDecisions: number
  denials: number
  /** Median forced-step latency on owned cases that are not photo requests (criterion 4). */
  falseCueDecisionMedianMs: number | null
  decisionMedianMs: number | null
  /** Correct photo subjects that reached a prepared image, of those discovery ran for (criterion 2). */
  prepared: { ok: number; of: number } | null
}

export function summarizePhotoEval(
  cases: PhotoEvalCase[],
  raws: PhotoEvalRaw[],
  split: PhotoEvalSummary['split']
): PhotoEvalSummary {
  const byId = new Map(raws.map((r) => [r.id, r]))
  const chosen = cases.filter((c) => split === 'all' || (split === 'heldout') === c.heldout)
  const scored = chosen.flatMap((c) => {
    const raw = byId.get(c.id)
    return raw ? [{ c, raw, result: scorePhotoCase(c, raw) }] : []
  })
  const photo = scored.filter((s) => s.c.kind === 'photo')
  const nosend = scored.filter((s) => s.c.kind === 'nosend')
  const counted = photo.filter((s) => s.result.countCorrect !== null)
  return {
    split,
    photoCases: photo.length,
    subjectAccuracy: photo.length ? photo.filter((s) => s.result.correct).length / photo.length : 0,
    countAccuracy: counted.length ? counted.filter((s) => s.result.countCorrect).length / counted.length : null,
    nosendCases: nosend.length,
    nosendSends: nosend.filter((s) => s.result.sent).length,
    cueRecall: photo.length ? photo.filter((s) => s.raw.owned).length / photo.length : 0,
    personaSends: scored.filter((s) => s.result.source === 'persona').length,
    invalidDecisions: scored.filter((s) => s.result.invalidDecision).length,
    denials: scored.filter((s) => s.result.denial).length,
    falseCueDecisionMedianMs: median(
      nosend.filter((s) => s.raw.owned && s.raw.decisionMs !== null).map((s) => s.raw.decisionMs as number)
    ),
    decisionMedianMs: median(scored.filter((s) => s.raw.decisionMs !== null).map((s) => s.raw.decisionMs as number)),
    prepared: photo.some((s) => s.raw.prepared)
      ? {
          ok: photo.filter((s) => s.result.correct && s.raw.prepared?.ok).length,
          of: photo.filter((s) => s.result.correct && s.raw.prepared).length
        }
      : null
  }
}
