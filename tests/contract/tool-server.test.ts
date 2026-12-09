import { describe, expect, it, vi } from 'vitest'
import { createApiRunner } from '../../src/models/api-runner.js'
import { createBreaker } from '../../src/models/breaker.js'
import { createSubscriptionRunner } from '../../src/models/subscription-runner.js'
import {
  createToolServer,
  createTurnToolBudget,
  reserveModelAttempt,
  ToolRunBudget,
  waitForPreparation
} from '../../src/models/tool-server.js'
import { createLogger } from '../../src/records/logger.js'
import type { OfferedTool, TurnContext, TurnRunner } from '../../src/turn/types.js'

const signal = new AbortController().signal
const limits = { maxCallsPerTurn: 3, timeBudgetMs: 100 }
const photo: OfferedTool = {
  schema: { name: 'send_photo', description: 'Fixture', parameters: {} },
  call: async () => ({ ok: false, content: 'Fixture refusal' })
}
const logger = createLogger({ level: 'error', module: 'resolver-test' })

describe('photo phase budget', () => {
  it('allows facts after a direct preparation settles cooperatively on abort', async () => {
    const sharedBudget = createTurnToolBudget({ preparationTimeBudgetMs: 400 })
    const deadline = Date.now() + 400
    const input = { tools: [photo], sharedBudget, signal: AbortSignal.timeout(400), deadline }
    const preparing = new ToolRunBudget({ ...input, phase: 'photo-prepare' }, limits, () => new Date())
    const reservation = preparing.reserve(photo)!
    const work = new Promise<void>((resolve) => {
      reservation.signal.addEventListener('abort', () => setTimeout(resolve, 10), { once: true })
    }).finally(reservation.finish)
    await expect(waitForPreparation(work, reservation.signal)).rejects.toMatchObject({ kind: 'transient' })
    expect(input.signal.aborted).toBe(false)
    await preparing.close()
    expect(sharedBudget).toMatchObject({ photoPhase: 'closed', running: false })
    expect(input.signal.aborted).toBe(false)
    const facts = new ToolRunBudget({ ...input, phase: 'photo-facts' }, limits, () => new Date())
    await facts.close()
  })

  it('keeps facts fenced when preparation ignores abort, even if it settles later', async () => {
    const sharedBudget = createTurnToolBudget({ preparationTimeBudgetMs: 120 })
    const input = { tools: [photo], sharedBudget, signal }
    const preparing = new ToolRunBudget({ ...input, phase: 'photo-prepare' }, limits, () => new Date())
    const reservation = preparing.reserve(photo)!
    let settle!: () => void
    const work = new Promise<void>((resolve) => {
      settle = resolve
    }).finally(reservation.finish)
    await expect(waitForPreparation(work, reservation.signal)).rejects.toMatchObject({ kind: 'transient' })
    const closed = preparing.close()
    expect(() => new ToolRunBudget({ ...input, phase: 'photo-facts' }, limits, () => new Date())).toThrow()
    await closed
    expect(sharedBudget).toMatchObject({ photoPhase: 'unconfirmed', running: false })
    settle()
    await work
    expect(() => new ToolRunBudget({ ...input, phase: 'photo-facts' }, limits, () => new Date())).toThrow()
  }, 1000)

  it('bounds early closure of an unresponsive preparation even without a phase deadline', async () => {
    const sharedBudget = createTurnToolBudget({ preparationTimeBudgetMs: 10_000 })
    const preparing = new ToolRunBudget(
      { tools: [photo], sharedBudget, signal, phase: 'photo-prepare' },
      limits,
      () => new Date()
    )
    const reservation = preparing.reserve(photo)!
    await preparing.close()
    expect(reservation.signal.aborted).toBe(true)
    expect(sharedBudget).toMatchObject({ photoPhase: 'unconfirmed', running: false })
  }, 1000)

  it('prepares a deferred persona call with the original reservation after the factual budget closes', async () => {
    const sharedBudget = createTurnToolBudget({ maxToolCalls: 1 })
    const input = { tools: [photo], sharedBudget, signal }
    const deferred = { ...photo, deferredPhoto: true } as const
    const facts = new ToolRunBudget({ ...input, tools: [deferred], phase: 'photo-facts' }, limits, () => new Date())
    const original = facts.reserve(deferred)!
    expect(original.number).toBe(1)
    original.finish()
    await facts.close()
    expect(sharedBudget.chainLimit).toBe('calls')
    const preparation = new ToolRunBudget(
      {
        ...input,
        phase: 'photo-prepare',
        deferredPhotoCall: original.number
      },
      limits,
      () => new Date()
    )
    const resumed = preparation.reserve(photo)!
    expect(resumed.number).toBe(original.number)
    expect(sharedBudget.toolCalls).toBe(1)
    expect(preparation.reserve(photo)).toBeUndefined()
    resumed.finish()
    await preparation.close()
    expect(sharedBudget.photoPhase).toBe('closed')
  })

  it('fences facts during resolution, then allows preparation and shares call IDs', async () => {
    const sharedBudget = createTurnToolBudget({
      firstTools: ['send_photo', 'lookup'],
      maxModelAttempts: 3,
      factualModelReserve: 1
    })
    const input = { tools: [], sharedBudget, signal }
    const resolving = new ToolRunBudget({ ...input, phase: 'photo-resolve' }, limits, () => new Date())
    expect(sharedBudget.photoPhase).toBe('resolving')
    expect(resolving.reserve(photo)).toBeUndefined()
    expect(() => new ToolRunBudget({ ...input, phase: 'photo-facts' }, limits, () => new Date())).toThrow()
    reserveModelAttempt(sharedBudget, 'photo-resolve')
    reserveModelAttempt(sharedBudget, 'photo-resolve')
    expect(() => reserveModelAttempt(sharedBudget, 'photo-resolve')).toThrow()
    expect(sharedBudget.firstTools).toEqual(['send_photo', 'lookup'])
    await resolving.close()
    expect(sharedBudget.photoPhase).toBe('resolved')
    const preparing = new ToolRunBudget({ ...input, tools: [photo], phase: 'photo-prepare' }, limits, () => new Date())
    const reservation = preparing.reserve(photo)!
    expect(reservation.number).toBe(1)
    preparing.recordResult('fixture:1', { ok: false, content: 'refused', receiptId: 'fixture-1' })
    reservation.finish()
    await preparing.close()
    const lookup = { ...photo, schema: { ...photo.schema, name: 'lookup' } }
    const facts = new ToolRunBudget({ ...input, tools: [lookup], phase: 'photo-facts' }, limits, () => new Date())
    reserveModelAttempt(sharedBudget, 'photo-facts')
    const factual = facts.reserve(lookup)!
    expect(factual.number).toBe(2)
    facts.recordResult('fixture:2', { ok: true, content: 'fixture', receiptId: 'fixture-2' })
    factual.finish()
    await facts.close()
    expect(sharedBudget).toMatchObject({
      photoPhase: 'closed',
      toolCalls: 2,
      modelAttempts: 3,
      resolverAttempts: 2,
      receipts: ['fixture-1', 'fixture-2']
    })
  })
})

