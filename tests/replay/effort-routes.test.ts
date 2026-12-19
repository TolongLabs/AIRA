import { type ChildProcess, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { type App, createApp } from '../../src/app.js'
import { parseConfig } from '../../src/config/loader.js'
import { type Config, configSchema } from '../../src/config/schema.js'
import { createApiRunner } from '../../src/models/api-runner.js'
import { createBreaker } from '../../src/models/breaker.js'
import { createRoutedClient } from '../../src/models/routed-client.js'
import { createSubscriptionRunner } from '../../src/models/subscription-runner.js'
import { ModelError, type ModelRequest } from '../../src/models/types.js'
import type { EffortRoute } from '../../src/prompt/situation.js'
import { createLogger } from '../../src/records/logger.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import type { TurnContext } from '../../src/turn/types.js'
import { FakeGateway, type GatewayMessage } from '../harness/gateway.js'
import { fakeModel } from '../support/fake-model.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const CHAT = 'test-chat-think'
const SENDER = 'test-member-think'
const RUNNER = fileURLToPath(new URL('../../deploy/host-runner/runner.mjs', import.meta.url))
const FAKE_CLAUDE = fileURLToPath(new URL('../support/fake-claude.mjs', import.meta.url))
const RUNNER_TOKEN = 'test-think-runner-token-0123456789'

interface RecordedRequest {
  url: string
  body: Record<string, unknown>
}

interface MockAnswer {
  status?: number
  body: Record<string, unknown>
}

interface MockServer {
  url: string
  requests: RecordedRequest[]
  close(): Promise<void>
}

const servers: MockServer[] = []
const apps: App[] = []
let sharedRunner: { url: string; proc: ChildProcess } | undefined

beforeAll(async () => {
  sharedRunner = await startRunner()
})

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const server of servers.splice(0)) await server.close()
})

afterAll(() => {
  sharedRunner?.proc.kill('SIGKILL')
})

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startMockServer(answers: MockAnswer[]): Promise<MockServer> {
  const requests: RecordedRequest[] = []
  const server: Server = createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>
    requests.push({ url: req.url ?? '', body })
    const next = answers[Math.min(requests.length, answers.length) - 1] ?? { status: 200, body: {} }
    res.writeHead(next.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(next.body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const mock: MockServer = {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
  servers.push(mock)
  return mock
}

function anthropicText(text: string): MockAnswer {
  return {
    body: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })
}

async function startRunner(): Promise<{ url: string; proc: ChildProcess }> {
  const port = await freePort()
  const child = spawn(process.execPath, [RUNNER], {
    env: {
      ...process.env,
      RUNNER_TOKEN,
      RUNNER_PORT: String(port),
      RUNNER_PROGRAM: JSON.stringify([process.execPath, FAKE_CLAUDE])
    },
    stdio: ['ignore', 'pipe', 'ignore']
  })
  await new Promise<void>((resolve, reject) => {
    child.once('exit', () => reject(new Error('runner stopped before listening')))
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('runner listening')) resolve()
    })
  })
  return { url: `http://127.0.0.1:${port}`, proc: child }
}

async function startThinkApp(options: {
  mainAnswers?: MockAnswer[]
  fallbackAnswers?: MockAnswer[]
  configure?: (config: Config) => void
  env?: NodeJS.ProcessEnv
}) {
  const mainServer = options.mainAnswers ? await startMockServer(options.mainAnswers) : undefined
  const fallbackServer = options.fallbackAnswers ? await startMockServer(options.fallbackAnswers) : undefined
  const dataDir = tmpDir('aira-think-')
  const config = parseConfig(readFileSync('config.yml', 'utf8'))
  config.storage.path = dataDir
  config.storage.minFreeMb = 2
  config.storage.criticalFreeMb = 1
  config.turn.batchMs = 0
  config.gateway.hostDataDir = '/host/aira-data'
  if (mainServer) {
    config.llm.main = { ...config.llm.main, provider: 'anthropic', baseUrl: mainServer.url }
  }
  if (fallbackServer) {
    config.llm.fallback = { ...config.llm.fallback, provider: 'openai-compatible', baseUrl: `${fallbackServer.url}/v1` }
  }
  options.configure?.(config)

  const app = await createApp({
    config,
    env: {
      LLM_API_KEY: 'test-main-key',
      ...(fallbackServer ? { LLM_FALLBACK_API_KEY: 'test-fallback-key' } : {}),
      ...options.env
    },
    logger: createLogger({ level: 'error', module: 'think-test', sink: () => {} })
  })
  apps.push(app)
  const address = await app.listen(0, '127.0.0.1')
  const baseUrl = `http://127.0.0.1:${address.port}`
  setSetting(app.storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'test' })
  const chat = ensureChat(app.storage, { waId: CHAT, type: 'group' })
  setChatStatus(app.storage, { chatId: chat.chatId, status: 'active', actor: 'test' })

  const send = (mid: string, text: string, extra: Partial<GatewayMessage> = {}) =>
    new FakeGateway({ baseUrl }).send({
      chat: { waId: CHAT, kind: 'group' },
      sender: SENDER,
      mid,
      text,
      ...extra
    })

  return { app, chatId: chat.chatId, mainServer, fallbackServer, send }
}

