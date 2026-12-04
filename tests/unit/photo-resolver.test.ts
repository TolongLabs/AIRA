import { describe, expect, it } from 'vitest'
import type { PhotoResolutionScope } from '../../src/turn/photo-resolution-types.js'
import {
  parsePhotoResolverOutput,
  photoContinuationIsCorrection,
  photoResolutionFacts,
  photoResolutionPrompt,
  photoResolutionRejectionReason,
  photoResolutionSubject,
  resolveExactFocusedPhoto,
  resolveExactPhotoCorrection,
  resolveExactPhotoIdentificationRequest,
  resolveFrozenPhotoRetry,
  resolveSelectedFrozenPhotoRetry,
  resolveSelectedPhotoClarification,
  revalidatePhotoResolutionPlan,
  validatePhotoResolution,
  validatePhotoResolutionDecision
} from '../../src/turn/photo-resolver.js'

function scope(current: string, prior = 'Kestrel won the race.'): PhotoResolutionScope {
  const fence = { chatId: 'chat', requestId: 'request', cutoff: 2, forgetEpoch: 0, historyEnabled: true }
  return {
    fence,
    passages: [
      {
        sourceId: 'prior',
        chatId: 'chat',
        forgetEpoch: 0,
        position: 1,
        kind: 'prior',
        role: 'assistant',
        provenance: 'dialogue',
        text: prior
      },
      {
        sourceId: 'current',
        chatId: 'chat',
        forgetEpoch: 0,
        position: 2,
        kind: 'current',
        role: 'user',
        provenance: 'dialogue',
        text: current
      }
    ]
  }
}
const raw = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    decision: 'photo',
    intentVerbatim: 'Show me',
    subject: { sourceId: 'prior', verbatim: 'Kestrel' },
    depiction: 'photo',
    requestedCount: 1,
    replyMode: 'photo_only',
    ...overrides
  })
function selectedExchange(text: string, topic = 'Tell me about tree kangaroos again.'): PhotoResolutionScope {
  const base = scope(text)
  const [assistant, user] = [base.passages[0]!, base.passages[1]!]
  return {
    fence: { ...base.fence, cutoff: 5 },
    selectedTopic: { topicPosition: 1, answerPosition: 2 },
    pairedTopic: { topicPosition: 3, answerPosition: 4 },
    passages: [
      { ...user, kind: 'prior', position: 3, sourceId: 'recent-topic', text: 'Tell me about silver foxes.' },
      { ...assistant, position: 4, sourceId: 'recent-answer', text: 'Silver foxes have thick fur.' },
      {
        ...assistant,
        kind: 'quote',
        position: 2,
        sourceId: 'selected-answer',
        text: 'Kestrel was a guide. They wrote about tree kangaroos and two different subspecies.'
      },
      { ...user, kind: 'quote', position: 1, sourceId: 'selected-topic', text: topic },
      { ...user, position: 5 }
    ]
  }
}

