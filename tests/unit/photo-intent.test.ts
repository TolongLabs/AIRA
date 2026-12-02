import { describe, expect, it } from 'vitest'
import { classifyPhotoIntent, type PhotoIntentInput } from '../../src/turn/photo-intent.js'

function classify(text: string, overrides: Partial<PhotoIntentInput> = {}) {
  return classifyPhotoIntent({ text, admitted: true, provenance: 'authored', commands: [], ...overrides })
}

describe('member photo intent', () => {
  it('recognizes a direct member request without needing a judge', () => {
    expect(classify('Send me a photo of Driver Kestrel please.')).toEqual({
      kind: 'positive',
      origin: 'natural',
      targetText: 'Driver Kestrel'
    })
  })
})

describe('whole utterance and provenance', () => {
  it.each([
    ['A picture of Driver Kestrel please.', 'Driver Kestrel'],
    ['Could you show me a picture of the kestrel?', 'the kestrel'],
    ['Where did that driver finish in the last race, and can you show me what they look like?', null],
    ['Boleh tunjuk gambar pemandu itu?', 'pemandu itu'],
    ['Where did they finish? Boleh tunjuk gambar pemandu itu?', 'pemandu itu'],
    ['可以给我看看那位车手的照片吗？', '那位车手'],
    ['那位车手排第几？可以给我看看那位车手的照片吗？', '那位车手']
  ])('accepts direct visual requests: %s', (text, targetText) => {
    expect(classify(text)).toEqual({ kind: 'positive', origin: 'natural', targetText })
  })

  it.each([
    'Where did Driver Kestrel finish?',
    'Describe their appearance.',
    'What is a photo finish?',
    'Was it a photo finish?'
  ])('does not mistake a factual question for consent: %s', (text) => {
    expect(classify(text).kind).toBe('facts-only')
  })

  it.each([
    'No photo.',
    "Don't send me a photo of Driver Kestrel.",
    'Send me a photo of Driver Kestrel, actually no photo.',
    'Boleh tunjuk gambar pemandu itu? Jangan hantar gambar.',
    'Tak perlu gambar pemandu itu.',
    '可以给我看看那位车手的照片吗？不用发照片。'
  ])('respects negation anywhere in the utterance: %s', (text) => {
    expect(classify(text).kind).toBe('negative')
  })

  it.each([
    'She said "send me a photo of Driver Kestrel".',
    'Example: a picture of Driver Kestrel please.',
    '“Boleh tunjuk gambar pemandu itu?”',
    '他说：“可以给我看看那位车手的照片吗？”',
    '> Send me a photo of Driver Kestrel.',
    'If you find the winner, send me a photo of them.',
    'Suppose I ask you to send me a photo of Driver Kestrel.',
    'How do I use the command to send a photo?'
  ])('does not authorize quotation, example or conditional: %s', (text) => {
    expect(classify(text).kind).not.toBe('positive')
  })

  it.each(['quote', 'forwarded', 'transcript', 'summary', 'synthetic', 'external', 'unknown'] as const)(
    'cannot use %s provenance as action evidence',
    (provenance) => {
      expect(classify('Send me a photo of Driver Kestrel.', { provenance }).kind).toBe('negative')
    }
  )

  it('requires admission and allows a caller-verified authored caption', () => {
    const text = 'Send me a photo of Driver Kestrel.'
    expect(classify(text, { admitted: false }).kind).toBe('negative')
    expect(classify(text, { provenance: 'verified-caption' }).kind).toBe('positive')
  })

  it('keeps novel visual requests and competing direct requests ambiguous', () => {
    expect(classify('An image would be nice.').kind).toBe('ambiguous')
    expect(classify('Send me a photo of Kestrel. Send me a photo of Sparrow.').kind).toBe('ambiguous')
  })
})

