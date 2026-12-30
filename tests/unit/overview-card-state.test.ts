import { describe, expect, it } from 'vitest'
import { createAnswerGuard } from '../../site/src/dashboard/answer-guard.js'
import { cardState, standaloneUnits } from '../../site/src/dashboard/card-state.js'
import { setupAction, setupSteps } from '../../site/src/dashboard/setup-progress.js'
import { CoreError, type CoreHealth, core, type SetupProgress, useCoreTransport } from '../../site/src/lib/core.js'

const isEmpty = (rows: number[]) => rows.length === 0

describe('overview card state', () => {
  it('maps each read to exactly one state', () => {
    expect(cardState({}, isEmpty)).toEqual({ status: 'loading' })
    expect(cardState({ data: null }, isEmpty)).toEqual({ status: 'loading' })
    expect(cardState({ data: [1] }, isEmpty)).toEqual({ status: 'ready', data: [1] })
    expect(cardState({ data: [] }, isEmpty)).toEqual({ status: 'empty', data: [] })
  })

  it('separates a refused credential from a silent source', () => {
    const retry = () => undefined
    for (const status of [401, 403])
      expect(cardState({ error: new CoreError(status, 'refused') }, isEmpty, retry)).toEqual({ status: 'denied' })
    for (const error of [new CoreError(503, 'unavailable'), new TypeError('failed'), true])
      expect(cardState({ error }, isEmpty, retry)).toEqual({ status: 'offline', retry })
  })

  it('keeps data a source already answered with', () => {
    expect(cardState({ data: [1], error: 'late failure' }, isEmpty)).toEqual({ status: 'ready', data: [1] })
  })
})

describe('standalone service units', () => {
  const health = (patch: Partial<CoreHealth>): CoreHealth => ({
    status: 'ready',
    version: '0.0.0',
    activeTurns: 0,
    roles: {},
    ...patch
  })
  const hermes = (state: 'connected' | 'disconnected') => ({
    state,
    adapterVersion: null,
    profile: null,
    verifiedAt: null
  })

  it('counts three units, each online only when health proves it', () => {
    expect(standaloneUnits(health({ configuration: 'configured', hermes: hermes('connected') }))).toEqual({
      'AIRA Core': 'active',
      'Reply Model': 'active',
      'WhatsApp Route': 'active'
    })
    expect(
      standaloneUnits(
        health({ status: 'starting', configuration: 'pending_activation', hermes: hermes('disconnected') })
      )
    ).toEqual({ 'AIRA Core': 'inactive', 'Reply Model': 'inactive', 'WhatsApp Route': 'inactive' })
    expect(Object.values(standaloneUnits(health({})))).toEqual(['active', 'inactive', 'inactive'])
  })
})

const answer: SetupProgress = {
  schemaVersion: 1,
  state: 'open',
  completedBy: null,
  milestones: { model: true, whatsapp: true, chat: false, reply: 'none' },
  next: 'chat'
}

describe('setup progress', () => {
  it('refuses a truncated or malformed success', async () => {
    const bodies = [
      '{"schemaVersion":1,',
      '{}',
      JSON.stringify({ ...answer, milestones: undefined }),
      JSON.stringify({ ...answer, next: 'other' }),
      JSON.stringify({ ...answer, milestones: { ...answer.milestones, reply: 'read' } })
    ]
    for (const body of bodies) {
      useCoreTransport(async () => new Response(body, { status: 200 }))
      await expect(core.setup()).rejects.toMatchObject({ code: 'setup_unavailable' })
      await expect(core.confirmSetup()).rejects.toMatchObject({ code: 'setup_unavailable' })
    }
    useCoreTransport(async () => new Response(JSON.stringify(answer), { status: 200 }))
    await expect(core.setup()).resolves.toEqual(answer)
  })

  it('requires next to be the first unfinished milestone', async () => {
    const done = { model: true, whatsapp: true, chat: true, reply: 'sent' as const }
    for (const [milestones, next] of [
      [{ ...done, model: false }, 'confirm'],
      [{ ...done, whatsapp: false }, 'chat'],
      [{ ...done, reply: 'none' as const }, 'confirm'],
      [done, 'reply']
    ] as const) {
      useCoreTransport(async () => new Response(JSON.stringify({ ...answer, milestones, next }), { status: 200 }))
      await expect(core.setup()).rejects.toMatchObject({ code: 'setup_unavailable' })
    }
  })

  it('names a skipped setup instead of claiming the owner received a reply', () => {
    const steps = setupSteps({ ...answer, state: 'complete', completedBy: 'existing', next: null })
    expect(steps.map((step) => step.label)).not.toContain('Reply Received')
    expect(steps.at(-1)).toMatchObject({ label: 'Setup Skipped Because AIRA Was Already in Use', done: null })
    expect(setupSteps({ ...answer, state: 'complete', completedBy: 'owner' }).at(-1)).toMatchObject({
      label: 'Reply Received',
      done: true
    })
  })

  it('asks for a first message while there is no chat', () => {
    expect(setupAction(answer, true)).toBe('Message the Bot First, Then Enable the Chat with a Character')
    expect(setupAction(answer, false)).toBe('Enable a Chat with a Character')
  })
})

describe('answer order', () => {
  it('drops an older read, and any read that a write overtook', () => {
    const guard = createAnswerGuard()
    const older = guard.read()
    const newer = guard.read()
    expect(newer()).toBe(true)
    expect(older()).toBe(false)
    const before = guard.read()
    const written = guard.write()
    const during = guard.read()
    expect(during()).toBe(false)
    written()
    expect(before()).toBe(false)
    expect(during()).toBe(false)
    expect(guard.read()()).toBe(true)
  })
})
