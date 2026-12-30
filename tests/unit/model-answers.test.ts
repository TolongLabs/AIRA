import { describe, expect, it } from 'vitest'
import { isConfigAnswer, isStatusAnswer } from '../../site/src/lib/model-answers.js'

// One validator for every model configuration and status answer (docs/trd/dashboard-state.md#shared-model-editor).

const target = {
  provider: 'openai-compatible',
  model: 'fixture-model',
  baseUrl: 'http://127.0.0.1:12345/v1',
  effort: '',
  deepEffort: '',
  usdPerMTokIn: 0,
  usdPerMTokOut: 0,
  usdPerMTokCached: 0,
  credentialConfigured: true
}
const pair = { main: target, fallback: null, media: null }
const answer = {
  schemaVersion: 1,
  optionalRoles: ['media'],
  supportsImageInput: true,
  cachedStatus: true,
  configuration: 'configured',
  savedRevision: 'one',
  appliedRevision: 'one',
  activation: 'idle',
  lastFailure: null,
  saved: pair,
  applied: pair
}
const without = (value: object, key: string) => Object.fromEntries(Object.entries(value).filter(([k]) => k !== key))

describe('configuration answers', () => {
  it('accepts the answers of this core, of older cores and of an unreadable store', () => {
    expect(isConfigAnswer(answer)).toBe(true)
    const older = without(without(without(answer, 'optionalRoles'), 'supportsImageInput'), 'cachedStatus')
    expect(isConfigAnswer({ ...older, saved: without(pair, 'media'), applied: without(pair, 'media') })).toBe(true)
    expect(isConfigAnswer({ ...answer, configuration: 'invalid', saved: null, applied: null })).toBe(true)
    expect(
      isConfigAnswer({
        ...answer,
        configuration: 'setup_required',
        savedRevision: null,
        appliedRevision: null,
        saved: null,
        applied: null
      })
    ).toBe(true)
  })

  it('refuses a truncated, partial or inconsistent answer', () => {
    const broken: unknown[] = [
      {},
      null,
      { ...answer, saved: without(pair, 'fallback') },
      { ...answer, saved: { ...pair, main: without(target, 'credentialConfigured') } },
      { ...answer, saved: { ...pair, main: without(target, 'model') } },
      { ...answer, saved: { ...pair, main: { ...target, usdPerMTokOut: '0' } } },
      { ...answer, saved: { ...pair, main: { ...target, usdPerMTokOut: -1 } } },
      { ...answer, saved: without(pair, 'media') },
      { ...answer, saved: null },
      { ...answer, applied: null },
      { ...answer, savedRevision: null },
      { ...answer, savedRevision: 'two' },
      { ...answer, configuration: 'pending_activation' },
      { ...answer, activation: 'starting' },
      without(answer, 'lastFailure')
    ]
    for (const value of broken) expect(isConfigAnswer(value), JSON.stringify(value)).toBe(false)
  })
})

describe('status answers', () => {
  const role = { role: 'main', model: 'fixture-model', check: { state: 'ok', checkedAt: '' }, lastCall: null }
  it('refuses anything the cards could not draw', () => {
    expect(isStatusAnswer({ roles: [role] })).toBe(true)
    expect(isStatusAnswer({ revision: null, roles: [] })).toBe(true)
    for (const value of [
      {},
      { revision: 'one' },
      { roles: {} },
      { roles: [null] },
      { roles: [without(role, 'check')] },
      { roles: [without(role, 'lastCall')] },
      { roles: [{ ...role, check: { state: 'fine', checkedAt: '' } }] },
      { roles: [{ ...role, balance: { remainingUsd: '1' } }] }
    ])
      expect(isStatusAnswer(value), JSON.stringify(value)).toBe(false)
  })
})
