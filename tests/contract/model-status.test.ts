import { describe, expect, it } from 'vitest'
import { isStatusAnswer } from '../../site/src/lib/model-answers.js'
import { createModelStatus } from '../../src/config/model-status.js'
import type { Config } from '../../src/config/schema.js'
import { recordModelCall } from '../../src/records/turn-record.js'
import type { Storage } from '../../src/storage/database.js'
import { testConfig } from '../support/core.js'
import { tmpStorage } from '../support/tmp.js'

// The model status endpoint (docs/trd/site.md#model-status) against a fake fetch: no provider is ever called.

const KEY = 'test-secret-key-123'
const START = Date.parse('2026-12-17T00:00:00.000Z')

interface FakeCall {
  url: string
  headers: Record<string, string>
  redirect?: RequestInit['redirect']
}

function respond(status: number, body: unknown = {}): Response {
  return { status, json: async () => body } as Response
}

type Handler = (url: string) => Response | Promise<Response>

function setup(
  mutate: (config: Config) => void,
  env: NodeJS.ProcessEnv,
  handler: Handler,
  storage: Storage = tmpStorage(),
  liveOnRefreshOnly = false
) {
  const calls: FakeCall[] = []
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, redirect: init?.redirect })
    return handler(url)
  }) as unknown as typeof fetch
  let t = START
  const config = testConfig((config) => {
    config.llm.fallback.model = ''
    mutate(config)
  })
  const status = createModelStatus({
    config,
    env: () => env,
    storage,
    fetch: fetchFake,
    now: () => t,
    liveOnRefreshOnly
  })
  return {
    status,
    calls,
    advance: (ms: number) => {
      t += ms
    }
  }
}