describe('operative commands', () => {
  const photo = { name: 'photo', tool: 'send_photo', kind: 'skill', rest: 'Driver Kestrel' } as const
  const search = { name: 'search', tool: 'search', kind: 'skill', rest: 'race results' } as const

  it.each([
    '/PHOTO Driver Kestrel',
    'hey can you /photo Driver Kestrel',
    'Where did they finish?\n/photo Driver Kestrel'
  ])('accepts a routed photo token: %s', (text) => {
    expect(classify(text, { commands: [photo] })).toEqual({
      kind: 'positive',
      origin: 'command',
      targetText: 'Driver Kestrel'
    })
  })

  it('uses the caller router results, including command cap and permission', () => {
    const text = '/search race results /photo Driver Kestrel'
    expect(classify(text, { commands: [search, photo] }).kind).toBe('positive')
    expect(classify(text, { commands: [search] }).kind).not.toBe('positive')
    expect(classify('/photo Driver Kestrel').kind).not.toBe('positive')
  })

  it.each([
    'He said /photo Driver Kestrel',
    'Example: /photo Driver Kestrel',
    'Do not /photo Driver Kestrel',
    'Use "/photo Driver Kestrel" as an example',
    'https://example.invalid/photo Driver Kestrel',
    '/photo/path Driver Kestrel',
    '/photo.txt Driver Kestrel',
    '/photo Driver Kestrel but no photo',
    'The command /photo Driver Kestrel',
    'What does /photo Driver Kestrel'
  ])('never promotes a mentioned or invalid token, even with a router match: %s', (text) => {
    expect(classify(text, { commands: [photo] }).kind).not.toBe('positive')
  })
})

describe('conservative scope regressions', () => {
  it.each([
    'Send me a photo of Kestrel but text only.',
    'Send me a photo of Kestrel but no pictures.',
    'Send me a photo of Kestrel but I changed my mind.',
    'Send me a photo of Kestrel, actually cancel that.',
    '可以给我看看那位车手的照片吗但是不需要照片。'
  ])('does not authorize a retracted request: %s', (text) => {
    expect(classify(text).kind).toBe('negative')
  })

  it('does not authorize a conditional or a slash token discussed inside another command', () => {
    expect(classify('Send me a photo of the winner once you know who won.').kind).not.toBe('positive')
    expect(
      classify('/search how to use /photo Kestrel', {
        commands: [
          { name: 'search', tool: 'search', kind: 'skill', rest: 'how to use' },
          { name: 'photo', tool: 'send_photo', kind: 'skill', rest: 'Kestrel' }
        ]
      }).kind
    ).not.toBe('positive')
  })

  it.each(['What does Kestrel look like?', 'Who took that photo?', 'Describe the picture.'])(
    'recognizes facts-only visual questions: %s',
    (text) => {
      expect(classify(text).kind).toBe('facts-only')
    }
  )

  it.each([
    ['Can you show me what that driver looks like?', 'that driver'],
    ['Send me a photo of Kestrel and tell me where they finished.', 'Kestrel'],
    ['请发一张风雀的照片。', '风雀']
  ])('recognizes narrowly worded direct requests: %s', (text, targetText) => {
    expect(classify(text)).toEqual({ kind: 'positive', origin: 'natural', targetText })
  })
})

it('recognizes a routed command even when the argument starts with a racing term', () => {
  expect(
    classify('/photo finish', {
      commands: [{ name: 'photo', tool: 'send_photo', kind: 'skill', rest: 'finish' }]
    })
  ).toEqual({ kind: 'positive', origin: 'command', targetText: 'finish' })
  expect(classify('/photo', { commands: [{ name: 'photo', tool: 'send_photo', kind: 'skill', rest: '' }] })).toEqual({
    kind: 'positive',
    origin: 'command',
    targetText: null
  })
})

it('distinguishes requesting an image of a racing finish from discussing the racing term', () => {
  expect(classify('Send me a photograph of a photo finish.').kind).not.toBe('facts-only')
  expect(classify('Send me a photo of the photo finish.')).toEqual({
    kind: 'positive',
    origin: 'natural',
    targetText: 'the photo finish'
  })
  expect(classify('Show me the photo finish.').kind).not.toBe('positive')
})

it('does not combine multiple natural requests into one target or grant a contradicted request', () => {
  expect(classify('Send me a photo of Kestrel and send me a picture of Sparrow.').kind).toBe('ambiguous')
  expect(classify('Send me a photo of Kestrel without sending it.').kind).not.toBe('positive')
})
