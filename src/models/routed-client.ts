import type { Storage } from '../storage/database.js'
import type { ModelCallRecord } from '../turn/types.js'
import type { Breaker } from './breaker.js'
import { retryDelayMs } from './retry-delay.js'
import { addSpend, spendState } from './spend.js'
import { type ModelClient, ModelError, type ModelRequest, type ModelResponse } from './types.js'

export interface RoutedTarget {
  client: ModelClient
  model: string
  effort?: string
}

/** One reply's route: the configured role and model that gave it. */
export interface ReplyRoute {
  role: 'main' | 'fallback'
  model: string
}

export interface RoutedClientOptions {
  main: RoutedTarget
  fallback?: RoutedTarget
  config: { llm: { maxRetries: number; monthlyBudgetUsd: number } }
  breaker: Breaker
  storage: Storage
  /** 'api' counts against the cap. 'subscription' does not. */
  transport: 'api' | 'subscription'
  /** Called once per attempt, success or failure, so the caller can write model_call rows. */
  onCall?: (record: ModelCallRecord) => void
  onSpendError?: (error: unknown) => void
  /** Called when a role fails with auth, for the operator alert. */
  onAuthFailure?: (role: string) => void
  /** Waits between retries. Replaced in tests. Default: a timer that the signal can cut short. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Absolute deadline for reply generation. Background callers use the configured retry count. */
  deadline?: number
  now?: () => Date
  /** A regeneration's route. Only this role and model answer, and no other target does. */
  pin?: ReplyRoute
  /** The caller accounts for the first request; every additional actual attempt uses this gate. */
  beforeRetry?: () => void
  /** A bounded photo phase keeps a fallback that has already answered; never re-probe the failed primary. */
  retainFallback?: boolean
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new ModelError('transient', 'aborted'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new ModelError('transient', 'aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function toModelError(err: unknown): ModelError {
  if (err instanceof ModelError) return err
  const message = err instanceof Error ? err.message : String(err)
  return new ModelError('transient', message, { cause: err })
}

export function createRoutedClient(options: RoutedClientOptions): ModelClient {
  const now = options.now ?? (() => new Date())
  const sleep = options.sleep ?? defaultSleep
  let fallbackRetained = false

  const checkBudget = () => {
    if (!spendState(options.storage, options.config.llm.monthlyBudgetUsd, now).repliesAllowed) {
      throw new ModelError('budget', 'monthly budget reached')
    }
  }

  const callTarget = async (
    role: 'main' | 'fallback',
    target: RoutedTarget,
    baseRequest: ModelRequest,
    attemptState: { count: number; earliestAttemptAt: number },
    signal?: AbortSignal
  ): Promise<{ ok: true; response: ModelResponse } | { ok: false; error: ModelError }> => {
    let transientRetries = 0
    let malformedRetried = false

    while (true) {
      if (signal?.aborted) {
        throw new ModelError('transient', 'aborted')
      }

      if (
        options.deadline !== undefined &&
        Math.max(attemptState.earliestAttemptAt, now().getTime()) >= options.deadline
      ) {
        throw new ModelError('transient', 'turn deadline reached')
      }
      if (attemptState.count > 0) checkBudget()
      if (options.breaker.isOpen(role)) {
        return { ok: false, error: new ModelError('rate_limit', 'the reply route is rate limited') }
      }

      if (attemptState.count > 0) options.beforeRetry?.()
      attemptState.count += 1
      const attempt = attemptState.count
      const startedAt = now()
      const request: ModelRequest = { ...baseRequest, role, model: target.model }
      const effort = target.effort && target.effort !== '' ? target.effort : undefined

      try {
        const response = await target.client.call(request, signal)
        options.onCall?.({
          role,
          model: target.model,
          ...(effort ? { effort } : {}),
          transport: options.transport,
          attempt,
          startedAt,
          durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
          usage: response.usage,
          costUsd: response.costUsd
        })
        try {
          options.storage.tx((db) => {
            addSpend(
              db,
              {
                role,
                counted: options.transport === 'api',
                costUsd: response.costUsd,
                inputTokens: response.usage.inputTokens,
                outputTokens: response.usage.outputTokens
              },
              now
            )
          })
        } catch (error) {
          options.onSpendError?.(error)
        }
        return { ok: true, response }
      } catch (rawErr) {
        const err = toModelError(rawErr)
        options.onCall?.({
          role,
          model: target.model,
          ...(effort ? { effort } : {}),
          transport: options.transport,
          attempt,
          startedAt,
          durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
          error: err,
          failureKind: err.kind
        })

        if (signal?.aborted) {
          throw new ModelError('transient', 'aborted', { cause: err })
        }

        if (err.kind === 'refusal' || err.kind === 'budget') {
          throw err
        }

        if (err.kind === 'rate_limit' || err.kind === 'auth') {
          options.breaker.open(role)
          if (err.kind === 'auth') {
            options.onAuthFailure?.(role)
          }
          return { ok: false, error: err }
        }

        if (err.kind === 'malformed') {
          if (!malformedRetried) {
            malformedRetried = true
            continue
          }
          return { ok: false, error: err }
        }

        const { maxRetries } = options.config.llm
        const canSwitch = role === 'main' && !options.pin && options.fallback && !options.breaker.isOpen('fallback')
        if (maxRetries === 0 || ((options.deadline === undefined || canSwitch) && transientRetries >= maxRetries)) {
          return { ok: false, error: err }
        }
        const delayMs = retryDelayMs(transientRetries++)
        // Count scheduled waits even when the injected clock stands still.
        const nextAttemptAt = Math.max(now().getTime(), attemptState.earliestAttemptAt) + delayMs
        if (options.deadline !== undefined && nextAttemptAt >= options.deadline) {
          return { ok: false, error: err }
        }
        attemptState.earliestAttemptAt = nextAttemptAt
        try {
          await sleep(delayMs, signal)
        } catch (sleepErr) {
          if (signal?.aborted) throw new ModelError('transient', 'aborted', { cause: sleepErr })
          throw toModelError(sleepErr)
        }
      }
    }
  }

  return {
    async call(request, signal) {
      if (signal?.aborted) {
        throw new ModelError('transient', 'aborted')
      }

      checkBudget()
      const attemptState = { count: 0, earliestAttemptAt: now().getTime() }
      if (options.pin) {
        const { role, model } = options.pin
        const target = role === 'main' ? options.main : options.fallback
        if (!target || target.model !== model) throw new ModelError('transient', 'the reply route is not configured')
        if (options.breaker.isOpen(role)) throw new ModelError('rate_limit', 'the reply route is rate limited')
        const result = await callTarget(role, target, request, attemptState, signal)
        if (result.ok) return result.response
        throw result.error
      }
      let lastError: ModelError | undefined

      if (!fallbackRetained && !options.breaker.isOpen('main')) {
        const result = await callTarget('main', options.main, request, attemptState, signal)
        if (result.ok) return result.response
        lastError = result.error
      }

      if (options.fallback && !options.breaker.isOpen('fallback')) {
        const result = await callTarget('fallback', options.fallback, request, attemptState, signal)
        if (result.ok) {
          fallbackRetained ||= options.retainFallback === true
          return result.response
        }
        lastError = result.error
      }

      throw lastError ?? new ModelError('rate_limit', 'all model breakers are open')
    }
  }
}
