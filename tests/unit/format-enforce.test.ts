import { describe, expect, it } from 'vitest'
import { enforceFormat } from '../../src/format/enforce.js'
import type { FormatRequest } from '../../src/format/request.js'

const req = (partial: Partial<FormatRequest>): FormatRequest => ({
  list: null,
  score: null,
  length: null,
  depth: null,
  careful: false,
  ...partial
})

describe('enforceFormat without a checkable kind', () => {
  it('leaves the outcome undefined for a depth-only request', () => {
    const result = enforceFormat('Anything at all.', req({ depth: 'brief', careful: true }))
    expect(result).toEqual({ text: 'Anything at all.', outcome: undefined })
  })

  it('leaves the outcome undefined for a reason-only request', () => {
    expect(enforceFormat('In detail, then.', req({ reason: 'detail' })).outcome).toBeUndefined()
  })
})

describe('enforceFormat lists', () => {
  it.each([
    [
      'Lead line here.\n- first point\n- second point\n- third point\n\nCloser line here.',
      { list: 'bullets' as const }
    ],
    ['1. first point\n2. second point\n3. third point', { list: 'numbered' as const }],
    ['1. first point\n2. second point\n3. third point', { list: 'bullets' as const }]
  ])('keeps a met list byte-identical: %j', (text, partial) => {
    const result = enforceFormat(text, req(partial))
    expect(result).toEqual({ text, outcome: 'met' })
  })

  it('rebuilds three prose sentences as bullets', () => {
    const result = enforceFormat('One is here. Two is here. Three is here.', req({ list: 'bullets' }))
    expect(result).toEqual({
      text: '- One is here.\n- Two is here.\n- Three is here.',
      outcome: 'repaired'
    })
  })

  it('rebuilds prose with a lead sentence as a numbered list', () => {
    const text = 'Lead sentence here. First point here. Second point here. Third point here.'
    expect(enforceFormat(text, req({ list: 'numbered' }))).toEqual({
      text: 'Lead sentence here.\n1. First point here.\n2. Second point here.\n3. Third point here.',
      outcome: 'repaired'
    })
  })

  it('rebuilds prose with a lead and a closer as bullets', () => {
    const text = 'Lead sentence here. First point here. Second point here. Third point here. Closing sentence here.'
    expect(enforceFormat(text, req({ list: 'bullets' }))).toEqual({
      text: 'Lead sentence here.\n- First point here.\n- Second point here.\n- Third point here.\n\nClosing sentence here.',
      outcome: 'repaired'
    })
  })

  it('renumbers bullets when a numbered list was asked', () => {
    expect(enforceFormat('- alpha one\n- beta two\n- gamma three', req({ list: 'numbered' }))).toEqual({
      text: '1. alpha one\n2. beta two\n3. gamma three',
      outcome: 'repaired'
    })
  })

  it('cannot rebuild two sentences', () => {
    const text = 'First sentence. Second sentence.'
    expect(enforceFormat(text, req({ list: 'bullets' }))).toEqual({ text, outcome: 'unmet' })
  })

  it('renumbers two bullets, as asked for a top 2', () => {
    const text = '- alpha one\n- beta two'
    expect(enforceFormat(text, req({ list: 'numbered' }))).toEqual({
      text: '1. alpha one\n2. beta two',
      outcome: 'repaired'
    })
  })

  it('never ends a sentence inside a domain', () => {
    expect(
      enforceFormat(
        'Visit example.com today. More information follows.',
        req({ length: { unit: 'sentences', max: 1 } })
      )
    ).toEqual({
      text: 'Visit example.com today.',
      outcome: 'repaired'
    })
  })

  it('never takes a list marker for a sentence end', () => {
    const text = '1. First item.\n2. Second item.'
    expect(enforceFormat(text, req({ length: { unit: 'sentences', max: 1 } }))).toEqual({
      text: '1. First item.',
      outcome: 'repaired'
    })
  })

  it('ends a sentence before a lowercase word, but not after an abbreviation', () => {
    expect(enforceFormat('yes it is. here is more.', req({ length: { unit: 'words', max: 3 } }))).toEqual({
      text: 'yes it is.',
      outcome: 'repaired'
    })
    expect(
      enforceFormat('Use e.g. apples here. More text follows now.', req({ length: { unit: 'sentences', max: 1 } }))
    ).toEqual({
      text: 'Use e.g. apples here.',
      outcome: 'repaired'
    })
  })

  it('fails a list that does not carry the words', () => {
    const text =
      'Here is a very long opening paragraph explaining everything in great detail with many words and clauses so the summary itself outweighs the list.\n\n' +
      'And another very long paragraph continuing the explanation at length with even more words to spare.\n\n' +
      '- one\n- two\n- three'
    expect(enforceFormat(text, req({ list: 'bullets' }))).toEqual({ text, outcome: 'unmet' })
  })

  it('never rebuilds prose around a code block', () => {
    const text =
      'First sentence here. Second sentence here. Third sentence here. Fourth sentence here. Fifth sentence here.\n\n```ts\nconst x = 1\n```'
    expect(enforceFormat(text, req({ list: 'bullets' }))).toEqual({ text, outcome: 'unmet' })
  })

  it('marks an empty reply unmet', () => {
    expect(enforceFormat('', req({ list: 'bullets' }))).toEqual({ text: '', outcome: 'unmet' })
  })
})