describe('semantic photo resolver', () => {
  it.each([
    'The reliable facts are these; I cannot give a species count or a shoulder-height figure. They have long tails.',
    'Genus Dendrolagus. The ones often photographed are the black and white varieties, or the golden-red varieties. They climb with strong forelimbs.',
    'I can describe their coat or show how they use their claws. Examples include two named subspecies. Long tails help them balance.',
    'They are arboreal marsupials. Some species live in New Guinea and others in Australia.'
  ])('keeps the authored general topic across varying descriptive answers: %s', (answer) => {
    const base = scope('Ok what do they look like?', answer)
    const s: PhotoResolutionScope = {
      fence: { ...base.fence, cutoff: 3 },
      pairedTopic: { topicPosition: 1, answerPosition: 2 },
      passages: [
        { ...base.passages[0]!, role: 'user', sourceId: 'topic', text: 'Tell me about tree kangaroos again.' },
        { ...base.passages[0]!, position: 2 },
        { ...base.passages[1]!, position: 3 }
      ]
    }
    const plan = resolveExactFocusedPhoto(s)
    expect(plan?.primary).toMatchObject({ kind: 'prior', role: 'user', position: 1, verbatim: 'tree kangaroos' })
    if (!plan) throw new Error('expected authored topic')
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({ decision: 'photo', subject: { sourceId: 'topic', verbatim: 'tree kangaroos' } }),
        s
      )
    ).toEqual(plan)
    expect(revalidatePhotoResolutionPlan(plan, s)).toBe(true)
  })

  it('grounds an immediate appearance follow-up in the preceding authored topic, not incidental assistant prose', () => {
    const base = scope(
      'What do they look like?',
      "Arboreal marsupials that climbed back up. A long cylindrical tail for balance rather than a tripod. They spend much of their time in trees. Numbers I won't fake."
    )
    const s: PhotoResolutionScope = {
      fence: { ...base.fence, cutoff: 3 },
      pairedTopic: { topicPosition: 1, answerPosition: 2 },
      passages: [
        { ...base.passages[0]!, role: 'user', sourceId: 'topic', text: 'Tell me about tree kangaroos.' },
        { ...base.passages[0]!, position: 2 },
        { ...base.passages[1]!, position: 3 }
      ]
    }
    expect(resolveExactFocusedPhoto(s)).toMatchObject({
      decision: 'photo',
      primary: { role: 'user', verbatim: 'tree kangaroos' }
    })
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'photo',
          subject: { sourceId: 'prior', verbatim: 'Numbers I' }
        }),
        s
      )
    ).toBeUndefined()
    expect(resolveExactFocusedPhoto({ ...s, pairedTopic: undefined })).toBeUndefined()
    for (const answer of [
      'The red panda has a long tail.',
      'They are either red pandas or snow leopards.',
      'Actually, they are red pandas.',
      'To clarify, the animals are red pandas.',
      'They are red pandas. They live in forests.',
      "They're red pandas. They live in forests.",
      'A distinct topic without a referring pronoun.',
      'Some guides say tree kangaroos. I meant tail length, not shoulder height.',
      "These aren't tree kangaroos from a single subspecies. Their coats differ.",
      'The brochure shows red pandas instead of tree kangaroos.',
      'They are arboreal, and the brochure shows red pandas instead of tree kangaroos.',
      'The field guide says "They are not tree kangaroos but red pandas."',
      'Grey and gold are the colours I meant.',
      'The red panda and snow leopard are the two animals I meant.',
      'Sorry, red pandas are the animals I was referring to.',
      'They refer to red pandas. They live in forests.'
    ]) {
      const described = {
        ...s,
        passages: s.passages.map((p) => (p.sourceId === 'prior' ? { ...p, text: answer } : p))
      }
      const photo = resolveExactFocusedPhoto(described)
      expect(photo?.primary).toMatchObject({ role: 'user', position: 1, verbatim: 'tree kangaroos' })
      const nounInAnswer = /red pandas?/iu.exec(answer)?.[0] ?? 'tree kangaroos'
      expect(
        validatePhotoResolutionDecision(
          raw({ subject: { sourceId: 'prior', verbatim: nounInAnswer }, intentVerbatim: 'What do they look like' }),
          described
        )
      ).toBeUndefined()
    }
    for (const answer of [
      'They are not tree kangaroos but red pandas.',
      'I meant red pandas, not tree kangaroos.',
      'They are red pandas rather than tree kangaroos.',
      'Not tree kangaroos — red pandas.',
      'Correction: I meant red pandas, not tree kangaroos.',
      'Switching the topic to red pandas.',
      'New topic: red pandas.'
    ]) {
      const conflicting = {
        ...s,
        passages: s.passages.map((p) =>
          p.sourceId === 'prior' ? { ...p, text: answer + ' They live in forests.' } : p
        )
      }
      expect(resolveExactFocusedPhoto(conflicting)).toBeUndefined()
      for (const [sourceId, verbatim] of [
        ['topic', 'tree kangaroos'],
        ['prior', 'red pandas']
      ]) {
        expect(
          validatePhotoResolutionDecision(
            JSON.stringify({ decision: 'photo', subject: { sourceId, verbatim } }),
            conflicting
          )
        ).toBeUndefined()
      }
    }
    const descriptive = {
      ...s,
      passages: s.passages.map((p) => (p.sourceId === 'prior' ? { ...p, text: 'They also have long tails.' } : p))
    }
    expect(resolveExactFocusedPhoto(descriptive)).toMatchObject({
      decision: 'photo',
      primary: { verbatim: 'tree kangaroos' }
    })
  })

  it.each([
    'Tell me about otters, seals and penguins',
    'OK, tell me about otters, seals and penguins',
    'Can you tell me about otters, seals and penguins?'
  ])('keeps competing authored topics unresolved in %s', (topic) => {
    const base = scope('What do they look like?', 'They all have distinct features.')
    const s: PhotoResolutionScope = {
      fence: { ...base.fence, cutoff: 3 },
      pairedTopic: { topicPosition: 1, answerPosition: 2 },
      passages: [
        { ...base.passages[0]!, role: 'user', sourceId: 'topic', text: topic },
        { ...base.passages[0]!, position: 2 },
        { ...base.passages[1]!, position: 3 }
      ]
    }
    expect.soft(resolveExactFocusedPhoto(s)).toBeUndefined()
    expect
      .soft(
        validatePhotoResolutionDecision(
          JSON.stringify({ decision: 'photo', subject: { sourceId: 'topic', verbatim: 'otters' } }),
          s
        )
      )
      .toBeUndefined()
  })

  it.each([
    "These aren't tree kangaroos. They're red pandas.",
    'These aren’t tree kangaroos. They’re red pandas.',
    "They aren't tree kangaroos; they're red pandas.",
    "Correction: I didn't mean tree kangaroos. I meant red pandas.",
    'We do not mean tree kangaroos. We mean red pandas.'
  ])('clarifies an explicit contracted rejection of the authored topic: %s', (answer) => {
    const base = scope('What do they look like?', 'They have long tails.')
    const original: PhotoResolutionScope = {
      fence: { ...base.fence, cutoff: 3 },
      pairedTopic: { topicPosition: 1, answerPosition: 2 },
      passages: [
        { ...base.passages[0]!, role: 'user', sourceId: 'topic', text: 'Tell me about tree kangaroos.' },
        { ...base.passages[0]!, position: 2 },
        { ...base.passages[1]!, position: 3 }
      ]
    }
    const plan = resolveExactFocusedPhoto(original)
    if (!plan) throw new Error('expected authored topic')
    const s = {
      ...original,
      passages: original.passages.map((p) => (p.sourceId === 'prior' ? { ...p, text: answer } : p))
    }
    expect.soft(resolveExactFocusedPhoto(s)).toBeUndefined()
    for (const [sourceId, verbatim] of [
      ['topic', 'tree kangaroos'],
      ['prior', 'red pandas']
    ]) {
      expect
        .soft(
          validatePhotoResolutionDecision(JSON.stringify({ decision: 'photo', subject: { sourceId, verbatim } }), s)
        )
        .toBeUndefined()
    }
    expect.soft(revalidatePhotoResolutionPlan(plan, s)).toBe(false)
  })

  it('binds a selected exchange to the authored coordinate ahead of recent dialogue', () => {
    const s = selectedExchange('What do they look like?')
    const photo = resolveExactFocusedPhoto(s)
    expect(photo?.primary).toMatchObject({ kind: 'quote', role: 'user', position: 1, verbatim: 'tree kangaroos' })
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({ decision: 'photo', subject: { sourceId: 'selected-topic', verbatim: 'tree kangaroos' } }),
        s
      )
    ).toEqual(photo)
    for (const [sourceId, verbatim] of [
      ['selected-answer', 'tree kangaroos'],
      ['selected-answer', 'Kestrel'],
      ['recent-topic', 'silver foxes']
    ]) {
      expect(
        validatePhotoResolutionDecision(JSON.stringify({ decision: 'photo', subject: { sourceId, verbatim } }), s)
      ).toBeUndefined()
    }
    const explicit = selectedExchange('What do silver foxes look like?')
    expect(resolveExactFocusedPhoto(explicit)?.primary).toMatchObject({ kind: 'current', verbatim: 'silver foxes' })
    if (!photo) throw new Error('expected selected photo')
    expect(revalidatePhotoResolutionPlan(photo, s)).toBe(true)
    expect(revalidatePhotoResolutionPlan(photo, explicit)).toBe(false)
    const sameName = selectedExchange('What do tree kangaroos look like?')
    const currentPhoto = resolveExactFocusedPhoto(sameName)
    if (!currentPhoto) throw new Error('expected current photo')
    expect(revalidatePhotoResolutionPlan({ ...currentPhoto, primary: photo.primary }, sameName)).toBe(false)
  })

  it('keeps the authored subject of a polite request ahead of its selected answer subtype', () => {
    const base = selectedExchange('What do they look like?', 'Can you tell me about tree kangaroos?')
    const s = {
      ...base,
      passages: base.passages.map((p) =>
        p.sourceId === 'selected-answer' ? { ...p, text: 'The grizzled tree kangaroo has a grey coat.' } : p
      )
    }
    const photo = resolveExactFocusedPhoto(s)
    expect.soft(photo?.primary).toMatchObject({ kind: 'quote', role: 'user', position: 1, verbatim: 'tree kangaroos' })
    expect
      .soft(
        validatePhotoResolutionDecision(
          JSON.stringify({ decision: 'photo', subject: { sourceId: 'selected-topic', verbatim: 'tree kangaroos' } }),
          s
        )
      )
      .toEqual(photo)
    expect
      .soft(
        validatePhotoResolutionDecision(
          JSON.stringify({
            decision: 'photo',
            subject: { sourceId: 'selected-answer', verbatim: 'grizzled tree kangaroo' }
          }),
          s
        )
      )
      .toBeUndefined()
    if (photo) expect(revalidatePhotoResolutionPlan(photo, s)).toBe(true)
  })

  it('prefers a polite current antecedent over a verified selected exchange', () => {
    const s = selectedExchange('Could you please tell me about silver foxes? What do they look like?')
    const photo = resolveExactFocusedPhoto(s)
    expect.soft(photo?.primary).toMatchObject({ kind: 'current', verbatim: 'silver foxes' })
    expect
      .soft(
        validatePhotoResolutionDecision(
          JSON.stringify({ decision: 'photo', subject: { sourceId: 'selected-topic', verbatim: 'tree kangaroos' } }),
          s
        )
      )
      .toBeUndefined()
  })

  it.each([
    'Tell me about tree kangaroos or silver foxes.',
    'Tell me about tree kangaroos, silver foxes and red pandas.',
    'Tell me about tree kangaroos. What about silver foxes?',
    'Tell me about tree kangaroos. Could you also tell me about red pandas?'
  ])('stops at competing authored alternatives in the selected exchange: %s', (topic) => {
    const s = selectedExchange('What do they look like?', topic)
    expect.soft(resolveExactFocusedPhoto(s)).toBeUndefined()
    for (const [sourceId, verbatim] of [
      ['selected-topic', 'tree kangaroos'],
      ['selected-topic', 'red pandas'],
      ['selected-answer', 'Kestrel'],
      ['recent-topic', 'silver foxes']
    ]) {
      expect
        .soft(
          validatePhotoResolutionDecision(JSON.stringify({ decision: 'photo', subject: { sourceId, verbatim } }), s)
        )
        .toBeUndefined()
    }
  })

  it.each([
    ['This', 'What do they look like?', 1, 'photo'],
    ['That', 'Show me two photos of them from above.', 2, 'aerial'],
    ['This', 'Show me some pictures of them.', 3, 'photo']
  ] as const)('completes %s from its selected clarification origin %s', (deictic, request, count, depiction) => {
    const base = selectedExchange(deictic)
    const origin = { ...base.passages[0]!, position: 5, sourceId: 'origin', text: request }
    const current = { ...base.passages.at(-1)!, position: 6 }
    const s: PhotoResolutionScope = {
      ...base,
      fence: { ...base.fence, cutoff: 6 },
      selectedClarification: { originMid: 'original-request', originPosition: 5 },
      passages: [...base.passages.slice(0, -1), origin, current]
    }
    const grant = { originMid: 'original-request', kind: 'clarification' } as const
    const plan = resolveSelectedPhotoClarification(s, grant)
    expect(plan).toMatchObject({
      decision: 'photo',
      intent: null,
      primary: { kind: 'quote', role: 'user', position: 1, verbatim: 'tree kangaroos' },
      requestedCount: count,
      depiction,
      replyMode: 'photo_only',
      continuation: grant
    })
    if (!plan) throw new Error('expected clarification selection')
    if (count > 1)
      expect(plan.countEvidence).toMatchObject({
        position: 5,
        role: 'user',
        kind: 'prior',
        verbatim: count === 2 ? 'two photos' : 'some pictures'
      })
    else expect(plan.countEvidence).toBeUndefined()
    expect(revalidatePhotoResolutionPlan(plan, s)).toBe(true)
    expect(resolveExactFocusedPhoto(s)).toBeUndefined()
    const subject = { sourceId: 'selected-topic', verbatim: 'tree kangaroos' }
    expect(validatePhotoResolutionDecision(JSON.stringify({ decision: 'photo', subject }), s, grant)).toBeUndefined()
    expect(validatePhotoResolution(raw({ intentVerbatim: null, subject }), s, grant)).toBeUndefined()
    expect(revalidatePhotoResolutionPlan({ ...plan, replyMode: 'mixed' }, s)).toBe(false)
    expect(revalidatePhotoResolutionPlan({ ...plan, requestedCount: count === 2 ? 1 : 2 }, s)).toBe(false)
    for (const changed of [
      { ...s, selectedClarification: undefined },
      { ...s, selectedTopic: undefined },
      { ...s, selectedClarification: { originPosition: 5, originMid: 'different-request' } },
      { ...s, fence: { ...s.fence, historyEnabled: false } },
      { ...s, passages: s.passages.filter((p) => p !== origin) },
      { ...s, passages: s.passages.map((p) => (p === origin ? { ...p, text: 'Tell me about them.' } : p)) },
      { ...s, passages: s.passages.map((p) => (p === origin ? { ...p, text: 'Show me photos of silver foxes.' } : p)) },
      { ...s, passages: s.passages.map((p) => (p === current ? { ...p, text: 'This one, please.' } : p)) },
      {
        ...s,
        passages: s.passages.map((p) =>
          p.position === 1 ? { ...p, text: 'Tell me about a kestrel or an osprey.' } : p
        )
      }
    ]) {
      expect(resolveSelectedPhotoClarification(changed, grant)).toBeUndefined()
      expect(revalidatePhotoResolutionPlan(plan, changed)).toBe(false)
    }
    expect(resolveSelectedPhotoClarification(s, { ...grant, kind: 'unavailable' })).toBeUndefined()
    expect(resolveSelectedPhotoClarification(s, { ...grant, originMid: 'different-request' })).toBeUndefined()
  })

  it('extracts the exact nested descriptive question rather than its conversational lead-in', () => {
    const descriptor = 'who won the 2023 Meridian Literature Prize'
    const s = scope('Ok what about ' + descriptor + '? Show me the winner.')
    expect(resolveExactPhotoIdentificationRequest(s)).toMatchObject({
      decision: 'identify',
      descriptor: { verbatim: descriptor }
    })
  })

  it('resolves an exact current merchandise name with a numeric model and plural qualifier without model nomination', () => {
    const s = scope('Show me some examples of Veloce 911 model cars')
    expect(resolveExactFocusedPhoto(s)).toMatchObject({
      decision: 'photo',
      primary: { kind: 'current', verbatim: 'Veloce 911' },
      qualifier: { kind: 'current', verbatim: 'model cars' },
      requestedCount: 3,
      replyMode: 'photo_only'
    })
    const spaced = scope('Show me some examples of Veloce  911 model cars')
    const expected = { decision: 'photo', primary: { verbatim: 'Veloce  911' }, qualifier: { verbatim: 'model cars' } }
    expect(resolveExactFocusedPhoto(spaced)).toMatchObject(expected)
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'photo',
          subject: { sourceId: 'current', verbatim: 'Veloce  911 model cars' }
        }),
        spaced
      )
    ).toMatchObject(expected)
  })

  it.each([
    'Show me two model cars',
    'Show me some model cars',
    'Show me the other model cars',
    'Show me examples of the same model cars',
    "Show me examples of an unknown person's figures"
  ])('does not treat an unresolved product reference as an exact name: %s', (text) => {
    expect(resolveExactFocusedPhoto(scope(text))).toBeUndefined()
  })

  it('grounds lower-case merchandise in recall while deriving quantity from the visual clause', () => {
    const recall = 'Do you recall I said I wanted to buy kestrel figures last time but there are several variations'
    const request = 'Could you show me a few variations so I can see how they look like'
    const s = scope(recall + '? ' + request + '?')
    const plan = resolveExactFocusedPhoto(s)
    expect(plan).toMatchObject({
      primary: { kind: 'current', verbatim: 'kestrel' },
      qualifier: { kind: 'current', verbatim: 'figures' },
      intent: { verbatim: request },
      requestedCount: 3,
      countEvidence: { verbatim: 'a few variations' },
      replyMode: 'mixed'
    })
    expect(revalidatePhotoResolutionPlan(plan!, s)).toBe(true)
    expect(photoResolutionFacts(plan!, s.passages[1]!.text)).toContain(recall)
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'photo',
          subject: { sourceId: 'current', verbatim: 'kestrel' },
          qualifier: { sourceId: 'current', verbatim: 'figures' }
        }),
        s
      )
    ).toEqual(plan)
    expect(revalidatePhotoResolutionPlan({ ...plan!, qualifier: undefined }, s)).toBe(false)
  })

  it('locates repeated count words in the operative request after a recalled quantity', () => {
    const text = 'Do you recall I asked for two photos? Show me two photos of Kestrel.'
    const s = scope(text)
    const plan = validatePhotoResolutionDecision(
      JSON.stringify({
        decision: 'photo',
        subject: { sourceId: 'current', verbatim: 'Kestrel' }
      }),
      s
    )
    expect(plan).toMatchObject({
      requestedCount: 2,
      countEvidence: {
        verbatim: 'two photos',
        range: { start: text.lastIndexOf('two photos'), end: text.lastIndexOf('two photos') + 10 }
      }
    })
    if (plan?.decision !== 'photo') throw new Error('expected plan')
    expect(revalidatePhotoResolutionPlan(plan, s)).toBe(true)
    expect(
      revalidatePhotoResolutionPlan(
        {
          ...plan,
          countEvidence: {
            ...plan.countEvidence!,
            range: { start: text.indexOf('two photos'), end: text.indexOf('two photos') + 10 }
          }
        },
        s
      )
    ).toBe(false)
  })

  it('does not substitute a newer verified exchange when a selected assistant quote is stale', () => {
    const base = selectedExchange('Show me a photo of it.')
    const s: PhotoResolutionScope = {
      ...base,
      selectedTopic: undefined,
      selectedAssistantQuote: true,
      passages: base.passages.filter((p) => p.kind !== 'quote')
    }
    expect(resolveExactFocusedPhoto(s)).toBeUndefined()
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'photo',
          subject: { sourceId: 'recent-topic', verbatim: 'silver foxes' }
        }),
        s
      )
    ).toBeUndefined()
    const explicit = {
      ...s,
      passages: s.passages.map((p) => (p.kind === 'current' ? { ...p, text: 'Show me a photo of red pandas.' } : p))
    }
    expect(resolveExactFocusedPhoto(explicit)).toMatchObject({ primary: { kind: 'current', verbatim: 'red pandas' } })
  })

  it('rejects intent and count evidence inside a historical report of a photo directive', () => {
    const s = scope('Do you remember I said send me two images? Show me two photos of Kestrel.')
    const nomination = { subject: { sourceId: 'current', verbatim: 'Kestrel' }, requestedCount: 2 }
    expect(
      validatePhotoResolution(raw({ ...nomination, intentVerbatim: 'Show me', countVerbatim: 'two photos' }), s)
    ).toBeDefined()
    expect(
      validatePhotoResolution(
        raw({ ...nomination, intentVerbatim: 'send me two images', countVerbatim: 'two photos' }),
        s
      )
    ).toBeUndefined()
    expect(
      validatePhotoResolution(raw({ ...nomination, intentVerbatim: 'Show me', countVerbatim: 'two images' }), s)
    ).toBeUndefined()
  })

  it.each(['emberling figures or Kestrel figures', 'my friend’s figures', 'some figures', 'action figures'])(
    'does not infer a collectible name from %s',
    (object) => {
      const s = scope('Do you remember I wanted to buy ' + object + ' last time? Show me a few variations.')
      expect(resolveExactFocusedPhoto(s)).toBeUndefined()
      expect(
        validatePhotoResolutionDecision(
          JSON.stringify({ decision: 'photo', subject: { sourceId: 'prior', verbatim: 'Kestrel' } }),
          s
        )
      ).toBeUndefined()
    }
  )

  it('prefers the explicit current animal to a selected same-creature reference', () => {
    const s = selectedExchange(
      'Please send me a picture of the same species. I mean red pandas.',
      'Tell me about mountain tapirs.'
    )
    expect(resolveExactFocusedPhoto(s)).toMatchObject({ primary: { kind: 'current', verbatim: 'red pandas' } })
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({ decision: 'photo', subject: { sourceId: 'selected-topic', verbatim: 'mountain tapirs' } }),
        s
      )
    ).toBeUndefined()
  })

  it('recognizes a named current antecedent without a trailing recall marker', () => {
    const s = scope('Who is kestrel again? Show me her.')
    expect(
      validatePhotoResolution(
        raw({ intentVerbatim: 'Show me her', subject: { sourceId: 'current', verbatim: 'kestrel' } }),
        s
      )
    ).toMatchObject({ decision: 'photo', primary: { kind: 'current', verbatim: 'kestrel' }, replyMode: 'mixed' })
    expect(
      validatePhotoResolution(
        raw({ intentVerbatim: 'Show me her', subject: { sourceId: 'current', verbatim: 'kestrel again' } }),
        s
      )
    ).toBeUndefined()
    expect(resolveExactFocusedPhoto(s)).toMatchObject({ decision: 'photo', primary: { verbatim: 'kestrel' } })
  })

  it('uses a verified selected quote before unrelated recent actors', () => {
    const base = scope('Show me her.', 'Sparrow won the race.')
    const s: PhotoResolutionScope = {
      fence: { ...base.fence, cutoff: 3 },
      passages: [
        { ...base.passages[0]!, sourceId: 'quote', kind: 'quote', text: 'Kestrel was the champion.' },
        { ...base.passages[0]!, position: 2 },
        { ...base.passages[1]!, position: 3 }
      ]
    }
    expect(validatePhotoResolution(raw({ subject: { sourceId: 'quote', verbatim: 'Kestrel' } }), s)).toMatchObject({
      decision: 'photo',
      primary: { kind: 'quote', verbatim: 'Kestrel' }
    })
    expect(validatePhotoResolution(raw({ subject: { sourceId: 'prior', verbatim: 'Sparrow' } }), s)).toBeUndefined()
    expect(photoResolutionPrompt(s).messages[0]?.content).not.toContain('Sparrow won the race.')
    expect(photoResolutionPrompt(s).messages[0]?.content).toContain('Kestrel was the champion.')
    expect(resolveExactFocusedPhoto(s)).toMatchObject({
      decision: 'photo',
      primary: { kind: 'quote', verbatim: 'Kestrel' }
    })
  })

  it('uses the exact definite common subject in a selected assistant reply', () => {
    const base = scope(
      'Ooh can u show me what this one looks like',
      'The eastern newt has a distinctive red eft stage.'
    )
    const s: PhotoResolutionScope = {
      ...base,
      passages: [{ ...base.passages[0]!, kind: 'quote', sourceId: 'quote' }, base.passages[1]!]
    }
    expect(resolveExactFocusedPhoto(s)).toMatchObject({
      decision: 'photo',
      primary: { kind: 'quote', verbatim: 'eastern newt' }
    })
  })

  it('renews exactly the selected authored picture request and its count on an explicit retry', () => {
    const base = scope('Could you try this request again?', 'Show me three pictures of Kestrel.')
    const s: PhotoResolutionScope = {
      ...base,
      quotedRetry: { position: 1 },
      passages: [{ ...base.passages[0]!, sourceId: 'quote', kind: 'quote', role: 'user' }, base.passages[1]!]
    }
    const candidate = raw({
      subject: { sourceId: 'quote', verbatim: 'Kestrel' },
      intentVerbatim: 'Could you try this request again?',
      requestedCount: 3,
      countVerbatim: 'three'
    })
    const plan = validatePhotoResolution(candidate, s)
    expect(plan).toMatchObject({ decision: 'photo', primary: { kind: 'quote' }, requestedCount: 3 })
    expect(revalidatePhotoResolutionPlan(plan!, s)).toBe(true)
    expect(revalidatePhotoResolutionPlan(plan!, { ...s, quotedRetry: undefined })).toBe(false)
    expect(validatePhotoResolution(candidate, { ...s, quotedRetry: undefined })).toBeUndefined()
    expect(validatePhotoResolution(raw({ ...JSON.parse(candidate), requestedCount: 2 }), s)).toBeUndefined()
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'photo',
          subject: { sourceId: 'quote', verbatim: 'Kestrel' }
        }),
        s
      )
    ).toMatchObject({ decision: 'photo', requestedCount: 3, primary: { kind: 'quote' } })
  })

  it('renews the selected pronoun request using its exact prior frozen subject', () => {
    const original = scope('Show me a picture of her.', 'Kestrel won the race.')
    const frozen = validatePhotoResolution(raw({ intentVerbatim: 'Show me a picture of her' }), original)
    expect(frozen?.decision).toBe('photo')
    if (frozen?.decision !== 'photo') throw new Error('expected frozen plan')
    const later: PhotoResolutionScope = {
      fence: { ...original.fence, cutoff: 4 },
      quotedRetry: { position: 2 },
      passages: [
        original.passages[0]!,
        { ...original.passages[1]!, sourceId: 'selected', kind: 'quote' },
        { ...original.passages[0]!, sourceId: 'unrelated', position: 3, text: 'Sparrow won another race.' },
        { ...original.passages[1]!, position: 4, text: 'Try that again.' }
      ]
    }
    expect(resolveSelectedFrozenPhotoRetry(later, frozen)).toMatchObject({
      decision: 'photo',
      primary: { verbatim: 'Kestrel' },
      retryQuote: { originPlanHash: expect.any(String) }
    })
    expect(resolveSelectedFrozenPhotoRetry({ ...later, passages: later.passages.slice(1) }, frozen)).toBeUndefined()
  })

  it('renews a selected mixed shopping request without losing the named merchandise', () => {
    const base = scope(
      'Can you retry this again?',
      'Ok what about an Emberling figure? Looking to buy one. Show me some examples would u.'
    )
    const s: PhotoResolutionScope = {
      ...base,
      quotedRetry: { position: 1 },
      passages: [{ ...base.passages[0]!, sourceId: 'quote', kind: 'quote', role: 'user' }, base.passages[1]!]
    }
    const plan = validatePhotoResolution(
      raw({
        intentVerbatim: 'Can you retry this again?',
        subject: { sourceId: 'quote', verbatim: 'Emberling' },
        qualifier: { sourceId: 'quote', verbatim: 'figure' },
        requestedCount: 3,
        countVerbatim: 'some examples'
      }),
      s
    )
    expect(plan).toMatchObject({
      decision: 'photo',
      primary: { verbatim: 'Emberling' },
      qualifier: { verbatim: 'figure' },
      requestedCount: 3
    })
  })

  it('authorizes factual identification without authorizing a photo or inventing a name', () => {
    const descriptor = 'Who won the first race at the Meridian Games'
    const cue = 'Show me a picture of the winner'
    const s = scope(descriptor + '? ' + cue + '.')
    const proposal = JSON.stringify({
      decision: 'identify',
      descriptorVerbatim: descriptor,
      intentVerbatim: cue,
      depiction: 'photo',
      requestedCount: 1
    })
    expect(validatePhotoResolutionDecision(proposal, s)).toMatchObject({
      decision: 'identify',
      descriptor: { verbatim: descriptor },
      intent: { verbatim: cue }
    })
    expect(resolveExactPhotoIdentificationRequest(s)).toMatchObject({
      decision: 'identify',
      descriptor: { verbatim: descriptor }
    })
    expect(validatePhotoResolution(proposal, s)).toBeUndefined()
    expect(validatePhotoResolutionDecision(proposal, scope(descriptor + '?'))).toBeUndefined()
    expect(
      validatePhotoResolutionDecision(proposal, scope(descriptor + '? Show me a picture of the stadium.'))
    ).toBeUndefined()
    expect(validatePhotoResolutionDecision(proposal, scope('Who is my colleague? ' + cue + '.'))).toBeUndefined()
    expect(photoResolutionRejectionReason('malformed', s)).toBe('schema')
    expect(photoResolutionRejectionReason(proposal, scope(descriptor + '?'))).toBe('cue')
    const direct = 'What does the winner of the Meridian Games look like?'
    const namedTarget = raw({
      intentVerbatim: direct,
      subject: { sourceId: 'current', verbatim: 'the winner of the Meridian Games' }
    })
    expect(validatePhotoResolution(namedTarget, scope(direct))).toBeUndefined()
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'identify',
          descriptorVerbatim: 'the winner of the Meridian Games',
          intentVerbatim: direct,
          depiction: 'photo',
          requestedCount: 1
        }),
        scope(direct)
      )
    ).toMatchObject({ decision: 'identify' })
  })

  it('grounds an affirmative counted item only from a verified visual quote chain', () => {
    const base = scope('And a couple of her plush toys?', 'Show me a picture of Kestrel.')
    const s: PhotoResolutionScope = {
      ...base,
      contextualPhoto: { position: 1 },
      fence: { ...base.fence, cutoff: 3 },
      passages: [
        {
          ...base.passages[0]!,
          sourceId: 'ack',
          kind: 'quote',
          position: 2,
          text: 'Here is a picture of her in the storybook.'
        },
        { ...base.passages[0]!, sourceId: 'quote', kind: 'quote', role: 'user' },
        { ...base.passages[1]!, position: 3 }
      ]
    }
    const proposal = raw({
      intentVerbatim: 'And a couple of her plush toys?',
      subject: { sourceId: 'quote', verbatim: 'Kestrel' },
      qualifier: { sourceId: 'current', verbatim: 'plush toys' },
      requestedCount: 2,
      countVerbatim: 'a couple'
    })
    expect(validatePhotoResolutionDecision(proposal, s)).toMatchObject({
      decision: 'photo',
      primary: { verbatim: 'Kestrel' },
      qualifier: { verbatim: 'plush toys' },
      requestedCount: 2
    })
    expect(validatePhotoResolutionDecision(proposal, { ...s, contextualPhoto: undefined })).toBeUndefined()
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'photo',
          subject: { sourceId: 'quote', verbatim: 'Kestrel' },
          qualifier: { sourceId: 'current', verbatim: 'plush toys' }
        }),
        s
      )
    ).toMatchObject({ decision: 'photo', requestedCount: 2, replyMode: 'photo_only' })
  })

  it.each([
    {
      current: 'Could I see what it looks like?',
      prior: 'Tell me about the shoebill.',
      expected: 'shoebill',
      sourceId: 'prior',
      verbatim: 'shoebill'
    },
    {
      current: 'Look up the Golden Gate Bridge and show me a picture of it',
      prior: '',
      expected: 'Golden Gate Bridge',
      sourceId: 'current',
      verbatim: 'Golden Gate Bridge'
    },
    {
      current: 'Boleh tunjuk gambar bunga itu?',
      prior: 'Cerita tentang bunga Rafflesia.',
      expected: 'Rafflesia',
      sourceId: 'prior',
      verbatim: 'bunga Rafflesia'
    },
    { current: '水豚长什么样？给我看看。', prior: '', expected: '水豚', sourceId: 'current', verbatim: '水豚' }
  ])('resolves compact multilingual and conversational subject evidence: $current', (c) => {
    const base = scope(c.current, c.prior)
    const s: PhotoResolutionScope = {
      ...base,
      passages: c.prior
        ? base.passages.map((p) => (p.kind === 'prior' ? { ...p, role: 'user' } : p))
        : [base.passages[1]!]
    }
    const result =
      resolveExactFocusedPhoto(s) ??
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'photo',
          subject: { sourceId: c.sourceId, verbatim: c.verbatim }
        }),
        s
      )
    expect(result).toMatchObject({ decision: 'photo', primary: { verbatim: c.expected } })
  })

  it('normalizes only an exact item suffix from a compact counted merchandise nomination', () => {
    const s = scope('Tolong tunjuk tiga contoh model kereta Mini Cooper')
    const result = validatePhotoResolutionDecision(
      JSON.stringify({
        decision: 'photo',
        subject: { sourceId: 'current', verbatim: 'Mini Cooper' },
        qualifier: { sourceId: 'current', verbatim: 'contoh model kereta' }
      }),
      s
    )
    expect(result).toMatchObject({
      decision: 'photo',
      primary: { verbatim: 'Mini Cooper' },
      qualifier: { verbatim: 'model kereta' },
      requestedCount: 3
    })
  })

  it('does not guess which of two compared public subjects a pronoun refers to', () => {
    const s = scope('Show me a picture of it.', 'Compare a giant anteater with an aardvark.')
    expect(
      validatePhotoResolution(
        raw({ subject: { sourceId: 'prior', verbatim: 'giant anteater' }, intentVerbatim: 'Show me a picture of it' }),
        s
      )
    ).toBeUndefined()
  })

  it.each(['the standings', 'the GDP of France', 'Total Cost', 'Gross Domestic Product', 'Global Inflation'])(
    'does not turn a broad factual show cue into photo authority: %s',
    (target) => {
      const s = scope('Show me ' + target + '.')
      expect(
        validatePhotoResolution(
          raw({
            intentVerbatim: 'Show me ' + target,
            subject: { sourceId: 'current', verbatim: target }
          }),
          s
        )
      ).toBeUndefined()
      expect(
        validatePhotoResolutionDecision(
          JSON.stringify({
            decision: 'photo',
            subject: { sourceId: 'current', verbatim: target }
          }),
          s
        )
      ).toBeUndefined()
      expect(resolveExactFocusedPhoto(s)).toBeUndefined()
      expect(validatePhotoResolutionDecision('{"decision":"facts_only"}', s)).toEqual({ decision: 'facts_only' })
    }
  )

  it.each(['Who won', 'Which driver won'])(
    'does not use an unrelated prior winner for a newly described event: %s',
    (question) => {
      const s = scope(question + ' the Meridian Cup? Show me him.', 'Kestrel won another race.')
      expect(
        validatePhotoResolutionDecision(
          JSON.stringify({
            decision: 'photo',
            subject: { sourceId: 'prior', verbatim: 'Kestrel' }
          }),
          s
        )
      ).toBeUndefined()
    }
  )

  it('does not choose one member of a coordinated selected quote list', () => {
    const base = scope('Show me her.', 'Kestrel, Wren, and Osprey were the finalists.')
    const s: PhotoResolutionScope = {
      ...base,
      passages: [{ ...base.passages[0]!, kind: 'quote', sourceId: 'quote' }, base.passages[1]!]
    }
    expect(resolveExactFocusedPhoto(s)).toBeUndefined()
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'photo',
          subject: { sourceId: 'quote', verbatim: 'Osprey' }
        }),
        s
      )
    ).toBeUndefined()
  })

  it('does not scan past a new unrelated exchange for a prior pronoun', () => {
    const base = scope('Show me a picture of it.', 'Mount Fuji is a mountain.')
    const s: PhotoResolutionScope = {
      fence: { ...base.fence, cutoff: 4 },
      passages: [
        base.passages[0]!,
        {
          ...base.passages[0]!,
          sourceId: 'new-question',
          position: 2,
          role: 'user',
          text: 'How do thunderstorms form?'
        },
        { ...base.passages[0]!, sourceId: 'new-answer', position: 3, text: 'Thunderstorms form when warm air rises.' },
        { ...base.passages[1]!, position: 4 }
      ]
    }
    expect(resolveExactFocusedPhoto(s)).toBeUndefined()
    expect(
      validatePhotoResolutionDecision(
        JSON.stringify({
          decision: 'photo',
          subject: { sourceId: 'prior', verbatim: 'Mount Fuji' }
        }),
        s
      )
    ).toBeUndefined()
  })

  it('parses only strict decisions or a single JSON fence', () => {
    expect(parsePhotoResolverOutput('{"decision":"facts_only"}')).toEqual({ decision: 'facts_only' })
    expect(parsePhotoResolverOutput('```json\n{"decision":"facts_only"}\n```')).toEqual({ decision: 'facts_only' })
    for (const invalid of [
      'extra ' + raw(),
      raw({ query: 'Kestrel' }),
      raw({ requestedCount: 4 }),
      raw({ subject: { sourceId: 'prior', verbatim: 'Kestrel', range: { start: 0, end: 7 } } })
    ])
      expect(parsePhotoResolverOutput(invalid)).toBeUndefined()
  })
  it('uses prior delivered assistant subject only and persists stable coordinates', () => {
    const s = scope('Show me her.')
    const plan = validatePhotoResolution(raw(), s)
    expect(plan).toMatchObject({
      decision: 'photo',
      primary: { position: 1, kind: 'prior', role: 'assistant', verbatim: 'Kestrel', range: { start: 0, end: 7 } },
      replyMode: 'photo_only'
    })
    expect(
      revalidatePhotoResolutionPlan(plan!, {
        ...s,
        passages: s.passages.map((p) => ({ ...p, sourceId: 'retry-' + p.sourceId }))
      })
    ).toBe(true)
    expect(revalidatePhotoResolutionPlan(plan!, scope('Show me her.', 'Kestrel lost the race.'))).toBe(false)
    expect(photoResolutionPrompt(s).messages).toHaveLength(1)
  })
  it('requires an exact occurrence for repeated Unicode spans', () => {
    const s = scope('Show me her.', '🦜 Kestrel and Kestrel')
    expect(validatePhotoResolution(raw(), s)).toBeUndefined()
    expect(
      validatePhotoResolution(raw({ subject: { sourceId: 'prior', verbatim: 'Kestrel', occurrence: 2 } }), s)
    ).toMatchObject({ primary: { range: { start: 14, end: 21 } } })
  })
  it.each(['What happened?', 'Do not show me her.', '"Show me her."', 'Show me my dog.'])(
    'does not grant consent for %s',
    (current) => {
      expect(validatePhotoResolution(raw(), scope(current))).toBeUndefined()
    }
  )
  it('rejects invented, open, private and improperly fenced subjects', () => {
    for (const verbatim of ['Sparrow', 'the winner', 'him', 'my friend', 'https://example.test'])
      expect(
        validatePhotoResolution(
          raw({ subject: { sourceId: 'prior', verbatim } }),
          scope('Show me her.', verbatim === 'Sparrow' ? 'Kestrel' : verbatim)
        )
      ).toBeUndefined()
    const s = scope('Show me her.')
    expect(validatePhotoResolution(raw(), { ...s, fence: { ...s.fence, historyEnabled: false } })).toBeUndefined()
    expect(
      validatePhotoResolution(raw(), {
        ...s,
        passages: s.passages.map((p) => (p.kind === 'prior' ? { ...p, role: 'tool' } : p))
      })
    ).toBeUndefined()
  })
  it('requires current count evidence and composes a grounded physical qualifier', () => {
    const s = scope("Show me three examples of Kestrel's plush.")
    const overrides = {
      subject: { sourceId: 'current', verbatim: 'Kestrel' },
      qualifier: { sourceId: 'current', verbatim: 'plush' },
      requestedCount: 3,
      countVerbatim: 'three examples'
    }
    const plan = validatePhotoResolution(raw(overrides), s)
    expect(plan?.decision).toBe('photo')
    if (plan?.decision !== 'photo') throw new Error('expected photo')
    expect(photoResolutionSubject(plan)).toBe('Kestrel plush')
    expect(plan.requestedCount).toBe(3)
    expect(validatePhotoResolution(raw({ ...overrides, countVerbatim: 'Kestrel' }), s)).toBeUndefined()
    expect(
      validatePhotoResolution(raw({ ...overrides, qualifier: { sourceId: 'current', verbatim: 'examples' } }), s)
    ).toBeUndefined()
  })
  it('preserves factual clauses even with a photo-only nomination', () => {
    const s = scope('Where did Kestrel finish? Show me her.')
    const plan = validatePhotoResolution(raw({ stripRequestVerbatim: 'Show me her.' }), s)
    expect(plan?.decision).toBe('photo')
    if (plan?.decision !== 'photo') throw new Error('expected photo')
    expect(plan.replyMode).toBe('mixed')
    expect(photoResolutionFacts(plan, s.passages[1]!.text)).toBe('Where did Kestrel finish?')
    const appearance = scope('What does Kestrel look like?')
    expect(
      validatePhotoResolution(
        raw({ intentVerbatim: 'look like', stripRequestVerbatim: 'What does Kestrel look like?' }),
        appearance
      )
    ).toMatchObject({ replyMode: 'mixed', decision: 'photo' })
  })
  it('grounds a corrected subject without the surrounding specificity words', () => {
    const s = scope('No, a horned puffin specifically.')
    expect(
      validatePhotoResolution(
        raw({ intentVerbatim: null, subject: { sourceId: 'current', verbatim: 'horned puffin' } }),
        s,
        { originMid: 'previous', kind: 'unavailable' }
      )
    ).toMatchObject({ decision: 'photo', primary: { verbatim: 'horned puffin' } })
  })
  it('anchors a plural object requested with a possessive and size adjective', () => {
    const s = scope('Show me some examples of his little plushies.')
    expect(
      validatePhotoResolution(
        raw({
          qualifier: { sourceId: 'current', verbatim: 'plushies' },
          requestedCount: 3,
          countVerbatim: 'some examples'
        }),
        s
      )
    ).toMatchObject({ decision: 'photo', requestedCount: 3, qualifier: { verbatim: 'plushies' } })
  })
  it('requires a supplied continuation for a correction with null intent', () => {
    const s = scope('Actually, I meant Kestrel.')
    const decision = raw({ intentVerbatim: null, subject: { sourceId: 'current', verbatim: 'Kestrel' } })
    expect(validatePhotoResolution(decision, s)).toBeUndefined()
    const plan = validatePhotoResolution(decision, s, { originMid: 'previous', kind: 'clarification' })
    expect(plan).toMatchObject({ decision: 'photo', intent: null, replyMode: 'photo_only' })
    expect(revalidatePhotoResolutionPlan(plan!, s)).toBe(true)
  })
})

