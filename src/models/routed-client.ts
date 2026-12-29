import type { Storage } from '../storage/database.js'
import type { ModelCallRecord, PhotoRunPhase, ReplyVision } from '../turn/types.js'
import type { Breaker } from './breaker.js'
import { retryDelayMs } from './retry-delay.js'
import { addSpend, spendState } from './spend.js'
import { waitForPreparation } from './tool-server.js'
import { type ModelClient, ModelError, type ModelRequest, type ModelResponse, type ToolSchema } from './types.js'
import { bindImageInput, visionForPhase } from './vision-input.js'

export interface RoutedTarget {
  client: ModelClient
  model: string
  effort?: string
  imageInput?: boolean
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
  vision?: ReplyVision
  /** Gates actual retries, or every actual request for a resolver (including the first). */
  beforeRetry?: () => void
  /** A bounded photo phase keeps a fallback that has already answered; never re-probe the failed primary. */
  retainFallback?: boolean
  phase?: PhotoRunPhase
  validateResolutionText?: (text: string) => boolean
  forcedTool?: ToolSchema
  maxRetries?: number
}

/** Minimal reasoning only for this small independent decision, never the persona route. */
export function photoResolverEffort(target: { provider: string; model: string; effort: string }): string {
  if (target.provider === 'anthropic') return '' // no adaptive thinking consumes the bounded output
  if (target.provider !== 'openai-compatible' || !target.effort) return target.effort
  // Verified with the configured DeepSeek V4.1 Flash compatibility route. Low reasoning can exhaust
  // the 300-token cap before any JSON text; none returns the structured decision without reasoning.
  if (/(?:^|\/)DeepSeek-V4\.1-Flash(?:-|$)/iu.test(target.model)) return 'none'
  return ['none', 'minimal'].includes(target.effort) ? target.effort : 'low'
}

/** Validates the JSON text of a resolution decision. */
export function validResolutionText(text: string, validate?: (text: string) => boolean): boolean {
  try {
    if (validate) return validate(text)
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  } catch {
    return false
  }
}

