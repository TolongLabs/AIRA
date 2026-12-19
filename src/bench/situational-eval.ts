// Situational reply depth and effort evaluation (docs/trd/prompt-engine.md#reply-depth,
// docs/trd/prompt-engine.md#format-requests, docs/trd/models.md#effort-routes, docs/trd/harness.md).
// Pure metrics over labelled items and scripted or recorded judge answers; no I/O, no network.
// The live judge calls live in scripts/situational-eval.ts.

import { z } from 'zod'
import { type FormatRequest, parseFormatRequest } from '../format/request.js'
import type { JudgeAnswer } from '../judge/systemone.js'
import {
  type Coverage,
  type DepthDecision,
  decideDepth,
  type Judged,
  type Reasoning,
  type Situation,
  type SituationalAnswers
} from '../prompt/situation.js'

export const COVERAGE_CHOICES: readonly Coverage[] = ['reaction', 'answer', 'explanation', 'comprehensive']
export const REASONING_CHOICES: readonly Reasoning[] = ['routine', 'ordinary', 'demanding']
export const SHARED_LABELS: readonly string[] = ['video watched', 'post read', 'page read', 'image seen', 'none']

const itemSchema = z.strictObject({
  id: z.string().min(1),
  chatType: z.enum(['group', 'private']),
  shared: z.enum(['video watched', 'post read', 'page read', 'image seen', 'none']),
  earlier: z.array(z.string()),
  newest: z.string(),
  label: z.strictObject({
    coverage: z.enum(['reaction', 'answer', 'explanation', 'comprehensive']),
    reasoning: z.enum(['routine', 'ordinary', 'demanding']),
    explicit: z.boolean().optional()
  })
})
export type SituationalEvalItem = z.infer<typeof itemSchema>

/**
 * Parses the labelled JSONL set, one item per line. Throws with the 1-based line number on the
 * first bad line (bad JSON, a schema breach or a duplicate id). Blank lines are skipped and
 * still count for numbering. Error text names fields and codes only, never message text.
 */
export function parseSituationalEvalJsonl(text: string): SituationalEvalItem[] {
  const items: SituationalEvalItem[] = []
  const ids = new Set<string>()
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index] ?? ''
    if (raw.trim() === '') continue
    const line = index + 1
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`line ${line}: invalid JSON`)
    }
    const result = itemSchema.safeParse(parsed)
    if (!result.success) {
      const detail = result.error.issues
        .map(
          (issue) =>
            `${issue.path.join('.') || '(root)'} ${issue.code === 'invalid_value' ? 'invalid value' : issue.code}`
        )
        .join(', ')
      throw new Error(`line ${line}: ${detail}`)
    }
    if (ids.has(result.data.id)) throw new Error(`line ${line}: duplicate id`)
    ids.add(result.data.id)
    items.push(result.data)
  }
  return items
}

/** The situation derived from the shared label, as the production turn derives it from intake kinds. */
export function situationForShared(shared: string): Situation {
  if (shared === 'video watched') return 'watched'
  if (shared === 'post read' || shared === 'page read') return 'read'
  return 'chat'
}

/** True when the parsed request holds any explicit kind (docs/trd/prompt-engine.md#format-requests). */
export function hasExplicitRequest(request: FormatRequest): boolean {
  return (
    request.reason !== undefined ||
    request.list !== null ||
    request.score !== null ||
    request.length !== null ||
    request.depth !== null ||
    request.careful
  )
}

/** One item's judge answers, as recorded by the live runner or scripted by a test. Absent means no answer. */
export interface SituationalEvalAnswer {
  id: string
  coverage?: Judged<Coverage>
  reasoning?: Judged<Reasoning>
}

export interface SituationalThresholds {
  coverage: number
  effort: number
}

function judgedChoice<T extends string>(answer: JudgeAnswer | undefined, values: readonly T[]): Judged<T> | undefined {
  if (answer?.type !== 'choice') return undefined
  if (!values.includes(answer.choice as T)) return undefined
  const p = answer.probabilities[answer.choice]
  return typeof p === 'number' ? { value: answer.choice as T, p } : undefined
}

