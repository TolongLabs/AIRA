import { describe, expect, it } from 'vitest'
import { createApiRunner } from '../../src/models/api-runner.js'
import { createBreaker } from '../../src/models/breaker.js'
import { createRoutedClient, photoResolverEffort } from '../../src/models/routed-client.js'
import { createTurnToolBudget } from '../../src/models/tool-server.js'
import { type ModelClient, ModelError, type ModelRequest, type ModelResponse } from '../../src/models/types.js'
import { createLogger } from '../../src/records/logger.js'
import { PHOTO_DECISION_TOOL, parsePhotoDecision } from '../../src/turn/photo-decision.js'
import type { OfferedTool, ReplyTarget, TurnContext } from '../../src/turn/types.js'
import { fakeModel, textResponse } from '../support/fake-model.js'
import { tmpStorage } from '../support/tmp.js'

// The API runner: the agent kit's loop on the model seam, with the two chain limits (docs/trd/tools.md).

type Answer = Partial<ModelResponse> | ModelError
const response = (answer: Partial<ModelResponse>): ModelResponse => ({
  text: '',
  toolCalls: [],
  usage: { inputTokens: 7, outputTokens: 3, cachedTokens: 1 },
  costUsd: 0.002,
  model: 'main-model',
  ...answer
})

/** A model that answers from a queue and records what it was asked. The last answer repeats. */
function queueModel(answers: Answer[]): ModelClient & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = []
  return {
    requests,
    async call(request) {
      requests.push(structuredClone(request))
      const answer = answers[Math.min(requests.length, answers.length) - 1] as Answer
      if (answer instanceof ModelError) throw answer
      return response(answer)
    }
  }
}

const call = (id: string, name = 'lookup', args: Record<string, unknown> = { q: id }) => ({ id, name, args })

function lookupTool(log: { args: unknown; callId: string }[] = [], behave?: () => Promise<void> | void): OfferedTool {
  return {
    schema: {
      name: 'lookup',
      description: 'Looks one thing up.',
      parameters: { type: 'object', properties: { q: { type: 'string' } } }
    },
    async call(args, callId) {
      log.push({ args, callId })
      await behave?.()
      return { ok: true, content: JSON.stringify({ found: (args as { q: string }).q }), receiptId: `r_${log.length}` }
    }
  }
}

const context = { turnId: 'turn-1', chat: { chatId: 'c_test' } } as TurnContext
const system = [{ name: 'core' as const, text: 'You are a test character.' }]
const window = [{ role: 'user' as const, content: 'what is the answer?' }]

function run(
  model: ModelClient,
  tools: OfferedTool[] = [],
  overrides: Partial<Parameters<typeof createApiRunner>[0]> = {}
) {
  const runner = createApiRunner({
    clientFor: () => model,
    model: 'main-model',
    limits: { maxCallsPerTurn: 4, timeBudgetMs: 15_000 },
    ...overrides
  })
  return runner.run({ system, messages: window, tools, context, signal: new AbortController().signal })
}