describe('model status live check', () => {
  it('reports ok for an anthropic 200 and never carries the key', async () => {
    const { status, calls } = setup(
      () => {},
      { LLM_API_KEY: KEY },
      () => respond(200, { data: [] })
    )
    const result = await status.get(false)
    expect(result.roles).toHaveLength(1)
    expect(result.roles[0]).toMatchObject({
      role: 'main',
      check: { state: 'ok', checkedAt: '2026-12-17T00:00:00.000Z' },
      lastCall: null
    })
    expect(result.roles[0]?.check.detail).toBeUndefined()
    expect(calls).toEqual([
      {
        url: 'https://api.anthropic.com/v1/models',
        headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
        redirect: 'manual'
      }
    ])
    expect(JSON.stringify(result)).not.toContain(KEY)
  })

  it('reports auth_failed on a 401 with no repeated detail', async () => {
    const { status } = setup(
      () => {},
      { LLM_API_KEY: KEY },
      () => respond(401, { error: { message: 'provider detail stays out' } })
    )
    const result = await status.get(false)
    expect(result.roles[0]?.check.state).toBe('auth_failed')
    // The label already says the key was rejected; no detail repeats it.
    expect(result.roles[0]?.check.detail).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('provider detail')
    expect(JSON.stringify(result)).not.toContain(KEY)
  })

  it('computes the OpenRouter balance and key limit', async () => {
    const { status, calls } = setup(
      (config) => {
        config.llm.main = { ...config.llm.main, provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1' }
      },
      { LLM_API_KEY: KEY },
      (url) =>
        url.endsWith('/key')
          ? respond(200, { data: { limit: 10, limit_remaining: 7.5, limit_reset: 'daily' } })
          : respond(200, { data: { total_credits: 20.25, total_usage: 5.1 } })
    )
    const result = await status.get(false)
    expect(result.roles[0]?.check.state).toBe('ok')
    expect(result.roles[0]?.balance).toEqual({
      remainingUsd: 15.15,
      keyLimitRemainingUsd: 7.5,
      keyLimitReset: 'daily'
    })
    expect(calls.map((call) => call.url)).toEqual([
      'https://openrouter.ai/api/v1/key',
      'https://openrouter.ai/api/v1/credits'
    ])
    expect(calls.every((call) => call.headers['authorization'] === `Bearer ${KEY}`)).toBe(true)
    expect(JSON.stringify(result)).not.toContain(KEY)
  })

  it('omits the key limit when the key has none', async () => {
    const { status } = setup(
      (config) => {
        config.llm.main = { ...config.llm.main, provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1' }
      },
      { LLM_API_KEY: KEY },
      (url) =>
        url.endsWith('/key')
          ? respond(200, { data: { limit: null, limit_remaining: null, limit_reset: null } })
          : respond(200, { data: { total_credits: 3, total_usage: 1.25 } })
    )
    const result = await status.get(false)
    expect(result.roles[0]?.balance).toEqual({ remainingUsd: 1.75 })
  })

  it('reports unreachable on a timeout and on a network error', async () => {
    const timedOut = setup(
      () => {},
      { LLM_API_KEY: KEY },
      () => {
        const error = new Error('timed out')
        error.name = 'TimeoutError'
        throw error
      }
    )
    expect((await timedOut.status.get(false)).roles[0]?.check).toMatchObject({
      state: 'unreachable',
      detail: 'No answer within 5 seconds'
    })

    const down = setup(
      () => {},
      { LLM_API_KEY: KEY },
      () => {
        throw new TypeError('fetch failed')
      }
    )
    expect((await down.status.get(false)).roles[0]?.check).toMatchObject({
      state: 'unreachable',
      detail: 'Endpoint error'
    })

    const broken = setup(
      () => {},
      { LLM_API_KEY: KEY },
      () => respond(500, { error: 'provider detail stays out' })
    )
    const result = await broken.status.get(false)
    expect(result.roles[0]?.check).toMatchObject({ state: 'unreachable', detail: 'Endpoint error' })
    expect(JSON.stringify(result)).not.toContain('provider detail')
  })

  it('is unsupported with no key and makes no request', async () => {
    const { status, calls } = setup(
      () => {},
      {},
      () => respond(200)
    )
    const result = await status.get(true)
    expect(result.roles[0]?.check).toMatchObject({ state: 'unsupported', detail: 'No API key here' })
    expect(calls).toEqual([])
  })

  it('is unsupported on the subscription transport even with a key', async () => {
    const { status, calls } = setup(
      (config) => {
        config.llm.transport = 'subscription'
      },
      { LLM_API_KEY: KEY },
      () => respond(200)
    )
    const result = await status.get(false)
    expect(result.roles[0]?.check).toMatchObject({
      state: 'unsupported',
      detail: 'Subscription transport has no key to check'
    })
    expect(calls).toEqual([])
  })

  it('reports the provider detail for an aira-router role with no key', async () => {
    const { status, calls } = setup(
      (config) => {
        config.llm.main = { ...config.llm.main, provider: 'aira-router' }
      },
      {},
      () => respond(200)
    )
    const result = await status.get(false)
    expect(result.roles[0]?.check).toMatchObject({ state: 'unsupported', detail: 'Not checked for this provider' })
    expect(calls).toEqual([])
  })
})

describe('model status review fixes', () => {
  const openRouter = (config: Config) => {
    config.llm.main = { ...config.llm.main, provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1' }
  }

  it('keeps the key limit when /credits refuses an ordinary key', async () => {
    const { status } = setup(openRouter, { LLM_API_KEY: KEY }, (url) =>
      url.endsWith('/key')
        ? respond(200, { data: { limit: 2.5, limit_remaining: 2, limit_reset: 'daily' } })
        : respond(403, { error: { message: 'Only management keys can perform this operation' } })
    )
    const result = await status.get(false)
    expect(result.roles[0]?.check.state).toBe('ok')
    expect(result.roles[0]?.balance).toEqual({ keyLimitRemainingUsd: 2, keyLimitReset: 'daily' })
    expect(JSON.stringify(result)).not.toContain('management')
  })

  it('never follows a redirect, and a redirect is not ok', async () => {
    const { status, calls } = setup(
      (config) => {
        config.llm.main = { ...config.llm.main, provider: 'anthropic', baseUrl: 'https://gateway.invalid/anthropic/' }
      },
      { LLM_API_KEY: KEY },
      () => respond(302)
    )
    const result = await status.get(false)
    expect(calls.map((call) => call.redirect)).toEqual(['manual'])
    // The Anthropic check keeps the base path prefix the reply client uses.
    expect(calls[0]?.url).toBe('https://gateway.invalid/anthropic/v1/models')
    expect(result.roles[0]?.check.state).toBe('unreachable')
  })

  it('checks both roles at the same time', async () => {
    let inFlight = 0
    let peak = 0
    const { status } = setup(
      (config) => {
        config.llm.main = { ...config.llm.main, provider: 'anthropic', baseUrl: 'https://api.anthropic.com' }
        config.llm.fallback = {
          ...config.llm.fallback,
          provider: 'openai-compatible',
          model: 'fixture-fallback',
          baseUrl: 'https://models.invalid/v1'
        }
      },
      { LLM_API_KEY: KEY, LLM_FALLBACK_API_KEY: KEY },
      async () => {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await new Promise((done) => setTimeout(done, 20))
        inFlight -= 1
        return respond(200)
      }
    )
    const result = await status.get(false)
    expect(result.roles.map((role) => role.role)).toEqual(['main', 'fallback'])
    expect(peak).toBe(2)
  })
})

describe('model status caching', () => {
  it('caches for 60 seconds and throttles refresh to once per 10 seconds', async () => {
    const { status, calls, advance } = setup(
      () => {},
      { LLM_API_KEY: KEY },
      () => respond(200, { data: [] })
    )
    await status.get(false)
    expect(calls).toHaveLength(1)

    await status.get(false)
    await status.get(true)
    expect(calls).toHaveLength(1)

    advance(11_000)
    await status.get(true)
    expect(calls).toHaveLength(2)

    await status.get(true)
    await status.get(false)
    expect(calls).toHaveLength(2)

    advance(60_000)
    await status.get(false)
    expect(calls).toHaveLength(3)
  })
})

describe('model status on a standalone core', () => {
  it('contacts the provider only for a refresh and then keeps the last check of this process', async () => {
    const { status, calls, advance } = setup(
      () => {},
      { LLM_API_KEY: KEY },
      () => respond(200, { data: [] }),
      tmpStorage(),
      true
    )
    expect((await status.get(false)).roles[0]?.check).toEqual({
      state: 'unsupported',
      checkedAt: '2026-12-17T00:00:00.000Z',
      detail: 'Not checked yet'
    })
    expect(calls).toEqual([])
    const refreshed = (await status.get(true)).roles[0]?.check
    expect(refreshed?.state).toBe('ok')
    expect(calls).toHaveLength(1)
    // Long past the host cache window: a plain read still asks no provider.
    advance(3_600_000)
    expect((await status.get(false)).roles[0]?.check).toEqual(refreshed)
    expect(calls).toHaveLength(1)
  })

  it('names the revision it runs', async () => {
    const config = testConfig()
    const revision = '33333333-3333-4333-8333-333333333333'
    const status = createModelStatus({ config, env: () => ({}), storage: tmpStorage(), revision })
    expect((await status.get(false)).revision).toBe(revision)
    expect(isStatusAnswer(await status.get(false), true)).toBe(true)
  })

  it('keeps the reason a role cannot be checked', async () => {
    const { status, calls } = setup(
      () => {},
      {},
      () => respond(200),
      tmpStorage(),
      true
    )
    expect((await status.get(false)).roles[0]?.check.detail).toBe('No API key here')
    expect(calls).toEqual([])
  })
})

describe('model status last call', () => {
  it('reads the newest model_call row of each role', async () => {
    const storage = tmpStorage()
    storage.tx((db) => {
      recordModelCall(db, {
        role: 'main',
        model: 'main-model',
        transport: 'api',
        attempt: 1,
        startedAt: new Date('2026-12-17T01:00:00.000Z'),
        durationMs: 5
      })
      recordModelCall(db, {
        role: 'main',
        model: 'main-model',
        transport: 'api',
        attempt: 1,
        startedAt: new Date('2026-12-17T02:00:00.000Z'),
        durationMs: 5,
        failureKind: 'auth'
      })
      recordModelCall(db, {
        role: 'fallback',
        model: 'fallback-model',
        transport: 'api',
        attempt: 1,
        startedAt: new Date('2026-12-17T03:00:00.000Z'),
        durationMs: 5
      })
    })
    const { status } = setup(
      (config) => {
        config.llm.fallback.model = 'fallback-model'
      },
      {},
      () => respond(200),
      storage
    )
    const result = await status.get(false)
    expect(result.roles.map((role) => role.role)).toEqual(['main', 'fallback'])
    expect(result.roles[0]?.lastCall).toEqual({
      at: '2026-12-17T02:00:00.000Z',
      ok: false,
      failureKind: 'auth'
    })
    expect(result.roles[1]?.lastCall).toEqual({ at: '2026-12-17T03:00:00.000Z', ok: true })
  })
})
