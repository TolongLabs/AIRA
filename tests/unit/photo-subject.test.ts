import { describe, expect, it } from 'vitest'
import {
  freezePhotoSubjectScope,
  groundPhotoSubject,
  type PhotoPassage,
  type PhotoSubjectFence
} from '../../src/turn/photo-subject.js'

const fence: PhotoSubjectFence = {
  chatId: 'chat-fixture',
  requestId: 'request-fixture',
  cutoff: 10,
  forgetEpoch: 2,
  historyEnabled: true
}

const prior: PhotoPassage = {
  sourceId: 'prior-fixture',
  chatId: fence.chatId,
  position: 9,
  forgetEpoch: fence.forgetEpoch,
  kind: 'prior',
  role: 'assistant',
  provenance: 'dialogue',
  text: 'The driver is Kestrel.'
}

describe('open prior subject', () => {
  it('derives an exact range from one verbatim occurrence', () => {
    const scope = freezePhotoSubjectScope(fence, [prior], { kind: 'prior' }, ['photo'])
    expect(
      groundPhotoSubject(scope, { sourceId: prior.sourceId, verbatim: 'Kestrel', depiction: 'photo' }, fence)
    ).toEqual({
      kind: 'grounded',
      subject: 'Kestrel',
      depiction: 'photo',
      sourceId: prior.sourceId,
      range: { start: 14, end: 21 }
    })
  })
})

describe('span validation', () => {
  it('requires disambiguating half-open code-point offsets for repeated unspaced text', () => {
    const scope = freezePhotoSubjectScope(
      fence,
      [{ ...prior, text: '🚦那位车手是风雀，风雀排第四' }],
      { kind: 'prior' },
      ['photo']
    )
    const nomination = { sourceId: prior.sourceId, verbatim: '风雀', depiction: 'photo' }
    expect(groundPhotoSubject(scope, nomination, fence).kind).toBe('ambiguous')
    expect(groundPhotoSubject(scope, { ...nomination, range: { start: 9, end: 11 } }, fence)).toEqual({
      kind: 'grounded',
      subject: '风雀',
      depiction: 'photo',
      sourceId: prior.sourceId,
      range: { start: 9, end: 11 }
    })
    expect(groundPhotoSubject(scope, { ...nomination, range: { start: 10, end: 12 } }, fence).kind).toBe('ambiguous')
    expect(groundPhotoSubject(scope, { ...nomination, range: { start: 9 } }, fence).kind).toBe('ambiguous')
  })

  it('uses code points even for a unique span and rejects out-of-bounds ranges', () => {
    const scope = freezePhotoSubjectScope(fence, [{ ...prior, text: '🚀Kestrel' }], { kind: 'prior' }, ['photo'])
    const nomination = { sourceId: prior.sourceId, verbatim: 'Kestrel', depiction: 'photo' }
    expect(groundPhotoSubject(scope, nomination, fence)).toMatchObject({ range: { start: 1, end: 8 } })
    for (const range of [
      { start: 1, end: 100 },
      { start: 2, end: 9 },
      { start: 1.5, end: 8 }
    ]) {
      expect(groundPhotoSubject(scope, { ...nomination, range }, fence).kind).toBe('ambiguous')
    }
  })

  it.each([
    ['', 'Kestrel'],
    ['Kestrel', 'kestrel'],
    ['Kestrel and Sparrow', 'Kestrel Sparrow'],
    ['Kestrel', 'Kestrel in red'],
    ['a'.repeat(101), 'a'.repeat(101)],
    [' Kestrel ', ' Kestrel '],
    ['https://example.invalid/Kestrel', 'Kestrel'],
    ['www.example.invalid', 'www.example.invalid'],
    ['example.invalid', 'example.invalid'],
    ['@member', 'member'],
    ['<subject>Kestrel</subject>', 'Kestrel'],
    ['**Kestrel**', '**Kestrel**'],
    ['Kestrel\nSparrow', 'Kestrel\nSparrow']
  ])('rejects invalid or unsafe spans: %s / %s', (text, verbatim) => {
    const scope = freezePhotoSubjectScope(fence, [{ ...prior, text }], { kind: 'prior' }, ['photo'])
    expect(groundPhotoSubject(scope, { sourceId: prior.sourceId, verbatim, depiction: 'photo' }, fence).kind).toBe(
      'ambiguous'
    )
  })

  it('accepts a lowercase object name without a name inventory', () => {
    const scope = freezePhotoSubjectScope(fence, [{ ...prior, text: 'It was a keris.' }], { kind: 'prior' }, ['photo'])
    expect(
      groundPhotoSubject(scope, { sourceId: prior.sourceId, verbatim: 'keris', depiction: 'photo' }, fence)
    ).toMatchObject({
      kind: 'grounded',
      subject: 'keris'
    })
  })

  it('counts the cap in Unicode code points, not UTF-16 units', () => {
    const verbatim = '𠀀'.repeat(100)
    const scope = freezePhotoSubjectScope(fence, [{ ...prior, text: verbatim }], { kind: 'prior' }, ['photo'])
    expect(groundPhotoSubject(scope, { sourceId: prior.sourceId, verbatim, depiction: 'photo' }, fence)).toMatchObject({
      kind: 'grounded',
      range: { start: 0, end: 100 }
    })
  })
})

