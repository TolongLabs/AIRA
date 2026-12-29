import { expect, it, vi } from 'vitest'
import { createApiRunner } from '../../src/models/api-runner.js'
import { createBreaker } from '../../src/models/breaker.js'
import { createRoutedClient } from '../../src/models/routed-client.js'
import { createTurnToolBudget } from '../../src/models/tool-server.js'
import { ModelError, type ModelRequest } from '../../src/models/types.js'
import type { ReplyVision, TurnContext } from '../../src/turn/types.js'
import { fakeModel } from '../support/fake-model.js'
import { tmpStorage } from '../support/tmp.js'

function fixture() {
  const request: ModelRequest = {
    role: 'main',
    model: 'a',
    system: [],
    tools: [],
    params: {},
    messages: [
      { role: 'user', content: 'earlier' },
      { role: 'user', content: 'where?' }
    ]
  }
  const vision: ReplyVision = {
    images: [{ contentType: 'image/png', data: Buffer.from('synthetic') }],
    allowed: vi.fn(() => true),
    evidence: vi.fn(async () => '[watcher] left'),
    messageIndex: 1
  }
  const options = {
    config: { llm: { maxRetries: 2, monthlyBudgetUsd: 5 } },
    storage: tmpStorage(),
    transport: 'api' as const,
    breaker: createBreaker({ breakerMs: 60000 }),
    onCall: vi.fn(),
    onAuthFailure: vi.fn(),
    beforeRetry: vi.fn(),
    vision
  }
  return { request, vision, options }
}

it('opens the auth breaker and sends only the current user pixels to the fallback', async () => {
  const { request, vision, options } = fixture()
  const main = fakeModel([new ModelError('auth', 'denied')])
  const fallback = fakeModel([{ text: 'left', costUsd: 0.1 }])
  const client = createRoutedClient({
    ...options,
    main: { client: main, model: 'a', imageInput: true },
    fallback: { client: fallback, model: 'b', imageInput: true }
  })
  await client.call(request)
  expect(options.breaker.openRoles()).toEqual(['main'])
  expect(options.onAuthFailure).toHaveBeenCalledWith('main')
  expect(options.beforeRetry).toHaveBeenCalledTimes(1)
  expect(options.onCall).toHaveBeenLastCalledWith(
    expect.objectContaining({ role: 'fallback', attempt: 2, costUsd: 0.1 })
  )
  for (const model of [main, fallback]) {
    expect(model.requests[0]?.messages[0]).not.toHaveProperty('images')
    expect(model.requests[0]?.messages[1]).toHaveProperty('images', vision.images)
  }
  expect(request.messages[1]).not.toHaveProperty('images')
  expect(vision.evidence).not.toHaveBeenCalled()
})

it('skips text-only main for pixels and honors a text-only regeneration pin', async () => {
  const { request, options } = fixture()
  const main = fakeModel([{ text: 'text' }])
  const fallback = fakeModel([{ text: 'pixels' }])
  const routes = {
    ...options,
    main: { client: main, model: 'a' },
    fallback: { client: fallback, model: 'b', imageInput: true }
  }
  expect((await createRoutedClient(routes).call(request)).text).toBe('pixels')
  expect(main.requests).toHaveLength(0)
  await createRoutedClient({ ...routes, pin: { role: 'main', model: 'a' } }).call(request)
  expect(main.requests[0]?.messages[1]).toEqual({ role: 'user', content: 'where?\n\n[watcher] left' })
  expect(fallback.requests).toHaveLength(1)
})

it('rechecks permission after a failure and never sends revoked pixels', async () => {
  const { request, options, vision } = fixture()
  let allowed = true
  vision.allowed = () => allowed
  vision.evidence = async () => '[unreadable]'
  options.onCall.mockImplementation(() => {
    allowed = false
  })
  const main = fakeModel([new ModelError('transient', 'failed'), { text: 'unreadable' }])
  const fallback = fakeModel([])
  await createRoutedClient({
    ...options,
    main: { client: main, model: 'a', imageInput: true },
    fallback: { client: fallback, model: 'b', imageInput: true }
  }).call(request)
  expect(fallback.requests).toHaveLength(0)
  expect(options.beforeRetry).toHaveBeenCalledTimes(1)
  expect(main.requests[1]?.messages[1]).toEqual({ role: 'user', content: 'where?\n\n[unreadable]' })
})

it.each(['refusal', 'budget'] as const)('stops on %s', async (kind) => {
  const { request, options, vision } = fixture()
  const main = fakeModel([new ModelError(kind, 'stop')])
  const client = createRoutedClient({ ...options, main: { client: main, model: 'a', imageInput: true } })
  await expect(client.call(request)).rejects.toMatchObject({ kind })
  expect(vision.evidence).not.toHaveBeenCalled()
})

