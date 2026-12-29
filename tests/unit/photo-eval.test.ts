import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadPhotoEvalSet, type PhotoEvalRaw, summarizePhotoEval } from '../../src/bench/photo-eval.js'
import { tmpDir } from '../support/tmp.js'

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

  it('measures both model phases even when the wall clock moves backwards', () => {
    const out = tmpDir('aira-clock-')
    const shim = join(out, 'clock.mjs')
    writeFileSync(
      shim,
      'let time = Date.now(); Date.now = () => time -= 1000;\n' +
        'globalThis.fetch = async () => { throw new Error("test model offline") }\n'
    )
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        shim,
        'scripts/photo-eval.ts',
        '--base-url',
        'http://127.0.0.1:1/v1',
        '--limit',
        '1',
        '--out',
        out
      ],
      { env: { PATH: process.env.PATH, LLM_FALLBACK_API_KEY: 'fixture-only' } }
    )
    expect(result.status).toBe(0)
    const file = readdirSync(out).find((path) => path.endsWith('.json'))
    const { raws } = JSON.parse(readFileSync(join(out, file!), 'utf8')) as { raws: PhotoEvalRaw[] }
    expect(raws).toHaveLength(1)
    expect(raws[0]?.decisionMs).toBeGreaterThanOrEqual(0)
    expect(raws[0]?.personaMs).toBeGreaterThanOrEqual(0)
  }, 15000)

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

// No work items or real credentials. The CLI must refuse unsafe discovery even before the first call.
function evaluate(discover: boolean, env: NodeJS.ProcessEnv) {
  const out = tmpDir('aira-budget-')
  const recording = join(out, 'input.json')
  writeFileSync(recording, JSON.stringify({ label: 'fixture', raws: [] }))
  const mode = discover ? ['--discover', '--limit', '0', '--out', out] : ['--rediscover', recording]
  return spawnSync(process.execPath, ['--import', 'tsx', 'scripts/photo-eval.ts', ...mode], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      LLM_FALLBACK_API_KEY: 'fixture-only',
      SERPAPI_API_KEY: 'app-search-fixture',
      EXA_API_KEY: 'app-exa-fixture',
      ...env
    }
  })
}

describe('photo evaluation budget', () => {
  it.each([true, false])(
    'blocks shared search credentials before discovery (new run %s)',
    (discover) => {
      const result = evaluate(
        discover,
        discover ? {} : { AIRA_EVAL_EXA_KEY: ' test-only ', AIRA_EVAL_SERPAPI_KEY: ' app-search-fixture ' }
      )
      expect(result.status).toBe(2)
      expect(result.stderr).toMatch(/^BLOCKED:/)
      expect(result.stderr).toContain('AIRA_EVAL_SERPAPI_KEY')
      expect(result.stderr).toContain('AIRA_EVAL_EXA_KEY')
      expect(result.stderr).not.toMatch(/app-search-fixture|app-exa-fixture|test-only/)
    },
    15000
  )
  it('accepts a separate test budget for an empty recording', () => {
    const result = evaluate(false, { AIRA_EVAL_EXA_KEY: 'separate-test-fixture' })
    expect(result.stderr).not.toContain('separate-test-fixture')
    expect(result.status).toBe(0)
  }, 15000)
})