describe('snapshot eligibility and fence', () => {
  const nomination = { sourceId: prior.sourceId, verbatim: 'Kestrel', depiction: 'photo' }
  const excluded: Partial<PhotoPassage>[] = [
    { chatId: 'foreign-chat-fixture' },
    { position: 11 },
    { position: fence.cutoff },
    { position: -1 },
    { forgetEpoch: 1 },
    { role: 'system' },
    { role: 'tool' },
    { provenance: 'external' },
    { provenance: 'uncertain' },
    { kind: 'current' },
    { kind: 'quote' }
  ]

  it.each(excluded)('excludes ineligible passage %o', (patch) => {
    const scope = freezePhotoSubjectScope(fence, [{ ...prior, ...patch }], { kind: 'prior' }, ['photo'])
    expect(scope.passages).toEqual([])
    expect(groundPhotoSubject(scope, nomination, fence).kind).toBe('ambiguous')
  })

  it('honors context off and refuses duplicate or foreign source IDs', () => {
    const withoutHistory = { ...fence, historyEnabled: false }
    const off = freezePhotoSubjectScope(withoutHistory, [prior], { kind: 'prior' }, ['photo'])
    expect(off.passages).toEqual([])
    expect(groundPhotoSubject(off, nomination, withoutHistory).kind).toBe('ambiguous')
    const duplicate = freezePhotoSubjectScope(fence, [prior, { ...prior, text: 'Kestrel again' }], { kind: 'prior' }, [
      'photo'
    ])
    expect(groundPhotoSubject(duplicate, nomination, fence).kind).toBe('ambiguous')
    const scope = freezePhotoSubjectScope(fence, [prior], { kind: 'prior' }, ['photo'])
    expect(groundPhotoSubject(scope, { ...nomination, sourceId: 'foreign-source-fixture' }, fence).kind).toBe(
      'ambiguous'
    )
  })

  it.each([
    { chatId: 'foreign-chat-fixture' },
    { requestId: 'later-request-fixture' },
    { cutoff: 11 },
    { forgetEpoch: 3 },
    { historyEnabled: false }
  ])('rechecks live scope and forget fence: %o', (patch) => {
    const scope = freezePhotoSubjectScope(fence, [prior], { kind: 'prior' }, ['photo'])
    expect(groundPhotoSubject(scope, nomination, { ...fence, ...patch })).toEqual({
      kind: 'ambiguous',
      reason: 'stale-scope'
    })
  })

  it('takes a frozen copy of caller inputs', () => {
    const source = { ...prior }
    const originalFence = { ...fence }
    const depictions: ('photo' | 'portrait')[] = ['photo']
    const scope = freezePhotoSubjectScope(originalFence, [source], { kind: 'prior' }, depictions)
    source.text = 'Sparrow'
    originalFence.forgetEpoch = 3
    depictions.push('portrait')
    expect(groundPhotoSubject(scope, nomination, fence).kind).toBe('grounded')
    expect(groundPhotoSubject(scope, { ...nomination, verbatim: 'Sparrow' }, fence).kind).toBe('ambiguous')
    expect(groundPhotoSubject(scope, { ...nomination, depiction: 'portrait' }, fence).kind).toBe('ambiguous')
    expect(Object.isFrozen(scope.passages[0])).toBe(true)
  })

  it('rejects free-text depiction and model-supplied metadata', () => {
    const scope = freezePhotoSubjectScope(fence, [prior], { kind: 'prior' }, ['photo'])
    for (const patch of [
      { depiction: 'Kestrel in red' },
      { depiction: 'portrait' },
      { chatId: fence.chatId },
      { role: 'assistant' },
      { query: 'Sparrow' },
      { range: { start: 14, end: 21, extra: true } }
    ]) {
      expect(groundPhotoSubject(scope, { ...nomination, ...patch }, fence).kind).toBe('ambiguous')
    }
  })
})

