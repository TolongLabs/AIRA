import { describe, expect, it } from 'vitest'
import { createAnswerGuard } from '../../site/src/dashboard/answer-guard.js'
import {
  boundStatus,
  capabilities,
  cardModel,
  conflicts,
  differences,
  editMedia,
  editRole,
  followDraft,
  formRole,
  priceProblem,
  rebaseDraft,
  saveBody,
  saveProblem,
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

  it('moves a draft onto a newer revision when the other session changed other roles only', () => {
    const mine = editRole(seedDraft(state()), 'main', { effort: 'low' })
    const next = state({
      savedRevision: 'revision-two',
      saved: { main: target, fallback: { ...target, model: 'their-backup' }, media: null }
    })
    expect(followDraft(mine, next)).toBe(mine)
    expect(conflicts(mine, next)).toEqual([])
    const body = saveBody(rebaseDraft(mine, next), next)
    expect(body.expectedRevision).toBe('revision-two')
    expect(body.main).toMatchObject({ effort: 'low' })
    expect(body.fallback).toMatchObject({ model: 'their-backup' })
  })

  const media = { provider: 'gemini' as const, model: 'fixture-gemini', credentialConfigured: true }
  const both = { main: target, fallback: { ...target, model: 'backup' }, media }
  const without = { main: target, fallback: null, media: null }

  it('never recreates or removes a role that both sessions changed', () => {
    const read = state({ saved: both })
    const mine = editMedia(editRole(seedDraft(read), 'fallback', { effort: 'low' }), { model: 'other-gemini' })
    const gone = state({ savedRevision: 'revision-two', saved: without })
    expect(conflicts(mine, gone)).toEqual(['Fallback Model', 'Media Model'])

    const off = editMedia(editRole(seedDraft(read), 'fallback', { enabled: false }), { enabled: false })
    const changed = state({
      savedRevision: 'revision-two',
      saved: { main: target, fallback: { ...target, model: 'their-backup' }, media: { ...media, model: 'theirs' } }
    })
    expect(conflicts(off, changed)).toEqual(['Fallback Model', 'Media Model'])
  })

  it('never combines a typed key with a target the owner did not see', () => {
    const next = state({
      savedRevision: 'revision-two',
      saved: { main: { ...target, baseUrl: 'http://127.0.0.1:9/v1' }, fallback: null, media: null }
    })
    expect(conflicts(seedDraft(state()), next, { main: true })).toEqual(['Primary Model'])
    expect(differences(seedDraft(state()), next, { main: true })).toEqual([
      { role: 'Primary Model', fields: ['API endpoint', 'New key'] }
    ])
  })

  it('names a changed key presence without any key', () => {
    const next = state({
      savedRevision: 'revision-two',
      saved: { main: { ...target, credentialConfigured: false }, fallback: null, media: null }
    })
    expect(differences(seedDraft(state()), next)).toEqual([{ role: 'Primary Model', fields: ['Saved key'] }])
  })

  it('tells what changed beneath a role that this draft switches off', () => {
    const fallback = { ...target, model: 'backup' }
    const both = state({ saved: { main: target, fallback, media: null } })
    const next = state({
      savedRevision: 'revision-two',
      saved: { main: target, fallback: { ...fallback, baseUrl: 'http://127.0.0.1:9/v1', usdPerMTokIn: 9 }, media: null }
    })
    const [entry] = differences(editRole(seedDraft(both), 'fallback', { enabled: false }), next)
    expect(entry?.fields).toHaveLength(3)
    expect(entry?.fields).toEqual(expect.arrayContaining(['On or off', 'API endpoint']))
  })

  it('names what another session changed beneath a switched-off role whose model ID was cleared', () => {
    const fallback = { ...target, model: 'backup' }
    const media = { provider: 'gemini' as const, model: 'watcher', credentialConfigured: true }
    const both = state({ saved: { main: target, fallback, media } })
    const next = state({
      savedRevision: 'revision-two',
      saved: {
        main: target,
        fallback: { ...fallback, baseUrl: 'http://127.0.0.1:9/v1' },
        media: { ...media, model: 'their-watcher' }
      }
    })
    let mine = editRole(seedDraft(both), 'fallback', { model: '', enabled: false })
    mine = editMedia(mine, { model: '', enabled: false })
    expect(differences(mine, next)).toEqual([
      { role: 'Fallback Model', fields: ['On or off', 'API endpoint'] },
      { role: 'Media Model', fields: ['On or off', 'Model ID'] }
    ])
  })

  it('keeps an explicit image choice for a new target that equals the old one', () => {
    let mine = editRole(seedDraft(state()), 'main', { model: 'other' })
    mine = editRole(mine, 'main', { imageInput: true })
    const next = state({
      savedRevision: 'revision-two',
      saved: { main: target, fallback: { ...target, model: 'backup' }, media: null }
    })
    expect(saveBody(rebaseDraft(mine, next), next).main).toMatchObject({ model: 'other', imageInput: true })
  })

  it('keeps the last valid baseline and refuses to save over an invalid readback', () => {
    const read = state({ saved: both })
    const mine = editRole(seedDraft(read), 'main', { effort: 'low' })
    const invalid = state({ configuration: 'invalid', saved: null, applied: null })
    const kept = followDraft(mine, invalid)
    expect(saveProblem(kept, invalid)).toMatch(/cannot be read/)
    expect(saveBody(followDraft(kept, read), read)).toEqual(saveBody(mine, read))
    expect(saveBody(kept, read).fallback).toMatchObject({ model: 'backup' })
  })

  it('refuses to save once an offered capability has disappeared', () => {
    const offered = capabilities(state())
    const draft = seedDraft(state())
    expect(saveProblem(draft, state(), { offered })).toBeNull()
    for (const older of [state({ optionalRoles: undefined }), state({ supportsImageInput: undefined })])
      expect(saveProblem(draft, older, { offered })).toMatch(/older core/)
  })

  it('asks what happens to a saved key before it goes to another endpoint', () => {
    const moved = editRole(seedDraft(state()), 'main', { baseUrl: 'http://127.0.0.1:9/v1' })
    expect(saveProblem(moved, state())).toMatch(/saved key of the primary model/)
    expect(saveProblem(moved, state(), { typed: { main: true } })).toBeNull()
    expect(saveProblem(editRole(moved, 'main', { clearKey: true }), state())).toBeNull()
    const kept = editRole(moved, 'main', { keepKey: true })
    expect(saveProblem(kept, state())).toBeNull()
    // The choice was for that endpoint only.
    expect(saveProblem(editRole(kept, 'main', { provider: 'anthropic' }), state())).not.toBeNull()
  })

  it('counts a typed key as an edit of an empty role and submits no incomplete target', () => {
    const read = state({ saved: { main: null, fallback: null, media: null }, applied: null, appliedRevision: null })
    const draft = seedDraft(read)
    expect(saveBody(draft, read).main).toBeNull()
    expect(saveBody(draft, read, { main: 'fixture-key' }).main).not.toBeNull()
    expect(saveProblem(draft, read, { typed: { main: true } })).toMatch(/model ID and an endpoint for the primary/)
    expect(saveProblem(seedDraft(empty), empty)).toMatch(/model ID and an endpoint for the primary/)
    const off = editRole(seedDraft(state()), 'fallback', { enabled: true })
    expect(saveProblem(off, state())).toMatch(/model ID and an endpoint for the fallback/)
  })

  it('refuses an enabled media model without a model ID', () => {
    const draft = editMedia(seedDraft(state()), { enabled: true })
    expect(saveProblem(draft, state(), { typed: { media: true } })).toBe(
      'Enter a model ID for the media model before saving.'
    )
  })

  it('keeps the complete baseline while an offered role is missing, and judges conflicts against it', () => {
    const read = state({ saved: both, applied: both })
    const mine = editMedia(seedDraft(read), { enabled: false })
    const offered = capabilities(read)
    const older = state({
      optionalRoles: undefined,
      saved: { main: target, fallback: both.fallback },
      applied: { main: target, fallback: both.fallback }
    })
    const kept = followDraft(mine, older, offered)
    expect(kept).toBe(mine)
    const next = state({
      savedRevision: 'revision-two',
      saved: { ...both, fallback: { ...target, model: 'their-backup' } }
    })
    expect(conflicts(kept, next)).toEqual([])
    expect(saveBody(rebaseDraft(kept, next), next).media).toBeNull()
    const theirs = state({ savedRevision: 'revision-two', saved: { ...both, media: { ...media, model: 'theirs' } } })
    expect(conflicts(kept, theirs)).toEqual(['Media Model'])
  })

  it('clears the untouched recommended endpoint when the owner leaves Anthropic', () => {
    const draft = editRole(seedDraft(empty), 'main', { provider: 'openai-compatible' })
    expect(formRole(draft, 'main').baseUrl).toBe('')
    expect(formRole(editRole(draft, 'main', { provider: 'anthropic' }), 'main').baseUrl).toBe(
      'https://api.anthropic.com'
    )
    const typed = editRole(seedDraft(empty), 'main', { baseUrl: 'https://models.invalid' })
    expect(formRole(editRole(typed, 'main', { provider: 'openai-compatible' }), 'main').baseUrl).toBe(
      'https://models.invalid'
    )
  })
})

