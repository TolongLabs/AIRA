import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { hasPhotoCueWord, photoCue } from '../../src/turn/photo-cue.js'

interface EvalCase {
  id: string
  kind: 'photo' | 'nosend'
  message: string
  quote?: { role: string; photo?: boolean }
  unsent?: boolean
  context?: { role: string; photo?: boolean }[]
}

const cases = (parse(readFileSync('evals/photo.yml', 'utf8')) as { cases: EvalCase[] }).cases

function cueOf(c: EvalCase) {
  const last = c.context?.at(-1)
  return photoCue({
    text: c.message.replace(/^@bot\s+/u, ''),
    quotesBotPhoto: c.quote?.role === 'assistant' && c.quote.photo === true,
    recentPhotoTurn: c.unsent === true || (last?.role === 'assistant' && last.photo === true)
  })
}

describe('photo cue', () => {
  it('owns at least 98% of the photo cases in the evaluation set', () => {
    const photo = cases.filter((c) => c.kind === 'photo')
    const missed = photo.filter((c) => !cueOf(c)).map((c) => c.id)
    expect(missed.length / photo.length).toBeLessThanOrEqual(0.02)
  })

  it.each([
    'Could we see a yellow sailboat?',
    'Can we see it?',
    'May we see one?',
    "What's a purple umbrella look like?",
    'What’s it look like?'
  ])('routes a shared or contracted appearance request for a decision: %s', (text) => {
    expect(photoCue({ text, quotesBotPhoto: false, recentPhotoTurn: false })).toBe('word')
  })

  it('matches words on boundaries, not inside other words', () => {
    expect(hasPhotoCueWord('send a pic pls')).toBe(true)
    expect(hasPhotoCueWord('PICTURE of a cat')).toBe(true)
    expect(hasPhotoCueWord('the epic picnic was fun')).toBe(false)
    expect(hasPhotoCueWord('topical news')).toBe(false)
    expect(hasPhotoCueWord('hantar gambar kucing')).toBe(true)
    expect(hasPhotoCueWord('有图吗')).toBe(true)
    expect(hasPhotoCueWord('what does a tapir look like')).toBe(true)
    expect(hasPhotoCueWord('how are you today')).toBe(false)
    expect(hasPhotoCueWord('📸 please')).toBe(true)
  })

  it('owns a reply to a bot photo and a follow-up to a recent photo turn', () => {
    expect(photoCue({ text: 'another one', quotesBotPhoto: true, recentPhotoTurn: false })).toBe('photo-reply')
    expect(photoCue({ text: 'try again', quotesBotPhoto: false, recentPhotoTurn: true })).toBe('photo-follow-up')
    expect(photoCue({ text: 'how are you', quotesBotPhoto: false, recentPhotoTurn: false })).toBeUndefined()
  })
})
