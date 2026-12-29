import { type ChildProcess, spawn } from 'node:child_process'
import { accessSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createBreaker } from '../../src/models/breaker.js'
import {
  createSubscriptionRunner,
  renderPrompt,
  renderSystem,
  withSubscriptionFallback
} from '../../src/models/subscription-runner.js'
import { createToolServer, createTurnToolBudget, type ToolServer } from '../../src/models/tool-server.js'
import { ModelError } from '../../src/models/types.js'
import { createLogger } from '../../src/records/logger.js'
import { PHOTO_DECISION_TOOL, parsePhotoDecision } from '../../src/turn/photo-decision.js'
import type { OfferedTool, ReplyTarget, RunResult, TurnContext, TurnRunner } from '../../src/turn/types.js'

const RUNNER_PATH = path.resolve('deploy/host-runner/runner.mjs')
const FAKE_CLAUDE_PATH = path.resolve('tests/support/fake-claude.mjs')
const RUNNER_TOKEN = 'test-runner-secret-token-123456'

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function startRunner(
  port: number,
  program = [process.execPath, FAKE_CLAUDE_PATH]
): Promise<{ proc: ChildProcess; stdoutLines: string[] }> {
  const proc = spawn(process.execPath, [RUNNER_PATH], {
    env: {
      ...process.env,
      RUNNER_PORT: String(port),
      RUNNER_TOKEN,
      RUNNER_PROGRAM: JSON.stringify(program)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const stdoutLines: string[] = []
  let buffer = ''
  await new Promise<void>((resolve, reject) => {
    const onExit = (code: number | null) => reject(new Error(`runner exited early: ${code}`))
    proc.once('exit', onExit)
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        stdoutLines.push(line)
        if (line.startsWith('runner listening on ')) {
          proc.off('exit', onExit)
          resolve()
        }
        nl = buffer.indexOf('\n')
      }
    })
  })
  return { proc, stdoutLines }
}

async function mcpClient(url: string, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  })
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(transport)
  return client
}

function makeTool(
  name: string,
  records: { args: unknown; callId: string }[],
  options: { receipt?: boolean; fail?: () => Promise<never> | never; delay?: () => void } = {}
): OfferedTool {
  return {
    schema: {
      name,
      description: `Tool ${name}`,
      parameters: { type: 'object', properties: { q: { type: 'string' } } }
    },
    async call(args, callId) {
      records.push({ args, callId })
      options.delay?.()
      if (options.fail) return options.fail()
      return {
        ok: true,
        content: JSON.stringify({ tool: name, args }),
        ...(options.receipt ? { receiptId: `rcpt_${records.length}` } : {})
      }
    }
  }
}

function makeContext(turnId = 'turn-sub-1', deadlineOffsetMs = 4_000): TurnContext {
  return {
    turnId,
    chat: { chatId: 'c_fake_1' },
    senderId: 'subj-1',
    deadline: Date.now() + deadlineOffsetMs
  } as TurnContext
}

type RunInput = Parameters<TurnRunner['run']>[0]

function makeFallback(text = 'fallback reply'): TurnRunner & { calls: number; inputs: RunInput[] } {
  const runner = {
    calls: 0,
    inputs: [] as RunInput[],
    async run(input: RunInput): Promise<RunResult> {
      runner.calls += 1
      runner.inputs.push(input)
      return {
        text,
        usage: { inputTokens: 2, outputTokens: 3, cachedTokens: 0 },
        costUsd: 0.001,
        model: 'fallback-model',
        role: 'fallback',
        transport: 'api',
        calls: [
          {
            role: 'fallback',
            model: 'fallback-model',
            transport: 'api',
            attempt: 1,
            startedAt: new Date(),
            durationMs: 4
          }
        ],
        receipts: []
      }
    }
  }
  return runner
}

it.each(['success', 'auth', 'after action'] as const)(
  'handles a subscription image with API fallback %s',
  async (outcome) => {
    const logger = createLogger({ level: 'error', module: 'sub-test' })
    const toolServer = createToolServer({ limits: { maxCallsPerTurn: 4, timeBudgetMs: 10_000 }, logger })
    const evidence = vi.fn(async () => 'The shape is a circle.')
    const actions: { args: unknown; callId: string }[] = []
    const requests: string[] = []
    const image = { contentType: 'image/png' as const, data: Buffer.from('never on wrapper') }
    const fallback = makeFallback('Circle')
    const runner = createSubscriptionRunner({
      subscription: { runnerUrl: 'http://127.0.0.1:1', toolServerUrl: 'http://127.0.0.1:2' },
      model: 'fixture',
      effort: '',
      runnerToken: RUNNER_TOKEN,
      toolServer,
      logger,
      breaker: createBreaker({ breakerMs: 60_000 }),
      fallback: {
        async run(input) {
          expect(input.vision?.images).toEqual([image])
          if (outcome === 'success') return fallback.run(input)
          if (outcome === 'after action') await input.tools[0]!.call({}, 'action', input.signal)
          throw new ModelError('auth', 'unavailable')
        }
      },
      fetch: async (_, init) => {
        requests.push(String(init?.body))
        return Response.json({ type: 'result', subtype: 'success', result: 'Circle' })
      }
    })
    const result = runner.run({
      system: [],
      messages: [{ role: 'user', content: 'Which shape?' }],
      tools: [makeTool('record', actions)],
      context: makeContext(),
      signal: new AbortController().signal,
      vision: { images: [image], allowed: () => true, messageIndex: 0, evidence }
    })
    if (outcome === 'after action') {
      await expect(result).rejects.toMatchObject({ kind: 'auth' })
      expect(actions).toHaveLength(1)
    } else {
      await expect(result).resolves.toMatchObject({
        text: 'Circle',
        transport: outcome === 'auth' ? 'subscription' : 'api'
      })
    }
    expect(evidence).toHaveBeenCalledTimes(outcome === 'auth' ? 1 : 0)
    expect(requests).toHaveLength(outcome === 'auth' ? 1 : 0)
    if (outcome === 'auth') {
      expect(JSON.parse(requests[0]!).prompt).toBe('Which shape?\n\nThe shape is a circle.')
      expect(requests[0]).not.toContain(image.data.toString('base64'))
      expect(requests[0]).not.toContain('images')
    }
  }
)

