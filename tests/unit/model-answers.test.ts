import { describe, expect, it } from 'vitest'
import { core, useCoreTransport } from '../../site/src/lib/core.js'
import { confirmsSave, drawnStatus, isConfigAnswer, isStatusAnswer } from '../../site/src/lib/model-answers.js'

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
const ONE = '11111111-1111-4111-8111-111111111111'
const TWO = '22222222-2222-4222-8222-222222222222'
const pair = { main: target, fallback: null, media: null }
const answer = {
  schemaVersion: 1,
  optionalRoles: ['media'],
  supportsImageInput: true,
  cachedStatus: true,
  configuration: 'configured',
  savedRevision: ONE,
  appliedRevision: ONE,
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
      { ...answer, savedRevision: TWO },
      { ...answer, configuration: 'pending_activation' },
      { ...answer, activation: 'starting' },
      without(answer, 'lastFailure')
    ]
    for (const value of broken) expect(isConfigAnswer(value), JSON.stringify(value)).toBe(false)
  })
})

describe('contradictory answers', () => {
  it('refuses equal revisions with other values and configured without a running primary', () => {
    const moved = { ...pair, main: { ...target, baseUrl: 'http://127.0.0.1:9/v1' } }
    expect(isConfigAnswer({ ...answer, applied: moved })).toBe(false)
    for (const main of [null, { ...target, credentialConfigured: false }]) {
      const none = { ...pair, main }
      expect(isConfigAnswer({ ...answer, saved: none, applied: none })).toBe(false)
    }
  })

  it('refuses a revision id, a target or a state that this core cannot send', () => {
    const keyless = { ...pair, main: { ...target, credentialConfigured: false } }
    const moved = { ...answer, configuration: 'pending_activation', savedRevision: TWO, activation: 'requested' }
    const invalid = { ...answer, configuration: 'invalid', saved: null, applied: null }
    expect(isConfigAnswer(moved)).toBe(true)
    const named = (field: string) => ({ ...pair, main: { ...target, [field]: '' } })
    for (const value of [
      { ...answer, savedRevision: 'a1', appliedRevision: 'a1' },
      ...['provider', 'model', 'baseUrl'].map((field) => ({ ...answer, saved: named(field), applied: named(field) })),
      { ...answer, saved: { ...pair, media: { provider: 'gemini', model: '', credentialConfigured: true } } },
      // setup_required with a primary model that could run.
      { ...answer, configuration: 'setup_required' },
      // pending_activation with nothing saved, and an applied revision without a saved one.
      { ...moved, savedRevision: null, saved: null },
      { ...answer, configuration: 'pending_activation', savedRevision: null, saved: null },
      { ...invalid, activation: 'requested' },
      { ...invalid, saved: pair },
      { ...invalid, savedRevision: 'a1' }
    ])
      expect(isConfigAnswer(value), JSON.stringify(value)).toBe(false)
    expect(isConfigAnswer({ ...answer, configuration: 'setup_required', saved: keyless, applied: keyless })).toBe(true)
    expect(isStatusAnswer({ revision: 'a1', roles: [] })).toBe(false)
  })

  it('confirms a save only when it holds the submitted values', () => {
    const sent = { ...without(target, 'credentialConfigured'), model: 'fixture-model' }
    const state = { ...answer, saved: pair }
    const body = { main: sent, fallback: null }
    expect(confirmsSave(body, state)).toBe(true)
    expect(confirmsSave({ ...body, main: { ...sent, apiKey: 'fixture-key' } }, state)).toBe(true)
    for (const wrong of [
      { ...body, main: { ...sent, effort: 'low' } },
      { ...body, main: { ...sent, imageInput: true } },
      { ...body, main: { ...sent, apiKey: null } },
      { ...body, fallback: sent },
      { ...body, main: null },
      { ...body, media: { provider: 'gemini', model: 'fixture-gemini' } }
    ])
      expect(confirmsSave(wrong, state), JSON.stringify(wrong)).toBe(false)
  })
})

describe('status answers', () => {
  const role = { role: 'main', model: 'fixture-model', check: { state: 'ok', checkedAt: '' }, lastCall: null }
  it('refuses anything the cards could not draw', () => {
    // A host answer that does not say which running settings it is about fits no card.
    const appliedAt = '2026-12-30T00:00:00.000Z'
    expect(isStatusAnswer({ appliedAt, roles: [role] })).toBe(true)
    expect(isStatusAnswer({ roles: [role] })).toBe(false)
    expect(isStatusAnswer({ roles: [role] }, true)).toBe(false)
    expect(isStatusAnswer({ revision: null, roles: [] }, true)).toBe(true)
    expect(isStatusAnswer({ revision: ONE, roles: [] }, true)).toBe(true)
    expect(isStatusAnswer({ revision: 1, roles: [] }, true)).toBe(false)
    expect(isStatusAnswer({ revision: 'one', roles: [] }, true)).toBe(false)
    for (const value of [
      {},
      { roles: {} },
      { roles: [null] },
      { roles: [without(role, 'check')] },
      { roles: [without(role, 'lastCall')] },
      { roles: [{ ...role, check: { state: 'fine', checkedAt: '' } }] },
      { roles: [{ ...role, balance: { remainingUsd: '1' } }] }
    ]) {
      expect(isStatusAnswer({ appliedAt, ...value }), JSON.stringify(value)).toBe(false)
      expect(isStatusAnswer({ revision: ONE, ...value }, true), JSON.stringify(value)).toBe(false)
    }
  })
})

describe('a save answer', () => {
  const sent = without(target, 'credentialConfigured') as Parameters<typeof core.saveStandaloneConfig>[0]['main']
  const save = (answered: object) => {
    useCoreTransport(async () => new Response(JSON.stringify(answered), { status: 200 }))
    return core.saveStandaloneConfig({ expectedRevision: ONE, main: sent, fallback: null })
  }
  const saved = { ...answer, configuration: 'pending_activation', savedRevision: TWO }

  it('counts only as a new revision that is neither applied nor being activated', async () => {
    await expect(save(saved)).resolves.toMatchObject({ savedRevision: TWO })
    for (const [name, wrong] of [
      ['the unchanged revision', { ...saved, savedRevision: ONE, appliedRevision: null, applied: null }],
      ['an already applied revision', { ...answer, savedRevision: TWO, appliedRevision: TWO }],
      ['a revision being activated', { ...saved, activation: 'requested' }]
    ] as const) {
      expect(isConfigAnswer(wrong), name).toBe(true)
      await expect(save(wrong), name).rejects.toMatchObject({ code: 'invalid_answer' })
    }
  })
})

describe('the status a card draws', () => {
  const at = '2026-12-30T00:00:00.000Z'
  const status = { appliedAt: at, roles: [] as never[] }

  it('draws a host status only for the running settings it is about, already in the first frame', () => {
    expect(drawnStatus(status, at, false)).toBe(status)
    expect(drawnStatus(status, '2026-12-31T00:00:00.000Z', false)).toEqual({ roles: [] })
    expect(drawnStatus(null, at, false)).toBeNull()
    // A standalone status is bound to its revision elsewhere.
    expect(drawnStatus(status, 'other', true)).toBe(status)
  })
})
