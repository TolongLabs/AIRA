import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { loadPhotoEvalSet, type PhotoEvalRaw, summarizePhotoEval } from '../../src/bench/photo-eval.js'

// Replays recorded model outputs of the invented evaluation set (docs/trd/harness.md#web-photo-acceptance).
// The live run is a release check: bun scripts/photo-eval.ts.
const cases = loadPhotoEvalSet()

describe('photo evaluation set', () => {
  it('has the required shape', () => {
    const photo = cases.filter((c) => c.kind === 'photo')
    expect(cases.length).toBeGreaterThanOrEqual(80)
    expect(photo.length).toBeGreaterThanOrEqual(55)
    expect(cases.length - photo.length).toBeGreaterThanOrEqual(25)
    expect(cases.filter((c) => c.heldout).length).toBeGreaterThanOrEqual(Math.floor(cases.length / 3))
    for (const lang of ['en', 'ms', 'zh', 'mixed']) expect(photo.some((c) => c.lang === lang)).toBe(true)
  })

  it.each(['fallback', 'main'])('meets the gates on the recorded %s outputs', (role) => {
    const { raws } = JSON.parse(readFileSync(`evals/recordings/photo-${role}.json`, 'utf8')) as {
      raws: PhotoEvalRaw[]
    }
    const heldout = summarizePhotoEval(cases, raws, 'heldout')
    const all = summarizePhotoEval(cases, raws, 'all')
    expect(heldout.subjectAccuracy).toBeGreaterThanOrEqual(0.9)
    expect(all.nosendSends).toBe(0)
    expect(all.cueRecall).toBeGreaterThanOrEqual(0.98)
    expect(all.denials).toBe(0)
  })
})