describe('semantic resolution hard forms', () => {
  it.each([
    ['Find Kestrel and show me her.', 'show me', 'mixed'],
    ['Macam mana rupa Kestrel?', 'macam mana rupa', 'mixed'],
    ['看它是什么样子', '看它是什么样子', 'mixed'],
    ['Show me what Kestrel looks like.', 'Show me', 'mixed']
  ])('retains facts in %s', (text, cue, mode) => {
    const actualCue = text.includes(cue) ? cue : 'Macam mana rupa'
    expect(
      validatePhotoResolution(raw({ intentVerbatim: actualCue, stripRequestVerbatim: text }), scope(text))
    ).toMatchObject({
      decision: 'photo',
      replyMode: mode
    })
  })
  it('grounds Malay product examples and clamps a requested larger number', () => {
    const s = scope('Tunjuk tiga contoh model kereta.')
    expect(
      validatePhotoResolution(
        raw({
          intentVerbatim: 'Tunjuk',
          subject: { sourceId: 'current', verbatim: 'model kereta' },
          requestedCount: 3,
          countVerbatim: 'tiga contoh'
        }),
        s
      )
    ).toMatchObject({ decision: 'photo', requestedCount: 3 })
    expect(
      validatePhotoResolution(
        raw({
          subject: { sourceId: 'current', verbatim: 'Kestrel' },
          requestedCount: 3,
          countVerbatim: 'five photos'
        }),
        scope('Show me five photos of Kestrel.')
      )
    ).toMatchObject({ decision: 'photo', requestedCount: 3 })
  })
  it('requires a relation between subject and qualifier', () => {
    const photo = raw({ qualifier: { sourceId: 'prior', verbatim: 'plush' } })
    expect(validatePhotoResolution(photo, scope('Show me her.', 'Kestrel won. Sparrow has a plush.'))).toBeUndefined()
    expect(validatePhotoResolution(photo, scope('Show me her plush.', 'Kestrel’s plush is available.'))).toMatchObject({
      decision: 'photo'
    })
    expect(
      validatePhotoResolution(
        raw({ qualifier: { sourceId: 'current', verbatim: '毛绒玩具' }, intentVerbatim: '给我看看' }),
        scope('给我看看她的毛绒玩具。')
      )
    ).toMatchObject({ decision: 'photo' })
    expect(
      validatePhotoResolution(
        raw({ qualifier: { sourceId: 'current', verbatim: 'plush' } }),
        scope('Show me her plush.')
      )
    ).toMatchObject({ decision: 'photo' })
  })
  it('accepts a bounded exact correction with live continuation but no ordinary recall', () => {
    const text = 'The black swan, please.'
    const s = scope(text)
    const decision = raw({ intentVerbatim: null, subject: { sourceId: 'current', verbatim: 'The black swan' } })
    expect(validatePhotoResolution(decision, s)).toBeUndefined()
    expect(validatePhotoResolution(decision, s, { originMid: 'previous', kind: 'clarification' })).toMatchObject({
      decision: 'photo',
      replyMode: 'photo_only',
      intent: null
    })
    expect(
      validatePhotoResolution(raw({ intentVerbatim: null }), scope('Where did Kestrel finish?'), {
        originMid: 'previous',
        kind: 'clarification'
      })
    ).toBeUndefined()
  })
  it.each(['I am Kestrel.', 'My name is Kestrel.', 'You are Kestrel.', 'My friend Kestrel won.'])(
    'rejects wrong-role or privately owned person evidence: %s',
    (prior) => {
      expect(validatePhotoResolution(raw(), scope('Show me her.', prior))).toBeUndefined()
    }
  )
  it('rejects a stale persisted exact span and an unrelated count', () => {
    const s = scope('Show me her.')
    const plan = validatePhotoResolution(raw(), s)!
    expect(revalidatePhotoResolutionPlan(plan, scope('Show me her.', 'Kestrel won another race.'))).toBe(false)
    expect(
      validatePhotoResolution(
        raw({ requestedCount: 3, countVerbatim: 'three' }),
        scope('Kestrel won three races. Show me her.')
      )
    ).toBeUndefined()
  })
  it('does not strip a factual statement appended to a delivery request', () => {
    const text = 'Show me her. Kestrel finished fourth.'
    const plan = validatePhotoResolution(raw({ stripRequestVerbatim: text }), scope(text))
    expect(plan).toMatchObject({ decision: 'photo', replyMode: 'mixed' })
    if (plan?.decision === 'photo') expect(photoResolutionFacts(plan, text)).toBe('Kestrel finished fourth')
  })
})