/** The coverage and reasoning answers of one judge reply, dropping any choice that is not an asked key. */
export function situationalAnswerFromJudge(
  id: string,
  answers: Record<string, JudgeAnswer | undefined>
): SituationalEvalAnswer {
  const coverage = judgedChoice(answers['coverage'], COVERAGE_CHOICES)
  const reasoning = judgedChoice(answers['reasoning'], REASONING_CHOICES)
  return {
    id,
    ...(coverage ? { coverage } : {}),
    ...(reasoning ? { reasoning } : {})
  }
}

function answerById(answers: readonly SituationalEvalAnswer[]): Map<string, SituationalEvalAnswer> {
  return new Map(answers.map((answer) => [answer.id, answer]))
}

/**
 * The production decision for one item: `decideDepth` on, in auto reply length, with automatic
 * effort, no `/think` and no shape of its own, exactly as a live turn would decide.
 */
export function decideForItem(
  item: SituationalEvalItem,
  answer: SituationalEvalAnswer | undefined,
  thresholds: SituationalThresholds
): DepthDecision {
  const answers: SituationalAnswers = {
    ...(answer?.coverage ? { coverage: answer.coverage } : {}),
    ...(answer?.reasoning ? { reasoning: answer.reasoning } : {})
  }
  return decideDepth({
    request: parseFormatRequest(item.newest),
    answers,
    situation: situationForShared(item.shared),
    chatType: item.chatType,
    newestText: item.newest,
    replyLength: 'auto',
    autoEffort: true,
    think: false,
    ownShape: false,
    hasMedia: item.shared !== 'none',
    mode: 'on',
    thresholds
  })
}

export type CoverageMatrix = Record<Coverage, Record<Coverage | 'abstain', number>>
export type ReasoningMatrix = Record<Reasoning, Record<Reasoning | 'abstain', number>>

function confusionMatrix<Label extends string, Choice extends string>(
  items: readonly SituationalEvalItem[],
  byId: ReadonlyMap<string, SituationalEvalAnswer>,
  labels: readonly Label[],
  choices: readonly Choice[],
  pick: (
    item: SituationalEvalItem,
    answer: SituationalEvalAnswer | undefined
  ) => {
    label: Label
    judged?: Judged<Choice>
  },
  threshold: number
): Record<Label, Record<Choice | 'abstain', number>> {
  const matrix = Object.fromEntries(
    labels.map((label) => [label, Object.fromEntries([...choices, 'abstain'].map((choice) => [choice, 0]))])
  ) as Record<Label, Record<Choice | 'abstain', number>>
  for (const item of items) {
    const { label, judged } = pick(item, byId.get(item.id))
    const column: Choice | 'abstain' = judged && judged.p >= threshold ? judged.value : 'abstain'
    matrix[label][column] += 1
  }
  return matrix
}

/** Coverage confusion at a threshold: label rows, judge columns, plus an `abstain` column. */
export function coverageConfusion(
  items: readonly SituationalEvalItem[],
  answers: readonly SituationalEvalAnswer[],
  coverageThreshold: number
): CoverageMatrix {
  return confusionMatrix(
    items,
    answerById(answers),
    COVERAGE_CHOICES,
    COVERAGE_CHOICES,
    (item, answer) => ({ label: item.label.coverage, judged: answer?.coverage }),
    coverageThreshold
  )
}

/** Reasoning confusion at a threshold: label rows, judge columns, plus an `abstain` column. */
export function reasoningConfusion(
  items: readonly SituationalEvalItem[],
  answers: readonly SituationalEvalAnswer[],
  effortThreshold: number
): ReasoningMatrix {
  return confusionMatrix(
    items,
    answerById(answers),
    REASONING_CHOICES,
    REASONING_CHOICES,
    (item, answer) => ({ label: item.label.reasoning, judged: answer?.reasoning }),
    effortThreshold
  )
}