it.each([
  { watcher: false, secondary: false, ms: 6000 },
  { watcher: false, secondary: true, ms: 4000 },
  { watcher: true, secondary: false, ms: 4000 },
  { watcher: true, secondary: true, ms: 3000 }
])(
  'reserves only available image steps (watcher $watcher, fallback $secondary)',
  async ({ watcher, secondary, ms }) => {
    const { request, options, vision } = fixture()
    const now = Date.now()
    const main = fakeModel([{ text: 'done' }])
    const client = createRoutedClient({
      ...options,
      now: () => new Date(now),
      deadline: now + 12_000,
      vision: { ...vision, hasWatcher: watcher },
      main: { client: main, model: 'a', imageInput: true },
      fallback: { client: fakeModel([]), model: 'b', imageInput: secondary }
    })
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    try {
      expect((await client.call(request)).text).toBe('done')
      expect(timeout).toHaveBeenCalledWith(ms)
    } finally {
      timeout.mockRestore()
    }
  }
)

it('bounds a stalled native attempt even if the client ignores cancellation', async () => {
  const { request, options, vision } = fixture()
  const call = vi
    .fn()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce({
      text: 'done',
      toolCalls: [],
      usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      costUsd: 0,
      model: 'a'
    })
  const client = createRoutedClient({
    ...options,
    deadline: Date.now() + 800,
    main: { client: { call }, model: 'a', imageInput: true }
  })
  expect((await client.call(request)).text).toBe('done')
  expect(call.mock.calls[0]?.[1].aborted).toBe(true)
  expect(vision.evidence).toHaveBeenCalledTimes(1)
})

it('does not start evidence after an abort or an expired deadline', async () => {
  const { request, options, vision } = fixture()
  const main = { client: fakeModel([]), model: 'a' }
  await expect(createRoutedClient({ ...options, main }).call(request, AbortSignal.abort())).rejects.toThrow('aborted')
  await expect(createRoutedClient({ ...options, main, deadline: 0 }).call(request)).rejects.toThrow('deadline')
  expect(vision.evidence).not.toHaveBeenCalled()
})

it('keeps tool results when both native routes fail and reuses evidence on later steps', async () => {
  const { request, options, vision } = fixture()
  const lookup = (id: string) => ({ toolCalls: [{ id, name: 'lookup', args: {} }] })
  const main = fakeModel([lookup('one'), new ModelError('malformed', 'invalid'), lookup('two'), { text: 'done' }])
  const fallback = fakeModel([new ModelError('transient', 'offline')])
  const tool = vi.fn(async () => ({ ok: true, content: 'found' }))
  const runner = createApiRunner({
    model: 'a',
    limits: { maxCallsPerTurn: 4, timeBudgetMs: 5000 },
    clientFor: ({ onCall, pin, deadline, beforeRetry, phase, vision: input }) => {
      expect(input).toBe(vision)
      return createRoutedClient({
        ...options,
        onCall,
        pin,
        deadline,
        beforeRetry,
        phase,
        vision: input,
        main: { client: main, model: 'a', imageInput: true },
        fallback: { client: fallback, model: 'b', imageInput: true }
      })
    }
  })
  const result = await runner.run({
    system: [],
    messages: request.messages,
    vision,
    signal: new AbortController().signal,
    context: { turnId: 't', chat: { chatId: 'c' }, deadline: Date.now() + 5000 } as TurnContext,
    tools: [{ schema: { name: 'lookup', description: 'lookup', parameters: { type: 'object' } }, call: tool }]
  })
  expect(result.text).toBe('done')
  expect(tool).toHaveBeenCalledTimes(2)
  expect(vision.evidence).toHaveBeenCalledTimes(1)
  expect(fallback.requests).toHaveLength(1)
  expect(main.requests).toHaveLength(4)
  for (const step of main.requests.slice(2)) {
    expect(step.messages[1]).toEqual({ role: 'user', content: 'where?\n\n[watcher] left' })
    expect(step.messages).toContainEqual(expect.objectContaining({ role: 'tool', content: 'found' }))
  }
})

it.each(['photo-prepare', 'photo-resolve', 'photo-facts'] as const)('gates vision for %s', async (phase) => {
  const { request, vision } = fixture()
  const model = fakeModel([{ text: '{}' }])
  const runner = createApiRunner({
    model: 'a',
    limits: { maxCallsPerTurn: 2, timeBudgetMs: 5000 },
    clientFor: ({ vision: input }) => {
      expect(input).toBe(phase === 'photo-facts' ? vision : undefined)
      return model
    }
  })
  await runner.run({
    system: [],
    messages: request.messages,
    tools: [],
    phase,
    sharedBudget: createTurnToolBudget(),
    vision,
    signal: new AbortController().signal,
    context: { turnId: 't', chat: { chatId: 'c' }, deadline: Date.now() + 5000 } as TurnContext
  })
  expect(model.requests).toHaveLength(1)
})