it.each([
  ['给我看看风雀毛绒玩具。', '给我看看', '风雀', '毛绒玩具', '风雀毛绒玩具'],
  ['Tunjuk Kestrel model kereta.', 'Tunjuk', 'Kestrel', 'model kereta', 'Kestrel model kereta']
])('composes contiguous bilingual product spans in %s', (text, cue, primary, qualifier, subject) => {
  const plan = validatePhotoResolution(
    raw({
      intentVerbatim: cue,
      subject: { sourceId: 'current', verbatim: primary },
      qualifier: { sourceId: 'current', verbatim: qualifier }
    }),
    scope(text)
  )
  expect(plan?.decision).toBe('photo')
  if (plan?.decision === 'photo') expect(photoResolutionSubject(plan)).toBe(subject)
})

it('does not infer image counts from unrelated quantity within a subject', () => {
  expect(
    validatePhotoResolution(
      raw({ requestedCount: 3, countVerbatim: 'three' }),
      scope('Show me the winner of three races.')
    )
  ).toBeUndefined()
})

it('keeps a comma-separated factual assertion', () => {
  const text = 'Show me her, she finished fourth.'
  expect(validatePhotoResolution(raw({ stripRequestVerbatim: text }), scope(text))).toMatchObject({
    decision: 'photo',
    replyMode: 'mixed'
  })
})