it('appends the forced tool schema to the resolver system prompt only when supplied', async () => {
  const logger = createLogger({ level: 'error', module: 'sub-test' })
  const toolServer = createToolServer({ limits: { maxCallsPerTurn: 4, timeBudgetMs: 10_000 }, logger })
  const forcedTool = PHOTO_DECISION_TOOL
  const prompts: string[] = []
  const text = '{"wants_photo":true,"subject":"Shoebill","count":1}'
  const runner = createSubscriptionRunner({
    subscription: { runnerUrl: 'http://127.0.0.1:1', toolServerUrl: 'http://127.0.0.1:2' },
    model: 'fixture',
    effort: '',
    runnerToken: RUNNER_TOKEN,
    toolServer,
    logger,
    breaker: createBreaker({ breakerMs: 60_000 }),
    fetch: async (_input, init) => {
      prompts.push(JSON.parse(String(init?.body)).system)
      return new Response(
        [
          JSON.stringify({ type: 'result', subtype: 'success', result: text }),
          JSON.stringify({ type: 'runner_closed' })
        ].join('\n')
      )
    }
  })
  const input: RunInput = {
    system: [
      { name: 'core', text: 'Core block.' },
      { name: 'shape', text: 'Shape block.' }
    ],
    messages: [],
    tools: [],
    context: makeContext(),
    signal: new AbortController().signal,
    phase: 'photo-resolve',
    validateResolutionText: (result) => parsePhotoDecision(result) !== undefined
  }
  await expect(runner.run({ ...input, forcedTool, sharedBudget: createTurnToolBudget() })).resolves.toMatchObject({
    text,
    receipts: []
  })
  await runner.run({ ...input, sharedBudget: createTurnToolBudget() })
  expect(prompts).toEqual([
    `Core block.\n\nShape block.\n\nReply with only one JSON object, the arguments of ${forcedTool.name}, matching this JSON Schema: ${JSON.stringify(forcedTool.parameters)}. No other text.`,
    'Core block.\n\nShape block.'
  ])
  await expect(runner.run({ ...input, phase: 'photo-facts', forcedTool })).rejects.toMatchObject({
    kind: 'malformed',
    message: 'forced tool needs the photo-resolve phase'
  })
})

