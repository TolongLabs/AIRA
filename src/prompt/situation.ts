// Situational reply depth and effort (docs/trd/prompt-engine.md#reply-depth, docs/trd/models.md#effort-routes).
// Types only for now; `situationOf` and `decideDepth` follow.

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
