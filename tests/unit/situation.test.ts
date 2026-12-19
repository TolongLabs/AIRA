import { describe, expect, it } from 'vitest'
import type { FormatRequest } from '../../src/format/request.js'
import {
  type Coverage,
  decideDepth,
  type Reasoning,
  type Situation,
  sharedOf,
  situationOf
} from '../../src/prompt/situation.js'

// The pure situational depth decision (docs/trd/prompt-engine.md#reply-depth, docs/trd/models.md#effort-routes).

const baseRequest: FormatRequest = { list: null, score: null, length: null, depth: null, careful: false }

function request(overrides: Partial<FormatRequest> = {}): FormatRequest {
  return { ...baseRequest, ...overrides }
}

type DecideInput = Parameters<typeof decideDepth>[0]

function decide(overrides: Partial<DecideInput> = {}) {
  return decideDepth({
    request: request(),
    answers: {},
    situation: 'chat',
    chatType: 'private',
    newestText: 'lol same',
    replyLength: 'auto',
    autoEffort: true,
    ownShape: false,
    mode: 'on',
    thresholds: { coverage: 0.6, effort: 0.85 },
    ...overrides
  })
}

function judged(value: Coverage, p: number) {
  return { value, p }
}

function reasoning(value: Reasoning, p: number) {
  return { value, p }
}

describe('situationOf', () => {
  it.each([
    [undefined, 'chat'],
    [[], 'chat'],
    [['media_image'], 'chat'],
    [['media_audio'], 'watched'],
    [['media_video'], 'watched'],
    [['media_youtube'], 'watched'],
    [['media_post'], 'read'],
    [['media_document'], 'read'],
    [['media_post', 'media_video'], 'watched'],
    [['media_image', 'media_document'], 'read'],
    [['media_image', 'media_unknown'], 'chat']
  ] as [string[] | undefined, Situation][])('maps %o to %s (never lookup)', (kinds, expected) => {
    expect(situationOf(kinds)).toBe(expected)
  })
})

describe('sharedOf', () => {
  it.each([
    [undefined, 'none'],
    [[], 'none'],
    [['media_video'], 'video watched'],
    [['media_youtube'], 'video watched'],
    [['media_audio'], 'video watched'],
    [['media_post'], 'post read'],
    [['media_document'], 'page read'],
    [['media_image'], 'image seen'],
    [['media_post', 'media_video'], 'video watched'],
    [['media_document', 'media_post'], 'post read'],
    [['media_image', 'media_document'], 'page read'],
    [['media_unknown'], 'none']
  ] as [string[] | undefined, string][])('maps %o to %s', (kinds, expected) => {
    expect(sharedOf(kinds)).toBe(expected)
  })
})

describe('decideDepth coverage: own shape and overrides', () => {
  it('gives no coverage for a turn with its own shape, even with a confident judge answer', () => {
    const decision = decide({
      ownShape: true,
      answers: { coverage: judged('comprehensive', 0.99), reasoning: reasoning('demanding', 0.99) }
    })
    expect(decision.coverage).toBeUndefined()
    expect(decision.coverageSource).toBe('none')
    expect(decision.applied).toBe(false)
    expect(decision.judgeCoverage).toBe('comprehensive')
  })

  it.each(['short', 'default', 'long'] as const)(
    'records but does not apply coverage when replyLength is %s',
    (replyLength) => {
      const decision = decide({ replyLength, answers: { coverage: judged('explanation', 0.9) } })
      expect(decision.coverage).toBe('explanation')
      expect(decision.coverageSource).toBe('override')
      expect(decision.coverageP).toBe(0.9)
      expect(decision.applied).toBe(false)
    }
  )

  it('keeps an explicit request recorded, unapplied, under a replyLength override', () => {
    const decision = decide({ replyLength: 'short', request: request({ depth: 'comprehensive' }) })
    expect(decision.coverage).toBe('comprehensive')
    expect(decision.coverageSource).toBe('override')
    expect(decision.coverageP).toBeUndefined()
    expect(decision.applied).toBe(false)
  })
})