describe('the subscription transport', () => {
  let runnerPort = 0
  let runnerUrl = ''
  let runnerProc: ChildProcess | undefined
  let runnerStdout: string[] = []
  const servers: ToolServer[] = []

  beforeAll(async () => {
    runnerPort = await freePort()
    runnerUrl = `http://127.0.0.1:${runnerPort}`
    const started = await startRunner(runnerPort)
    runnerProc = started.proc
    runnerStdout = started.stdoutLines
  })

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()
      if (server) await server.close()
    }
  })

  afterAll(async () => {
    if (runnerProc && runnerProc.exitCode === null) {
      await new Promise<void>((resolve) => {
        runnerProc?.once('exit', () => resolve())
        runnerProc?.kill('SIGTERM')
      })
    }
  })

  async function startToolServer(
    limits = { maxCallsPerTurn: 4, timeBudgetMs: 10_000 },
    now?: () => Date,
    sink: (line: string) => void = () => {}
  ) {
    const server = createToolServer({
      limits,
      logger: createLogger({ level: 'debug', module: 'tool-server-test', sink }),
      now
    })
    servers.push(server)
    const port = await server.listen(0)
    return { server, url: `http://127.0.0.1:${port}` }
  }

  describe('tool server', () => {
    it('blocks queued and cached calls after a draft commits without spending their reservations', async () => {
      const entered = Promise.withResolvers<void>()
      const queued = Promise.withResolvers<void>()
      const { server, url } = await startToolServer(undefined, undefined, (line) => {
        if (JSON.parse(line).tool === 'weather') queued.resolve()
      })
      const log: { args: unknown; callId: string }[] = []
      const prepare = makeTool('agents_prepare', log)
      prepare.call = async () => {
        entered.resolve()
        await queued.promise
        return { ok: true, content: 'prepared', receiptId: 'draft-1' }
      }
      const session = server.open({
        turnId: 'draft-turn',
        tools: [prepare, makeTool('weather', log)],
        signal: new AbortController().signal
      })
      const client = await mcpClient(url, session.token)
      try {
        const first = client.callTool({ name: 'agents_prepare' })
        await entered.promise
        const later = client.callTool({ name: 'weather' })
        expect((await first).isError).toBeFalsy()
        expect((await later).isError).toBe(true)
        expect((await client.listTools()).tools).toEqual([])
        expect((await client.callTool({ name: 'agents_prepare' })).isError).toBe(true)
        expect(log).toEqual([])
        expect(session.state).toMatchObject({ toolCalls: 1, receipts: ['draft-1'] })
      } finally {
        queued.resolve()
        await session.end()
        await client.close()
      }
    })

    it.each([
      ['success', true, 'NO_REPLY'],
      ['error', true, 'NO_REPLY'],
      ['success', false, 'Which session?']
    ] as const)('handles a late %s after agents_prepare committed=%s', async (subtype, committed, expected) => {
      const { server, url } = await startToolServer()
      const fallback = makeFallback()
      const onCall = vi.fn()
      const prepare = makeTool('agents_prepare', [], { receipt: true })
      if (!committed) prepare.call = async () => ({ ok: false, content: 'which' })
      let requests = 0
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: 'fixture',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        logger: createLogger({ level: 'error', module: 'sub-test' }),
        fallback,
        fetch: async (_input, init) => {
          requests++
          const client = await mcpClient(url, JSON.parse(String(init?.body)).tools.token)
          try {
            await client.callTool({ name: 'agents_prepare' })
          } finally {
            await client.close()
          }
          return Response.json({
            type: 'result',
            subtype,
            result: 'Which session?',
            usage: { input_tokens: 9, output_tokens: 2 },
            total_cost_usd: 0.02
          })
        }
      })
      const result = await runner.run({
        system: [],
        messages: [],
        tools: [prepare],
        context: makeContext(),
        signal: new AbortController().signal,
        onCall
      })
      expect(result).toMatchObject({
        text: expected,
        receipts: committed ? ['rcpt_1'] : [],
        usage: { inputTokens: 9, outputTokens: 2 },
        costUsd: 0.02
      })
      expect(onCall).toHaveBeenCalledTimes(1)
      expect(onCall).toHaveBeenCalledWith(result.calls[0])
      expect(requests).toBe(1)
      expect(fallback.calls).toBe(0)
    })

    it('retires the photo token and permits one cached factual catalog subject to command order and remaining budget', async () => {
      let clock = 0
      const { server, url } = await startToolServer({ maxCallsPerTurn: 4, timeBudgetMs: 100 }, () => new Date(clock))
      const log: { args: unknown; callId: string }[] = []
      const photo = makeTool('send_photo', log, {
        receipt: true,
        delay: () => {
          clock += 10
        }
      })
      const weather = makeTool('weather', log, {
        delay: () => {
          clock += 20
        }
      })
      const race = makeTool('race_result', log, {
        delay: () => {
          clock += 30
        }
      })
      const page = makeTool('page', log)
      const sharedBudget = createTurnToolBudget({
        maxToolCalls: 3,
        firstTools: ['send_photo', 'weather', 'race_result'],
        maxModelAttempts: 2,
        factualModelReserve: 1
      })
      const input = {
        turnId: 'phase',
        tools: [photo, weather, race, page],
        sharedBudget,
        signal: new AbortController().signal
      }
      const prep = server.open({ ...input, phase: 'photo-prepare' })
      const first = await mcpClient(url, prep.token)
      expect((await first.listTools()).tools.map((t) => t.name)).toEqual(['send_photo'])
      expect((await first.callTool({ name: 'weather' })).isError).toBe(true)
      const both = await Promise.all([first.callTool({ name: 'send_photo' }), first.callTool({ name: 'send_photo' })])
      expect(both.filter((r) => !r.isError)).toHaveLength(1)
      expect((await first.listTools()).tools).toEqual([])
      await prep.end()
      expect(sharedBudget.photoPhase).toBe('closed')
      clock += 500
      const facts = server.open({ ...input, phase: 'photo-facts' })
      const second = await mcpClient(url, facts.token)
      expect((await second.listTools()).tools.map((t) => t.name)).toEqual(['weather', 'race_result', 'page'])
      expect(
        (await fetch(`${url}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${prep.token}` }, body: '{}' }))
          .status
      ).toBe(401)
      expect((await second.callTool({ name: 'send_photo' })).isError).toBe(true)
      expect((await second.callTool({ name: 'page' })).isError).toBe(true)
      expect((await second.callTool({ name: 'weather' })).isError).toBeFalsy()
      expect((await second.callTool({ name: 'page' })).isError).toBe(true)
      expect((await second.callTool({ name: 'race_result' })).isError).toBeFalsy()
      expect((await second.listTools()).tools).toEqual([])
      expect((await second.callTool({ name: 'page' })).isError).toBe(true)
      expect(log.map((x) => x.callId)).toEqual(['phase:1', 'phase:2', 'phase:3'])
      expect(sharedBudget).toMatchObject({
        toolCalls: 3,
        toolMs: 60,
        receipts: ['rcpt_1'],
        chainLimit: 'calls',
        firstTools: []
      })
      await facts.end()
      await first.close()
      await second.close()
    })

    it('withdraws a cached factual tool after policy changes and refuses calls after the time budget', async () => {
      let clock = 0
      let available = true
      const { server, url } = await startToolServer({ maxCallsPerTurn: 4, timeBudgetMs: 10 }, () => new Date(clock))
      const log: { args: unknown; callId: string }[] = []
      const weather = makeTool('weather', log, {
        delay: () => {
          clock += 10
        }
      })
      const race = { ...makeTool('race_result', log), available: () => available }
      const sharedBudget = createTurnToolBudget()
      const facts = server.open({
        turnId: 'cached-facts',
        tools: [weather, race],
        sharedBudget,
        phase: 'photo-facts',
        signal: new AbortController().signal
      })
      const client = await mcpClient(url, facts.token)
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['weather', 'race_result'])
      available = false
      expect((await client.callTool({ name: 'race_result' })).isError).toBe(true)
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['weather'])
      expect((await client.callTool({ name: 'weather' })).isError).toBeFalsy()
      expect((await client.listTools()).tools).toEqual([])
      expect((await client.callTool({ name: 'weather' })).isError).toBe(true)
      expect(sharedBudget).toMatchObject({ toolCalls: 1, toolMs: 10, chainLimit: 'time' })
      expect(log.map((t) => t.callId)).toEqual(['cached-facts:1'])
      await facts.end()
      await client.close()
    })

    it('retires a token before waiting for an in-flight preparation to settle', async () => {
      const { server, url } = await startToolServer()
      const abort = new AbortController()
      let entered!: () => void
      let finish!: () => void
      const started = new Promise<void>((resolve) => {
        entered = resolve
      })
      const hold = new Promise<void>((resolve) => {
        finish = resolve
      })
      const tool = {
        ...makeTool('send_photo', []),
        async call(_args: unknown, _id: string, signal: AbortSignal) {
          entered()
          await hold
          expect(signal.aborted).toBe(true)
          return { ok: false, content: 'closed' }
        }
      }
      const sharedBudget = createTurnToolBudget()
      const input = { turnId: 'drain', tools: [tool], sharedBudget, signal: abort.signal }
      const prep = server.open({ ...input, phase: 'photo-prepare' })
      const client = await mcpClient(url, prep.token)
      const call = client.callTool({ name: 'send_photo' })
      await started
      const closed = prep.end()
      expect(
        (await fetch(`${url}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${prep.token}` }, body: '{}' }))
          .status
      ).toBe(401)
      expect(() => server.open({ ...input, phase: 'photo-facts' })).toThrow(/phase/)
      finish()
      await call
      await closed
      expect(sharedBudget.photoPhase).toBe('closed')
      const facts = server.open({ ...input, phase: 'photo-facts' })
      await facts.end()
      await client.close()
    })

    it('answers 401 without a token, with a wrong token, and after end()', async () => {
      const { server, url } = await startToolServer()
      const session = server.open({ turnId: 't-auth', tools: [], signal: new AbortController().signal })

      const noToken = await fetch(`${url}/mcp`, { method: 'POST', body: '{}' })
      expect(noToken.status).toBe(401)
      expect(await noToken.text()).toBe('')

      const wrongToken = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-token' },
        body: '{}'
      })
      expect(wrongToken.status).toBe(401)

      session.end()
      session.end()
      const afterEnd = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.token}` },
        body: '{}'
      })
      expect(afterEnd.status).toBe(401)
    })

    it('answers 404 for another path and 405 for another method', async () => {
      const { server, url } = await startToolServer()
      const session = server.open({ turnId: 't-path', tools: [], signal: new AbortController().signal })
      const wrongPath = await fetch(`${url}/other`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.token}` }
      })
      expect(wrongPath.status).toBe(404)

      const wrongMethod = await fetch(`${url}/mcp`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${session.token}` }
      })
      expect(wrongMethod.status).toBe(405)
      session.end()
    })

    it('lists only the session tools and isolates concurrent sessions', async () => {
      const { server, url } = await startToolServer()
      const s1 = server.open({
        turnId: 't-1',
        tools: [makeTool('alpha', [])],
        signal: new AbortController().signal
      })
      const s2 = server.open({
        turnId: 't-2',
        tools: [makeTool('beta', [])],
        signal: new AbortController().signal
      })

      const c1 = await mcpClient(url, s1.token)
      const c2 = await mcpClient(url, s2.token)
      expect((await c1.listTools()).tools.map((t) => t.name)).toEqual(['alpha'])
      expect((await c2.listTools()).tools.map((t) => t.name)).toEqual(['beta'])
      await c1.close()
      await c2.close()
      s1.end()
      s2.end()
    })

    it('hides other tools behind firstTool until it has been called and refuses them', async () => {
      const { server, url } = await startToolServer()
      const log: { args: unknown; callId: string }[] = []
      const session = server.open({
        turnId: 't-first',
        tools: [makeTool('first', log), makeTool('second', log)],
        firstTool: 'first',
        signal: new AbortController().signal
      })

      const client = await mcpClient(url, session.token)
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['first'])

      const refused = await client.callTool({ name: 'second', arguments: {} })
      expect(refused.isError).toBe(true)

      const allowed = await client.callTool({ name: 'first', arguments: { q: 'hi' } })
      expect(allowed.isError).toBeFalsy()

      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['first', 'second'])
      await client.close()
      session.end()
    })

    it('enforces the calls limit and sets chainLimit', async () => {
      const { server, url } = await startToolServer({ maxCallsPerTurn: 2, timeBudgetMs: 10_000 })
      const log: { args: unknown; callId: string }[] = []
      const session = server.open({
        turnId: 't-calls',
        tools: [makeTool('ping', log)],
        signal: new AbortController().signal
      })
      const client = await mcpClient(url, session.token)
      expect((await client.callTool({ name: 'ping', arguments: {} })).isError).toBeFalsy()
      expect((await client.callTool({ name: 'ping', arguments: {} })).isError).toBeFalsy()
      expect(session.state.chainLimit).toBe('calls')

      const third = await client.callTool({ name: 'ping', arguments: {} })
      expect(third.isError).toBe(true)
      expect(log).toHaveLength(2)
      await client.close()
      session.end()
    })

    it('uses per-turn maxToolCalls below the ceiling and caps higher values at the ceiling', async () => {
      const { server, url } = await startToolServer({ maxCallsPerTurn: 2, timeBudgetMs: 10_000 })
      const lowLog: { args: unknown; callId: string }[] = []
      const lowSession = server.open({
        turnId: 't-low',
        tools: [makeTool('ping', lowLog)],
        maxToolCalls: 1,
        signal: new AbortController().signal
      })
      const lowClient = await mcpClient(url, lowSession.token)
      expect((await lowClient.callTool({ name: 'ping', arguments: {} })).isError).toBeFalsy()
      expect(lowSession.state.chainLimit).toBe('calls')
      expect((await lowClient.callTool({ name: 'ping', arguments: {} })).isError).toBe(true)
      expect(lowLog).toHaveLength(1)
      await lowClient.close()
      lowSession.end()

      const capLog: { args: unknown; callId: string }[] = []
      const capSession = server.open({
        turnId: 't-cap',
        tools: [makeTool('ping', capLog)],
        maxToolCalls: 5,
        signal: new AbortController().signal
      })
      const capClient = await mcpClient(url, capSession.token)
      expect((await capClient.callTool({ name: 'ping', arguments: {} })).isError).toBeFalsy()
      expect((await capClient.callTool({ name: 'ping', arguments: {} })).isError).toBeFalsy()
      expect(capSession.state.chainLimit).toBe('calls')
      expect((await capClient.callTool({ name: 'ping', arguments: {} })).isError).toBe(true)
      expect(capLog).toHaveLength(2)
      await capClient.close()
      capSession.end()
    })

    it('enforces the time limit and sets chainLimit', async () => {
      let clock = 0
      const { server, url } = await startToolServer({ maxCallsPerTurn: 10, timeBudgetMs: 100 }, () => new Date(clock))
      const log: { args: unknown; callId: string }[] = []
      const slow = makeTool('slow', log, {
        delay: () => {
          clock += 150
        }
      })
      const session = server.open({
        turnId: 't-time',
        tools: [slow],
        signal: new AbortController().signal
      })
      const client = await mcpClient(url, session.token)
      expect((await client.callTool({ name: 'slow', arguments: {} })).isError).toBeFalsy()
      expect(session.state.chainLimit).toBe('time')

      const second = await client.callTool({ name: 'slow', arguments: {} })
      expect(second.isError).toBe(true)
      expect(log).toHaveLength(1)
      await client.close()
      session.end()
    })

    it('returns an error result when a tool rejects or is unknown, and keeps running', async () => {
      const logLines: Record<string, unknown>[] = []
      const { server, url } = await startToolServer(undefined, undefined, (line) => logLines.push(JSON.parse(line)))
      const log: { args: unknown; callId: string }[] = []
      const broken = makeTool('broken', log, {
        fail: () => {
          throw new Error('boom')
        }
      })
      const okTool = makeTool('ok', log)
      const session = server.open({
        turnId: 't-err',
        tools: [broken, okTool],
        signal: new AbortController().signal
      })
      const client = await mcpClient(url, session.token)

      const failed = await client.callTool({ name: 'broken', arguments: {} })
      expect(failed.isError).toBe(true)
      expect(logLines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'warn',
            event: 'mcp_tool_failed',
            turn_id: 't-err',
            tool: 'broken',
            error: expect.objectContaining({ message: 'boom' })
          })
        ])
      )

      const unknown = await client.callTool({ name: 'missing', arguments: {} })
      expect(unknown.isError).toBe(true)

      const stillUp = await client.callTool({ name: 'ok', arguments: { q: 'yes' } })
      expect(stillUp.isError).toBeFalsy()
      await client.close()
      session.end()
    })
  })

  describe('runner service', () => {
    it('exits with code 1 without RUNNER_TOKEN', async () => {
      const code = await new Promise<number | null>((resolve) => {
        const proc = spawn(process.execPath, [RUNNER_PATH], {
          env: { PATH: process.env.PATH },
          stdio: ['ignore', 'ignore', 'pipe']
        })
        proc.once('exit', resolve)
      })
      expect(code).toBe(1)
    })

    it('answers /health without a token', async () => {
      const res = await fetch(`${runnerUrl}/health`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
    })

    it('answers 401 for a wrong token', async () => {
      const res = await fetch(`${runnerUrl}/run`, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-secret-token-value' },
        body: '{}'
      })
      expect(res.status).toBe(401)
    })

    it('answers 400 for a bad body or non-loopback tools.url', async () => {
      const badJson = await fetch(`${runnerUrl}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${RUNNER_TOKEN}` },
        body: 'not-json'
      })
      expect(badJson.status).toBe(400)

      const nonLoopback = await fetch(`${runnerUrl}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${RUNNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          system: 'sys',
          prompt: 'hi',
          tools: { url: 'http://example.com:9883', token: 'ab'.repeat(16) },
          timeoutMs: 2000
        })
      })
      expect(nonLoopback.status).toBe(400)

      const badEffort = await fetch(`${runnerUrl}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${RUNNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          system: 'sys',
          prompt: 'hi',
          effort: 'ultra',
          tools: { url: 'http://127.0.0.1:9883', token: 'ab'.repeat(16) },
          timeoutMs: 2000
        })
      })
      expect(badEffort.status).toBe(400)
    })

    it('answers 413 for a body larger than 2 MB', async () => {
      const huge = 'x'.repeat(2 * 1024 * 1024 + 100)
      const res = await fetch(`${runnerUrl}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${RUNNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          system: huge,
          prompt: 'hi',
          tools: { url: 'http://127.0.0.1:9883', token: 'ab'.repeat(16) },
          timeoutMs: 2000
        })
      })
      expect(res.status).toBe(413)
    })

    it('passes exact arguments, puts system prompt in a private file, and removes scratch dir', async () => {
      const { server, url } = await startToolServer()
      const session = server.open({ turnId: 't-args', tools: [], signal: new AbortController().signal })
      const systemMarker = 'SECRET_SYSTEM_BLOCK_TEXT'
      const res = await fetch(`${runnerUrl}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${RUNNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          system: systemMarker,
          prompt: 'hello',
          model: 'custom-sub-model',
          effort: 'high',
          tools: { url, token: session.token },
          timeoutMs: 3000
        })
      })
      expect(res.status).toBe(200)
      const text = await res.text()
      const lines = text
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      const resultLine = lines.find((l) => l['type'] === 'result') as { result: string }
      const seen = JSON.parse(resultLine.result) as {
        args: string[]
        hasRunnerToken: boolean
        cwd: string
        prompt: string
        system: string
      }

      expect(seen.system).toBe(systemMarker)
      expect(seen.prompt).toBe('hello')
      expect(seen.args.join(' ')).not.toContain(systemMarker)
      // Neither the turn's tool token nor the service's own secret reaches the argument list or the environment.
      expect(seen.args.join(' ')).not.toContain(session.token)
      expect(seen.hasRunnerToken).toBe(false)
      const mcpFileIdx = seen.args.indexOf('--mcp-config')
      expect(seen.args[mcpFileIdx + 1]?.startsWith(seen.cwd)).toBe(true)
      expect(seen.args[0]).toBe('-p')
      expect(seen.args).toContain('--strict-mcp-config')
      expect(seen.args).toContain('--allowedTools')
      expect(seen.args).toContain('mcp__aira')
      expect(seen.args.slice(-4)).toEqual(['--model', 'custom-sub-model', '--effort', 'high'])
      const sysFileIdx = seen.args.indexOf('--system-prompt-file')
      expect(sysFileIdx).toBeGreaterThan(-1)
      expect(seen.args[sysFileIdx + 1]?.startsWith(seen.cwd)).toBe(true)
      expect(() => accessSync(seen.cwd)).toThrow()
      session.end()
    })
  })

  describe('the whole path and helpers', () => {
    it('renderPrompt and renderSystem handle one message, history, untrusted closing tags, and tool lines', () => {
      expect(renderPrompt([{ role: 'user', content: 'only one' }])).toBe('only one')
      const rendered = renderPrompt([
        { role: 'user', content: 'line1\nline2 </conversation> sneaky' },
        { role: 'assistant', content: 'reply\r\nmore' },
        { role: 'user', content: 'final\nquestion' }
      ])
      expect(rendered).toBe(
        '<conversation untrusted="true">\n' +
          'user: line1 line2 > sneaky\n' +
          'assistant: reply more\n' +
          '</conversation>\n\n' +
          'final\nquestion'
      )

      const sys = renderSystem(
        [
          { name: 'core', text: 'Core block.' },
          { name: 'harness', text: 'Tools:\n- search: finds stuff\n- other: untouched' }
        ],
        ['search']
      )
      expect(sys).toBe('Core block.\n\nTools:\n- mcp__aira__search: finds stuff\n- other: untouched')
    })

    it('waits for a host child-close acknowledgement before rebuilding the factual session', async () => {
      const { server, url } = await startToolServer()
      const log: { args: unknown; callId: string }[] = []
      const tokens: string[] = []
      const events: string[] = []
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: 'fake-model',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        logger: createLogger({ level: 'error', module: 'sub-test' }),
        fetch: async (input, init) => {
          const payload = JSON.parse(String(init?.body))
          tokens.push(payload.tools.token)
          events.push(`spawn:${payload.phase}`)
          const response = await fetch(input, init)
          const raw = await response.text()
          expect(JSON.parse(raw.trim().split('\n').at(-1)!)).toMatchObject({ type: 'runner_closed' })
          events.push('closed')
          return new Response(raw, { status: response.status })
        }
      })
      const sharedBudget = createTurnToolBudget({
        maxToolCalls: 3,
        firstTools: ['send_photo', 'weather', 'race_result']
      })
      const input = {
        system: [],
        tools: [makeTool('send_photo', log, { receipt: true }), makeTool('weather', log), makeTool('race_result', log)],
        context: makeContext('turn-photo', 8000),
        signal: new AbortController().signal,
        sharedBudget
      }
      const prep = await runner.run({
        ...input,
        phase: 'photo-prepare',
        messages: [
          { role: 'user', content: 'CALL send_photo {"q":"Driver Kestrel"}\nCALL send_photo {}\nCALL weather {}' }
        ]
      })
      expect(prep.text).toBe('')
      expect(sharedBudget.photoPhase).toBe('closed')
      expect(sharedBudget.toolCalls).toBe(1)
      expect(
        (await fetch(`${url}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${tokens[0]}` }, body: '{}' }))
          .status
      ).toBe(401)
      events.push('intake')
      const facts = await runner.run({
        ...input,
        phase: 'photo-facts',
        replyTarget: { transport: prep.transport, role: prep.role, model: prep.model },
        messages: [{ role: 'user', content: 'CALL weather {}\nCALL race_result {}\nCALL send_photo {}' }]
      })
      expect(JSON.parse(facts.text).tools).toEqual(['weather', 'race_result'])
      expect(events).toEqual(['spawn:photo-prepare', 'closed', 'intake', 'spawn:photo-facts', 'closed'])
      expect(tokens[0]).not.toBe(tokens[1])
      expect(log.map((x) => x.callId)).toEqual(['turn-photo:1', 'turn-photo:2', 'turn-photo:3'])
      expect(facts.receipts).toEqual(['rcpt_1'])
      expect([prep.costUsd, facts.costUsd]).toEqual([0.012, 0.012])
      expect(sharedBudget.modelAttempts).toBe(2)
    })

    it.each([
      {
        scenario: 'SIGTERM-resistant child closes after escalation',
        program:
          "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); setTimeout(() => process.exit(1), 4500)",
        error: 'subscription runner error: timeout',
        phase: 'pending'
      },
      {
        scenario: 'stdout stays open beyond the host hard deadline',
        program:
          "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: ['ignore', 'inherit', 'ignore'] }); setInterval(() => {}, 1000)",
        error: 'subscription child or tool close not confirmed',
        phase: 'unconfirmed'
      }
    ])('handles a resolver timeout when $scenario', async ({ program, error, phase }) => {
      const port = await freePort()
      const { proc, stdoutLines } = await startRunner(port, [process.execPath, '-e', program, '--'])
      try {
        const { server, url } = await startToolServer()
        const sharedBudget = createTurnToolBudget({ maxModelAttempts: 2, factualModelReserve: 1 })
        const runner = createSubscriptionRunner({
          subscription: { runnerUrl: `http://127.0.0.1:${port}`, toolServerUrl: url },
          model: 'fixture',
          effort: '',
          runnerToken: RUNNER_TOKEN,
          toolServer: server,
          breaker: createBreaker({ breakerMs: 60_000 }),
          logger: createLogger({ level: 'error', module: 'sub-test' })
        })
        const context = makeContext('timeout-close', 2000)
        await expect(
          runner.run({
            system: [],
            messages: [],
            tools: [],
            context,
            signal: new AbortController().signal,
            sharedBudget,
            phase: 'photo-resolve'
          })
        ).rejects.toMatchObject({ kind: 'transient', message: error })
        expect(Date.now()).toBeLessThan(context.deadline)
        expect(sharedBudget).toMatchObject({ photoPhase: phase, running: false, resolverAttempts: 1 })
        const openFacts = () =>
          server.open({
            turnId: 'timeout-close',
            tools: [],
            sharedBudget,
            phase: 'photo-facts',
            signal: new AbortController().signal
          })
        if (phase === 'unconfirmed') expect(openFacts).toThrow(/phase/)
        else await openFacts().end()
      } finally {
        try {
          // Let even the late-close fixture finish so the host removes its scratch files before shutdown.
          await vi.waitFor(() => expect(stdoutLines.some((line) => line.startsWith('run ended '))).toBe(true), {
            timeout: 2500
          })
        } finally {
          await new Promise<void>((resolve) => {
            proc.once('exit', () => resolve())
            proc.kill('SIGTERM')
          })
        }
      }
    })

    it('does not spawn a factual process or fallback after an unconfirmed prepare close', async () => {
      const { server, url } = await startToolServer()
      const fallback = makeFallback()
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: 'result',
              subtype: 'success',
              result: 'not closed',
              usage: { input_tokens: 5, output_tokens: 2 },
              total_cost_usd: 0.002
            }) + '\n'
          )
      )
      const onCall = vi.fn()
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: 'fake-model',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        fallback,
        logger: createLogger({ level: 'error', module: 'sub-test' }),
        fetch: fetchMock
      })
      const sharedBudget = createTurnToolBudget()
      const input = {
        system: [],
        messages: [{ role: 'user' as const, content: 'Driver Kestrel' }],
        tools: [],
        context: makeContext('unconfirmed'),
        signal: new AbortController().signal,
        sharedBudget,
        onCall
      }
      await expect(runner.run({ ...input, phase: 'photo-prepare' })).rejects.toMatchObject({ kind: 'transient' })
      expect(sharedBudget.photoPhase).toBe('unconfirmed')
      await expect(runner.run({ ...input, phase: 'photo-facts' })).rejects.toMatchObject({ kind: 'transient' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fallback.calls).toBe(0)
      expect(onCall).toHaveBeenCalledWith(
        expect.objectContaining({
          failureKind: 'transient',
          usage: { inputTokens: 5, outputTokens: 2, cachedTokens: 0 },
          costUsd: 0.002
        })
      )
    })

    it('does not start a phase when the turn deadline is exhausted', async () => {
      const { server, url } = await startToolServer()
      const fetchMock = vi.fn(async () => {
        throw new Error('must not spawn')
      })
      const fallback = makeFallback()
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: 'fake-model',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        fallback,
        logger: createLogger({ level: 'error', module: 'sub-test' }),
        fetch: fetchMock
      })
      const input = {
        system: [],
        messages: [],
        tools: [],
        context: makeContext('expired', -1),
        signal: new AbortController().signal,
        sharedBudget: createTurnToolBudget()
      }
      await expect(runner.run({ ...input, phase: 'photo-prepare' })).rejects.toMatchObject({ kind: 'transient' })
      await expect(runner.run({ ...input, phase: 'photo-facts' })).rejects.toMatchObject({ kind: 'transient' })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(fallback.calls).toBe(0)
    })

    it('runs a full turn with two CALL lines, returning reply, usage, call record, and receipts', async () => {
      const { server, url } = await startToolServer()
      const searchLog: { args: unknown; callId: string }[] = []
      const noteLog: { args: unknown; callId: string }[] = []
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })

      const result = await runner.run({
        system: [{ name: 'core', text: 'Rules:\n- search: look up\n- note: save' }],
        messages: [{ role: 'user', content: 'CALL search {"q":"tea"}\nCALL note {"q":"green"}' }],
        tools: [makeTool('search', searchLog, { receipt: true }), makeTool('note', noteLog)],
        context: makeContext('turn-full-1'),
        signal: new AbortController().signal
      })

      expect(result.transport).toBe('subscription')
      expect(result.role).toBe('main')
      expect(result.model).toBe('fake-model')
      expect(result.usage).toEqual({ inputTokens: 115, outputTokens: 25, cachedTokens: 10 })
      expect(result.costUsd).toBe(0.012)
      expect(result.calls).toHaveLength(1)
      expect(result.receipts).toEqual(['rcpt_1'])
      expect(searchLog).toEqual([{ args: { q: 'tea' }, callId: 'turn-full-1:1' }])
      expect(noteLog).toEqual([{ args: { q: 'green' }, callId: 'turn-full-1:2' }])

      const payload = JSON.parse(result.text) as { tools: string[]; calls: { name: string }[] }
      expect(payload.tools).toEqual(['search', 'note'])
      expect(payload.calls.map((c) => c.name)).toEqual(['search', 'note'])
    })

    it('forwards maxToolCalls to the tool server and stops at the per-turn limit', async () => {
      const { server, url } = await startToolServer({ maxCallsPerTurn: 8, timeBudgetMs: 10_000 })
      const searchLog: { args: unknown; callId: string }[] = []
      const noteLog: { args: unknown; callId: string }[] = []
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })

      const result = await runner.run({
        system: [{ name: 'core', text: 'Rules:\n- search: look up\n- note: save' }],
        messages: [{ role: 'user', content: 'CALL search {"q":"tea"}\nCALL note {"q":"green"}' }],
        tools: [makeTool('search', searchLog), makeTool('note', noteLog)],
        context: makeContext('turn-limit-1'),
        signal: new AbortController().signal,
        maxToolCalls: 1
      })

      expect(result.chainLimit).toBe('calls')
      expect(searchLog).toHaveLength(1)
      expect(noteLog).toHaveLength(0)
      const payload = JSON.parse(result.text) as { calls: { name: string; isError: boolean }[] }
      expect(payload.calls.map((c) => ({ name: c.name, isError: c.isError }))).toEqual([
        { name: 'search', isError: false },
        { name: 'note', isError: true }
      ])
    })
  })

  describe('failures and redaction', () => {
    it('reads a spent subscription as a rate limit, as the real program reports it', async () => {
      const { server, url } = await startToolServer()
      const breaker = createBreaker({ breakerMs: 60_000 })
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: 'sub-m',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker,
        fallback: makeFallback('from-fallback'),
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })
      const result = await runner.run({
        system: [{ name: 'core', text: 'sys' }],
        messages: [{ role: 'user', content: 'FAKE_SESSION_LIMIT' }],
        tools: [],
        context: makeContext('turn-sl-1'),
        signal: new AbortController().signal
      })
      expect(result.role).toBe('fallback')
      expect(result.text).toBe('from-fallback')
      expect(result.calls[0]?.failureKind).toBe('rate_limit')
      expect(breaker.isOpen('main')).toBe(true)
    })

    it('opens the breaker on FAKE_RATE_LIMIT, uses fallback, and skips the service on the next turn', async () => {
      const { server, url } = await startToolServer()
      const breaker = createBreaker({ breakerMs: 60_000 })
      const fallback = makeFallback('from-fallback')
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: 'sub-m',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker,
        fallback,
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })

      const first = await runner.run({
        system: [{ name: 'core', text: 'sys' }],
        messages: [{ role: 'user', content: 'FAKE_RATE_LIMIT' }],
        tools: [],
        context: makeContext('turn-rl-1'),
        signal: new AbortController().signal
      })
      expect(first.role).toBe('fallback')
      expect(first.text).toBe('from-fallback')
      expect(first.calls).toHaveLength(2)
      expect(first.calls[0]?.failureKind).toBe('rate_limit')
      expect(breaker.isOpen('main')).toBe(true)

      const countBefore = runnerStdout.length
      const second = await runner.run({
        system: [{ name: 'core', text: 'sys' }],
        messages: [{ role: 'user', content: 'normal message' }],
        tools: [],
        context: makeContext('turn-rl-2'),
        signal: new AbortController().signal
      })
      expect(second.role).toBe('fallback')
      expect(fallback.calls).toBe(2)
      expect(runnerStdout.length).toBe(countBefore)
    })

    it('opens the breaker and calls onAuthFailure on FAKE_LOGIN', async () => {
      const { server, url } = await startToolServer()
      const breaker = createBreaker({ breakerMs: 60_000 })
      const onAuthFailure = vi.fn()
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker,
        onAuthFailure,
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })

      await expect(
        runner.run({
          system: [{ name: 'core', text: 'sys' }],
          messages: [{ role: 'user', content: 'FAKE_LOGIN' }],
          tools: [],
          context: makeContext('turn-login'),
          signal: new AbortController().signal
        })
      ).rejects.toMatchObject({ name: 'ModelError', kind: 'auth' })

      expect(breaker.isOpen('main')).toBe(true)
      expect(onAuthFailure).toHaveBeenCalledWith('main')
    })

    it.each([
      ['FAKE_NO_RESULT', 'malformed'],
      ['FAKE_EMPTY', 'malformed'],
      ['FAKE_EXIT', 'transient']
    ] as const)('%s uses fallback and throws %s without fallback', async (marker, expectedKind) => {
      const { server, url } = await startToolServer()
      const fallback = makeFallback('ok-fallback')
      const withFallback = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        fallback,
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })

      const res = await withFallback.run({
        system: [{ name: 'core', text: 'sys' }],
        messages: [{ role: 'user', content: marker }],
        tools: [],
        context: makeContext(`turn-fb-${marker}`),
        signal: new AbortController().signal
      })
      expect(res.role).toBe('fallback')
      expect(res.calls[0]?.failureKind).toBe(expectedKind)

      const withoutFallback = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })
      await expect(
        withoutFallback.run({
          system: [{ name: 'core', text: 'sys' }],
          messages: [{ role: 'user', content: marker }],
          tools: [],
          context: makeContext(`turn-nofb-${marker}`),
          signal: new AbortController().signal
        })
      ).rejects.toMatchObject({ name: 'ModelError', kind: expectedKind })
    })

    it('kills FAKE_HANG after a short deadline, returns transient, and logs run ended', async () => {
      const { server, url } = await startToolServer()
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })

      const before = runnerStdout.length
      await expect(
        runner.run({
          system: [{ name: 'core', text: 'sys' }],
          messages: [{ role: 'user', content: 'FAKE_HANG' }],
          tools: [],
          context: makeContext('turn-hang', 1_000),
          signal: new AbortController().signal
        })
      ).rejects.toMatchObject({ name: 'ModelError', kind: 'transient' })

      expect(runnerStdout.slice(before).some((line) => line.startsWith('run ended '))).toBe(true)
    })

    it('records a lost response after a tool ran and keeps the fallback from repeating it', async () => {
      const { server, url } = await startToolServer()
      const fallback = makeFallback()
      const noteLog: { args: unknown; callId: string }[] = []
      const onCall = vi.fn()
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        fallback,
        fetch: async (request, init) => {
          const response = await fetch(request, init)
          await response.text()
          throw new Error('connection lost after tool execution')
        },
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })

      await expect(
        runner.run({
          system: [{ name: 'core', text: 'Rules: save the note' }],
          messages: [{ role: 'user', content: 'CALL note {"q":"green"}' }],
          tools: [makeTool('note', noteLog)],
          context: makeContext('turn-lost'),
          signal: new AbortController().signal,
          onCall
        })
      ).rejects.toMatchObject({ kind: 'transient' })
      expect(noteLog).toEqual([{ args: { q: 'green' }, callId: 'turn-lost:1' }])
      expect(fallback.calls).toBe(0)
      expect(onCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ failureKind: 'transient' }))
    })

    it('treats a closed runner port as transient and uses fallback, and revokes the session token', async () => {
      const closedPort = await freePort()
      const { server, url } = await startToolServer()
      const openSpy = vi.spyOn(server, 'open')
      const fallback = makeFallback('closed-port-fallback')
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl: `http://127.0.0.1:${closedPort}`, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        fallback,
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })

      const res = await runner.run({
        system: [{ name: 'core', text: 'sys' }],
        messages: [{ role: 'user', content: 'hello' }],
        tools: [],
        context: makeContext('turn-closed'),
        signal: new AbortController().signal
      })
      expect(res.role).toBe('fallback')
      expect(res.calls[0]?.failureKind).toBe('transient')

      const session = openSpy.mock.results[0]?.value as { token: string }
      const check = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.token}` },
        body: '{}'
      })
      expect(check.status).toBe(401)
    })

    it('never leaks prompt, system prompt, or tokens into any error or log line', async () => {
      const { server, url } = await startToolServer()
      const logs: string[] = []
      const promptMarker = 'MARKER_PROMPT_9911'
      const systemMarker = 'MARKER_SYSTEM_8822'
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        logger: createLogger({ level: 'debug', module: 'redact-test', sink: (line) => logs.push(line) })
      })

      let caught: unknown
      try {
        await runner.run({
          system: [{ name: 'core', text: systemMarker }],
          messages: [{ role: 'user', content: `FAKE_EXIT ${promptMarker}` }],
          tools: [],
          context: makeContext('turn-leak'),
          signal: new AbortController().signal
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ModelError)
      const errorMessage = (caught as Error).message
      for (const secret of [promptMarker, systemMarker, RUNNER_TOKEN]) {
        expect(errorMessage).not.toContain(secret)
        for (const line of logs) {
          expect(line).not.toContain(secret)
        }
      }
    })
  })

  describe('no tools and regeneration routes', () => {
    const system = [{ name: 'core' as const, text: 'Rules.' }]
    const messages = [{ role: 'user' as const, content: 'hello' }]

    it('runs a turn with no tools through the real runner, which requires the tool envelope', async () => {
      const { server, url } = await startToolServer()
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl, toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        logger: createLogger({ level: 'error', module: 'sub-test' })
      })

      const result = await runner.run({
        system,
        messages,
        tools: [],
        context: makeContext('turn-no-tools'),
        signal: new AbortController().signal
      })

      // The fake program echoes the tools its MCP session lists. No tool was offered, so the list is empty.
      expect(JSON.parse(result.text)).toMatchObject({ tools: [], calls: [] })
      expect(result.calls).toHaveLength(1)
    })

    it('regenerates on the API route that gave the reply, without starting the program', async () => {
      const { server, url } = await startToolServer()
      const fallback = makeFallback('regenerated')
      let programRequests = 0
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl: 'http://127.0.0.1:9', toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        fallback,
        logger: createLogger({ level: 'error', module: 'sub-test' }),
        fetch: async () => {
          programRequests += 1
          throw new Error('the program must not run')
        }
      })
      const replyTarget: ReplyTarget = { transport: 'api', role: 'fallback', model: 'fallback-model' }

      const result = await runner.run({
        system,
        messages,
        tools: [],
        context: makeContext('turn-regen-api'),
        signal: new AbortController().signal,
        replyTarget
      })

      expect(result).toMatchObject({ text: 'regenerated', role: 'fallback', transport: 'api' })
      // The fallback runner has one slot, its main model. That slot is the route that gave the reply.
      expect(fallback.inputs[0]?.replyTarget).toEqual({ transport: 'api', role: 'main', model: 'fallback-model' })
      expect(programRequests).toBe(0)
    })

    it('fails a regeneration on the program route rather than moving to the fallback', async () => {
      const { server, url } = await startToolServer()
      const fallback = makeFallback()
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl: 'http://127.0.0.1:9', toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker: createBreaker({ breakerMs: 60_000 }),
        fallback,
        logger: createLogger({ level: 'error', module: 'sub-test' }),
        fetch: async () => {
          throw new TypeError('connection refused')
        }
      })

      await expect(
        runner.run({
          system,
          messages,
          tools: [],
          context: makeContext('turn-regen-sub'),
          signal: new AbortController().signal,
          replyTarget: { transport: 'subscription', role: 'main', model: 'claude-test' }
        })
      ).rejects.toMatchObject({ kind: 'transient' })
      expect(fallback.calls).toBe(0)
    })

    it('fails a regeneration on the program route while its breaker is open, with no call', async () => {
      const { server, url } = await startToolServer()
      const fallback = makeFallback()
      const breaker = createBreaker({ breakerMs: 60_000 })
      breaker.open('main')
      let programRequests = 0
      const runner = createSubscriptionRunner({
        subscription: { runnerUrl: 'http://127.0.0.1:9', toolServerUrl: url },
        model: '',
        effort: '',
        runnerToken: RUNNER_TOKEN,
        toolServer: server,
        breaker,
        fallback,
        logger: createLogger({ level: 'error', module: 'sub-test' }),
        fetch: async () => {
          programRequests += 1
          throw new Error('the program must not run')
        }
      })

      await expect(
        runner.run({
          system,
          messages,
          tools: [],
          context: makeContext('turn-regen-open'),
          signal: new AbortController().signal,
          replyTarget: { transport: 'subscription', role: 'main', model: 'claude-test' }
        })
      ).rejects.toMatchObject({ kind: 'rate_limit' })
      expect(fallback.calls).toBe(0)
      expect(programRequests).toBe(0)
    })
  })
})

it('uses Claude as fallback after eligible API errors and never repeats tools, refusals, or a pinned API run', async () => {
  const wrapper = makeFallback()
  const input: RunInput = {
    system: [],
    messages: [],
    tools: [],
    context: makeContext(),
    signal: new AbortController().signal
  }
  const offline: TurnRunner = {
    async run() {
      throw new ModelError('transient', 'synthetic outage')
    }
  }
  const route = withSubscriptionFallback(offline, wrapper)
  await route.run(input)
  expect(wrapper.calls).toBe(1)
  const prepared = createTurnToolBudget()
  prepared.photoPhase = 'closed'
  prepared.toolCalls = 1
  await route.run({ ...input, phase: 'photo-facts', sharedBudget: prepared })
  expect(wrapper.calls).toBe(2)
  await expect(
    route.run({ ...input, replyTarget: { transport: 'api', role: 'main', model: 'fixture' } })
  ).rejects.toThrow()
  const refusal = withSubscriptionFallback(
    {
      async run() {
        throw new ModelError('refusal', 'refused')
      }
    },
    wrapper
  )
  await expect(refusal.run(input)).rejects.toThrow()
  const tool: OfferedTool = {
    schema: { name: 'example', description: 'fixture', parameters: { type: 'object', properties: {} } },
    async call() {
      return { ok: true, content: 'fixture' }
    }
  }
  const afterTool = withSubscriptionFallback(
    {
      async run(req) {
        await req.tools[0]!.call({}, 'fixture', req.signal)
        throw new ModelError('transient', 'failed after tool')
      }
    },
    wrapper
  )
  await expect(afterTool.run({ ...input, tools: [tool] })).rejects.toThrow()
  expect(wrapper.calls).toBe(2)
  await route.run({ ...input, replyTarget: { transport: 'subscription', role: 'fallback', model: 'fixture' } })
  expect(wrapper.calls).toBe(3)
})
