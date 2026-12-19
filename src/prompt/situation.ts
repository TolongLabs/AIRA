// Situational reply depth and effort (docs/trd/prompt-engine.md#reply-depth, docs/trd/models.md#effort-routes).
// Pure decision code: `situationOf`, `sharedOf` and `decideDepth`.

import type { FormatRequest } from '../format/request.js'

export type Coverage = 'reaction' | 'answer' | 'explanation' | 'comprehensive'
export type Reasoning = 'routine' | 'ordinary' | 'demanding'
export type EffortRoute = 'light' | 'normal' | 'deep'
export type Situation = 'chat' | 'read' | 'watched' | 'lookup'
export type Judged<T> = { value: T; p: number }

export interface SituationalAnswers {
  coverage?: Judged<Coverage>
  reasoning?: Judged<Reasoning>
}

export interface DepthDecision {
  coverage?: Coverage
  coverageSource: 'explicit' | 'judge' | 'rules' | 'override' | 'none'
  coverageP?: number
  judgeCoverage?: Coverage
  reasoning?: Reasoning
  reasoningP?: number
  effortRoute: EffortRoute
  effortSource: 'think' | 'explicit' | 'judge' | 'default'
  situation: Situation
  applied: boolean
}

const WATCHED_KINDS = ['media_video', 'media_youtube', 'media_audio']
const READ_KINDS = ['media_post', 'media_document']

/** The situation from this turn's intake kinds. Never `lookup`: cleaning sets that. */
export function situationOf(intakeKinds: string[] | undefined): Situation {
  if (!intakeKinds?.length) return 'chat'
  if (intakeKinds.some((kind) => WATCHED_KINDS.includes(kind))) return 'watched'
  if (intakeKinds.some((kind) => READ_KINDS.includes(kind))) return 'read'
  return 'chat'
}

/** The label given to the judge for what was shared this turn. */
export function sharedOf(intakeKinds: string[] | undefined): string {
  if (!intakeKinds?.length) return 'none'
  if (intakeKinds.some((kind) => WATCHED_KINDS.includes(kind))) return 'video watched'
  if (intakeKinds.includes('media_post')) return 'post read'
  if (intakeKinds.includes('media_document')) return 'page read'
  if (intakeKinds.includes('media_image')) return 'image seen'
  return 'none'
}

const QUESTION_WORDS_ANYWHERE = [
  'who',
  'what',
  'when',
  'where',
  'why',
  'how',
  'which',
  'apa',
  'siapa',
  'bila',
  'mana',
  'kenapa',
  'mengapa',
  'bagaimana',
  'berapa',
  'boleh'
]
const QUESTION_WORDS_FIRST = ['is', 'are', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will']
const QUESTION_SUBSTRINGS = ['吗', '呢', '什么', '怎么', '为什么', '哪', '谁', '几', '多少']

function isQuestionText(text: string): boolean {
  if (text.includes('?') || text.includes('？')) return true
  if (QUESTION_SUBSTRINGS.some((word) => text.includes(word))) return true
  const words = text.toLowerCase().match(/[a-z]+/g) ?? []
  if (words.some((word) => QUESTION_WORDS_ANYWHERE.includes(word))) return true
  return words.length > 0 && QUESTION_WORDS_FIRST.includes(words[0] as string)
}

export function decideDepth(input: {
  request: FormatRequest
  answers: SituationalAnswers
  situation: Situation
  chatType: 'group' | 'private'
  newestText: string
  replyLength: 'auto' | 'short' | 'default' | 'long'
  autoEffort: boolean
  think: boolean
  /** Media notice, research job, hand-over or command list. */
  ownShape: boolean
  mode: 'off' | 'shadow' | 'on'
  thresholds: { coverage: number; effort: number }
  /** True when intake read any media this turn, an image included. Absent: none. `light` needs none. */
  hasMedia?: boolean
}): DepthDecision {
  const { request, answers, situation, chatType, newestText, replyLength, autoEffort, think, ownShape, mode } = input
  const { coverage: coverageThreshold, effort: effortThreshold } = input.thresholds

  // Coverage, through the explicit, judge and rules steps (never set for a turn with its own shape).
  let value: Coverage | undefined
  let step: 'explicit' | 'judge' | 'rules' | undefined
  let judgeP: number | undefined
  if (!ownShape) {
    if (request.depth === 'comprehensive' || request.reason === 'detail') {
      value = 'comprehensive'
      step = 'explicit'
    } else if (request.depth === 'brief' || request.length) {
      value = 'answer'
      step = 'explicit'
    } else if (request.reason || request.list) {
      value = 'explanation'
      step = 'explicit'
    } else if (mode !== 'off' && answers.coverage && answers.coverage.p >= coverageThreshold) {
      value =
        chatType === 'group' && answers.coverage.value === 'comprehensive' ? 'explanation' : answers.coverage.value
      step = 'judge'
      judgeP = answers.coverage.p
    } else {
      value = isQuestionText(newestText) ? 'answer' : 'reaction'
      step = 'rules'
    }
    // A read or watched turn never goes below `answer`.
    if ((situation === 'read' || situation === 'watched') && value === 'reaction') value = 'answer'
  }

  const coverageSource: DepthDecision['coverageSource'] = ownShape
    ? 'none'
    : replyLength !== 'auto'
      ? 'override'
      : (step as 'explicit' | 'judge' | 'rules')
  const applied = mode !== 'shadow' && replyLength === 'auto' && !ownShape

  // Effort route, in priority order.
  let effortRoute: EffortRoute = 'normal'
  let effortSource: DepthDecision['effortSource'] = 'default'
  const reasoning = answers.reasoning
  if (think) {
    effortRoute = 'deep'
    effortSource = 'think'
  } else if (mode === 'shadow' || !autoEffort) {
    effortRoute = 'normal'
    effortSource = 'default'
  } else if (request.depth === 'comprehensive' || request.reason === 'detail' || request.careful) {
    effortRoute = 'deep'
    effortSource = 'explicit'
  } else if (mode === 'on' && reasoning?.value === 'demanding' && reasoning.p >= effortThreshold) {
    effortRoute = 'deep'
    effortSource = 'judge'
  } else if (
    mode === 'on' &&
    reasoning?.value === 'routine' &&
    reasoning.p >= effortThreshold &&
    value === 'reaction' &&
    situation === 'chat' &&
    !input.hasMedia
  ) {
    effortRoute = 'light'
    effortSource = 'judge'
  }

  return {
    ...(value !== undefined ? { coverage: value } : {}),
    coverageSource,
    ...(judgeP !== undefined ? { coverageP: judgeP } : {}),
    ...(answers.coverage ? { judgeCoverage: answers.coverage.value } : {}),
    ...(reasoning ? { reasoning: reasoning.value, reasoningP: reasoning.p } : {}),
    effortRoute,
    effortSource,
    situation,
    applied
  }
}
