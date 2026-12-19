import { describe, expect, it } from 'vitest'
import {
  coverageConfusion,
  coverageSweep,
  decideForItem,
  effortSweep,
  evaluateGates,
  type GateResult,
  hasExplicitRequest,
  parseSituationalEvalJsonl,
  reasoningConfusion,
  type SituationalEvalAnswer,
  type SituationalEvalItem,
  type SituationalThresholds,
  situationalAnswerFromJudge,
  situationForShared,
  summarizeSituationalEval
} from '../../src/bench/situational-eval.js'
import { parseFormatRequest } from '../../src/format/request.js'

// Scripted judge answers over hand-made fixtures (docs/trd/harness.md): no network, no message text beyond
// the invented fixture lines below.
const thresholds: SituationalThresholds = { coverage: 0.6, effort: 0.85 }

function makeItem(overrides: Partial<SituationalEvalItem> = {}): SituationalEvalItem {
  return {
    id: 'item-1',
    chatType: 'private',
    shared: 'none',
    earlier: [],
    newest: 'hello there',
    label: { coverage: 'answer', reasoning: 'ordinary' },
    ...overrides
  }
}

function makeAnswer(overrides: Partial<SituationalEvalAnswer> = {}): SituationalEvalAnswer {
  return { id: 'item-1', ...overrides }
}

const gateOf = (gates: readonly GateResult[], name: string): GateResult => {
  const found = gates.find((result) => result.name === name)
  if (!found) throw new Error(`no gate ${name}`)
  return found
}

// One set exercising every cell kind: a hit, a miss, a below-threshold abstain and a missing answer.
const matrixItems: SituationalEvalItem[] = [
  makeItem({ id: 'a', label: { coverage: 'reaction', reasoning: 'routine' } }),
  makeItem({ id: 'b', label: { coverage: 'answer', reasoning: 'ordinary' } }),
  makeItem({ id: 'c', label: { coverage: 'explanation', reasoning: 'demanding' } }),
  makeItem({ id: 'd', label: { coverage: 'comprehensive', reasoning: 'demanding' } })
]
const matrixAnswers: SituationalEvalAnswer[] = [
  makeAnswer({
    id: 'a',
    coverage: { value: 'reaction', p: 0.9 },
    reasoning: { value: 'routine', p: 0.9 }
  }),
  makeAnswer({
    id: 'b',
    coverage: { value: 'explanation', p: 0.9 },
    reasoning: { value: 'demanding', p: 0.9 }
  }),
  makeAnswer({
    id: 'c',
    coverage: { value: 'answer', p: 0.5 },
    reasoning: { value: 'demanding', p: 0.8 }
  })
  // 'd' has no answer at all: a judge failure.
]

describe('situational eval input', () => {
  it('parses valid JSONL, skips blank lines and keeps the explicit flag', () => {
    const text = [
      JSON.stringify(makeItem({ id: 'one', label: { coverage: 'reaction', reasoning: 'routine', explicit: false } })),
      '',
      JSON.stringify(makeItem({ id: 'two', chatType: 'group', shared: 'video watched' }))
    ].join('\n')
    const items = parseSituationalEvalJsonl(text)
    expect(items.map((item) => item.id)).toEqual(['one', 'two'])
    expect(items[0]?.label.explicit).toBe(false)
    expect(items[1]?.label.explicit).toBeUndefined()
  })

  it('reports the line number on invalid JSON', () => {
    const text = `${JSON.stringify(makeItem())}\nnot json\n`
    expect(() => parseSituationalEvalJsonl(text)).toThrowError(/^line 2: invalid JSON$/u)
  })

  it('reports the line number and field on a schema breach', () => {
    const bad = makeItem({ label: { coverage: 'everything', reasoning: 'routine' } as never })
    expect(() => parseSituationalEvalJsonl(JSON.stringify(bad))).toThrowError(/line 1: label\.coverage/u)
  })

  it('reports a missing field by line and field', () => {
    const withoutNewest = JSON.parse(JSON.stringify(makeItem())) as Record<string, unknown>
    delete withoutNewest['newest']
    expect(() => parseSituationalEvalJsonl(JSON.stringify(withoutNewest))).toThrowError(/line 1: newest/u)
  })

  it('reports a duplicate id at its line', () => {
    const text = [JSON.stringify(makeItem({ id: 'same' })), JSON.stringify(makeItem({ id: 'same' }))].join('\n')
    expect(() => parseSituationalEvalJsonl(text)).toThrowError(/line 2: duplicate id/u)
  })
})