describe('decideDepth coverage: explicit requests', () => {
  it('gives comprehensive for an explicit comprehensive depth', () => {
    const decision = decide({ request: request({ depth: 'comprehensive' }) })
    expect(decision.coverage).toBe('comprehensive')
    expect(decision.coverageSource).toBe('explicit')
    expect(decision.applied).toBe(true)
  })

  it('gives comprehensive for the detail reason', () => {
    const decision = decide({ request: request({ reason: 'detail' }) })
    expect(decision.coverage).toBe('comprehensive')
    expect(decision.coverageSource).toBe('explicit')
  })

  it('gives answer for a brief depth', () => {
    const decision = decide({ request: request({ depth: 'brief' }) })
    expect(decision.coverage).toBe('answer')
    expect(decision.coverageSource).toBe('explicit')
  })

  it('gives answer for a word or sentence limit', () => {
    const byWords = decide({ request: request({ length: { unit: 'words', max: 20 } }) })
    expect(byWords.coverage).toBe('answer')
    expect(byWords.coverageSource).toBe('explicit')
    const bySentences = decide({ request: request({ length: { unit: 'sentences', max: 2 } }) })
    expect(bySentences.coverage).toBe('answer')
  })

  it.each(['table', 'steps', 'list', 'code', 'draft'])('gives explanation for the %s reason', (reason) => {
    const decision = decide({ request: request({ reason }) })
    expect(decision.coverage).toBe('explanation')
    expect(decision.coverageSource).toBe('explicit')
  })

  it('gives explanation for a list with no reason', () => {
    const decision = decide({ request: request({ list: 'bullets' }) })
    expect(decision.coverage).toBe('explanation')
    expect(decision.coverageSource).toBe('explicit')
  })

  it('prefers comprehensive over a limit, and detail over a limit', () => {
    const comprehensive = decide({
      request: request({ depth: 'comprehensive', length: { unit: 'words', max: 20 } })
    })
    expect(comprehensive.coverage).toBe('comprehensive')
    const detail = decide({ request: request({ reason: 'detail', length: { unit: 'words', max: 20 } }) })
    expect(detail.coverage).toBe('comprehensive')
  })

  it('prefers brief and a limit over another form reason', () => {
    const brief = decide({ request: request({ depth: 'brief', reason: 'table' }) })
    expect(brief.coverage).toBe('answer')
    const limited = decide({ request: request({ reason: 'list', length: { unit: 'sentences', max: 3 } }) })
    expect(limited.coverage).toBe('answer')
  })

  it('prefers an explicit request over a confident judge answer', () => {
    const decision = decide({
      request: request({ depth: 'brief' }),
      answers: { coverage: judged('comprehensive', 0.99) }
    })
    expect(decision.coverage).toBe('answer')
    expect(decision.coverageSource).toBe('explicit')
    expect(decision.judgeCoverage).toBe('comprehensive')
  })
})