describe('enforceFormat lengths', () => {
  const three = 'One sentence here. Second sentence here. Third sentence here.'

  it('keeps a reply inside a word limit', () => {
    expect(enforceFormat('Short answer here.', req({ length: { unit: 'words', max: 5 } }))).toEqual({
      text: 'Short answer here.',
      outcome: 'met'
    })
  })

  it('cuts at the last whole sentence inside a word limit', () => {
    expect(enforceFormat(three, req({ length: { unit: 'words', max: 6 } }))).toEqual({
      text: 'One sentence here. Second sentence here.',
      outcome: 'repaired'
    })
  })

  it('keeps the reply when no sentence fits a word limit', () => {
    const text = 'This first sentence is rather long.'
    expect(enforceFormat(text, req({ length: { unit: 'words', max: 2 } }))).toEqual({
      text,
      outcome: 'unmet'
    })
  })

  it('keeps a reply inside a sentence limit', () => {
    expect(enforceFormat('One sentence here.', req({ length: { unit: 'sentences', max: 2 } }))).toEqual({
      text: 'One sentence here.',
      outcome: 'met'
    })
  })

  it('cuts a reply to a sentence limit', () => {
    expect(enforceFormat(three, req({ length: { unit: 'sentences', max: 2 } }))).toEqual({
      text: 'One sentence here. Second sentence here.',
      outcome: 'repaired'
    })
  })

  it('keeps a trailing face with its sentence when cutting', () => {
    expect(
      enforceFormat(
        'First sentence here. (＾▽＾) Second sentence follows.',
        req({ length: { unit: 'sentences', max: 1 } })
      )
    ).toEqual({ text: 'First sentence here. (＾▽＾)', outcome: 'repaired' })
  })

  it('never cuts inside a code block', () => {
    const text = 'Short one here.\n\n```ts\nconst x = "a. b. c."\n```'
    expect(enforceFormat(text, req({ length: { unit: 'sentences', max: 1 } }))).toEqual({
      text,
      outcome: 'met'
    })
  })

  it('cuts CJK sentences at their terminators', () => {
    expect(enforceFormat('第一句。第二句！第三句？', req({ length: { unit: 'sentences', max: 2 } }))).toEqual({
      text: '第一句。第二句！',
      outcome: 'repaired'
    })
  })

  it('counts CJK words by character', () => {
    const text = '你好世界这是一句完整的话'
    expect(enforceFormat(text, req({ length: { unit: 'words', max: 20 } })).outcome).toBe('met')
    expect(enforceFormat(text, req({ length: { unit: 'words', max: 5 } }))).toEqual({
      text,
      outcome: 'unmet'
    })
  })
})

describe('enforceFormat scores', () => {
  it.each(['That is **8/10** for sure.', 'That is 8 out of 10 for sure.'])('keeps a met score: %s', (text) => {
    expect(enforceFormat(text, req({ score: { max: 10 } }))).toEqual({ text, outcome: 'met' })
  })

  it('keeps a percentage for a score out of 100', () => {
    const text = 'That is 72% surely.'
    expect(enforceFormat(text, req({ score: { max: 100 } }))).toEqual({ text, outcome: 'met' })
  })

  it('marks a missing score unmet without inventing one', () => {
    const text = 'No rating in this reply.'
    expect(enforceFormat(text, req({ score: { max: 10 } }))).toEqual({ text, outcome: 'unmet' })
  })

  it('marks a score on the wrong scale unmet', () => {
    const text = 'That is 8/100 for sure.'
    expect(enforceFormat(text, req({ score: { max: 10 } }))).toEqual({ text, outcome: 'unmet' })
  })
})

describe('enforceFormat combined requests', () => {
  it('renumbers the list but stays unmet without the score', () => {
    expect(
      enforceFormat('- one point\n- two point\n- three point', req({ list: 'numbered', score: { max: 10 } }))
    ).toEqual({ text: '1. one point\n2. two point\n3. three point', outcome: 'unmet' })
  })

  it('meets a score and a length together', () => {
    const text = 'It is **8/10** overall. Quite good indeed.'
    expect(enforceFormat(text, req({ score: { max: 10 }, length: { unit: 'sentences', max: 2 } }))).toEqual({
      text,
      outcome: 'met'
    })
  })
})
