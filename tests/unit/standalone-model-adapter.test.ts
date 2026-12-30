import { describe, expect, it } from 'vitest'
import {
  cardModel,
  createAnswerGuard,
  differences,
  editMedia,
  editRole,
  followDraft,
  formRole,
  priceProblem,
  rebaseDraft,
  saveBody,
  saveState,
  seedDraft
} from '../../site/src/dashboard/standalone-model-adapter.js'
import type { StandaloneConfigState, StandaloneModelTarget } from '../../site/src/lib/core.js'

// The pure mapping of the standalone adapter (docs/trd/dashboard-state.md#shared-model-editor).

const target: StandaloneModelTarget = {
  provider: 'openai-compatible',
  model: 'fixture-model',
  baseUrl: 'http://127.0.0.1:12345/v1',
  effort: '',
  deepEffort: '',
  usdPerMTokIn: 1,
  usdPerMTokOut: 2,
  usdPerMTokCached: 0,
  imageInput: true,
  credentialConfigured: true
}
const state = (patch: Partial<StandaloneConfigState> = {}): StandaloneConfigState => ({
  schemaVersion: 1,
  optionalRoles: ['media'],
  supportsImageInput: true,
  configuration: 'configured',
  savedRevision: 'revision-one',
  appliedRevision: 'revision-one',
  activation: 'idle',
  lastFailure: null,
  saved: { main: target, fallback: null, media: null },
  applied: { main: target, fallback: null, media: null },
  ...patch
})
const empty = state({ configuration: 'setup_required', savedRevision: null, appliedRevision: null, saved: null })

describe('standalone draft', () => {
  it('preselects Anthropic with its public endpoint on a first setup and keeps the fallback off', () => {
    const draft = seedDraft(empty)
    expect(formRole(draft, 'main')).toMatchObject({
      enabled: true,
      provider: 'anthropic',
      model: '',
      baseUrl: 'https://api.anthropic.com'
    })
    expect(formRole(draft, 'fallback').enabled).toBe(false)
    const body = saveBody(editRole(draft, 'main', { model: ' fixture-model ' }), empty, { main: 'fixture-key' })
    expect(body).toEqual({
      expectedRevision: null,
      main: {
        provider: 'anthropic',
        model: 'fixture-model',
        baseUrl: 'https://api.anthropic.com',
        effort: '',
        deepEffort: '',
        usdPerMTokIn: 0,
        usdPerMTokOut: 0,
        usdPerMTokCached: 0,
        apiKey: 'fixture-key'
      },
      fallback: null,
      media: null
    })
  })

  it('keeps an unknown saved provider and sends the other roles as they were read', () => {
    const read = state({ saved: { main: { ...target, provider: 'fixture-provider' }, fallback: null } })
    const body = saveBody(seedDraft(read), read)
    expect(body.main?.provider).toBe('fixture-provider')
    expect(body.main).not.toHaveProperty('credentialConfigured')
    expect(body.main).not.toHaveProperty('apiKey')
    expect(body).not.toHaveProperty('media')
  })

  it('sends an explicit clear, a fallback switch and a media edit', () => {
    let draft = editRole(seedDraft(state()), 'main', { clearKey: true })
    draft = editRole(draft, 'fallback', { enabled: true, model: 'backup' })
    draft = editMedia(draft, { enabled: true, model: 'fixture-gemini' })
    const body = saveBody(draft, state(), { main: 'ignored', media: 'fixture-media-key' })
    expect(body.main?.apiKey).toBeNull()
    expect(body.fallback).toMatchObject({ provider: 'anthropic', model: 'backup' })
    expect(body.media).toEqual({ provider: 'gemini', model: 'fixture-gemini', apiKey: 'fixture-media-key' })
    expect(saveBody(editRole(draft, 'fallback', { enabled: false }), state()).fallback).toBeNull()
  })

  it('drops an explicit image choice when the target changes and restores the saved one with the target', () => {
    let draft = editRole(seedDraft(state()), 'main', { imageInput: false })
    draft = editRole(draft, 'main', { model: 'other' })
    expect(formRole(draft, 'main').imageInput).toBeUndefined()
    expect(saveBody(draft, state()).main).not.toHaveProperty('imageInput')
    draft = editRole(draft, 'main', { model: 'fixture-model' })
    expect(formRole(draft, 'main').imageInput).toBe(true)
  })

  it('checks only the prices the owner changed', () => {
    const read = state({ saved: { main: { ...target, usdPerMTokIn: 1e-7 }, fallback: null } })
    expect(priceProblem(seedDraft(read))).toBeNull()
    expect(saveBody(seedDraft(read), read).main?.usdPerMTokIn).toBe(1e-7)
    expect(priceProblem(editRole(seedDraft(read), 'main', { priceOut: '-1' }))).toBe(
      'main output price must be a number at or above 0.'
    )
  })

  it('keeps a stale draft, names the roles that differ and rebases only the changes of the owner', () => {
    const mine = editRole(editRole(seedDraft(state()), 'main', { effort: 'low' }), 'main', {
      model: 'fixture-model'
    })
    const next = state({
      savedRevision: 'revision-two',
      saved: { main: { ...target, model: 'their-model' }, fallback: { ...target, model: 'their-backup' } }
    })
    expect(followDraft(mine, next)).toBe(mine)
    expect(differences(mine, next)).toEqual([
      { role: 'Primary Model', fields: ['Model ID', 'Normal effort'] },
      { role: 'Fallback Model', fields: ['On or off'] }
    ])
    const rebased = rebaseDraft(mine, next)
    const body = saveBody(rebased, next)
    expect(body.expectedRevision).toBe('revision-two')
    // The model was typed back to what was read, so it is not a change: theirs stays.
    expect(body.main).toMatchObject({ model: 'their-model', effort: 'low' })
    expect(body.fallback).toMatchObject({ model: 'their-backup' })
  })
})