const rows = <T>(app: App, sql: string, ...args: unknown[]) =>
  app.storage.read((db) => db.prepare(sql).all(...args) as T[])

describe('retired /think', () => {
  it('a leading /think is ordinary text and runs at the normal effort', async () => {
    const { app, mainServer, send } = await startThinkApp({
      mainAnswers: [anthropicText('normal effort answer'), anthropicText('middle answer')]
    })

    await send('m-1', '/think explain why the sky is blue')
    await send('m-2', 'can you /think about this carefully?')

    expect(mainServer?.requests.map((r) => r.body['output_config'])).toEqual([
      { effort: 'medium' },
      { effort: 'medium' }
    ])
    expect(JSON.stringify(mainServer?.requests[0]?.body['messages'])).toContain('/think explain why the sky is blue')
    expect(
      rows<{ content: string }>(app, "SELECT content FROM session_message WHERE role = 'user' ORDER BY id")
    ).toEqual([{ content: '/think explain why the sky is blue' }, { content: 'can you /think about this carefully?' }])
    expect(rows<{ think: number }>(app, 'SELECT think FROM turn ORDER BY rowid')).toEqual([{ think: 0 }, { think: 0 }])
  })
})

describe('effort routes', () => {
  function routeContext(extra: Partial<TurnContext>): TurnContext {
    return { turnId: 't-route', chat: { chatId: 'c_route' }, ...extra } as unknown as TurnContext
  }

  async function runApiWithRoute(extra: Partial<TurnContext>, answers: Parameters<typeof fakeModel>[0]) {
    const model = fakeModel(answers)
    const routes: EffortRoute[] = []
    const runner = createApiRunner({
      clientFor: (_onCall, _onSpendError, route) => {
        routes.push(route)
        return model
      },
      model: 'fake-model',
      limits: { maxCallsPerTurn: 3, timeBudgetMs: 1000 }
    })
    const result = await runner.run({
      system: [{ name: 'core', text: 'system' }],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      context: routeContext(extra),
      signal: new AbortController().signal
    })
    return { model, routes, result }
  }

  it('passes the light and deep routes to clientFor, and runs normal when no route is set', async () => {
    expect((await runApiWithRoute({ effortRoute: 'light' }, [{ text: 'ok' }])).routes).toEqual(['light'])
    expect((await runApiWithRoute({ effortRoute: 'deep' }, [{ text: 'ok' }])).routes).toEqual(['deep'])
    expect((await runApiWithRoute({ effortRoute: 'normal' }, [{ text: 'ok' }])).routes).toEqual(['normal'])
    expect((await runApiWithRoute({}, [{ text: 'ok' }])).routes).toEqual(['normal'])
  })

  it('a retry keeps the route of the turn', async () => {
    // The runner reads the route once per turn, and the routed client retries on the same target.
    const once = await runApiWithRoute({ effortRoute: 'light' }, [{ text: 'ok' }])
    expect(once.routes).toEqual(['light'])
    const recorded: (string | undefined)[] = []
    const client = createRoutedClient({
      main: {
        client: fakeModel([new ModelError('transient', 'blip'), { text: 'recovered' }]),
        model: 'main-model',
        effort: 'low'
      },
      config: { llm: { maxRetries: 1, monthlyBudgetUsd: 0 } },
      breaker: createBreaker({ breakerMs: 60_000 }),
      storage: tmpStorage(),
      transport: 'api',
      onCall: (call) => recorded.push(call.effort)
    })
    const request: ModelRequest = {
      role: 'main',
      model: 'main-model',
      system: [{ name: 'core', text: 'x' }],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      params: {}
    }
    expect((await client.call(request, new AbortController().signal)).text).toBe('recovered')
    expect(recorded).toEqual(['low', 'low'])
  })

  it('the fallback keeps the per-role effort of the light and deep routes', async () => {
    const storage = tmpStorage()
    const request: ModelRequest = {
      role: 'main',
      model: 'main-model',
      system: [{ name: 'core', text: 'x' }],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      params: {}
    }
    // Light: main `low`, fallback normal `high` (its lightEffort is empty). Deep: main `high`, fallback `max`.
    for (const [mainEffort, fallbackEffort] of [
      ['low', 'high'],
      ['high', 'max']
    ] as const) {
      const recorded: { role: string; effort?: string }[] = []
      const client = createRoutedClient({
        main: {
          client: fakeModel([new ModelError('rate_limit', 'limited')]),
          model: 'main-model',
          effort: mainEffort
        },
        fallback: {
          client: fakeModel([{ text: 'fallback answer' }]),
          model: 'fallback-model',
          effort: fallbackEffort
        },
        config: { llm: { maxRetries: 0, monthlyBudgetUsd: 0 } },
        breaker: createBreaker({ breakerMs: 60_000 }),
        storage,
        transport: 'api',
        onCall: (call) => recorded.push({ role: call.role, effort: call.effort })
      })
      const response = await client.call(request, new AbortController().signal)
      expect(response.text).toBe('fallback answer')
      expect(recorded).toEqual([
        { role: 'main', effort: mainEffort },
        { role: 'fallback', effort: fallbackEffort }
      ])
    }
  })

  it('the subscription runner sends the route effort for the main and fallback maps', async () => {
    const payloads: Record<string, unknown>[] = []
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      payloads.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      throw new Error('stop here')
    }) as typeof fetch
    const toolServer = {
      open: () => ({ token: 'ab'.repeat(16), end: () => {} })
    } as unknown as Parameters<typeof createSubscriptionRunner>[0]['toolServer']
    const run = async (
      options: { role?: 'main' | 'fallback'; effort: string; lightEffort?: string; deepEffort?: string },
      extra: Partial<TurnContext>
    ) => {
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl: 'http://127.0.0.1:9', toolServerUrl: 'http://127.0.0.1:9883' },
        model: 'fake-model',
        runnerToken: 'r'.repeat(32),
        toolServer,
        breaker: createBreaker({ breakerMs: 60_000 }),
        logger: createLogger({ level: 'error', module: 'think-test', sink: () => {} }),
        fetch: fakeFetch,
        ...options
      })
      await runner
        .run({
          system: [{ name: 'core', text: 'x' }],
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          context: routeContext(extra),
          signal: new AbortController().signal
        })
        .catch(() => undefined)
    }
    const mainMap = { effort: 'medium', lightEffort: 'low', deepEffort: 'high' }
    await run(mainMap, { effortRoute: 'light' })
    await run(mainMap, { effortRoute: 'deep' })
    await run(mainMap, { effortRoute: 'normal' })
    // An empty lightEffort is the role's normal effort.
    await run({ effort: 'medium', lightEffort: '', deepEffort: 'high' }, { effortRoute: 'light' })
    await run({ role: 'fallback', effort: 'high', lightEffort: '', deepEffort: 'max' }, { effortRoute: 'light' })
    await run({ role: 'fallback', effort: 'high', lightEffort: 'low', deepEffort: 'max' }, { effortRoute: 'deep' })
    expect(payloads.map((payload) => payload['effort'])).toEqual(['low', 'high', 'medium', 'medium', 'high', 'max'])
  })

  it('the schema rejects a bad lightEffort for an anthropic role and carries the launch defaults', () => {
    const config = parseConfig(readFileSync('config.yml', 'utf8'))
    // The repository config leaves the new keys out so an older image can roll back onto it: defaults apply.
    expect(readFileSync('config.yml', 'utf8')).not.toMatch(/lightEffort|situational|coverageMinProbability/)
    expect(config.llm.main.lightEffort).toBe('')
    expect(config.llm.fallback.lightEffort).toBe('')
    expect(config.judge).toMatchObject({
      situational: 'off',
      coverageMinProbability: 0.65,
      effortMinProbability: 0.85
    })
    const withMain = (main: Partial<typeof config.llm.main>) =>
      configSchema.safeParse({ ...config, llm: { ...config.llm, main: { ...config.llm.main, ...main } } })
    expect(withMain({ lightEffort: 'none' }).success).toBe(false)
    expect(withMain({ lightEffort: 'ultra' }).success).toBe(false)
    expect(withMain({ lightEffort: '' }).success).toBe(true)
    expect(withMain({ lightEffort: 'low' }).success).toBe(true)
    expect(withMain({ provider: 'openai-compatible', lightEffort: 'none' }).success).toBe(true)
    expect(() =>
      parseConfig(
        readFileSync('config.yml', 'utf8').replace("deepEffort: 'high'", "deepEffort: 'high'\n    lightEffort: 'bad'")
      )
    ).toThrow(/lightEffort/)
  })
})