describe('current binding and requested presentation', () => {
  it.each([
    ['Show me Sparrow.', 'Show me'],
    ['Show me a photo of Sparrow.', 'Show me'],
    ['Who is Sparrow? Show me her.', 'Show me'],
    ['Kestrel won. Show me Sparrow.', 'Show me'],
    ['Macam mana rupa Sparrow?', 'Macam mana rupa'],
    ['给我看看风雀。', '给我看看'],
    ['Some examples of Sparrow figurines, please.', 'Some examples']
  ])('does not substitute a prior Kestrel for %s', (text, cue) => {
    expect(validatePhotoResolution(raw({ intentVerbatim: cue }), scope(text))).toBeUndefined()
  })
  it('anchors the explicit current target even when other prior names exist', () => {
    const s = scope('Show me Sparrow.', 'Kestrel and Falcon were mentioned. Sparrow is a driver.')
    expect(validatePhotoResolution(raw({ subject: { sourceId: 'current', verbatim: 'Sparrow' } }), s)).toMatchObject({
      decision: 'photo',
      primary: { verbatim: 'Sparrow', kind: 'current' }
    })
  })
  it('does not let a bare model nomination establish depictability', () => {
    const nomination = raw({ subject: { sourceId: 'current', verbatim: 'Gross Domestic Product' } })
    expect(
      validatePhotoResolution(
        nomination,
        scope('Show me Gross Domestic Product.', 'Gross Domestic Product is an economic metric.')
      )
    ).toBeUndefined()
    expect(
      validatePhotoResolution(
        raw({ subject: { sourceId: 'current', verbatim: 'Sparrow' } }),
        scope('Show me Sparrow.', 'Kestrel and Falcon were mentioned.')
      )
    ).toBeUndefined()
  })
  it.each([
    'Gross Domestic Product is not a person.',
    'Gross Domestic Product is neither a driver nor a landmark.',
    'Gross Domestic Product is a person?',
    'Who is Gross Domestic Product?',
    'Gross Domestic Product is a measure of person productivity.'
  ])('does not use non-affirmative or abstract context as class evidence: %s', (prior) => {
    const s = scope('Show me Gross Domestic Product.', prior)
    expect(
      validatePhotoResolution(raw({ subject: { sourceId: 'current', verbatim: 'Gross Domestic Product' } }), s)
    ).toBeUndefined()
  })
  it('rejects competing unqualified prior referents and an explicit mismatch of role', () => {
    expect(validatePhotoResolution(raw(), scope('Show me her.', 'Kestrel and Sparrow are drivers.'))).toBeUndefined()
    expect(validatePhotoResolution(raw(), scope('Show me her.', 'Kestrel is a toy car.'))).toBeUndefined()
    expect(
      validatePhotoResolution(raw({ intentVerbatim: 'Show me' }), scope('Show me it.', 'Kestrel is a driver.'))
    ).toBeUndefined()
  })
  it.each(['aerial', 'full-body'])('rejects unrequested %s depiction', (depiction) => {
    expect(validatePhotoResolution(raw({ depiction }), scope('Show me her.'))).toBeUndefined()
  })
  it('rejects lower-case alternatives under an unresolved prior reference', () => {
    const s = scope('Show me it please.', 'I would like a picture of a puffin or a pelican.')
    for (const verbatim of ['a puffin or a pelican', 'puffin', 'pelican'])
      expect(validatePhotoResolution(raw({ subject: { sourceId: 'prior', verbatim } }), s)).toBeUndefined()
  })
  it('accepts a partial exact visual cue inside the complete authenticated request clause', () => {
    const s = scope('Can I see Mount Fuji from above?')
    expect(
      validatePhotoResolution(
        raw({
          intentVerbatim: 'see Mount Fuji from above',
          subject: { sourceId: 'current', verbatim: 'Mount Fuji' },
          depiction: 'aerial'
        }),
        s
      )
    ).toMatchObject({ decision: 'photo', depiction: 'aerial' })
  })
  it('normalizes a suggested portrait to the actual generic photo request', () => {
    expect(validatePhotoResolution(raw({ depiction: 'portrait' }), scope('Show me her.'))).toMatchObject({
      decision: 'photo',
      depiction: 'photo'
    })
  })
  it.each(['Actually, I am busy instead.', 'I meant after lunch.', 'The schedule, please.'])(
    'does not authorize nonvisual correction %s',
    (text) => {
      const s = scope(text)
      const continuation = { originMid: 'previous', kind: 'clarification' } as const
      expect(resolveExactPhotoCorrection(s, continuation)).toBeUndefined()
      const value = text.includes('busy') ? 'I am busy' : text.includes('lunch') ? 'after lunch' : 'The schedule'
      expect(
        validatePhotoResolution(
          raw({ intentVerbatim: null, subject: { sourceId: 'current', verbatim: value } }),
          s,
          continuation
        )
      ).toBeUndefined()
    }
  )
  it('replays the frozen aerial and compositional subject only with exact retained spans', () => {
    const continuation = { originMid: 'previous', kind: 'unavailable' } as const
    const original = scope("Show me three examples of Kestrel's plush.")
    const origin = validatePhotoResolution(
      raw({
        subject: { sourceId: 'current', verbatim: 'Kestrel' },
        qualifier: { sourceId: 'current', verbatim: 'plush' },
        requestedCount: 3,
        countVerbatim: 'three examples'
      }),
      original
    )
    expect(origin?.decision).toBe('photo')
    if (origin?.decision !== 'photo') throw new Error('expected photo')
    const newest = { ...original.passages[1]!, sourceId: 'retry', position: 3, text: 'Try again.' }
    const retry = {
      ...original,
      fence: { ...original.fence, cutoff: 3 },
      passages: [...original.passages.map((p) => ({ ...p, kind: 'prior' as const })), newest]
    }
    expect(
      resolveFrozenPhotoRetry(retry, continuation, {
        position: 2,
        subject: 'Kestrel plush',
        depiction: 'photo',
        plan: origin
      })
    ).toMatchObject({ decision: 'photo', qualifier: { verbatim: 'plush' }, requestedCount: 1 })
    const aerial = {
      ...retry,
      passages: [
        { ...original.passages[1]!, kind: 'prior' as const, text: 'Send me a photo of Mount Fuji from above.' },
        newest
      ]
    }
    expect(
      resolveFrozenPhotoRetry(aerial, continuation, { position: 2, subject: 'Mount Fuji', depiction: 'aerial' })
    ).toMatchObject({ decision: 'photo', depiction: 'aerial', primary: { verbatim: 'Mount Fuji' } })
    expect(
      resolveFrozenPhotoRetry({ ...retry, passages: [newest] }, continuation, {
        position: 2,
        subject: 'Kestrel plush',
        depiction: 'photo',
        plan: origin
      })
    ).toBeUndefined()
  })
  it('keeps contiguous Han composition and the frozen repeated-subject range on retry', () => {
    const continuation = { originMid: 'old', kind: 'unavailable' } as const
    const original = scope('给我看看风雀毛绒玩具。')
    const origin = validatePhotoResolution(
      raw({
        intentVerbatim: '给我看看',
        subject: { sourceId: 'current', verbatim: '风雀' },
        qualifier: { sourceId: 'current', verbatim: '毛绒玩具' }
      }),
      original
    )
    if (origin?.decision !== 'photo') throw new Error('expected photo')
    const newest = { ...original.passages[1]!, sourceId: 'retry', position: 3, text: 'Try again.' }
    const retry = {
      ...original,
      fence: { ...original.fence, cutoff: 3 },
      passages: [...original.passages.map((p) => ({ ...p, kind: 'prior' as const })), newest]
    }
    const composed = resolveFrozenPhotoRetry(retry, continuation, {
      position: 2,
      subject: '风雀毛绒玩具',
      depiction: 'photo',
      plan: origin
    })
    if (!composed) throw new Error('expected retry')
    expect(photoResolutionSubject(composed)).toBe('风雀毛绒玩具')
    const repeated = 'Where is Mount Fuji? Send me a photo of Mount Fuji.'
    const start = [...repeated.slice(0, repeated.lastIndexOf('Mount Fuji'))].length
    const duplicate = {
      ...retry,
      passages: [{ ...original.passages[1]!, kind: 'prior' as const, text: repeated }, newest]
    }
    expect(
      resolveFrozenPhotoRetry(duplicate, continuation, {
        position: 2,
        subject: 'Mount Fuji',
        depiction: 'photo',
        range: { start, end: start + 10 }
      })
    ).toMatchObject({ primary: { range: { start, end: start + 10 } } })
  })
  it('resolves an exact current correction without asking the model to choose from history', () => {
    const continuation = { originMid: 'prior', kind: 'clarification' } as const
    expect(resolveExactPhotoCorrection(scope('The black swan, please.', 'Kestrel won.'), continuation)).toMatchObject({
      decision: 'photo',
      primary: { verbatim: 'black swan', kind: 'current' },
      intent: null,
      continuation
    })
    expect(resolveExactPhotoCorrection(scope('No, a horned puffin specifically.'), continuation)).toMatchObject({
      primary: { verbatim: 'horned puffin' }
    })
    expect(resolveExactPhotoCorrection(scope('Actually, tell me about racing.'), continuation)).toBeUndefined()
    expect(resolveExactPhotoCorrection(scope('I meant her.'), continuation)).toBeUndefined()
  })
  it.each([
    ['Show me Sparrow from above.', 'Show me', 'aerial'],
    ['Show me a portrait of Sparrow.', 'Show me', 'portrait'],
    ['Show me a full-body photo of Sparrow.', 'Show me', 'full-body'],
    ['从空中看风雀是什么样子？', '从空中看风雀是什么样子', 'aerial']
  ])('binds requested view in %s', (text, cue, depiction) => {
    const name = text.includes('Sparrow') ? 'Sparrow' : '风雀'
    const overrides = { intentVerbatim: cue, subject: { sourceId: 'current', verbatim: name }, depiction }
    expect(validatePhotoResolution(raw(overrides), scope(text))).toMatchObject({ decision: 'photo', depiction })
    expect(validatePhotoResolution(raw({ ...overrides, depiction: 'photo' }), scope(text))).toBeUndefined()
  })
  it('does not take a viewpoint from a separate factual clause', () => {
    expect(
      validatePhotoResolution(raw({ depiction: 'aerial' }), scope('I saw an aerial photo. Show me her.'))
    ).toBeUndefined()
  })
  it('admits physical product examples without a show verb', () => {
    const text = 'Some examples of Kestrel figurines, please.'
    const decision = raw({
      intentVerbatim: 'Some examples',
      subject: { sourceId: 'current', verbatim: 'Kestrel' },
      qualifier: { sourceId: 'current', verbatim: 'figurines' },
      requestedCount: 3,
      countVerbatim: 'Some examples'
    })
    expect(validatePhotoResolution(decision, scope(text))).toMatchObject({ decision: 'photo', requestedCount: 3 })
    expect(
      validatePhotoResolution(
        raw({ intentVerbatim: 'Some examples' }),
        scope('Some examples of how to calculate scores, please.')
      )
    ).toBeUndefined()
  })
  it.each([
    ['Show me two photos of Kestrel.', 'two photos', 2],
    ['Show me 2 pictures of Kestrel.', '2 pictures', 2],
    ['Show me five photos of Kestrel.', 'five photos', 3],
    ['Show me some photos of Kestrel.', 'some photos', 3],
    ['Show me pictures of Kestrel.', 'pictures', 3]
  ])('requires the authored count in %s', (text, countVerbatim, count) => {
    const overrides = { subject: { sourceId: 'current', verbatim: 'Kestrel' }, countVerbatim }
    expect(validatePhotoResolution(raw({ ...overrides, requestedCount: count }), scope(text))).toMatchObject({
      decision: 'photo',
      requestedCount: count
    })
    for (const wrong of [1, 2, 3].filter((n) => n !== count))
      expect(validatePhotoResolution(raw({ ...overrides, requestedCount: wrong }), scope(text))).toBeUndefined()
  })
  it('does not allow an omitted explicit count or an arbitrary count on replay', () => {
    const s = scope('Show me two photos of Kestrel.')
    const overrides = { subject: { sourceId: 'current', verbatim: 'Kestrel' } }
    expect(validatePhotoResolution(raw(overrides), s)).toBeUndefined()
    const plan = validatePhotoResolution(raw({ ...overrides, requestedCount: 2, countVerbatim: 'two photos' }), s)
    expect(plan?.decision).toBe('photo')
    if (plan?.decision === 'photo') expect(revalidatePhotoResolutionPlan({ ...plan, requestedCount: 1 }, s)).toBe(false)
  })
})