export const SWEEP_THRESHOLDS: readonly number[] = Array.from({ length: 10 }, (_, i) => (50 + i * 5) / 100)

export interface CoverageSweepRow {
  threshold: number
  /** Correct judge choices among answered turns (judge p at or above the threshold); null when none answered. */
  accuracy: number | null
  correct: number
  answered: number
  /** Turns with no usable judge answer at or above the threshold, over all items. */
  abstainRate: number | null
  abstained: number
  total: number
}

export interface EffortSweepRow {
  threshold: number
  demandingPrecision: number | null
  demandingFires: number
  routinePrecision: number | null
  routineFires: number
}

function coverageStats(
  items: readonly SituationalEvalItem[],
  byId: ReadonlyMap<string, SituationalEvalAnswer>,
  threshold: number
): Pick<CoverageSweepRow, 'correct' | 'answered' | 'abstained' | 'total'> {
  let correct = 0
  let answered = 0
  for (const item of items) {
    const judged = byId.get(item.id)?.coverage
    if (judged && judged.p >= threshold) {
      answered++
      if (judged.value === item.label.coverage) correct++
    }
  }
  return { correct, answered, abstained: items.length - answered, total: items.length }
}

/** Coverage accuracy and abstain rate at every sweep threshold. */
export function coverageSweep(
  items: readonly SituationalEvalItem[],
  answers: readonly SituationalEvalAnswer[]
): CoverageSweepRow[] {
  const byId = answerById(answers)
  return SWEEP_THRESHOLDS.map((threshold) => {
    const { correct, answered, abstained, total } = coverageStats(items, byId, threshold)
    return {
      threshold,
      accuracy: answered > 0 ? correct / answered : null,
      correct,
      answered,
      abstainRate: total > 0 ? abstained / total : null,
      abstained,
      total
    }
  })
}

function effortStats(
  items: readonly SituationalEvalItem[],
  byId: ReadonlyMap<string, SituationalEvalAnswer>,
  threshold: number,
  value: Reasoning
): { fires: number; correct: number } {
  let fires = 0
  let correct = 0
  for (const item of items) {
    const judged = byId.get(item.id)?.reasoning
    if (judged && judged.value === value && judged.p >= threshold) {
      fires++
      if (item.label.reasoning === value) correct++
    }
  }
  return { fires, correct }
}

/** `demanding` and `routine` precision, and how often each fires, at every sweep threshold. */
export function effortSweep(
  items: readonly SituationalEvalItem[],
  answers: readonly SituationalEvalAnswer[]
): EffortSweepRow[] {
  const byId = answerById(answers)
  return SWEEP_THRESHOLDS.map((threshold) => {
    const demanding = effortStats(items, byId, threshold, 'demanding')
    const routine = effortStats(items, byId, threshold, 'routine')
    return {
      threshold,
      demandingPrecision: demanding.fires > 0 ? demanding.correct / demanding.fires : null,
      demandingFires: demanding.fires,
      routinePrecision: routine.fires > 0 ? routine.correct / routine.fires : null,
      routineFires: routine.fires
    }
  })
}

export interface GateResult {
  /** Stable slug for the gate. */
  name: string
  label: string
  /** The measured value; null when no item qualifies (printed `n/a`: no evidence, so the run does not pass). */
  value: number | null
  numerator: number
  denominator: number
  mark: number
  direction: '>=' | '<='
  status: 'pass' | 'fail' | 'n/a'
}

function gate(
  name: string,
  label: string,
  numerator: number,
  denominator: number,
  mark: number,
  direction: GateResult['direction']
): GateResult {
  if (denominator === 0) return { name, label, value: null, numerator, denominator, mark, direction, status: 'n/a' }
  const value = numerator / denominator
  const passed = direction === '>=' ? value >= mark : value <= mark
  return { name, label, value, numerator, denominator, mark, direction, status: passed ? 'pass' : 'fail' }
}

