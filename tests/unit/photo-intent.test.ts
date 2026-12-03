import { describe, expect, it } from 'vitest'
import {
  classifyPhotoIntent,
  hasPhotoIntentCue,
  type PhotoIntentInput,
  photoFactualQuestion
} from '../../src/turn/photo-intent.js'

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
    ['Where is Mount Fuji? Send a photo.', 'Mount Fuji', false],
    ['Who is Driver Kestrel? Fetch me few pics of her.', 'Driver Kestrel', false],
    ['Can I see a photo of Mount Fuji?', 'Mount Fuji', true],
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
    expect(classify('Send a photo of Mount Fuji or Mount Everest.').kind).toBe('ambiguous')
    expect(classify('Where is Mount Fuji? Send me a photo of her.').kind).toBe('ambiguous')
    expect(classify('Hey where is Mount Fuji or Mount Everest? Can you show me a photo of it?').kind).toBe('ambiguous')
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

describe('retired photo syntax', () => {
  const old = { name: 'photo', tool: 'send_photo', kind: 'skill', rest: 'Driver Kestrel' } as const
  it.each(['/PHOTO Driver Kestrel', 'Please /photo Driver Kestrel', 'Where did they finish? /photo Driver Kestrel'])(
    'never authorizes an obsolete slash command: %s',
    (text) => {
      expect(classify(text, { commands: [old] }).kind).toBe('negative')
      expect(classify(text).kind).toBe('negative')
    }
  )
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

  it.each(['Does Driver Kestrel look like Driver Osprey?', 'Who took that photo?', 'Describe the picture.'])(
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

it.each([
  ['Hey where is Mount Fuji? Can you show me a photo of it?', 'where is Mount Fuji'],
  ['Who is Driver Kestrel? Fetch me few pics of her.', 'Who is Driver Kestrel'],
  ['Show me a photo of Mount Fuji.', ''],
  ['What does Mount Fuji look like?', 'What does Mount Fuji look like']
])('projects only the factual request in %s', (text, facts) => {
  expect(photoFactualQuestion(text)).toBe(facts)
})

describe('explicit continuation and viewpoint requests', () => {
  it('grounds a continuation question and its explicit picture request', () => {
    expect(classify('Then what about the Versailes? Can you show me a picture of it?')).toMatchObject({
      kind: 'positive',
      targetText: 'Versailes',
      photoOnly: false
    })
  })
  it('grounds a request to show a named aerial appearance', () => {
    expect(classify("How does London city look like from bird eye's view, can you show me?")).toMatchObject({
      kind: 'positive',
      targetText: 'London city',
      depiction: 'aerial',
      photoOnly: false
    })
  })
  it('does not authorize a bare show-me request without visual context', () => {
    expect(classify('Show me what happened yesterday.').kind).not.toBe('positive')
  })
  it('does not authorize an appearance comparison with two subjects', () => {
    expect(classify('How does London look compared to Paris, can you show me?').kind).not.toBe('positive')
  })
})

it.each([
  ['What does a red panda look like?', 'a red panda'],
  ['What is a pirarae dog? How does it look like?', 'a pirarae dog']
])('authorizes a clear appearance question without a separate send request: %s', (text, targetText) => {
  expect(classify(text)).toMatchObject({ kind: 'positive', targetText, photoOnly: false })
})

it.each([
  'What do you look like?',
  'What does my dog look like?',
  'What does the photo look like?',
  'What does the weather look like?'
])('does not infer public image consent for a private, existing-image or figurative appearance question: %s', (text) =>
  expect(classify(text).kind).toBe('facts-only')
)

describe('semantic candidate gate', () => {
  it.each([
    'Show me her.',
    'Show me Kestrel.',
    'Can you show me some examples?',
    'Find Kestrel and show me.',
    'Show me the variants.',
    'Tunjukkan contoh plush.',
    '给我看看风雀。',
    'Show me the results.'
  ])('admits a provisional candidate: %s', (text) => {
    expect(classify(text).kind).toBe('ambiguous')
  })
  it.each([
    'Show me what my dog looks like.',
    'Show me how the weather looks.',
    'How does London look compared to Paris, can you show me?'
  ])('keeps private or figurative appearances factual: %s', (text) => {
    expect(classify(text).kind).toBe('facts-only')
  })
  it('allows a quoted title without allowing a quoted command', () => {
    expect(classify('Show me a picture of "The Kestrel".').kind).not.toBe('negative')
    expect(classify('"Show me Kestrel."').kind).toBe('negative')
  })
})

it.each(['Macam mana rupa Kestrel?', 'Tunjuk tiga contoh model kereta.', '看它是什么样子'])(
  'admits bilingual semantic intent: %s',
  (text) => {
    expect(classify(text).kind).toBe('ambiguous')
  }
)

it.each(['Show Kestrel.', 'Can you show her?', 'Show some product variants.'])(
  'recognizes bare show without an indirect object: %s',
  (text) => {
    expect(classify(text).kind).toBe('ambiguous')
  }
)

it('does not grant a fully quoted image request', () => {
  expect(classify('"A picture of Kestrel please."').kind).toBe('negative')
})

describe('bounded product examples and safe multilingual cues', () => {
  it.each([
    'Some examples of Kestrel figurines, please.',
    'A few examples of Kestrel plushies?',
    'Any examples of Kestrel model cars?',
    'Beberapa contoh model kereta Kestrel, tolong.',
    '给我几个风雀毛绒玩具的例子。'
  ])('admits concrete visual product examples: %s', (text) => {
    expect(classify(text).kind).toBe('ambiguous')
  })
  it.each([
    'Some examples of how to calculate scores, please.',
    'Some examples of grammar, please.',
    'Show me how the engine works.',
    '给我看看比分。',
    'Tunjuk keputusan perlumbaan.',
    'Macam mana rupa awak?',
    '给我看看你的照片。'
  ])('does not grant current visual consent for %s', (text) => {
    expect(hasPhotoIntentCue(text)).toBe(false)
  })
})

describe('Malay recipient versus private subject', () => {
  it('accepts a recipient saya before the requested public photo', () => {
    const text = 'Boleh tunjuk saya gambar Gunung Fuji?'
    expect(classify(text)).toMatchObject({ kind: 'positive', targetText: 'Gunung Fuji' })
    expect(hasPhotoIntentCue(text)).toBe(true)
  })
  it.each([
    'Boleh tunjuk gambar saya?',
    'Boleh tunjuk saya gambar anjing saya?',
    'Macam mana rupa saya?',
    'Boleh tunjuk saya?'
  ])('keeps a private subject factual: %s', (text) => {
    expect(classify(text).kind).toBe('facts-only')
    expect(hasPhotoIntentCue(text)).toBe(false)
  })
})