describe('standalone save state', () => {
  const idle = { applying: false, timedOut: false }
  it('claims Active only for an idle readback whose applied revision is the saved one', () => {
    expect(saveState(state(), idle)?.word).toBe('Active')
    expect(saveState(empty, idle)).toBeNull()
    const pending = state({ savedRevision: 'revision-two', configuration: 'pending_activation' })
    expect(saveState(pending, idle)).toMatchObject({ word: 'Saved', running: 'Revision revision-one still runs.' })
    expect(saveState(pending, { ...idle, applying: true })?.word).toBe('Applying')
    expect(saveState({ ...pending, activation: 'starting' }, idle)?.word).toBe('Applying')
    expect(saveState({ ...pending, activation: 'starting' }, { ...idle, timedOut: true })?.word).toBe('Unknown')
    expect(saveState(pending, { ...idle, timedOut: true })?.word).toBe('Unknown')
    expect(saveState({ ...pending, lastFailure: 'activation_failed' }, idle)?.word).toBe('Failed')
    expect(saveState({ ...pending, appliedRevision: null }, idle)?.running).toBe('No revision runs yet.')
  })
})

describe('standalone answers', () => {
  it('never lets an older readback replace a newer readback or write', () => {
    const guard = createAnswerGuard()
    const slow = guard.read()
    const quick = guard.read()
    expect(quick()).toBe(true)
    expect(slow()).toBe(false)
    const before = guard.read()
    const saved = guard.write()
    const during = guard.read()
    expect(during()).toBe(false)
    const lagging = guard.read()
    saved()
    expect(before()).toBe(false)
    expect(lagging()).toBe(false)
    expect(guard.read()()).toBe(true)
  })
})

describe('standalone card', () => {
  it('shows the applied target without any key', () => {
    expect(cardModel(target)).toEqual({
      model: 'fixture-model',
      connection: 'OpenAI-compatible API',
      endpoint: 'http://127.0.0.1:12345',
      effort: 'Provider default',
      deepEffort: 'Provider default',
      credential: 'Saved key',
      configured: true
    })
    expect(cardModel(null)).toMatchObject({ model: 'Not set', connection: 'Not set', configured: false })
  })
})