describe('situational eval matrices', () => {
  it('counts coverage by label row, judge column and abstain', () => {
    const matrix = coverageConfusion(matrixItems, matrixAnswers, thresholds.coverage)
    expect(matrix.reaction).toEqual({ reaction: 1, answer: 0, explanation: 0, comprehensive: 0, abstain: 0 })
    expect(matrix.answer).toEqual({ reaction: 0, answer: 0, explanation: 1, comprehensive: 0, abstain: 0 })
    expect(matrix.explanation.abstain).toBe(1)
    expect(matrix.comprehensive.abstain).toBe(1)
  })

  it('counts reasoning the same way at the effort threshold', () => {
    const matrix = reasoningConfusion(matrixItems, matrixAnswers, thresholds.effort)
    expect(matrix.routine).toEqual({ routine: 1, ordinary: 0, demanding: 0, abstain: 0 })
    expect(matrix.ordinary).toEqual({ routine: 0, ordinary: 0, demanding: 1, abstain: 0 })
    expect(matrix.demanding.abstain).toBe(2)
  })

  it('moves a below-threshold answer into its column once the threshold allows it', () => {
    const matrix = coverageConfusion(matrixItems, matrixAnswers, 0.5)
    expect(matrix.explanation.answer).toBe(1)
    expect(matrix.explanation.abstain).toBe(0)
  })
})

describe('situational eval sweeps', () => {
  it('sweeps coverage from 0.50 to 0.95 in steps of 0.05', () => {
    const rows = coverageSweep(matrixItems, matrixAnswers)
    expect(rows.map((row) => row.threshold)).toEqual([0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95])
    const at50 = rows[0]!
    expect(at50.answered).toBe(3)
    expect(at50.accuracy).toBeCloseTo(1 / 3)
    expect(at50.abstainRate).toBeCloseTo(0.25)
    const at60 = rows[2]!
    expect(at60).toMatchObject({ answered: 2, correct: 1, abstained: 2, total: 4 })
    expect(at60.accuracy).toBeCloseTo(0.5)
    const at95 = rows[9]!
    expect(at95.accuracy).toBeNull()
    expect(at95.abstainRate).toBe(1)
  })

  it('sweeps demanding and routine precision with their fire counts', () => {
    const rows = effortSweep(matrixItems, matrixAnswers)
    const at85 = rows.find((row) => row.threshold === 0.85)!
    expect(at85).toMatchObject({ demandingFires: 1, routineFires: 1 })
    expect(at85.demandingPrecision).toBe(0)
    expect(at85.routinePrecision).toBe(1)
    const at80 = rows.find((row) => row.threshold === 0.8)!
    expect(at80.demandingFires).toBe(2)
    expect(at80.demandingPrecision).toBeCloseTo(0.5)
    const at95 = rows[9]!
    expect(at95.demandingPrecision).toBeNull()
    expect(at95.routinePrecision).toBeNull()
    expect(at95.demandingFires).toBe(0)
  })
})