describe('configured holdout regressions', () => {
  it('grounds a named model plus toy cars and three requested examples', () => {
    const text = 'Show me three examples of Volkswagen Beetle toy cars.'
    const decision = raw({
      subject: { sourceId: 'current', verbatim: 'Volkswagen Beetle' },
      qualifier: { sourceId: 'current', verbatim: 'toy cars' },
      requestedCount: 3,
      countVerbatim: 'three examples'
    })
    const plan = validatePhotoResolution(decision, scope(text))
    expect(plan).toMatchObject({ decision: 'photo', requestedCount: 3, qualifier: { verbatim: 'toy cars' } })
    if (plan?.decision === 'photo') expect(photoResolutionSubject(plan)).toBe('Volkswagen Beetle toy cars')
  })
  it.each(['No, a horned puffin specifically.', 'The black swan, please.'])(
    'canonicalizes an exact correction copied into intent only with a supplied continuation: %s',
    (text) => {
      const subject = text.includes('puffin') ? 'horned puffin' : 'black swan'
      const decision = raw({
        intentVerbatim: text,
        subject: { sourceId: 'current', verbatim: subject },
        replyMode: 'mixed'
      })
      expect(validatePhotoResolution(decision, scope(text))).toBeUndefined()
      expect(validatePhotoResolution(decision, scope(text), { originMid: 'old', kind: 'unavailable' })).toMatchObject({
        decision: 'photo',
        intent: null,
        replyMode: 'photo_only'
      })
      expect(
        validatePhotoResolution(raw({ intentVerbatim: text }), scope(text), { originMid: 'old', kind: 'unavailable' })
      ).toBeUndefined()
    }
  )
  it('uses pure directive mode despite a mixed model nomination', () => {
    const text = 'Show me that bird.'
    expect(validatePhotoResolution(raw({ replyMode: 'mixed' }), scope(text, 'Kestrel is a bird.'))).toMatchObject({
      decision: 'photo',
      replyMode: 'photo_only'
    })
    expect(
      validatePhotoResolution(raw({ replyMode: 'mixed' }), scope('Where did Kestrel finish? Show me her.'))
    ).toMatchObject({ decision: 'photo', replyMode: 'mixed' })
  })
  it('keeps the Malay name with its physical noun', () => {
    const text = 'Macam mana rupa bunga Rafflesia?'
    expect(
      validatePhotoResolution(
        raw({
          intentVerbatim: 'Macam mana rupa',
          subject: { sourceId: 'current', verbatim: 'bunga Rafflesia' },
          replyMode: 'mixed'
        }),
        scope(text)
      )
    ).toMatchObject({ decision: 'photo', replyMode: 'mixed' })
  })
})