describe('subscription resolver without network', () => {
  function fixture(lines: Record<string, unknown>[], closed = true, fallback?: TurnRunner) {
    const sharedBudget = createTurnToolBudget({ firstTools: ['lookup'], maxModelAttempts: 3, factualModelReserve: 1 })
    const toolServer = createToolServer({ limits, logger })
    const fetchMock = vi.fn(
      async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) =>
        new Response(
          [...lines, ...(closed ? [{ type: 'runner_closed' }] : [])].map((line) => JSON.stringify(line)).join('\n')
        )
    )
    const runner = createSubscriptionRunner({
      subscription: { runnerUrl: 'http://127.0.0.1:1', toolServerUrl: 'http://127.0.0.1:2' },
      model: 'fixture',
      effort: 'medium',
      deepEffort: 'high',
      runnerToken: 'fixture-token',
      toolServer,
      breaker: createBreaker({ breakerMs: 1000 }),
      fetch: fetchMock,
      logger,
      fallback
    })
    const input = {
      tools: [],
      system: [],
      messages: [],
      sharedBudget,
      signal,
      phase: 'photo-resolve' as const,
      context: { turnId: 'fixture', deadline: Date.now() + 5000, think: true } as TurnContext,
      validateResolutionText: (text: string) => JSON.parse(text).selected === 'fixture'
    }
    return { runner, input, sharedBudget, fetchMock }
  }

  const result = { type: 'result', subtype: 'success', result: '{"selected":"fixture"}' }
  it('returns actual JSON text after a confirmed close and uses minimal effort', async () => {
    const { runner, input, sharedBudget, fetchMock } = fixture([result])
    expect(await runner.run(input)).toMatchObject({ text: result.result, transport: 'subscription' })
    expect(sharedBudget).toMatchObject({
      photoPhase: 'resolved',
      toolCalls: 0,
      modelAttempts: 1,
      firstTools: ['lookup']
    })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      phase: 'photo-resolve',
      effort: 'low'
    })
  })
  it('routes a malformed closed resolver to API once, preserving the factual reserve', async () => {
    const api = createApiRunner({
      clientFor: () => ({
        async call() {
          return {
            text: result.result,
            model: 'fixture-api',
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 },
            costUsd: 0
          }
        }
      }),
      model: 'fixture-api',
      limits
    })
    const { runner, input, sharedBudget, fetchMock } = fixture([{ ...result, result: '{"wrong":true}' }], true, api)
    expect(await runner.run(input)).toMatchObject({ text: result.result, transport: 'api', role: 'fallback' })
    expect(sharedBudget).toMatchObject({ photoPhase: 'resolved', modelAttempts: 2, resolverAttempts: 2 })
    expect(fetchMock).toHaveBeenCalledOnce()
    const facts = await runner.run({
      ...input,
      phase: 'photo-facts'
    })
    expect(facts.transport).toBe('subscription')
    expect(sharedBudget.modelAttempts).toBe(3)
  })

  it('fails closed on missing child closure, without a factual request', async () => {
    const { runner, input, sharedBudget, fetchMock } = fixture([result], false)
    await expect(runner.run(input)).rejects.toMatchObject({ kind: 'transient' })
    expect(sharedBudget.photoPhase).toBe('unconfirmed')
    await expect(runner.run({ ...input, phase: 'photo-facts' })).rejects.toMatchObject({ kind: 'transient' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })
  it('does not accept a close acknowledgement received after core cancellation', async () => {
    const { runner, input, sharedBudget, fetchMock } = fixture([result])
    const abort = new AbortController()
    fetchMock.mockImplementationOnce(async () => {
      abort.abort()
      return new Response([result, { type: 'runner_closed' }].map((line) => JSON.stringify(line)).join('\n'))
    })
    await expect(runner.run({ ...input, signal: abort.signal })).rejects.toMatchObject({ kind: 'transient' })
    expect(sharedBudget.photoPhase).toBe('unconfirmed')
  })

  it('rejects assistant tool-use blocks even when final JSON is valid', async () => {
    const { runner, input, sharedBudget } = fixture([
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'lookup' }] } },
      result
    ])
    await expect(runner.run(input)).rejects.toMatchObject({ kind: 'malformed' })
    expect(sharedBudget.toolCalls).toBe(0)
  })
})
