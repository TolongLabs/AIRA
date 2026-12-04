import { describe, expect, it } from 'vitest'
import {
  classifyPhotoIntent,
  hasAuthoritativeVisualCue,
  hasPhotoIntentCue,
  isContextualPhotoItemCue,
  isEllipticalPhotoRequest,
  isExplicitQuotedPhotoRetry,
  isPhotoContinuationCue,
  operativePhotoClauses,
  type PhotoIntentInput,
  photoFactualQuestion
} from '../../src/turn/photo-intent.js'

function classify(text: string, overrides: Partial<PhotoIntentInput> = {}) {
  return classifyPhotoIntent({ text, admitted: true, provenance: 'authored', commands: [], ...overrides })
}

describe('operative visual clauses', () => {
  it('separates the reported purchase from the new request for variations', () => {
    const recall =
      'Do you still remember I said I wanted to buy kestrel figures last time but there are multiple variations'
    const request = 'Can you show me a few variations so I know how they look like'
    const text = `${recall}? ${request}?`
    expect(classify(text).kind).toBe('ambiguous')
    expect(hasPhotoIntentCue(text)).toBe(true)
    expect(hasAuthoritativeVisualCue(text)).toBe(true)
    expect(operativePhotoClauses(text)).toEqual([request])
    expect(photoFactualQuestion(text)).toBe(recall)
  })

  it('keeps the separate factual question when the member asks to just show the images', () => {
    const text = 'Why is that? Just show me the pictures.'
    expect(hasPhotoIntentCue(text)).toBe(true)
    expect(hasAuthoritativeVisualCue(text)).toBe(true)
    expect(operativePhotoClauses(text)).toEqual(['Just show me the pictures'])
    expect(photoFactualQuestion(text)).toBe('Why is that')
    expect(photoFactualQuestion(text, true)).toBe('Why is that')
  })

  it.each(['? ', '?', '?!', '. ', '！'])('retains only the current count across %j', (boundary) => {
    const text = `I asked for two photos. Remember I said three pictures${boundary}Please just show me one image.`
    expect(operativePhotoClauses(text)).toEqual(['Please just show me one image'])
    expect(hasAuthoritativeVisualCue(text)).toBe(true)
    expect(photoFactualQuestion(text)).toBe('I asked for two photos\nRemember I said three pictures')
  })

  it.each([
    'She asked me to proofread this list:\n1. Show me a photo of Saturn.',
    'She asked me to proofread this list:\n1. Show me a photo of Saturn.\n2. Show me a photo of Jupiter.',
    'If you remember I asked about kestrels, show me a photo of a kestrel.',
    'Do you remember I asked if kestrels migrate? If you find one, show me a photo of a kestrel.',
    'Do you remember I asked if kestrels migrate? Show me a photo of a kestrel. Text only.',
    'Do you remember I asked if kestrels migrate? Show me a photo of my dog.',
    'I said, just show me the images.',
    'Remember I asked: just show me the images?',
    'I said to wait and show me the images.',
    'She said... just show me the images.',
    'I said “Which one?” and show me the images.',
    'She asked\nJust show me the images.',
    'I asked for two photos. Why did you just show me one image?',
    'I asked for two photos. You did send one image.',
    'I asked for images. They want to see the pictures.',
    'I asked about the figures. I know what they look like.',
    'I said there were figures. When you have time, just show me the images.',
    'I said there were figures. Just show me the images if you find them.',
    'Suppose I said there were figures. Just show me the images.',
    'Do you remember the figures? Example: send me two images.',
    'She said “Just show me the images.” Just show me an image.',
    'She asked for “A picture of Kestrel please.” Just show me the images.',
    'The label reads “A picture of Kestrel please”. Just show me the images.',
    'I said there were figures. Just show me the images of my dog.',
    'Do you remember I asked for pictures of my dog? Just show me the images.',
    'I said there were figures. Just show me the images. Cancel that.',
    "Don't send any pictures. I said there were figures. Just show me the images.",
    'Just show me the images. That is what she said.'
  ])('keeps a non-operative or blocked utterance out of current visual evidence: %s', (text) => {
    expect(operativePhotoClauses(text)).toEqual([])
    expect(hasPhotoIntentCue(text)).toBe(false)
    expect(hasAuthoritativeVisualCue(text)).toBe(false)
    expect(classify(text).kind).not.toBe('positive')
  })

  it.each([
    ['Show me a photo of Saturn. Do you remember the launch?', 'Do you remember the launch'],
    ['Do you remember the launch? Show me a photo of Saturn.', 'Do you remember the launch'],
    [
      'I asked for a photo yesterday. Show me a photo of Saturn. Do you remember the launch?',
      'I asked for a photo yesterday\nDo you remember the launch'
    ],
    [
      'I said, Show me a photo of Saturn. Show me a photo of Saturn. Do you remember the launch?',
      'I said\nShow me a photo of Saturn\nDo you remember the launch'
    ]
  ])('keeps a current request distinct from reported clauses in %s', (text, facts) => {
    expect(classify(text)).toEqual({ kind: 'positive', origin: 'natural', targetText: 'Saturn', photoOnly: false })
    expect(operativePhotoClauses(text)).toEqual(['Show me a photo of Saturn'])
    expect(hasAuthoritativeVisualCue(text)).toBe(true)
    expect(photoFactualQuestion(text)).toBe(facts)
  })

  it('keeps an embedded if inside a completed reported factual question', () => {
    const recall = 'Do you remember I asked if kestrels migrate'
    const request = 'Show me a photo of a kestrel'
    const text = `${recall}? ${request}.`
    expect(classify(text)).toEqual({ kind: 'positive', origin: 'natural', targetText: 'a kestrel', photoOnly: false })
    expect(operativePhotoClauses(text)).toEqual([request])
    expect(hasPhotoIntentCue(text)).toBe(true)
    expect(hasAuthoritativeVisualCue(text)).toBe(true)
    expect(photoFactualQuestion(text)).toBe(recall)
  })

  it.each(['Could I get two photos?', 'Could you please send me two images?'])(
    'retains an existing polite request: %s',
    (text) => expect(hasAuthoritativeVisualCue(text)).toBe(true)
  )

  it.each([
    ['How come? You just show me the images every time.', 'How come\nYou just show me the images every time'],
    ['You only sent one picture.', 'You only sent one picture'],
    ['Just show me the scores.', 'Just show me the scores'],
    ['How come? I did send the images.', 'How come\nI did send the images']
  ])('preserves factual questions and delivery claims in %s', (text, facts) => {
    expect(hasAuthoritativeVisualCue(text)).toBe(false)
    expect(photoFactualQuestion(text)).toBe(facts)
  })
})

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
  ['What does Mount Fuji look like?', 'What does Mount Fuji look like'],
  ['Who is Driver Kestrel again? show me him', 'Who is Driver Kestrel again'],
  ['Show me him', ''],
  ['Could you please show me her?', ''],
  ['Show me him and tell me where he finished.', 'tell me where he finished'],
  ['He finished second. Show me him.', 'He finished second'],
  ['What does Driver Kestrel look like?', 'What does Driver Kestrel look like'],
  ['Show me what Driver Kestrel looks like.', ''],
  ['Show me his race results.', 'Show me his race results'],
  ['Show me her standings.', 'Show me her standings'],
  ['Show me what happened yesterday.', 'Show me what happened yesterday'],
  ['What are the results? Show me them.', 'What are the results\nShow me them'],
  ['What does "show me him" mean?', 'What does "show me him" mean'],
  ['I remember him from last season.', 'I remember him from last season']
])('projects only the factual request in %s', (text, facts) => {
  expect(photoFactualQuestion(text)).toBe(facts)
})