it('does not treat a role title with a name as an open reference', () => {
  expect(validatePhotoResolution(raw(), scope('Show me Driver Sparrow.'))).toBeUndefined()
  expect(
    validatePhotoResolution(
      raw({ subject: { sourceId: 'current', verbatim: 'Driver Sparrow' } }),
      scope('Show me Driver Sparrow.')
    )
  ).toMatchObject({ decision: 'photo' })
})

it('does not use an older referent when a clear current antecedent is named', () => {
  expect(validatePhotoResolution(raw(), scope('Sparrow won the race. Show me her.'))).toBeUndefined()
  expect(
    validatePhotoResolution(
      raw({ subject: { sourceId: 'current', verbatim: 'Sparrow' } }),
      scope('Sparrow won the race. Show me her.')
    )
  ).toMatchObject({ decision: 'photo' })
})

it('rejects separate competing prior people and a prior race in place of a person', () => {
  expect(
    validatePhotoResolution(raw(), scope('Show me her.', 'Kestrel won the race. Sparrow was second.'))
  ).toBeUndefined()
  expect(
    validatePhotoResolution(
      raw({ subject: { sourceId: 'prior', verbatim: 'Falcon Grand Prix' } }),
      scope('Show me her.', 'Kestrel won the Falcon Grand Prix.')
    )
  ).toBeUndefined()
})