describe('decideDepth coverage: the judge', () => {
  it('uses the judge choice at exactly the coverage threshold', () => {
    const decision = decide({ answers: { coverage: judged('explanation', 0.6) } })
    expect(decision.coverage).toBe('explanation')
    expect(decision.coverageSource).toBe('judge')
    expect(decision.coverageP).toBe(0.6)
    expect(decision.applied).toBe(true)
  })

  it('skips the judge below the threshold and falls through to the rules', () => {
    const decision = decide({ answers: { coverage: judged('explanation', 0.59) } })
    expect(decision.coverage).toBe('reaction')
    expect(decision.coverageSource).toBe('rules')
    expect(decision.coverageP).toBeUndefined()
    expect(decision.judgeCoverage).toBe('explanation')
  })

  it('uses the exact threshold from the settings, not a fixed one', () => {
    const decision = decide({
      answers: { coverage: judged('explanation', 0.7) },
      thresholds: { coverage: 0.75, effort: 0.85 }
    })
    expect(decision.coverageSource).toBe('rules')
  })

  it('caps a judge-only comprehensive to explanation in a group chat', () => {
    const decision = decide({ chatType: 'group', answers: { coverage: judged('comprehensive', 0.95) } })
    // Only an explicit request unlocks comprehensive in a group; this fails if the cap is removed.
    expect(decision.coverage).toBe('explanation')
    expect(decision.coverageSource).toBe('judge')
    expect(decision.coverageP).toBe(0.95)
    expect(decision.judgeCoverage).toBe('comprehensive')
  })

  it('allows a judge comprehensive in a private chat', () => {
    const decision = decide({ chatType: 'private', answers: { coverage: judged('comprehensive', 0.95) } })
    expect(decision.coverage).toBe('comprehensive')
  })

  it('allows an explicit comprehensive in a group chat', () => {
    const decision = decide({ chatType: 'group', request: request({ depth: 'comprehensive' }) })
    expect(decision.coverage).toBe('comprehensive')
    expect(decision.coverageSource).toBe('explicit')
  })

  it('does not use the judge when the mode is off', () => {
    const decision = decide({ mode: 'off', answers: { coverage: judged('explanation', 0.99) } })
    expect(decision.coverage).toBe('reaction')
    expect(decision.coverageSource).toBe('rules')
    expect(decision.judgeCoverage).toBe('explanation')
  })
})

describe('decideDepth coverage: the rules fallback', () => {
  it.each([
    ['what time is it', 'answer'],
    ['what time is it?', 'answer'],
    ['is it raining today', 'answer'],
    ['can you help me', 'answer'],
    ['apa khabar', 'answer'],
    ['boleh tak tolong', 'answer'],
    ['你好吗', 'answer'],
    ['这是什么', 'answer'],
    ['真的吗？', 'answer'],
    ['lol same', 'reaction'],
    ['thanks so much', 'reaction'],
    ['it is raining today', 'reaction']
  ])('gives %s for %j', (newestText, expected) => {
    const decision = decide({ newestText })
    expect(decision.coverage).toBe(expected)
    expect(decision.coverageSource).toBe('rules')
  })

  it('records a judge answer below every step without applying its probability', () => {
    const decision = decide({ newestText: 'what is this', answers: { coverage: judged('reaction', 0.4) } })
    expect(decision.coverage).toBe('answer')
    expect(decision.judgeCoverage).toBe('reaction')
    expect(decision.coverageP).toBeUndefined()
    expect(decision.reasoning).toBeUndefined()
  })
})

describe('decideDepth coverage: the read and watched floor', () => {
  it.each(['read', 'watched'] as Situation[])(
    'raises a rules reaction to answer when the situation is %s',
    (situation) => {
      const decision = decide({ situation, newestText: 'interesting' })
      expect(decision.coverage).toBe('answer')
    }
  )

  it('raises a judge reaction to answer for a watched turn', () => {
    const decision = decide({ situation: 'watched', answers: { coverage: judged('reaction', 0.9) } })
    expect(decision.coverage).toBe('answer')
  })

  it('does not raise a reaction for a plain chat or a lookup situation', () => {
    expect(decide({ situation: 'chat' }).coverage).toBe('reaction')
    expect(decide({ situation: 'lookup' }).coverage).toBe('reaction')
  })

  it('never lowers a longer coverage', () => {
    const decision = decide({ situation: 'read', answers: { coverage: judged('explanation', 0.9) } })
    expect(decision.coverage).toBe('explanation')
  })
})