describe('standalone save state', () => {
  const idle = { applying: false, timedOut: false }
  it('names an invalid store revision as recorded, running only when health says so', () => {
    const invalid = state({ configuration: 'invalid', saved: null, applied: null })
    expect(saveState(invalid, idle)?.running).toBe(
      'Last recorded applied revision revision-one. The core has not confirmed that it runs.'
    )
    expect(saveState(invalid, { ...idle, runs: true })?.running).toBe(
      'Last recorded applied revision revision-one. The core confirms that it still runs.'
    )
  })
  it('claims no knowledge of what runs when the applied revision cannot be read', () => {
    const unread = state({
      configuration: 'invalid',
      savedRevision: null,
      appliedRevision: null,
      saved: null,
      applied: null
    })
    expect(saveState(unread, idle)?.running).toBe(
      'The saved state cannot be read, so it is not known which revision runs.'
    )
  })
  it('claims no running revision from a readback that is in doubt', () => {
    const none = state({ savedRevision: 'revision-two', appliedRevision: null, applied: null })
    expect(saveState(none, { ...idle, timedOut: true })?.running).toBe('Which revision runs now is not known.')
    expect(saveState(state(), { ...idle, unconfirmed: true })?.running).toBe(
      'Last confirmed applied revision revision-one. Which revision runs now is not known.'
    )
  })
  it('puts doubt above a pending activation', () => {
    const pending = state({ savedRevision: 'revision-two', activation: 'requested' })
    expect(saveState(pending, { ...idle, unconfirmed: true })?.word).toBe('Unknown')
  })
  it('puts an expired deadline above a cached success', () => {
    expect(saveState(state(), { ...idle, timedOut: true })?.word).toBe('Unknown')
  })
  it('shows Unknown for a timed-out retry and for a state no readback confirms', () => {
    const failed = state({ savedRevision: 'revision-two', lastFailure: 'activation_failed' })
    expect(saveState(failed, { ...idle, timedOut: true })?.word).toBe('Unknown')
    expect(saveState(state(), { ...idle, unconfirmed: true })?.word).toBe('Unknown')
  })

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
  it('is not Configured when the core runs no model for want of the primary key', () => {
    expect(cardModel(target, false).configured).toBe(false)
  })

  it('shows a status only for the applied revision and the model on the card', () => {
    const role = { role: 'main' as const, model: 'fixture-model', check: { state: 'ok' as const, checkedAt: '' } }
    const status = { revision: 'revision-one', roles: [{ ...role, lastCall: null }] }
    expect(boundStatus(status, state())?.roles).toHaveLength(1)
    expect(boundStatus({ ...status, revision: 'revision-zero' }, state())?.roles).toEqual([])
    expect(boundStatus({ ...status, roles: [{ ...role, model: 'other', lastCall: null }] }, state())?.roles).toEqual([])
    expect(boundStatus(null, state())).toBeNull()
  })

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