describe('situational eval gates', () => {
  it('passes coverage accuracy at or above 85% and fails below it', () => {
    const passItems = [makeItem()]
    const passAnswers = [makeAnswer({ coverage: { value: 'answer', p: 0.9 } })]
    const passGate = gateOf(evaluateGates(passItems, passAnswers, thresholds), 'coverage-accuracy')
    expect(passGate).toMatchObject({ value: 1, status: 'pass', numerator: 1, denominator: 1 })

    const failAnswers = [makeAnswer({ coverage: { value: 'explanation', p: 0.9 } })]
    const failGate = gateOf(evaluateGates(passItems, failAnswers, thresholds), 'coverage-accuracy')
    expect(failGate).toMatchObject({ value: 0, status: 'fail' })
  })

  it('counts below-threshold and missing answers as abstains for accuracy and the abstain rate', () => {
    const items = [makeItem({ id: 'low' }), makeItem({ id: 'gone' })]
    const answers = [makeAnswer({ id: 'low', coverage: { value: 'answer', p: 0.5 } })]
    const gates = evaluateGates(items, answers, thresholds)
    expect(gateOf(gates, 'coverage-accuracy')).toMatchObject({ value: null, denominator: 0, status: 'n/a' })
    expect(gateOf(gates, 'coverage-abstain-rate')).toMatchObject({ value: 1, status: 'fail' })

    const answered = [makeItem({ id: 'low' })]
    const answeredGates = evaluateGates(
      answered,
      [makeAnswer({ id: 'low', coverage: { value: 'answer', p: 0.9 } })],
      thresholds
    )
    expect(gateOf(answeredGates, 'coverage-abstain-rate')).toMatchObject({ value: 0, status: 'pass' })
  })

  it('recalls comprehensive from the decided coverage, explicit and judge combined', () => {
    const item = makeItem({ label: { coverage: 'comprehensive', reasoning: 'ordinary' }, newest: 'what is this?' })
    const judged = [makeAnswer({ coverage: { value: 'comprehensive', p: 0.9 } })]
    expect(gateOf(evaluateGates([item], judged, thresholds), 'comprehensive-recall')).toMatchObject({
      value: 1,
      status: 'pass'
    })
    // No judge answer: the rules fallback decides `answer`, so recall fails.
    expect(gateOf(evaluateGates([item], [], thresholds), 'comprehensive-recall')).toMatchObject({
      value: 0,
      status: 'fail'
    })
    // An explicit request decides comprehensive on its own, with no judge answer.
    const explicit = makeItem({
      label: { coverage: 'comprehensive', reasoning: 'ordinary' },
      newest: 'please explain this in detail'
    })
    expect(gateOf(evaluateGates([explicit], [], thresholds), 'comprehensive-recall')).toMatchObject({
      value: 1,
      status: 'pass'
    })
  })

  it('caps a group judge comprehensive to explanation, which loses comprehensive recall', () => {
    const group = makeItem({
      id: 'group',
      chatType: 'group',
      label: { coverage: 'comprehensive', reasoning: 'ordinary' },
      newest: 'what is this?'
    })
    const answer: SituationalEvalAnswer = makeAnswer({
      id: 'group',
      coverage: { value: 'comprehensive', p: 0.9 }
    })
    expect(decideForItem(group, answer, thresholds).coverage).toBe('explanation')
    // An explicit request in a group turn is not capped: it is the production combined path.
    const explicitGroup = makeItem({
      id: 'group',
      chatType: 'group',
      label: { coverage: 'comprehensive', reasoning: 'ordinary' },
      newest: 'please explain this in detail'
    })
    expect(decideForItem(explicitGroup, answer, thresholds).coverage).toBe('comprehensive')

    const privateItem = makeItem({
      id: 'private',
      label: { coverage: 'comprehensive', reasoning: 'ordinary' },
      newest: 'what is this?'
    })
    const both = [group, privateItem]
    const bothAnswers = [answer, makeAnswer({ id: 'private', coverage: { value: 'comprehensive', p: 0.9 } })]
    expect(gateOf(evaluateGates(both, bothAnswers, thresholds), 'comprehensive-recall')).toMatchObject({
      value: 0.5,
      numerator: 1,
      denominator: 2,
      status: 'fail'
    })
  })

  it('fails reaction items decided as explanation or comprehensive', () => {
    const item = makeItem({ label: { coverage: 'reaction', reasoning: 'routine' }, newest: 'thanks a lot' })
    const asReaction = [makeAnswer({ coverage: { value: 'reaction', p: 0.9 } })]
    expect(gateOf(evaluateGates([item], asReaction, thresholds), 'reaction-over-answer')).toMatchObject({
      value: 0,
      status: 'pass'
    })
    const asExplanation = [makeAnswer({ coverage: { value: 'explanation', p: 0.9 } })]
    expect(gateOf(evaluateGates([item], asExplanation, thresholds), 'reaction-over-answer')).toMatchObject({
      value: 1,
      status: 'fail'
    })
  })

  it('measures demanding and routine precision at the effort threshold', () => {
    const demandingItem = makeItem({ label: { coverage: 'explanation', reasoning: 'demanding' } })
    const demandingHit = [makeAnswer({ reasoning: { value: 'demanding', p: 0.9 } })]
    expect(gateOf(evaluateGates([demandingItem], demandingHit, thresholds), 'demanding-precision')).toMatchObject({
      value: 1,
      status: 'pass'
    })
    const ordinaryItem = makeItem({ label: { coverage: 'explanation', reasoning: 'ordinary' } })
    expect(gateOf(evaluateGates([ordinaryItem], demandingHit, thresholds), 'demanding-precision')).toMatchObject({
      value: 0,
      status: 'fail'
    })
    const quiet = [makeAnswer({ reasoning: { value: 'demanding', p: 0.5 } })]
    expect(gateOf(evaluateGates([demandingItem], quiet, thresholds), 'demanding-precision')).toMatchObject({
      value: null,
      denominator: 0,
      status: 'n/a'
    })

    const routineItem = makeItem({ label: { coverage: 'reaction', reasoning: 'routine' }, newest: 'thanks a lot' })
    const routineHit = [makeAnswer({ reasoning: { value: 'routine', p: 0.9 } })]
    expect(gateOf(evaluateGates([routineItem], routineHit, thresholds), 'routine-precision')).toMatchObject({
      value: 1,
      status: 'pass'
    })
    expect(gateOf(evaluateGates([demandingItem], routineHit, thresholds), 'routine-precision')).toMatchObject({
      value: 0,
      status: 'fail'
    })
  })

  it('measures explicit parser recall and false positives on the labelled subsets', () => {
    const explicitItem = makeItem({
      newest: 'please explain this in detail',
      label: { coverage: 'comprehensive', reasoning: 'ordinary', explicit: true }
    })
    expect(gateOf(evaluateGates([explicitItem], [], thresholds), 'explicit-recall')).toMatchObject({
      value: 1,
      status: 'pass'
    })
    const missed = makeItem({
      newest: 'hello there',
      label: { coverage: 'answer', reasoning: 'ordinary', explicit: true }
    })
    expect(gateOf(evaluateGates([missed], [], thresholds), 'explicit-recall')).toMatchObject({
      value: 0,
      status: 'fail'
    })

    const plain = makeItem({ label: { coverage: 'answer', reasoning: 'ordinary', explicit: false } })
    expect(gateOf(evaluateGates([plain], [], thresholds), 'explicit-false-positive-rate')).toMatchObject({
      value: 0,
      status: 'pass'
    })
    const noisy = makeItem({
      newest: 'give me a list',
      label: { coverage: 'answer', reasoning: 'ordinary', explicit: false }
    })
    expect(gateOf(evaluateGates([noisy], [], thresholds), 'explicit-false-positive-rate')).toMatchObject({
      value: 1,
      status: 'fail'
    })
  })

  it('is n/a when no item qualifies, and the run then does not pass', () => {
    const gates = evaluateGates([], [], thresholds)
    expect(gates).toHaveLength(8)
    expect(gates.every((result) => result.status === 'n/a' && result.value === null)).toBe(true)
    expect(summarizeSituationalEval([], [], thresholds).passed).toBe(false)

    // Items without an explicit label qualify for neither explicit gate.
    const unlabelled = evaluateGates([makeItem()], [], thresholds)
    expect(gateOf(unlabelled, 'explicit-recall').status).toBe('n/a')
    expect(gateOf(unlabelled, 'explicit-false-positive-rate').status).toBe('n/a')
  })

  it('summarizes failures and the pass verdict over all gates', () => {
    const summary = summarizeSituationalEval(matrixItems, matrixAnswers, thresholds)
    expect(summary.total).toBe(4)
    expect(summary.judgeFailures).toBe(1)
    expect(gateOf(summary.gates, 'coverage-accuracy').status).toBe('fail')
    expect(summary.passed).toBe(false)
  })
})