describe('decideDepth coverage: modes', () => {
  it('records but never applies in shadow mode', () => {
    const fromJudge = decide({ mode: 'shadow', answers: { coverage: judged('explanation', 0.9) } })
    expect(fromJudge.coverage).toBe('explanation')
    expect(fromJudge.coverageSource).toBe('judge')
    expect(fromJudge.applied).toBe(false)
    const fromExplicit = decide({ mode: 'shadow', request: request({ depth: 'comprehensive' }) })
    expect(fromExplicit.coverage).toBe('comprehensive')
    expect(fromExplicit.applied).toBe(false)
  })

  it('applies explicit and rules coverage in off mode for an auto chat, but not judge coverage', () => {
    const explicit = decide({ mode: 'off', request: request({ depth: 'comprehensive' }) })
    expect(explicit.coverage).toBe('comprehensive')
    expect(explicit.applied).toBe(true)
    const rules = decide({ mode: 'off', newestText: 'what is this' })
    expect(rules.coverage).toBe('answer')
    expect(rules.applied).toBe(true)
  })

  it('applies in on mode for an auto chat', () => {
    expect(decide({ mode: 'on' }).applied).toBe(true)
  })
})

describe('decideDepth effort: priority', () => {
  it('runs the pinned effort when autoEffort is off, whatever the request or judge say', () => {
    const decision = decide({
      autoEffort: false,
      request: request({ depth: 'comprehensive', careful: true }),
      answers: { reasoning: reasoning('demanding', 0.99), coverage: judged('comprehensive', 0.99) }
    })
    expect(decision.effortRoute).toBe('normal')
    expect(decision.effortSource).toBe('default')
  })

  it('gives normal when autoEffort is off, and still records the judge reasoning', () => {
    const decision = decide({
      autoEffort: false,
      request: request({ depth: 'comprehensive' }),
      answers: { reasoning: reasoning('demanding', 0.99) }
    })
    expect(decision.effortRoute).toBe('normal')
    expect(decision.effortSource).toBe('default')
    expect(decision.reasoning).toBe('demanding')
    expect(decision.reasoningP).toBe(0.99)
  })

  it('gives normal in shadow mode even for an explicit or demanding turn', () => {
    const explicit = decide({ mode: 'shadow', request: request({ depth: 'comprehensive', careful: true }) })
    expect(explicit.effortRoute).toBe('normal')
    expect(explicit.effortSource).toBe('default')
    const demanding = decide({ mode: 'shadow', answers: { reasoning: reasoning('demanding', 0.99) } })
    expect(demanding.effortRoute).toBe('normal')
  })

  it.each([{ depth: 'comprehensive' as const }, { reason: 'detail' }, { careful: true }])(
    'gives deep for an explicit %o',
    (overrides) => {
      const decision = decide({ request: request(overrides) })
      expect(decision.effortRoute).toBe('deep')
      expect(decision.effortSource).toBe('explicit')
    }
  )

  it('prefers an explicit deep over a judge demanding', () => {
    const decision = decide({
      request: request({ careful: true }),
      answers: { reasoning: reasoning('demanding', 0.99) }
    })
    expect(decision.effortRoute).toBe('deep')
    expect(decision.effortSource).toBe('explicit')
  })

  it('gives deep for a judge demanding at exactly the effort threshold', () => {
    const decision = decide({ answers: { reasoning: reasoning('demanding', 0.85) } })
    expect(decision.effortRoute).toBe('deep')
    expect(decision.effortSource).toBe('judge')
  })

  it('does not give deep for a judge demanding below the threshold', () => {
    const decision = decide({ answers: { reasoning: reasoning('demanding', 0.84) } })
    expect(decision.effortRoute).toBe('normal')
    expect(decision.effortSource).toBe('default')
    expect(decision.reasoning).toBe('demanding')
  })

  it('gives normal for a judge ordinary, however confident', () => {
    const decision = decide({ answers: { reasoning: reasoning('ordinary', 0.99) } })
    expect(decision.effortRoute).toBe('normal')
    expect(decision.effortSource).toBe('default')
  })

  it('does not use judge effort when the mode is off', () => {
    const demanding = decide({ mode: 'off', answers: { reasoning: reasoning('demanding', 0.99) } })
    expect(demanding.effortRoute).toBe('normal')
    expect(demanding.reasoning).toBe('demanding')
  })

  it('still decides effort for a turn with its own shape', () => {
    const decision = decide({ ownShape: true, answers: { reasoning: reasoning('demanding', 0.99) } })
    expect(decision.effortRoute).toBe('deep')
    expect(decision.effortSource).toBe('judge')
  })

  it('gives normal by default with no signals', () => {
    const decision = decide({})
    expect(decision.effortRoute).toBe('normal')
    expect(decision.effortSource).toBe('default')
    expect(decision.situation).toBe('chat')
  })
})