it('uses a verified no-reasoning resolver mode without changing persona effort', () => {
  const fallback = { provider: 'openai-compatible', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', effort: 'high' }
  expect(photoResolverEffort(fallback)).toBe('none')
  expect(fallback.effort).toBe('high')
  expect(photoResolverEffort({ provider: 'anthropic', model: 'fixture', effort: 'medium' })).toBe('')
  expect(photoResolverEffort({ provider: 'openai-compatible', model: 'fixture', effort: 'high' })).toBe('low')
})

describe('the API runner', () => {
  it('resolves with one tool-less JSON step, preserving obligations and returning its text', async () => {
    const model = queueModel([{ text: '{"selected":"fixture"}' }])
    const sharedBudget = createTurnToolBudget({
      firstTools: ['send_photo', 'lookup'],
      maxModelAttempts: 3,
      factualModelReserve: 1
    })
    const runner = createApiRunner({
      clientFor: (_record, _error, effortRoute) => {
        expect(effortRoute).toBe('normal')
        return model
      },
      model: 'main-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 },
      params: { response_format: { type: 'json_object' }, max_tokens: 5000 }
    })
    const input = {
      system,
      messages: window,
      tools: [],
      context: { ...context, think: true, deadline: Date.now() + 5000 },
      signal: new AbortController().signal,
      sharedBudget,
      phase: 'photo-resolve' as const,
      validateResolutionText: (text: string) => JSON.parse(text).selected === 'fixture'
    }
    const result = await runner.run(input)
    expect(result.text).toBe('{"selected":"fixture"}')
    expect(model.requests).toHaveLength(1)
    expect(model.requests[0]).toMatchObject({ tools: [], params: { max_tokens: 300 } })
    expect(model.requests[0]?.params).not.toHaveProperty('response_format')
    expect(sharedBudget).toMatchObject({
      photoPhase: 'resolved',
      firstTools: ['send_photo', 'lookup'],
      toolCalls: 0,
      modelAttempts: 1,
      resolverAttempts: 1
    })
    await expect(runner.run(input)).rejects.toMatchObject({ kind: 'transient' })
  })

  it('rejects resolver tools and unsolicited tool calls without executing them', async () => {
    const model = queueModel([{ text: '{}', toolCalls: [call('bad')] }])
    const sharedBudget = createTurnToolBudget()
    const log: { args: unknown; callId: string }[] = []
    const runner = createApiRunner({
      clientFor: () => model,
      model: 'main-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
    })
    const input = {
      system,
      messages: window,
      tools: [],
      context: { ...context, deadline: Date.now() + 5000 },
      signal: new AbortController().signal,
      sharedBudget,
      phase: 'photo-resolve' as const
    }
    await expect(runner.run({ ...input, tools: [lookupTool(log)] })).rejects.toMatchObject({ kind: 'malformed' })
    expect(model.requests).toHaveLength(0)
    await expect(runner.run(input)).rejects.toMatchObject({ kind: 'malformed' })
    expect(log).toEqual([])
    expect(sharedBudget.toolCalls).toBe(0)
    expect(model.requests).toHaveLength(1)
  })

  describe('forced photo resolution', () => {
    const forcedTool = PHOTO_DECISION_TOOL
    const forcedCall = call('resolution', forcedTool.name, { wants_photo: true, subject: 'Shoebill', count: 1 })
    const resolutionInput = () => ({
      system,
      messages: window,
      tools: [],
      context: { ...context, deadline: Date.now() + 5000 },
      signal: new AbortController().signal,
      sharedBudget: createTurnToolBudget(),
      phase: 'photo-resolve' as const,
      forcedTool,
      validateResolutionText: (text: string) => parsePhotoDecision(text) !== undefined
    })

    it('returns the forced call arguments without executing any tool', async () => {
      const model = queueModel([{ text: 'ignored text', toolCalls: [forcedCall] }])
      const runner = createApiRunner({
        clientFor: () => model,
        model: 'main',
        limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
      })
      const input = resolutionInput()
      const result = await runner.run(input)
      expect(result.text).toBe(JSON.stringify(forcedCall.args))
      expect(model.requests).toHaveLength(1)
      expect(model.requests[0]?.tools).toEqual([forcedTool])
      expect(model.requests[0]?.toolChoice).toEqual({ name: forcedTool.name })
      expect(input.sharedBudget.toolCalls).toBe(0)
      expect(result.receipts).toEqual([])
    })

    it.each(['malformed', 'transient', 'refusal', 'budget'] as const)(
      'preserves one fallback attempt when primary fails with %s',
      async (kind) => {
        const main = queueModel([new ModelError(kind, 'primary fixture failure')])
        const fallback = queueModel([{ toolCalls: [forcedCall] }])
        const breaker = createBreaker({ breakerMs: 60_000 })
        const storage = tmpStorage()
        const runner = createApiRunner({
          clientFor: (onCall, onSpendError, _think, pin, deadline, beforeRetry, phase, validateResolutionText, tool) =>
            createRoutedClient({
              main: { client: main, model: 'main' },
              fallback: { client: fallback, model: 'fallback' },
              breaker,
              storage,
              transport: 'api',
              config: { llm: { maxRetries: 0, monthlyBudgetUsd: 50 } },
              onCall,
              onSpendError,
              pin,
              deadline,
              beforeRetry,
              phase,
              validateResolutionText,
              forcedTool: tool
            }),
          model: 'main',
          limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
        })
        const input = resolutionInput()
        const output = await runner.run(input)
        expect(output.text).toBe(JSON.stringify(forcedCall.args))
        expect(output.calls.map(({ role, failureKind }) => [role, failureKind])).toEqual([
          ['main', kind],
          ['fallback', undefined]
        ])
        expect(main.requests).toHaveLength(1)
        expect(fallback.requests).toHaveLength(1)
        expect(input.sharedBudget.resolverAttempts).toBe(2)
      }
    )

    it.each([
      { scenario: 'no call', toolCalls: [] },
      { scenario: 'a different name', toolCalls: [call('other', 'other', forcedCall.args)] },
      { scenario: 'two calls', toolCalls: [forcedCall, { ...forcedCall, id: 'second' }] },
      { scenario: 'rejected arguments', toolCalls: [call('invalid', forcedTool.name)] }
    ])('records a malformed resolution with $scenario', async ({ toolCalls }) => {
      const model = queueModel([{ text: JSON.stringify(forcedCall.args), toolCalls }])
      const storage = tmpStorage()
      const records: string[] = []
      const runner = createApiRunner({
        clientFor: (onCall, _error, _think, _route, deadline, beforeRetry, phase, validateResolutionText, forcedTool) =>
          createRoutedClient({
            main: { client: model, model: 'main' },
            config: { llm: { maxRetries: 0, monthlyBudgetUsd: 50 } },
            storage,
            transport: 'api',
            breaker: createBreaker({ breakerMs: 1000 }),
            deadline,
            beforeRetry,
            phase,
            validateResolutionText,
            forcedTool,
            onCall
          }),
        model: 'main',
        limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
      })
      await expect(
        runner.run({ ...resolutionInput(), onCall: (record) => records.push(record.failureKind ?? 'ok') })
      ).rejects.toMatchObject({ kind: 'malformed', message: 'invalid photo resolution' })
      expect(records).toEqual(['malformed'])
      expect(model.requests).toHaveLength(1)
    })

    it('rejects a forced tool outside the resolver phase', async () => {
      const model = queueModel([{ text: 'reply' }])
      const runner = createApiRunner({
        clientFor: () => model,
        model: 'main',
        limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
      })
      await expect(runner.run({ ...resolutionInput(), phase: 'photo-facts' })).rejects.toMatchObject({
        kind: 'malformed',
        message: 'forced tool needs the photo-resolve phase'
      })
      expect(model.requests).toHaveLength(0)
    })
  })

  it.each([0, 50])('falls back on invalid resolver schema only when credit permits (%s)', async (monthlyBudgetUsd) => {
    const main = queueModel([{ text: '{"wrong":true}' }, { text: 'Factual reply.' }])
    const fallback = queueModel([{ text: '{"selected":"fixture"}' }])
    const storage = tmpStorage()
    const sharedBudget = createTurnToolBudget({ maxModelAttempts: 3, factualModelReserve: 1 })
    const runner = createApiRunner({
      clientFor: (onCall, _error, _think, _route, deadline, beforeRetry, phase, validateResolutionText) =>
        createRoutedClient({
          main: { client: main, model: 'main-model' },
          fallback: { client: fallback, model: 'fallback-model' },
          config: { llm: { maxRetries: 0, monthlyBudgetUsd: monthlyBudgetUsd || 0.001 } },
          storage,
          transport: 'api',
          breaker: createBreaker({ breakerMs: 1000 }),
          deadline,
          beforeRetry,
          phase,
          validateResolutionText,
          onCall
        }),
      model: 'main-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
    })
    const input = {
      system,
      messages: window,
      tools: [],
      context: { ...context, deadline: Date.now() + 5000 },
      signal: new AbortController().signal,
      sharedBudget,
      phase: 'photo-resolve' as const,
      validateResolutionText: (text: string) => JSON.parse(text).selected === 'fixture'
    }
    const result = runner.run(input)
    if (!monthlyBudgetUsd) {
      await expect(result).rejects.toMatchObject({ kind: 'budget' })
      expect(fallback.requests).toHaveLength(0)
      expect(sharedBudget.modelAttempts).toBe(1)
      const deniedBudget = createTurnToolBudget({ maxModelAttempts: 3, factualModelReserve: 1 })
      await expect(runner.run({ ...input, sharedBudget: deniedBudget })).rejects.toMatchObject({ kind: 'budget' })
      expect(deniedBudget.modelAttempts).toBe(0)
    } else {
      expect(await result).toMatchObject({ text: '{"selected":"fixture"}', role: 'fallback' })
      expect(fallback.requests).toHaveLength(1)
      expect(sharedBudget.modelAttempts).toBe(2)
      const facts = await runner.run({
        ...input,
        phase: 'photo-facts'
      })
      expect(facts.text).toBe('Factual reply.')
      expect(sharedBudget.modelAttempts).toBe(3)
      expect(main.requests).toHaveLength(2)
    }
    if (!monthlyBudgetUsd) expect(main.requests).toHaveLength(1)
  })

  it('uses the unused second resolver attempt to repair invalid grounding only when primary was skipped', async () => {
    const main = queueModel([])
    const fallback = queueModel([{ text: '{"subject":"that bird"}' }, { text: '{"subject":"shoebill"}' }])
    const breaker = createBreaker({ breakerMs: 60_000 })
    breaker.open('main')
    const storage = tmpStorage()
    const sharedBudget = createTurnToolBudget({ maxModelAttempts: 3, factualModelReserve: 1 })
    const runner = createApiRunner({
      clientFor: (onCall, onSpendError, _think, pin, deadline, beforeRetry, phase, validateResolutionText) =>
        createRoutedClient({
          main: { client: main, model: 'main' },
          fallback: { client: fallback, model: 'fallback' },
          breaker,
          storage,
          transport: 'api',
          config: { llm: { maxRetries: 0, monthlyBudgetUsd: 50 } },
          onCall,
          onSpendError,
          pin,
          deadline,
          beforeRetry,
          phase,
          validateResolutionText
        }),
      model: 'main',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
    })
    const result = await runner.run({
      system,
      messages: window,
      tools: [],
      context: { ...context, deadline: Date.now() + 5000 },
      signal: new AbortController().signal,
      sharedBudget,
      phase: 'photo-resolve',
      validateResolutionText: (text) => JSON.parse(text).subject === 'shoebill'
    })
    expect(result.text).toBe('{"subject":"shoebill"}')
    expect(main.requests).toHaveLength(0)
    expect(fallback.requests).toHaveLength(2)
    expect(sharedBudget.resolverAttempts).toBe(2)
    expect(result.calls.map((c) => c.failureKind)).toEqual(['malformed', undefined])
  })

  it.each(['rate_limit', 'auth', 'transient'] as const)(
    'handles a resolver %s with no same-role retry',
    async (kind) => {
      const main = queueModel([new ModelError(kind, 'fixture failure')])
      const fallback = queueModel([{ text: '{}' }])
      const breaker = createBreaker({ breakerMs: 60_000 })
      const storage = tmpStorage()
      const sharedBudget = createTurnToolBudget({ maxModelAttempts: 3, factualModelReserve: 1 })
      const runner = createApiRunner({
        clientFor: (onCall, _error, _think, _route, deadline, beforeRetry, phase) =>
          createRoutedClient({
            main: { client: main, model: 'main-model' },
            fallback: { client: fallback, model: 'fallback-model' },
            config: { llm: { maxRetries: 3, monthlyBudgetUsd: 50 } },
            storage,
            transport: 'api',
            breaker,
            deadline,
            beforeRetry,
            phase,
            onCall,
            sleep: async () => {
              throw Error('resolver must not sleep')
            }
          }),
        model: 'main-model',
        limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
      })
      const result = runner.run({
        system,
        messages: window,
        tools: [],
        context: { ...context, deadline: Date.now() + 5000 },
        signal: new AbortController().signal,
        sharedBudget,
        phase: 'photo-resolve'
      })
      if (kind === 'transient') {
        await expect(result).rejects.toMatchObject({ kind })
        expect(fallback.requests).toHaveLength(0)
        expect(sharedBudget.modelAttempts).toBe(1)
        expect(breaker.isOpen('main')).toBe(false)
      } else {
        expect(await result).toMatchObject({ role: 'fallback', text: '{}' })
        expect(fallback.requests).toHaveLength(1)
        expect(sharedBudget.modelAttempts).toBe(2)
        expect(breaker.isOpen('main')).toBe(true)
      }
      expect(main.requests).toHaveLength(1)
    }
  )

  it('settles one photo slot, then uses cumulative limits and fresh call IDs in the factual run', async () => {
    const log: { args: unknown; callId: string }[] = []
    let clock = 0
    const photo = lookupTool(log, () => {
      clock += 150
    })
    photo.schema.name = 'send_photo'
    const weather = lookupTool(log, () => {
      clock += 30
    })
    weather.schema.name = 'weather'
    const model = queueModel([
      { toolCalls: [call('same', 'send_photo'), call('extra', 'send_photo'), call('weather', 'weather')] },
      { toolCalls: [call('same', 'weather'), call('extra', 'send_photo')] },
      { text: 'Sunny.' }
    ])
    const runner = createApiRunner({
      clientFor: () => model,
      model: 'main-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 },
      now: () => new Date(clock)
    })
    const sharedBudget = createTurnToolBudget({
      maxToolCalls: 2,
      preparationTimeBudgetMs: 200,
      firstTools: ['send_photo', 'weather']
    })
    const input = {
      system,
      messages: window,
      tools: [photo, weather],
      context: { ...context, deadline: 10_000 },
      signal: new AbortController().signal,
      sharedBudget
    }
    const preparation = await runner.run({ ...input, tools: [photo], phase: 'photo-prepare' })
    expect(preparation).toMatchObject({ text: '', toolMs: 150, receipts: ['r_1'] })
    expect(sharedBudget.photoPhase).toBe('closed')
    expect(sharedBudget.preparation).toEqual({
      callId: 'turn-1:1',
      ok: true,
      content: '{"found":"same"}',
      receiptId: 'r_1'
    })
    expect(model.requests).toHaveLength(1)
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual(['send_photo'])
    clock += 500 // Intake is outside the tool timer.
    const facts = await runner.run({
      ...input,
      phase: 'photo-facts',
      replyTarget: { transport: preparation.transport, role: preparation.role, model: preparation.model }
    })
    expect(facts).toMatchObject({ text: 'Sunny.', toolMs: 180, receipts: ['r_1', 'r_2'], chainLimit: 'calls' })
    expect(sharedBudget).toMatchObject({ toolCalls: 2, preparationToolMs: 150, factualToolMs: 30 })
    expect(model.requests.slice(1).map((r) => r.tools.map((t) => t.name))).toEqual([['weather'], []])
    expect(log.map((t) => t.callId)).toEqual(['turn-1:1', 'turn-1:2'])
  })

  it('fails closed if a preparation handler ignores its independent time allowance', async () => {
    const photo = lookupTool([], () => new Promise<void>(() => {}))
    photo.schema.name = 'send_photo'
    const model = queueModel([{ toolCalls: [call('photo', 'send_photo')] }])
    const runner = createApiRunner({
      clientFor: () => model,
      model: 'main-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
    })
    const sharedBudget = createTurnToolBudget({ preparationTimeBudgetMs: 10 })
    const input = {
      system,
      messages: window,
      tools: [photo],
      context: { ...context, deadline: Date.now() + 5000 },
      sharedBudget,
      signal: new AbortController().signal
    }
    await expect(runner.run({ ...input, phase: 'photo-prepare' })).rejects.toMatchObject({ kind: 'transient' })
    expect(sharedBudget).toMatchObject({ photoPhase: 'unconfirmed', toolCalls: 1 })
    await expect(runner.run({ ...input, phase: 'photo-facts' })).rejects.toMatchObject({ kind: 'transient' })
  }, 1000)

  it('closes preparation after early prose and permanently withdraws it from facts', async () => {
    const photoLog: { args: unknown; callId: string }[] = []
    const photo = lookupTool(photoLog)
    photo.schema.name = 'send_photo'
    const model = queueModel([
      { text: 'Which driver?' },
      { text: 'No confirmed result.', toolCalls: [call('stale', 'send_photo')] }
    ])
    const runner = createApiRunner({
      clientFor: () => model,
      model: 'main-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
    })
    const sharedBudget = createTurnToolBudget({ firstTools: ['send_photo'] })
    const input = {
      system,
      messages: window,
      tools: [photo],
      context: { ...context, deadline: Date.now() + 5_000 },
      signal: new AbortController().signal,
      sharedBudget
    }
    expect((await runner.run({ ...input, phase: 'photo-prepare' })).text).toBe('')
    expect(sharedBudget.photoPhase).toBe('closed')
    await expect(runner.run({ ...input, phase: 'photo-prepare' })).rejects.toMatchObject({ kind: 'transient' })
    await expect(runner.run(input)).rejects.toMatchObject({ kind: 'transient' })
    const facts = await runner.run({ ...input, phase: 'photo-facts' })
    expect(facts.text).toBe('No confirmed result.')
    expect(model.requests[1]?.tools).toEqual([])
    expect(photoLog).toEqual([])
  })

  it('shares physical model attempts, including provider retries, and reserves the factual answer', async () => {
    const model = queueModel([new ModelError('malformed', 'fixture malformed'), { text: 'Verified facts.' }])
    const storage = tmpStorage()
    const runner = createApiRunner({
      clientFor: (onCall, _error, _think, _route, deadline, beforeRetry) =>
        createRoutedClient({
          main: { client: model, model: 'main-model' },
          config: { llm: { maxRetries: 2, monthlyBudgetUsd: 50 } },
          breaker: createBreaker({ breakerMs: 1000 }),
          storage,
          transport: 'api',
          onCall,
          deadline,
          beforeRetry
        }),
      model: 'main-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
    })
    const sharedBudget = createTurnToolBudget({ maxModelAttempts: 2, factualModelReserve: 1 })
    const input = {
      system,
      messages: window,
      tools: [],
      context: { ...context, deadline: Date.now() + 5000 },
      signal: new AbortController().signal,
      sharedBudget
    }
    await expect(runner.run({ ...input, phase: 'photo-prepare' })).rejects.toMatchObject({ kind: 'budget' })
    expect(model.requests).toHaveLength(1)
    expect(sharedBudget.modelAttempts).toBe(1)
    expect((await runner.run({ ...input, phase: 'photo-facts' })).text).toBe('Verified facts.')
    expect(sharedBudget.modelAttempts).toBe(2)
    expect(model.requests).toHaveLength(2)
  })

  it.each(['calls', 'time'] as const)('declares no phase tools at an exhausted %s budget', async (limit) => {
    const photoLog: { args: unknown; callId: string }[] = []
    const photo = lookupTool(photoLog)
    photo.schema.name = 'send_photo'
    const weather = lookupTool(photoLog)
    weather.schema.name = 'weather'
    const model = queueModel([
      { text: 'No tool.', toolCalls: [call('stale', 'send_photo'), call('weather', 'weather')] }
    ])
    const runner = createApiRunner({
      clientFor: () => model,
      model: 'main-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 100 }
    })
    const sharedBudget = createTurnToolBudget({ maxToolCalls: limit === 'calls' ? 0 : 3 })
    if (limit === 'time') {
      sharedBudget.toolMs = 100
      sharedBudget.factualToolMs = 100
      sharedBudget.preparationTimeBudgetMs = 0
    }
    const input = {
      system,
      messages: window,
      tools: [photo, weather],
      context: { ...context, deadline: Date.now() + 5_000 },
      signal: new AbortController().signal,
      sharedBudget
    }
    expect((await runner.run({ ...input, phase: 'photo-prepare' })).chainLimit).toBe(
      limit === 'calls' ? 'calls' : undefined
    )
    expect((await runner.run({ ...input, phase: 'photo-facts' })).chainLimit).toBe(limit)
    expect(model.requests.map((r) => r.tools)).toEqual([[], []])
    expect(photoLog).toEqual([])
  })

  it('carries a refused preparation into facts without another preparation attempt', async () => {
    const photo = {
      ...lookupTool(),
      async call() {
        return { ok: false, content: 'No matching image.' }
      }
    }
    photo.schema.name = 'send_photo'
    const log: { args: unknown; callId: string }[] = []
    const weather = lookupTool(log)
    weather.schema.name = 'weather'
    const model = queueModel([
      { toolCalls: [call('photo', 'send_photo'), call('again', 'send_photo')] },
      { toolCalls: [call('photo', 'send_photo'), call('weather', 'weather')] },
      { text: 'Sunny, no photo.' }
    ])
    const runner = createApiRunner({
      clientFor: () => model,
      model: 'main-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 1000 }
    })
    const sharedBudget = createTurnToolBudget()
    const input = {
      system,
      messages: window,
      tools: [photo, weather],
      context: { ...context, deadline: Date.now() + 5000 },
      signal: new AbortController().signal,
      sharedBudget
    }
    const prep = await runner.run({ ...input, phase: 'photo-prepare' })
    expect(prep.text).toBe('')
    expect(sharedBudget.preparation).toMatchObject({ callId: 'turn-1:1', ok: false, content: 'No matching image.' })
    expect(sharedBudget.toolCalls).toBe(1)
    const facts = await runner.run({
      ...input,
      phase: 'photo-facts',
      replyTarget: { transport: prep.transport, role: prep.role, model: prep.model }
    })
    expect(facts.text).toBe('Sunny, no photo.')
    expect(sharedBudget.toolCalls).toBe(2)
    expect(log.map((t) => t.callId)).toEqual(['turn-1:2'])
  })

  it('sends the prompt blocks, the window and the tool schemas, and returns the reply', async () => {
    const model = queueModel([{ text: 'forty-two' }])
    const result = await run(model, [lookupTool()])
    expect(result).toMatchObject({ text: 'forty-two', model: 'main-model', transport: 'api', receipts: [] })
    expect(result.chainLimit).toBeUndefined()
    expect(model.requests).toHaveLength(1)
    expect(model.requests[0]).toMatchObject({ role: 'main', model: 'main-model', system, messages: window })
    expect(model.requests[0]?.tools).toEqual([lookupTool().schema])
  })

  it('declares a tool at a model step only while it is available then', async () => {
    let available = true
    const log: { args: unknown; callId: string }[] = []
    const tool: OfferedTool = {
      ...lookupTool(log, () => {
        available = false
      }),
      available: () => available
    }
    const model = queueModel([{ toolCalls: [call('a')] }, { text: 'done' }])
    await run(model, [tool])
    expect(model.requests[0]?.tools.map((schema) => schema.name)).toEqual(['lookup'])
    expect(model.requests[1]?.tools).toEqual([])
    expect(log).toHaveLength(1)
  })

  it('runs the tool the model calls and gives the model its result', async () => {
    const log: { args: unknown; callId: string }[] = []
    const model = queueModel([{ toolCalls: [call('a')] }, { text: 'found it' }])
    const result = await run(model, [lookupTool(log)])
    expect(result.text).toBe('found it')
    expect(log).toEqual([{ args: { q: 'a' }, callId: 'turn-1:a' }])
    expect(result.receipts).toEqual(['r_1'])
    // The second request is the same prompt and window, plus the loop's own steps.
    expect(model.requests[1]?.messages).toEqual([
      ...window,
      { role: 'assistant', content: '', toolCalls: [call('a')] },
      { role: 'tool', toolCallId: 'a', name: 'lookup', content: '{"found":"a"}' }
    ])
    expect(model.requests[1]?.system).toEqual(system)
    // Usage and cost are the sum of every model call of the turn.
    expect(result.usage).toEqual({ inputTokens: 14, outputTokens: 6, cachedTokens: 2 })
    expect(result.costUsd).toBeCloseTo(0.004)
  })

  it('runs several calls of one model step', async () => {
    const log: { args: unknown; callId: string }[] = []
    const model = queueModel([{ toolCalls: [call('a'), call('b')] }, { text: 'both found' }])
    const result = await run(model, [lookupTool(log)])
    expect(result.text).toBe('both found')
    expect(log.map((entry) => entry.callId).sort()).toEqual(['turn-1:a', 'turn-1:b'])
    expect(model.requests[1]?.messages.filter((message) => message.role === 'tool')).toHaveLength(2)
  })

  it('ends the chain at the call limit: the tool list is withdrawn and the model answers with what it has', async () => {
    const log: { args: unknown; callId: string }[] = []
    const model = queueModel([
      { toolCalls: [call('1')] },
      { toolCalls: [call('2')] },
      { toolCalls: [call('3')] },
      { toolCalls: [call('4')] },
      { text: 'this is what I have' }
    ])
    const result = await run(model, [lookupTool(log)])
    expect(result).toMatchObject({ text: 'this is what I have', chainLimit: 'calls' })
    expect(log).toHaveLength(4)
    expect(model.requests[3]?.tools).toHaveLength(1)
    expect(model.requests[4]?.tools).toEqual([])
  })

  it('drops a tool call the model makes after the limit', async () => {
    const log: { args: unknown; callId: string }[] = []
    const model = queueModel([
      { toolCalls: [call('1'), call('2'), call('3'), call('4'), call('5')] },
      { text: 'an answer after all', toolCalls: [call('6')] }
    ])
    const result = await run(model, [lookupTool(log)])
    expect(result.text).toBe('an answer after all')
    expect(log.length).toBeLessThanOrEqual(4)
    expect(result.chainLimit).toBe('calls')
  })

  it('ends the chain at the tool time limit', async () => {
    let clock = 0
    const log: { args: unknown; callId: string }[] = []
    const slow = lookupTool(log, () => {
      clock += 9_000
    })
    const model = queueModel([{ toolCalls: [call('1')] }, { toolCalls: [call('2')] }, { text: 'out of time' }])
    const result = await run(model, [slow], { now: () => new Date(clock) })
    expect(result).toMatchObject({ text: 'out of time', chainLimit: 'time' })
    expect(log).toHaveLength(2)
    expect(model.requests[2]?.tools).toEqual([])
  })

  it('keeps the loop alive when a tool throws: the model reads a typed error and logs the cause', async () => {
    const logs: Record<string, unknown>[] = []
    const logger = createLogger({ level: 'warn', module: 'api-test', sink: (line) => logs.push(JSON.parse(line)) })
    const broken: OfferedTool = {
      ...lookupTool(),
      call: async () => {
        throw new Error('a handler bug')
      }
    }
    const model = queueModel([{ toolCalls: [call('a')] }, { text: 'I could not look that up' }])
    const result = await run(model, [broken], { logger })
    expect(result.text).toBe('I could not look that up')
    const toolMessage = model.requests[1]?.messages.at(-1)
    expect(toolMessage).toMatchObject({
      role: 'tool',
      content: '{"ok":false,"outcome":"That did not work this time."}'
    })
    expect(logs).toEqual([
      expect.objectContaining({
        level: 'warn',
        event: 'api_tool_failed',
        turn_id: 'turn-1',
        tool: 'lookup',
        error: expect.objectContaining({ message: 'a handler bug' })
      })
    ])
  })

  it('retries a failed model step with the member message and the tool exchange intact', async () => {
    const requests: ModelRequest[] = []
    const model: ModelClient = {
      async call(request) {
        requests.push(structuredClone(request))
        if (requests.length === 1) return response({ toolCalls: [call('a')] })
        if (requests.length <= 5) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
        return response({ text: 'the answer is 42' })
      }
    }
    const toolCalls: { args: unknown; callId: string }[] = []
    const runner = createApiRunner({
      clientFor: (onCall, _onSpendError, _think, _route, deadline) =>
        createRoutedClient({
          main: { client: model, model: 'main-model' },
          config: { llm: { maxRetries: 2, monthlyBudgetUsd: 50 } },
          breaker: createBreaker({ breakerMs: 1000 }),
          storage: tmpStorage(),
          transport: 'api',
          now: () => new Date(0),
          sleep: async () => {},
          deadline,
          onCall
        }),
      model: 'main-model',
      limits: { maxCallsPerTurn: 4, timeBudgetMs: 15_000 }
    })
    const result = await runner.run({
      system,
      messages: window,
      tools: [lookupTool(toolCalls)],
      context: { ...context, deadline: 4000 },
      signal: new AbortController().signal
    })
    expect(result.text).toBe('the answer is 42')
    expect(requests).toHaveLength(6)
    expect(toolCalls).toHaveLength(1)
    const exchange = [
      { role: 'user', content: 'what is the answer?' },
      { role: 'assistant', content: '', toolCalls: [call('a')] },
      { role: 'tool', toolCallId: 'a', name: 'lookup', content: JSON.stringify({ found: 'a' }) }
    ]
    for (const request of requests.slice(1)) expect(request.messages).toEqual(exchange)
  })

  it.each(['refusal', 'budget', 'auth', 'transient'] as const)(
    'rejects with the %s failure of the model',
    async (kind) => {
      await expect(run(queueModel([new ModelError(kind, `scripted ${kind}`)]))).rejects.toMatchObject({
        name: 'ModelError',
        kind
      })
    }
  )

  it('rejects with the model failure when it comes in the middle of a chain', async () => {
    const model = queueModel([{ toolCalls: [call('a')] }, new ModelError('rate_limit', 'scripted')])
    await expect(run(model, [lookupTool()])).rejects.toMatchObject({ kind: 'rate_limit' })
  })

  it('recovers a malformed post-tool continuation without rerunning the tool', async () => {
    const model = queueModel([
      { toolCalls: [call('found-it')] },
      new ModelError('malformed', 'HTTP 400'),
      { toolCalls: [call('stale')] },
      { text: 'Recovered answer.' }
    ])
    const log: { args: unknown; callId: string }[] = []
    const runner = createApiRunner({
      model: 'main-model',
      clientFor: () => model,
      limits: { maxCallsPerTurn: 1, timeBudgetMs: 15000 }
    })
    const result = await runner.run({
      system,
      messages: window,
      tools: [lookupTool(log)],
      context: { ...context, deadline: Date.now() + 5000 },
      signal: new AbortController().signal
    })
    expect(result.text).toBe('Recovered answer.')
    expect(result.receipts).toEqual(['r_1'])
    expect(log).toHaveLength(1)
    expect(model.requests).toHaveLength(4)
    for (const recovered of model.requests.slice(2)) {
      expect(recovered.tools).toEqual([])
      expect(recovered.messages.at(-1)?.content).toContain('found-it')
      expect(recovered.messages.some((m) => m.role === 'tool')).toBe(false)
    }
  })

  it('cancels a pending recovery without sending another provider request', async () => {
    const abort = new AbortController()
    const model = queueModel([new ModelError('malformed', 'empty continuation')])
    const runner = createApiRunner({
      model: 'main-model',
      clientFor: () => model,
      limits: { maxCallsPerTurn: 1, timeBudgetMs: 15000 },
      logger: createLogger({ level: 'warn', module: 'test', sink: () => abort.abort() })
    })
    const pending = runner.run({
      system,
      messages: window,
      tools: [],
      context: { ...context, deadline: Date.now() + 5000 },
      signal: abort.signal
    })
    await expect(pending).rejects.toMatchObject({ kind: 'transient' })
    expect(model.requests).toHaveLength(1)
  })

  it('does not schedule reply recovery past the turn deadline', async () => {
    const model = queueModel([{ text: ' ' }])
    const runner = createApiRunner({
      model: 'main-model',
      clientFor: () => model,
      limits: { maxCallsPerTurn: 1, timeBudgetMs: 15000 }
    })
    await expect(
      runner.run({
        system,
        messages: window,
        tools: [],
        context: { ...context, deadline: Date.now() + 200 },
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({ kind: 'malformed' })
    expect(model.requests).toHaveLength(1)
  })

  it('treats a reply with no text and no tool call as malformed', async () => {
    await expect(run(queueModel([{ text: '   ' }]))).rejects.toMatchObject({ kind: 'malformed' })
  })

  it('gives every attempt to the turn record through the client it was built with', async () => {
    const runner = createApiRunner({
      clientFor: (onCall) => ({
        async call() {
          onCall({
            role: 'fallback',
            model: 'fallback-model',
            transport: 'api',
            attempt: 1,
            startedAt: new Date(),
            durationMs: 5
          })
          return response({ text: 'from the fallback', model: 'fallback-model' })
        }
      }),
      model: 'main-model',
      limits: { maxCallsPerTurn: 4, timeBudgetMs: 15_000 }
    })
    const result = await runner.run({
      system,
      messages: window,
      tools: [],
      context,
      signal: new AbortController().signal
    })
    expect(result).toMatchObject({ role: 'fallback', model: 'fallback-model' })
    expect(result.calls).toHaveLength(1)
  })

  it('stops when the turn is aborted', async () => {
    const abort = new AbortController()
    const model: ModelClient = {
      call: () =>
        new Promise((_, reject) => {
          abort.signal.addEventListener('abort', () => reject(new ModelError('transient', 'aborted')))
        })
    }
    const runner = createApiRunner({
      clientFor: () => model,
      model: 'm',
      limits: { maxCallsPerTurn: 4, timeBudgetMs: 1000 }
    })
    const running = runner.run({ system, messages: window, tools: [], context, signal: abort.signal })
    setTimeout(() => abort.abort(), 20)
    await expect(running).rejects.toMatchObject({ kind: 'transient' })
  })

  it('uses maxToolCalls per turn when below the ceiling and caps it at the ceiling', async () => {
    const lowLog: { args: unknown; callId: string }[] = []
    const lowModel = queueModel([{ toolCalls: [call('1')] }, { text: 'stopped at one', toolCalls: [call('2')] }])
    const lowRunner = createApiRunner({
      clientFor: () => lowModel,
      model: 'main-model',
      limits: { maxCallsPerTurn: 8, timeBudgetMs: 15_000 }
    })
    const lowResult = await lowRunner.run({
      system,
      messages: window,
      tools: [lookupTool(lowLog)],
      context,
      signal: new AbortController().signal,
      maxToolCalls: 1
    })
    expect(lowResult).toMatchObject({ text: 'stopped at one', chainLimit: 'calls' })
    expect(lowLog).toHaveLength(1)
    expect(lowModel.requests[1]?.tools).toEqual([])

    const capLog: { args: unknown; callId: string }[] = []
    const capModel = queueModel([
      { toolCalls: [call('1')] },
      { toolCalls: [call('2')] },
      { text: 'capped at ceiling', toolCalls: [call('3')] }
    ])
    const capRunner = createApiRunner({
      clientFor: () => capModel,
      model: 'main-model',
      limits: { maxCallsPerTurn: 2, timeBudgetMs: 15_000 }
    })
    const capResult = await capRunner.run({
      system,
      messages: window,
      tools: [lookupTool(capLog)],
      context,
      signal: new AbortController().signal,
      maxToolCalls: 6
    })
    expect(capResult).toMatchObject({ text: 'capped at ceiling', chainLimit: 'calls' })
    expect(capLog).toHaveLength(2)
    expect(capModel.requests[2]?.tools).toEqual([])
  })
})

describe('the reply route of a regeneration', () => {
  const limits = { maxCallsPerTurn: 4, timeBudgetMs: 15_000 }
  const replyTarget = (role: string): ReplyTarget => ({ transport: 'api', role, model: 'fb-m' })
  const request: ModelRequest = { role: 'main', model: 'main-m', system, messages: window, tools: [], params: {} }

  it('asks the client for the route that gave the reply, and for none on a first answer', async () => {
    const routes: unknown[] = []
    const model = queueModel([{ text: 'again' }])
    const runner = createApiRunner({
      clientFor: (_onCall, _onSpendError, _think, route) => {
        routes.push(route)
        return model
      },
      model: 'main-model',
      limits
    })
    const signal = new AbortController().signal
    await runner.run({ system, messages: window, tools: [], context, signal, replyTarget: replyTarget('fallback') })
    await runner.run({ system, messages: window, tools: [], context, signal })
    expect(routes).toEqual([{ role: 'fallback', model: 'fb-m' }, undefined])
  })

  it('refuses a reply route whose role is not one of the routed roles', async () => {
    const model = queueModel([{ text: 'unused' }])
    const runner = createApiRunner({ clientFor: () => model, model: 'main-model', limits })
    const signal = new AbortController().signal
    await expect(
      runner.run({ system, messages: window, tools: [], context, signal, replyTarget: replyTarget('judge') })
    ).rejects.toMatchObject({ kind: 'transient' })
    expect(model.requests).toHaveLength(0)
  })

  const routedConfig = { llm: { maxRetries: 0, monthlyBudgetUsd: 50 } }
  const pinnedClient = (
    pin: { role: 'main' | 'fallback'; model: string },
    main: ModelClient,
    fallback?: ModelClient,
    breaker = createBreaker({ breakerMs: 60_000 })
  ) =>
    createRoutedClient({
      main: { client: main, model: 'main-m' },
      ...(fallback ? { fallback: { client: fallback, model: 'fb-m' } } : {}),
      config: routedConfig,
      breaker,
      storage: tmpStorage(),
      transport: 'api',
      pin
    })

  it('answers only from the pinned role and model', async () => {
    const main = fakeModel([textResponse('from main')])
    const fallback = fakeModel([textResponse('from fallback')])
    const client = pinnedClient({ role: 'fallback', model: 'fb-m' }, main, fallback)
    expect((await client.call(request)).text).toBe('from fallback')
    expect(main.requests).toHaveLength(0)
    expect(fallback.requests[0]).toMatchObject({ role: 'fallback', model: 'fb-m' })
  })

  it('fails on the pinned target instead of moving to another', async () => {
    const main = fakeModel([new ModelError('transient', 'main is down')])
    const fallback = fakeModel([textResponse('never')])
    const client = pinnedClient({ role: 'main', model: 'main-m' }, main, fallback)
    await expect(client.call(request)).rejects.toMatchObject({ kind: 'transient' })
    expect(fallback.requests).toHaveLength(0)
  })

  it('refuses a pinned route that is not configured, or whose role is rate limited', async () => {
    const main = fakeModel([textResponse('unused')])
    const breaker = createBreaker({ breakerMs: 60_000 })
    breaker.open('main')
    await expect(pinnedClient({ role: 'fallback', model: 'fb-m' }, main).call(request)).rejects.toMatchObject({
      kind: 'transient'
    })
    await expect(pinnedClient({ role: 'main', model: 'other-m' }, main).call(request)).rejects.toMatchObject({
      kind: 'transient'
    })
    await expect(
      pinnedClient({ role: 'main', model: 'main-m' }, main, undefined, breaker).call(request)
    ).rejects.toMatchObject({
      kind: 'rate_limit'
    })
    expect(main.requests).toHaveLength(0)
  })
})