describe('pinned subject choices', () => {
  const current: PhotoPassage = {
    ...prior,
    sourceId: 'current-fixture',
    role: 'user',
    kind: 'current',
    position: fence.cutoff,
    text: '/photo Kestrel'
  }
  const quote: PhotoPassage = {
    ...prior,
    sourceId: 'quote-fixture',
    kind: 'quote',
    text: 'Sparrow'
  }
  const explicit = {
    kind: 'explicit',
    choices: [{ sourceId: current.sourceId, range: { start: 7, end: 14 } }]
  } as const
  const quoted = { kind: 'quoted', choices: [{ sourceId: quote.sourceId, range: { start: 0, end: 7 } }] } as const

  it('binds a deterministic opaque choice to an explicit current target and does not allow prior overrides', () => {
    const scope = freezePhotoSubjectScope(fence, [prior, current, quote], explicit, ['photo'])
    expect(scope.choices).toHaveLength(1)
    const choice = scope.choices[0]!
    expect(choice.verbatim).toBe('Kestrel')
    expect(freezePhotoSubjectScope(fence, [current], explicit, ['photo']).choices).toEqual(scope.choices)
    expect(groundPhotoSubject(scope, { choiceId: choice.choiceId, depiction: 'photo' }, fence)).toEqual({
      kind: 'grounded',
      subject: 'Kestrel',
      depiction: 'photo',
      sourceId: current.sourceId,
      range: { start: 7, end: 14 }
    })
    expect(
      groundPhotoSubject(scope, { sourceId: prior.sourceId, verbatim: 'Kestrel', depiction: 'photo' }, fence).kind
    ).toBe('ambiguous')
    expect(
      groundPhotoSubject(scope, { choiceId: choice.choiceId, depiction: 'photo', verbatim: 'Sparrow' }, fence).kind
    ).toBe('ambiguous')
  })

  it('accepts only the specifically selected quoted span and binds IDs to the request', () => {
    const scope = freezePhotoSubjectScope(fence, [prior, quote], quoted, ['photo', 'portrait'])
    const choice = scope.choices[0]!
    expect(groundPhotoSubject(scope, { choiceId: choice.choiceId, depiction: 'portrait' }, fence)).toMatchObject({
      kind: 'grounded',
      subject: 'Sparrow',
      depiction: 'portrait'
    })
    const next = { ...fence, requestId: 'next-request-fixture' }
    const other = freezePhotoSubjectScope(next, [quote], quoted, ['photo'])
    expect(other.choices[0]?.choiceId).not.toBe(choice.choiceId)
    expect(groundPhotoSubject(other, { choiceId: choice.choiceId, depiction: 'photo' }, next).kind).toBe('ambiguous')
  })

  it('does not fall back to prior discourse when an explicit or quoted choice is invalid or competing', () => {
    const invalid = freezePhotoSubjectScope(fence, [prior, quote], explicit, ['photo'])
    expect(invalid.choices).toEqual([])
    expect(
      groundPhotoSubject(invalid, { sourceId: prior.sourceId, verbatim: 'Kestrel', depiction: 'photo' }, fence).kind
    ).toBe('ambiguous')
    const competing = freezePhotoSubjectScope(
      fence,
      [current],
      {
        kind: 'explicit',
        choices: [...explicit.choices, { sourceId: current.sourceId, range: { start: 7, end: 10 } }]
      },
      ['photo']
    )
    expect(
      groundPhotoSubject(competing, { choiceId: competing.choices[0]?.choiceId, depiction: 'photo' }, fence).kind
    ).toBe('ambiguous')
    const wrongRole = freezePhotoSubjectScope(fence, [{ ...quote, role: 'tool' }], quoted, ['photo'])
    expect(wrongRole.choices).toEqual([])
  })
})

describe('frozen scope regressions', () => {
  it.each([
    ['_Kestrel_', 'Kestrel'],
    ['~~Kestrel~~', 'Kestrel'],
    ['https:\u200b//example.invalid/Kestrel', 'Kestrel'],
    ['Kestrel\u200bsparrow', 'Kestrel']
  ])('does not offer residual unsafe source text: %s', (text, verbatim) => {
    const scope = freezePhotoSubjectScope(fence, [{ ...prior, text }], { kind: 'prior' }, ['photo'])
    expect(scope.passages).toEqual([])
    expect(groundPhotoSubject(scope, { sourceId: prior.sourceId, verbatim, depiction: 'photo' }, fence).kind).toBe(
      'ambiguous'
    )
  })

  it('keeps explicit current targets available with history off and freezes supplied ranges', () => {
    const noHistory = { ...fence, historyEnabled: false }
    const current: PhotoPassage = {
      ...prior,
      kind: 'current',
      role: 'user',
      position: fence.cutoff,
      text: '🚀 Kestrel'
    }
    const range = { start: 2, end: 9 }
    const scope = freezePhotoSubjectScope(
      noHistory,
      [current],
      { kind: 'explicit', choices: [{ sourceId: current.sourceId, range }] },
      ['photo']
    )
    range.end = 3
    expect(scope.choices[0]?.range).toEqual({ start: 2, end: 9 })
    const result = groundPhotoSubject(scope, { choiceId: scope.choices[0]?.choiceId, depiction: 'photo' }, noHistory)
    expect(result).toMatchObject({ kind: 'grounded', subject: 'Kestrel', range: { start: 2, end: 9 } })
    expect(Object.isFrozen(result)).toBe(true)
  })

  it('does not copy unrelated caller metadata into the frozen passages', () => {
    const source = { ...prior, unrelated: 'excluded fixture data' }
    const scope = freezePhotoSubjectScope(fence, [source], { kind: 'prior' }, ['photo'])
    expect(scope.passages[0]).toEqual(prior)
  })
})
