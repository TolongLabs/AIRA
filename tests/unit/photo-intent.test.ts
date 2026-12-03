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
      targetText: 'Driver Kestrel',
      photoOnly: true
    })
  })
})

describe('whole utterance and provenance', () => {
  it.each([
    'Cancel that',
    'Cancel it.',
    'Actually, cancel that.',
    'Please cancel that.',
    'Cancel that, please.',
    'Scratch that!',
    'Forget it.',
    'I changed my mind.',
    "I've changed my mind."
  ])('recognizes a standalone scoped cancellation without a visual cue: %s', (text) => {
    expect(classify(text)).toEqual({ kind: 'negative', reason: 'negated' })
  })

  it.each([
    'Cancel that reminder.',
    'What does cancel that mean?',
    '"Cancel that"',
    'If needed, cancel that.',
    "Don't cancel that.",
    'No thanks.',
    "Don't know where he finished."
  ])('does not treat an unrelated or non-operative utterance as a cancellation: %s', (text) => {
    expect(classify(text)).toEqual({ kind: 'facts-only' })
  })

  it('requires admission and trusted provenance for scoped cancellation', () => {
    expect(classify('Cancel that', { admitted: false })).toEqual({ kind: 'negative', reason: 'unaddressed' })
    expect(classify('Cancel that', { provenance: 'quote' })).toEqual({ kind: 'negative', reason: 'provenance' })
  })

  it.each([
    ['A picture of Driver Kestrel please.', 'Driver Kestrel', true],
    ['Could you show me a picture of the kestrel?', 'the kestrel', true],
    ['Can u show me a pic of a red panda?', 'a red panda', true],
    ['Can u look for a pic of a red panda?', 'a red panda', true],
    ['Send the red panda pic.', 'red panda', true],
    ['Where is Mount Fuji? Can u show me the Mount Fuji photo?', 'Mount Fuji', false],
    ['Hey where is Mount Fuji? Can you show me a photo of it?', 'Mount Fuji', false],
    ['Hi, where is Mount Fuji? Show me a photo of it.', 'Mount Fuji', false],
    ['Hey can you show me a photo of Mount Fuji?', 'Mount Fuji', true],
    ['Where is the mountain and can u show me a pic of it?', 'it', false],
    ['Please, show me a photo of Driver Kestrel. Thanks!', 'Driver Kestrel', true],
    ['Show me a photo of the black and white car.', 'the black and white car', true],
    ['Where did that driver finish in the last race, and can you show me what they look like?', null, false],
    ['Show me a photo of Driver Kestrel\nWhere did he finish?', 'Driver Kestrel', false],
    ['Who took that photo? Show me a photo of Driver Kestrel.', 'Driver Kestrel', false],
    ['Boleh tunjuk gambar pemandu itu?', 'pemandu itu', true],
    ['Where did they finish? Boleh tunjuk gambar pemandu itu?', 'pemandu itu', false],
    ['可以给我看看那位车手的照片吗？', '那位车手', true],
    ['那位车手排第几？可以给我看看那位车手的照片吗？', '那位车手', false]
  ])('accepts direct visual requests and distinguishes photo-only from mixed: %s', (text, targetText, photoOnly) => {
    expect(classify(text)).toEqual({ kind: 'positive', origin: 'natural', targetText, photoOnly })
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
    expect(classify('Hey where is Mount Fuji or Mount Everest? Can you show me a photo of it?').kind).toBe(
      'ambiguous'
    )
    expect(classify('Where is the mountain? Show me a photo of it.')).toMatchObject({
      kind: 'positive',
      targetText: 'it'
    })
    expect(classify("Hey where is Mount Fuji? Don't show me a photo of it.").kind).toBe('negative')
    expect(classify('Send me a photo of Kestrel. Send me a photo of Sparrow.').kind).toBe('ambiguous')
    expect(classify('Show me a photo of Driver Kestrel\nMaybe tomorrow.').kind).toBe('ambiguous')
  })

  it('does not expand second-person shorthand to a named or conditional request', () => {
    expect(classify('Can someone show me a pic of a red panda?').kind).not.toBe('positive')
    expect(classify('If u find it, show me a pic of a red panda.').kind).not.toBe('positive')
    expect(classify("Can u show me a pic of a red panda? Don't send it.").kind).toBe('negative')
    expect(classify('Can u show me a pic of a red panda?', { admitted: false }).kind).toBe('negative')
  })
})

describe('operative commands', () => {
  const photo = { name: 'photo', tool: 'send_photo', kind: 'skill', rest: 'Driver Kestrel' } as const
  const search = { name: 'search', tool: 'search', kind: 'skill', rest: 'race results' } as const

  it.each([
    ['/PHOTO Driver Kestrel', true],
    ['hey can you /photo Driver Kestrel', true],
    ['hey can u /photo Driver Kestrel', true],
    ['Please, /photo Driver Kestrel', true],
    ['Where did they finish?\n/photo Driver Kestrel', false]
  ])('accepts a routed photo token and classifies its prefix: %s', (text, photoOnly) => {
    expect(classify(text, { commands: [photo] })).toEqual({
      kind: 'positive',
      origin: 'command',
      targetText: 'Driver Kestrel',
      photoOnly
    })
  })

  it('uses the caller router results, including command cap and permission', () => {
    const text = '/search race results /photo Driver Kestrel'
    expect(classify(text, { commands: [search, photo] })).toEqual({
      kind: 'positive',
      origin: 'command',
      targetText: 'Driver Kestrel',
      photoOnly: false
    })
    expect(classify('/photo Driver Kestrel /search race results', { commands: [photo, search] })).toEqual({
      kind: 'positive',
      origin: 'command',
      targetText: 'Driver Kestrel',
      photoOnly: false
    })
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
    "Don't send the red panda pic.",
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
    ['Can you show me what that driver looks like?', 'that driver', true],
    ['Send me a photo of Kestrel and tell me where they finished.', 'Kestrel', false],
    ['请发一张风雀的照片。', '风雀', true]
  ])('recognizes narrowly worded direct requests: %s', (text, targetText, photoOnly) => {
    expect(classify(text)).toEqual({ kind: 'positive', origin: 'natural', targetText, photoOnly })
  })
})

it('recognizes a routed command even when the argument starts with a racing term', () => {
  expect(
    classify('/photo finish', {
      commands: [{ name: 'photo', tool: 'send_photo', kind: 'skill', rest: 'finish' }]
    })
  ).toEqual({ kind: 'positive', origin: 'command', targetText: 'finish', photoOnly: true })
  expect(classify('/photo', { commands: [{ name: 'photo', tool: 'send_photo', kind: 'skill', rest: '' }] })).toEqual({
    kind: 'positive',
    origin: 'command',
    targetText: null,
    photoOnly: true
  })
})

it('distinguishes requesting an image of a racing finish from discussing the racing term', () => {
  expect(classify('Send me a photograph of a photo finish.').kind).not.toBe('facts-only')
  expect(classify('Send me a photo of the photo finish.')).toEqual({
    kind: 'positive',
    origin: 'natural',
    targetText: 'the photo finish',
    photoOnly: true
  })
  expect(classify('Show me the photo finish.').kind).not.toBe('positive')
})

it('does not combine multiple natural requests into one target or grant a contradicted request', () => {
  expect(classify('Send me a photo of Kestrel and send me a picture of Sparrow.').kind).toBe('ambiguous')
  expect(classify('Send me a photo of Kestrel without sending it.').kind).not.toBe('positive')
})