describe('situational eval decisions', () => {
  it('derives the situation from the shared label', () => {
    expect(situationForShared('video watched')).toBe('watched')
    expect(situationForShared('post read')).toBe('read')
    expect(situationForShared('page read')).toBe('read')
    expect(situationForShared('image seen')).toBe('chat')
    expect(situationForShared('none')).toBe('chat')
  })

  it('never decides a watched or read reaction below answer', () => {
    const watched = makeItem({ shared: 'video watched', newest: 'thanks a lot' })
    const answer = makeAnswer({ coverage: { value: 'reaction', p: 0.9 } })
    expect(decideForItem(watched, answer, thresholds).coverage).toBe('answer')
    const chat = makeItem({ newest: 'thanks a lot' })
    expect(decideForItem(chat, answer, thresholds).coverage).toBe('reaction')
  })

  it('recognizes every explicit kind and no plain text', () => {
    expect(hasExplicitRequest(parseFormatRequest('please explain this in detail'))).toBe(true)
    expect(hasExplicitRequest(parseFormatRequest('give me a list'))).toBe(true)
    expect(hasExplicitRequest(parseFormatRequest('rate it out of ten'))).toBe(true)
    expect(hasExplicitRequest(parseFormatRequest('answer in under ten words'))).toBe(true)
    expect(hasExplicitRequest(parseFormatRequest('think carefully about this'))).toBe(true)
    expect(hasExplicitRequest(parseFormatRequest('hello there'))).toBe(false)
  })
})

describe('situational judge answers', () => {
  it('keeps valid choices with their probabilities', () => {
    const answer = situationalAnswerFromJudge('item-1', {
      coverage: { type: 'choice', choice: 'answer', probabilities: { answer: 0.8 } },
      reasoning: { type: 'choice', choice: 'routine', probabilities: { routine: 0.7 } }
    })
    expect(answer).toEqual({
      id: 'item-1',
      coverage: { value: 'answer', p: 0.8 },
      reasoning: { value: 'routine', p: 0.7 }
    })
  })

  it('drops an unasked choice, a missing probability and a wrong answer type', () => {
    const answer = situationalAnswerFromJudge('item-1', {
      coverage: { type: 'choice', choice: 'bogus', probabilities: { bogus: 0.9 } },
      reasoning: { type: 'noul', noul: 0.4 }
    })
    expect(answer).toEqual({ id: 'item-1' })
    const noProbability = situationalAnswerFromJudge('item-1', {
      coverage: { type: 'choice', choice: 'answer', probabilities: {} }
    })
    expect(noProbability.coverage).toBeUndefined()
  })
})