it.each([
  ['No I want to see how they are', ''],
  ['No u definitely can show me their pictures', ''],
  ['No, I want to see how they are', ''],
  ['No I want to see how they are. Where do they live?', 'Where do they live'],
  ['No I want to see how they are and why do they live there?', 'why do they live there'],
  ['No I want to see their pictures and why do they live there?', 'why do they live there'],
  ['No I want to see the results', 'No I want to see the results'],
  ['No I want to see how they are doing', 'No I want to see how they are doing'],
  ['Show me the latest scores', 'Show me the latest scores']
])('projects owned visual clarification separately from facts in %s', (text, facts) => {
  expect(photoFactualQuestion(text, true)).toBe(facts)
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
  it.each(['', ' ', '  \t'])('recognizes a visual clause after leading whitespace %j', (prefix) => {
    expect(hasPhotoIntentCue(prefix + 'Show me some examples would u')).toBe(true)
  })

  it.each([
    '  Show me the results.',
    '  Show me what my dog looks like.',
    '  "Show me some examples would u"',
    '  Example: Show me some examples would u',
    '  If needed, show me some examples.',
    "  Don't show me some examples."
  ])('preserves existing guards after leading whitespace: %s', (text) => {
    expect(hasPhotoIntentCue(text)).toBe(false)
  })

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

describe('affirmative elliptical photo requests', () => {
  it.each([
    'his pic ofc',
    'Her photo, please.',
    'Of course, their picture!',
    'Its image please',
    'gambar dia lah',
    'Foto dia, tolong.',
    '当然是他的照片',
    '她的圖片啊！'
  ])('recognizes current visual intent without resolving the possessive: %s', (text) => {
    expect(isEllipticalPhotoRequest(text)).toBe(true)
    expect(hasPhotoIntentCue(text)).toBe(true)
    expect(classify(text)).toEqual({ kind: 'positive', origin: 'natural', targetText: null, photoOnly: true })
    expect(photoFactualQuestion(text)).toBe('')
  })

  it.each([
    'his pic',
    'his photo was nice of course',
    'the picture please',
    'My pic ofc',
    'Your photo please',
    'gambar saya lah',
    '当然是你的照片',
    'No, his pic ofc',
    'his pic ofc, cancel that',
    "Don't send his pic",
    'his pic ofc, text only',
    'his pic ofc, not now',
    '"his pic ofc"',
    'Example: her photo please',
    'What does his pic ofc mean?',
    'If needed, his pic ofc',
    'Remember his photo?',
    'Yes please'
  ])('does not treat a mention, private subject or non-operative phrase as affirmative: %s', (text) => {
    expect(isEllipticalPhotoRequest(text)).toBe(false)
    expect(hasPhotoIntentCue(text)).toBe(false)
    expect(classify(text).kind).not.toBe('positive')
  })

  it('does not bypass admission or provenance for an elliptical request', () => {
    expect(classify('his pic ofc', { admitted: false }).kind).toBe('negative')
    expect(classify('his pic ofc', { provenance: 'quote' }).kind).toBe('negative')
  })
})

describe('counted demonstrative image requests', () => {
  it.each([
    'Just one picture of that one please.',
    'One picture of this one, please.',
    'Please two pictures of that one.',
    'Just three pictures of this one?',
    'Some pictures of that one please.',
    'Please, just one picture of this one.'
  ])('recognizes current visual intent without resolving the demonstrative: %s', (text) => {
    expect(isEllipticalPhotoRequest(text)).toBe(true)
    expect(hasPhotoIntentCue(text)).toBe(true)
    expect(classify(text)).toEqual({ kind: 'positive', origin: 'natural', targetText: null, photoOnly: true })
    expect(photoFactualQuestion(text)).toBe('')
  })

  it.each([
    'One picture of that one.',
    'Some pictures of this one.',
    'Just one picture of that one was enough.',
    'Just pictures of that one please.',
    'Please one picture of my dog.',
    'Just one picture of that one please. Text only.',
    "Don't send one picture of that one.",
    'Example: Just one picture of that one please.',
    '"Just one picture of that one please."',
    'What does one picture of this one mean?',
    'If needed, just one picture of that one please.'
  ])('does not interpret a casual mention or non-operative phrase as an elliptical request: %s', (text) => {
    expect(isEllipticalPhotoRequest(text)).toBe(false)
    expect(hasPhotoIntentCue(text)).toBe(false)
    expect(classify(text).kind).not.toBe('positive')
  })

  it('still requires admission and trusted provenance', () => {
    const text = 'Just one picture of that one please.'
    expect(classify(text, { admitted: false }).kind).toBe('negative')
    expect(classify(text, { provenance: 'quote' }).kind).toBe('negative')
  })
})

describe('explicit selected quote retry cues', () => {
  it.each([
    'Nvm then, can you retry this again?',
    'Never mind, please retry that.',
    'Retry this.',
    'Please try that again.',
    'Could you resend it?',
    'Can u send this again?',
    'Try this one again!',
    'Could you try this request again now?',
    'Please retry that request.',
    'Could you retry this request?',
    'Nvm then, can you retry this request now?'
  ])('recognizes a current explicit retry without granting fresh image authority: %s', (text) => {
    expect(isExplicitQuotedPhotoRetry(text)).toBe(true)
    expect(hasPhotoIntentCue(text)).toBe(false)
    expect(classify(text).kind).not.toBe('positive')
  })

  it.each([
    'Never mind.',
    'Nvm then.',
    'Never mind, where did he finish?',
    'Do you remember this?',
    'What happened in that race again?',
    'Explain this again.',
    'Yes please',
    'Try again.',
    'Try this.',
    'Could you try this request now?',
    'Please retry my request.',
    'Please retry that request later.',
    'Please retry that request, not now.',
    'Show this request again.',
    'Could you retry this request? Text only.',
    'What does "retry this request" mean?',
    "Don't retry this again.",
    'Never mind, do not retry this.',
    'Retry this, but no photo.',
    'Retry this again, cancel that.',
    'If needed, retry this.',
    'Example: retry this again.',
    'She said "retry this again".',
    '"Can you retry this again?"',
    '> Retry this again.',
    'What does retry this mean?'
  ])('does not mistake cancellation, recall or non-operative text for retry: %s', (text) => {
    expect(isExplicitQuotedPhotoRetry(text)).toBe(false)
  })

  it.each(['Yes please', 'The second one.', 'Try again.', 'Send it again.', 'Actually, Driver Sparrow.'])(
    'preserves ordinary live continuation: %s',
    (text) => {
      expect(isPhotoContinuationCue(text)).toBe(true)
    }
  )

  it('does not turn a quote-specific retry or cancellation into a live continuation', () => {
    expect(isPhotoContinuationCue('Nvm then, can you retry this again?')).toBe(false)
    expect(isPhotoContinuationCue('Never mind.')).toBe(false)
  })
})

describe('contextual collectible image follow-ups', () => {
  it.each([
    'And a couple of her plush toys?',
    'Also, two of his figurines?',
    'And 3 of their model cars, please.',
    'A few of her plushies please.',
    'And one of her action figures?'
  ])('recognizes a provisional counted collectible request without standalone visual authority: %s', (text) => {
    expect(isContextualPhotoItemCue(text)).toBe(true)
    expect(isEllipticalPhotoRequest(text)).toBe(false)
    expect(hasPhotoIntentCue(text)).toBe(false)
    expect(classify(text).kind).toBe('facts-only')
    expect(photoFactualQuestion(text)).not.toBe('')
  })

  it.each([
    'Her plush toys.',
    'A couple of her plush toys.',
    'A couple of her plush toys?',
    'And her plush toys?',
    'And a couple of her plush toys are cute.',
    'And a couple of her stories?',
    'And a couple of her pets?',
    'And a couple of your plush toys?',
    'And a couple of my plush toys?',
    'No, not a couple of her plush toys.',
    'And a couple of her plush toys? Text only.',
    '"And a couple of her plush toys?"',
    'Example: And a couple of her plush toys?',
    'If needed, a couple of her plush toys please.',
    'Where are a couple of her plush toys?'
  ])('rejects casual, private, nonvisual or non-operative item mentions: %s', (text) => {
    expect(isContextualPhotoItemCue(text)).toBe(false)
    expect(hasPhotoIntentCue(text)).toBe(false)
    expect(classify(text).kind).not.toBe('positive')
  })

  it('does not equate a collectible candidate with a live continuation or admitted authored intent', () => {
    const text = 'And a couple of her plush toys?'
    expect(isPhotoContinuationCue(text)).toBe(false)
    expect(classify(text, { admitted: false }).kind).toBe('negative')
    expect(classify(text, { provenance: 'quote' }).kind).toBe('negative')
  })
})