it('prefers the exact current coordinate when the model selected an identical prior name', () => {
  expect(validatePhotoResolution(raw(), scope('Show me Kestrel.'))).toMatchObject({
    decision: 'photo',
    primary: { kind: 'current', verbatim: 'Kestrel' }
  })
})

describe('current physical qualifier relevance', () => {
  it.each(['Show me her plush.', 'Show me her little plush.', 'Who is Kestrel? Show me her plush.'])(
    'requires the requested product in %s',
    (text) => {
      expect(validatePhotoResolution(raw(), scope(text))).toBeUndefined()
      const decision = raw({ qualifier: { sourceId: 'current', verbatim: 'plush' } })
      expect(validatePhotoResolution(decision, scope(text))).toMatchObject({
        decision: 'photo',
        qualifier: { verbatim: 'plush' }
      })
    }
  )
  it('only admits a historically grounded qualifier if it matches the current requested item', () => {
    const decision = raw({ qualifier: { sourceId: 'prior', verbatim: 'plush' } })
    expect(validatePhotoResolution(decision, scope('Show me her.', 'Kestrel’s plush is available.'))).toBeUndefined()
    expect(
      validatePhotoResolution(decision, scope('Show me her figurine.', 'Kestrel’s plush is available.'))
    ).toBeUndefined()
    const s = scope('Show me her plush.', 'Kestrel’s plush is available.')
    const plan = validatePhotoResolution(decision, s)
    expect(plan).toMatchObject({ decision: 'photo', qualifier: { kind: 'prior', verbatim: 'plush' } })
    if (plan?.decision === 'photo') {
      const { qualifier: _qualifier, ...incomplete } = plan
      expect(revalidatePhotoResolutionPlan(incomplete, s)).toBe(false)
    }
  })
  it('preserves a standalone explicit product as one exact subject', () => {
    const s = scope('Show me a red panda plush toy.')
    const plan = validatePhotoResolution(raw({ subject: { sourceId: 'current', verbatim: 'red panda plush toy' } }), s)
    expect(plan).toMatchObject({ decision: 'photo', primary: { verbatim: 'red panda plush toy' } })
    if (plan?.decision === 'photo') {
      expect(plan.qualifier).toBeUndefined()
      expect(photoResolutionSubject(plan)).toBe('red panda plush toy')
    }
  })
  it('does not smuggle a historical product into an ordinary person request as a single subject', () => {
    expect(
      validatePhotoResolution(
        raw({ subject: { sourceId: 'prior', verbatim: 'Kestrel’s plush' } }),
        scope('Show me her.', 'Kestrel’s plush is available.')
      )
    ).toBeUndefined()
  })
})

describe('exact correction policy classification', () => {
  const continuation = { originMid: 'old', kind: 'unavailable' } as const
  it('recognizes a revalidated current correction including the deterministic policy helper', () => {
    const s = scope('No, a horned puffin specifically.')
    const plan = resolveExactPhotoCorrection(s, continuation)
    expect(plan).toBeDefined()
    expect(photoContinuationIsCorrection(plan!, s)).toBe(true)
    expect(photoContinuationIsCorrection(plan!, scope('No, a black swan specifically.'))).toBe(false)
  })
  it('does not label a continuation retry or a fresh visual request as a correction', () => {
    const s = scope('Yes.')
    const plan = validatePhotoResolution(raw({ intentVerbatim: null }), s, continuation)
    expect(plan).toBeDefined()
    expect(photoContinuationIsCorrection(plan!, s)).toBe(false)
    const fresh = scope('Show me her.')
    expect(photoContinuationIsCorrection(validatePhotoResolution(raw(), fresh)!, fresh)).toBe(false)
  })
})

describe('non-subject continuations', () => {
  const continuation = { originMid: 'old', kind: 'clarification' } as const
  it.each([
    ['Later, please.', 'Later'],
    ['I meant tomorrow.', 'tomorrow'],
    ['The first one, please.', 'first one'],
    ['No, next week specifically.', 'next week'],
    ['That bird, please.', 'That bird']
  ])('rejects a non-subject correction in both policy and semantic resolver: %s', (text, subject) => {
    const s = scope(text)
    expect(resolveExactPhotoCorrection(s, continuation)).toBeUndefined()
    expect(
      validatePhotoResolution(
        raw({ intentVerbatim: null, subject: { sourceId: 'current', verbatim: subject } }),
        s,
        continuation
      )
    ).toBeUndefined()
  })
  it.each(['First one.', 'The second one, please.', '3.'])(
    'does not guess an ordinal from prior dialogue: %s',
    (text) => {
      const s = scope(text)
      expect(validatePhotoResolution(raw({ intentVerbatim: null }), s, continuation)).toBeUndefined()
    }
  )
})

it('provides the failed retry subject as data only without the origin MID', () => {
  const continuation = { originMid: 'origin-token', kind: 'unavailable' } as const
  const retrySubject = { subject: 'Kestrel', depiction: 'photo' } as const
  const prompt = photoResolutionPrompt(scope('Yes.'), continuation, retrySubject)
  expect(JSON.parse(prompt.messages[0]!.content)).toMatchObject({ continuation: { kind: 'unavailable', retrySubject } })
  expect(JSON.stringify(prompt)).not.toContain('origin-token')
  expect(prompt.system[0]!.text).toContain('exact failed subject')
})

it('does not guess the first one from a fresh visual request', () => {
  expect(validatePhotoResolution(raw(), scope('Show me the first one.'))).toBeUndefined()
})
it('accepts an affirmative retry without interpreting Yes as a named correction', () => {
  const s = scope('Yes, please.')
  const continuation = { originMid: 'old', kind: 'unavailable' } as const
  expect(resolveExactPhotoCorrection(s, continuation)).toBeUndefined()
  const retry = validatePhotoResolution(raw({ intentVerbatim: null }), s, continuation)
  expect(retry).toBeDefined()
  expect(photoContinuationIsCorrection(retry!, s)).toBe(false)
})
it('validates a Malay recipient with explicit public subject', () => {
  const s = scope('Boleh tunjuk saya gambar Gunung Fuji?')
  expect(
    validatePhotoResolution(
      raw({ intentVerbatim: 'Boleh tunjuk saya gambar', subject: { sourceId: 'current', verbatim: 'Gunung Fuji' } }),
      s
    )
  ).toMatchObject({ decision: 'photo', primary: { verbatim: 'Gunung Fuji' } })
})