export function resolutionText(
  response: ModelResponse,
  forcedTool?: ToolSchema,
  validate?: (text: string) => boolean
): string | undefined {
  if (forcedTool) {
    const [call] = response.toolCalls
    if (response.toolCalls.length !== 1 || call?.name !== forcedTool.name) return undefined
    const text = JSON.stringify(call.args)
    return !validate || validResolutionText(text, validate) ? text : undefined
  }
  if (response.toolCalls.length === 0 && validResolutionText(response.text, validate)) return response.text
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

/** Indicates the routed client counts actual resolver requests, after spend and breaker checks. */
export interface RoutedModelClient extends ModelClient {
  accountsResolverAttempts?: boolean
}

export function createRoutedClient(options: RoutedClientOptions): RoutedModelClient {
  const now = options.now ?? (() => new Date())
  const sleep = options.sleep ?? defaultSleep
  let fallbackRetained = false
  const failedImages = new Set<ReplyRoute['role']>()
  let evidence: Promise<string> | undefined

  const remainingMs = () => (options.deadline ?? Infinity) - now().getTime()
  const boundedSignal = (signal: AbortSignal | undefined, ms: number) => {
    if (!Number.isFinite(ms)) return signal
    if (ms <= 0) throw new ModelError('transient', 'turn deadline reached')
    const timeout = AbortSignal.timeout(Math.floor(ms))
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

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
    signal?: AbortSignal,
    attemptSignal?: AbortSignal,
    vision?: ReplyVision
  ): Promise<{ ok: true; response: ModelResponse } | { ok: false; error: ModelError }> => {
    let transientRetries = 0
    let malformedRetried = false
    let resolutionRepair = false
    const canRepairResolution = () =>
      options.phase === 'photo-resolve' &&
      !options.forcedTool &&
      role === 'fallback' &&
      attemptState.count === 1 &&
      !signal?.aborted &&
      (options.deadline ?? Infinity) - now().getTime() >= 1_500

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

      if (attemptState.count > 0 || options.phase === 'photo-resolve') options.beforeRetry?.()
      if (vision) {
        if (!vision.allowed()) return { ok: false, error: new ModelError('transient', 'image access withdrawn') }
        if (signal?.aborted) throw new ModelError('transient', 'aborted')
        // Reserve one share for this attempt and one for the final text reply.
        const fallbackAvailable =
          role === 'main' &&
          !options.pin &&
          options.fallback?.imageInput &&
          !failedImages.has('fallback') &&
          !options.breaker.isOpen('fallback')
        const shares = 2 + (fallbackAvailable ? 1 : 0) + (vision.hasWatcher === false ? 0 : 1)
        attemptSignal = boundedSignal(signal, remainingMs() / shares)
      }
      attemptState.count += 1
      const attempt = attemptState.count
      const startedAt = now()
      const request: ModelRequest = {
        ...baseRequest,
        role,
        model: target.model,
        ...(resolutionRepair
          ? {
              system: [
                ...baseRequest.system,
                {
                  name: 'core',
                  text: 'The first answer failed validation. Call the required tool once with valid arguments.'
                }
              ]
            }
          : {})
      }
      const effort = target.effort && target.effort !== '' ? target.effort : undefined

      try {
        const response = attemptSignal
          ? await waitForPreparation(target.client.call(request, attemptSignal), attemptSignal)
          : await target.client.call(request, signal)
        const malformed =
          options.phase === 'photo-resolve' &&
          resolutionText(response, options.forcedTool, options.validateResolutionText) === undefined
        const resolutionError = malformed ? new ModelError('malformed', 'invalid photo resolution') : undefined
        options.onCall?.({
          role,
          model: target.model,
          ...(effort ? { effort } : {}),
          transport: options.transport,
          attempt,
          startedAt,
          durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
          usage: response.usage,
          costUsd: response.costUsd,
          ...(resolutionError ? { error: resolutionError, failureKind: resolutionError.kind } : {})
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
        if (resolutionError) {
          if (canRepairResolution()) {
            resolutionRepair = true
            continue
          }
          return { ok: false, error: resolutionError }
        }
        return { ok: true, response }
      } catch (rawErr) {
        const err =
          attemptSignal?.aborted && !signal?.aborted
            ? new ModelError('transient', vision ? 'image request timed out' : 'primary photo resolver timed out', {
                cause: rawErr
              })
            : toModelError(rawErr)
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

        if (options.phase !== 'photo-resolve' && (err.kind === 'refusal' || err.kind === 'budget')) {
          throw err
        }

        if (err.kind === 'rate_limit' || err.kind === 'auth') {
          options.breaker.open(role)
          if (err.kind === 'auth') {
            options.onAuthFailure?.(role)
          }
          return { ok: false, error: err }
        }

        if (vision) return { ok: false, error: err }

        if (options.phase === 'photo-resolve') {
          if (err.kind === 'malformed' && canRepairResolution()) {
            resolutionRepair = true
            continue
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

        const maxRetries = options.maxRetries ?? options.config.llm.maxRetries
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

  async function callWithImages(
    request: ModelRequest,
    vision: ReplyVision,
    attemptState: { count: number; earliestAttemptAt: number },
    signal?: AbortSignal
  ): Promise<{ response: ModelResponse } | { request: ModelRequest }> {
    const bound = bindImageInput(request.messages, vision)
    if (!evidence && !vision.attemptedWatcher && options.transport === 'api') {
      for (const role of ['main', 'fallback'] as const) {
        const target = options[role]
        if (!target?.imageInput || failedImages.has(role) || options.breaker.isOpen(role)) continue
        if (options.pin ? role !== options.pin.role : role === 'main' && fallbackRetained) continue
        // Skip a revoked retry before reserving it. Check again at dispatch after the hook.
        if (attemptState.count && options.beforeRetry && !vision.allowed()) break
        const result = await callTarget(
          role,
          target,
          { ...request, messages: bound.withPixels() },
          attemptState,
          signal,
          undefined,
          vision
        )
        if (result.ok) {
          vision.onRead?.()
          fallbackRetained ||= role === 'fallback' && options.retainFallback === true
          return { response: result.response }
        }
        failedImages.add(role)
      }
    }

    if (signal?.aborted) throw new ModelError('transient', 'aborted')
    checkBudget()
    const watcherSignal = boundedSignal(signal, remainingMs())
    if (!vision.allowed()) evidence = undefined
    evidence ??= vision.evidence(watcherSignal)
    const text = watcherSignal ? await waitForPreparation(evidence, watcherSignal) : await evidence
    checkBudget()
    return { request: { ...request, messages: bound.withEvidence(text) } }
  }

  return {
    accountsResolverAttempts: options.phase === 'photo-resolve' && options.beforeRetry !== undefined,
    async call(request, signal) {
      if (options.phase === 'photo-resolve' && request.tools.length) {
        const [tool] = request.tools
        if (request.tools.length !== 1 || tool?.name !== options.forcedTool?.name)
          throw new ModelError('malformed', 'photo resolver cannot offer tools')
      }
      if (signal?.aborted) {
        throw new ModelError('transient', 'aborted')
      }

      checkBudget()
      const attemptState = { count: 0, earliestAttemptAt: now().getTime() }
      const pinned = options.pin && options[options.pin.role]
      if (options.pin) {
        const { role, model } = options.pin
        if (!pinned || pinned.model !== model) throw new ModelError('transient', 'the reply route is not configured')
        if (options.breaker.isOpen(role)) throw new ModelError('rate_limit', 'the reply route is rate limited')
      }

      // Only this boundary adds bytes. Strip any pre-attached images, including history.
      if (request.messages.some((message) => message.role === 'user' && 'images' in message)) {
        request = {
          ...request,
          messages: request.messages.map((message) =>
            message.role === 'user' ? { role: 'user', content: message.content } : message
          )
        }
      }
      const vision = visionForPhase(options.vision, options.phase)
      if (vision) {
        const result = await callWithImages(request, vision, attemptState, signal)
        if ('response' in result) return result.response
        request = result.request
      }

      if (options.pin && pinned) {
        const result = await callTarget(options.pin.role, pinned, request, attemptState, signal)
        if (result.ok) return result.response
        throw result.error
      }
      let lastError: ModelError | undefined

      if (!fallbackRetained && !options.breaker.isOpen('main')) {
        const remaining = (options.deadline ?? Infinity) - now().getTime()
        let attemptSignal: AbortSignal | undefined
        if (
          options.phase === 'photo-resolve' &&
          options.forcedTool &&
          options.fallback &&
          !options.breaker.isOpen('fallback') &&
          Number.isFinite(remaining) &&
          remaining > 0
        ) {
          const timeout = AbortSignal.timeout(Math.floor(remaining / 2))
          attemptSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
        }
        const result = await callTarget('main', options.main, request, attemptState, signal, attemptSignal)
        if (result.ok) return result.response
        lastError = result.error
      }

      if (
        options.fallback &&
        !options.breaker.isOpen('fallback') &&
        (options.phase !== 'photo-resolve' || options.forcedTool || lastError?.kind !== 'transient')
      ) {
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