/** The Gate A measures (docs/trd/harness.md), each with its value, pass mark and status. */
export function evaluateGates(
  items: readonly SituationalEvalItem[],
  answers: readonly SituationalEvalAnswer[],
  thresholds: SituationalThresholds
): GateResult[] {
  const byId = answerById(answers)
  const coverage = coverageStats(items, byId, thresholds.coverage)
  const decisions = items.map((item) => decideForItem(item, byId.get(item.id), thresholds))
  const demanding = effortStats(items, byId, thresholds.effort, 'demanding')
  const routine = effortStats(items, byId, thresholds.effort, 'routine')

  const labelled = (coverageLabel: Coverage) =>
    items.flatMap((item, index) =>
      item.label.coverage === coverageLabel ? [{ item, decision: decisions[index]! }] : []
    )
  const comprehensive = labelled('comprehensive')
  const reactions = labelled('reaction')

  const explicitItems = items.filter((item) => item.label.explicit !== undefined)
  const parsed = explicitItems.map((item) => hasExplicitRequest(parseFormatRequest(item.newest)))
  const explicitTrue = explicitItems.filter((item) => item.label.explicit === true)
  const explicitFalse = explicitItems.filter((item) => item.label.explicit === false)
  const parsedTrue = explicitItems.filter((item, index) => item.label.explicit === true && parsed[index])
  const parsedFalse = explicitItems.filter((item, index) => item.label.explicit === false && parsed[index])

  return [
    gate('coverage-accuracy', 'coverage accuracy on answered turns', coverage.correct, coverage.answered, 0.85, '>='),
    gate('coverage-abstain-rate', 'coverage abstain rate', coverage.abstained, coverage.total, 0.25, '<='),
    gate(
      'comprehensive-recall',
      'comprehensive recall (explicit and judge)',
      comprehensive.filter(({ decision }) => decision.coverage === 'comprehensive').length,
      comprehensive.length,
      0.9,
      '>='
    ),
    gate(
      'reaction-over-answer',
      'reaction decided as explanation or comprehensive',
      reactions.filter(({ decision }) => decision.coverage === 'explanation' || decision.coverage === 'comprehensive')
        .length,
      reactions.length,
      0.03,
      '<='
    ),
    gate('demanding-precision', 'reasoning demanding precision', demanding.correct, demanding.fires, 0.85, '>='),
    gate('routine-precision', 'reasoning routine precision', routine.correct, routine.fires, 0.9, '>='),
    gate('explicit-recall', 'explicit parser recall', parsedTrue.length, explicitTrue.length, 0.95, '>='),
    gate(
      'explicit-false-positive-rate',
      'explicit parser false positive rate',
      parsedFalse.length,
      explicitFalse.length,
      0.02,
      '<='
    )
  ]
}

export interface SituationalEvalSummary {
  total: number
  /** Items with no judge answer at all: no entry, or neither question answered. */
  judgeFailures: number
  thresholds: SituationalThresholds
  coverage: CoverageMatrix
  reasoning: ReasoningMatrix
  coverageSweep: CoverageSweepRow[]
  effortSweep: EffortSweepRow[]
  gates: GateResult[]
  passed: boolean
}

/** Matrices, sweeps and gates for one labelled set at the chosen thresholds. */
export function summarizeSituationalEval(
  items: readonly SituationalEvalItem[],
  answers: readonly SituationalEvalAnswer[],
  thresholds: SituationalThresholds
): SituationalEvalSummary {
  const byId = answerById(answers)
  const gates = evaluateGates(items, answers, thresholds)
  return {
    total: items.length,
    judgeFailures: items.filter((item) => {
      const answer = byId.get(item.id)
      return answer === undefined || (answer.coverage === undefined && answer.reasoning === undefined)
    }).length,
    thresholds: { ...thresholds },
    coverage: coverageConfusion(items, answers, thresholds.coverage),
    reasoning: reasoningConfusion(items, answers, thresholds.effort),
    coverageSweep: coverageSweep(items, answers),
    effortSweep: effortSweep(items, answers),
    gates,
    // Every gate needs evidence: a measure with no qualifying items leaves the evaluation incomplete, not passed.
    passed: gates.every((result) => result.status === 'pass')
  }
}