describe('decideDepth effort: light is for confident routine reactions only', () => {
  const lightAnswers = { coverage: judged('reaction', 0.9), reasoning: reasoning('routine', 0.9) }

  it('gives light for a confident routine reaction in a chat', () => {
    const decision = decide({ answers: lightAnswers })
    expect(decision.coverage).toBe('reaction')
    expect(decision.effortRoute).toBe('light')
    expect(decision.effortSource).toBe('judge')
  })

  it('gives light at exactly the effort threshold', () => {
    const decision = decide({ answers: { reasoning: reasoning('routine', 0.85) } })
    expect(decision.effortRoute).toBe('light')
  })

  it('gives light for a rules reaction with no judge coverage', () => {
    const decision = decide({ newestText: 'lol thanks', answers: { reasoning: reasoning('routine', 0.95) } })
    expect(decision.coverage).toBe('reaction')
    expect(decision.effortRoute).toBe('light')
  })

  // Dropping the probability condition would give light here.
  it('does not give light below the effort threshold', () => {
    const decision = decide({ answers: { coverage: judged('reaction', 0.9), reasoning: reasoning('routine', 0.84) } })
    expect(decision.effortRoute).toBe('normal')
  })

  // Dropping the reaction condition would give light here.
  it('does not give light when the coverage is answer or above', () => {
    const fromJudge = decide({ answers: { coverage: judged('answer', 0.9), reasoning: reasoning('routine', 0.99) } })
    expect(fromJudge.coverage).toBe('answer')
    expect(fromJudge.effortRoute).toBe('normal')
    const fromRules = decide({
      newestText: 'what is the price now',
      answers: { reasoning: reasoning('routine', 0.99) }
    })
    expect(fromRules.coverage).toBe('answer')
    expect(fromRules.effortRoute).toBe('normal')
  })

  // Dropping the situation condition would give light here: a lookup situation keeps the
  // reaction coverage (the floor is only for read and watched), so only the situation blocks it.
  it('does not give light outside a chat situation', () => {
    const decision = decide({ situation: 'lookup', answers: lightAnswers })
    expect(decision.coverage).toBe('reaction')
    expect(decision.effortRoute).toBe('normal')
    expect(decide({ situation: 'read', answers: lightAnswers }).effortRoute).toBe('normal')
    expect(decide({ situation: 'watched', answers: lightAnswers }).effortRoute).toBe('normal')
  })

  // An image keeps the situation `chat`; dropping the media condition would give light here.
  it('does not give light when intake read any media, an image included', () => {
    expect(decide({ answers: lightAnswers }).effortRoute).toBe('light')
    const decision = decide({ hasMedia: true, answers: lightAnswers })
    expect(decision.situation).toBe('chat')
    expect(decision.effortRoute).toBe('normal')
  })

  // Dropping the mode condition would give light here.
  it('does not give light when the mode is off', () => {
    const decision = decide({ mode: 'off', answers: lightAnswers })
    expect(decision.effortRoute).toBe('normal')
  })

  // With its own shape there is no coverage, so light can never fire.
  it('does not give light for a turn with its own shape', () => {
    const decision = decide({ ownShape: true, answers: lightAnswers })
    expect(decision.coverage).toBeUndefined()
    expect(decision.effortRoute).toBe('normal')
  })
})
