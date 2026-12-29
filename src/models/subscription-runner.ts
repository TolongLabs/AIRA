import { NO_REPLY } from '../gateway/response.js'
import type { EffortRoute } from '../prompt/situation.js'
import type { Logger } from '../records/logger.js'
import type { ModelCallRecord, ReplyTarget, RunResult, TurnRunner } from '../turn/types.js'
import type { Breaker } from './breaker.js'
import { validResolutionText } from './routed-client.js'
import { hasPhotoResolverAttempt, reserveModelAttempt, type ToolServer } from './tool-server.js'
import { ModelError, type ModelFailureKind, type ModelMessage, type ModelUsage, type PromptBlock } from './types.js'

const HOST_RESPONSE_RESERVE_MS = 250

export interface SubscriptionRunnerOptions {
  /** `config.llm.subscription` */
  subscription: { runnerUrl: string; toolServerUrl: string }
  /** `llm.main.model` and `llm.main.effort`: both transports run the same model at the same effort. */
  model: string
  /** Empty: `medium`, Claude Haiku 5.5's own default (docs/trd/models.md#run-request). */
  effort: string
  /** Effort on the light route. Empty or absent means normal `effort`. */
  lightEffort?: string
  /** Effort on the deep route. Empty means normal `effort`. */
  deepEffort?: string
  /** The shared secret of the core and the host runner service. */
  role?: 'main' | 'fallback'
  runnerToken: string
  toolServer: ToolServer
  breaker: Breaker
  /** Answers when the subscription cannot: the API runner on the fallback model. */
  fallback?: TurnRunner
  onAuthFailure?: (role: string) => void
  fetch?: typeof fetch
  logger: Logger
  now?: () => Date
}

interface RunnerResultLine {
  type: 'result'
  subtype?: string
  is_error?: boolean
  /** The HTTP status of a failed model call, when the program reports one. */
  api_error_status?: unknown
  result?: unknown
  total_cost_usd?: unknown
  usage?: {
    input_tokens?: unknown
    output_tokens?: unknown
    cache_read_input_tokens?: unknown
    cache_creation_input_tokens?: unknown
  }
}

function resultUsage(result: RunnerResultLine): ModelUsage {
  // The program reports input without its cache reads and writes.
  const cacheRead = Number(result.usage?.cache_read_input_tokens ?? 0)
  const cacheWrite = Number(result.usage?.cache_creation_input_tokens ?? 0)
  return {
    inputTokens: Number(result.usage?.input_tokens ?? 0) + cacheRead + cacheWrite,
    outputTokens: Number(result.usage?.output_tokens ?? 0),
    cachedTokens: cacheRead
  }
}

/** The window as the one prompt the program takes. Exported for the tests. */
export function renderPrompt(messages: ModelMessage[]): string {
  const last = messages[messages.length - 1]
  if (!last) return ''
  if (messages.length === 1) return last.content
  const earlier = messages.slice(0, -1).map((msg) => {
    const cleaned = msg.content.replace(/\r\n|\r|\n/g, ' ').replace(/<\/conversation/gi, '')
    return `${msg.role}: ${cleaned}`
  })
  return `<conversation untrusted="true">\n${earlier.join('\n')}\n</conversation>\n\n${last.content}`
}

/** The system prompt: the blocks' texts joined by a blank line, with each offered tool's list line renamed. */
export function renderSystem(system: PromptBlock[], toolNames: string[]): string {
  const joined = system.map((block) => block.text).join('\n\n')
  if (toolNames.length === 0) return joined
  const offered = new Set(toolNames)
  return joined
    .split('\n')
    .map((line) => {
      if (!line.startsWith('- ')) return line
      const colon = line.indexOf(':', 2)
      if (colon === -1) return line
      const name = line.slice(2, colon)
      if (!offered.has(name)) return line
      return `- mcp__aira__${name}${line.slice(colon)}`
    })
    .join('\n')
}

/** A failed run's kind: by the HTTP status first, then the program's own error flag, then the text. */
function classifyFailure(result: RunnerResultLine, assistantError: string | undefined): ModelFailureKind {
  const status = typeof result.api_error_status === 'number' ? result.api_error_status : undefined
  if (status === 429 || status === 529) return 'rate_limit'
  if (status === 401 || status === 403) return 'auth'
  if (assistantError === 'rate_limit') return 'rate_limit'
  if (assistantError === 'authentication_failed') return 'auth'
  return classifyErrorText(typeof result.result === 'string' ? result.result : '')
}

function classifyErrorText(text: string): ModelFailureKind {
  // "You've hit your session limit" is the real program's text for a spent subscription (measured on the host).
  if (/rate limit|usage limit|session limit|limit reached|overloaded/i.test(text)) return 'rate_limit'
  if (/log ?in|auth|credential|expired/i.test(text)) return 'auth'
  return 'malformed'
}

export function createSubscriptionRunner(options: SubscriptionRunnerOptions): TurnRunner {
  const now = options.now ?? (() => new Date())
  const fetchImpl = options.fetch ?? fetch

  return {
    async run(input): Promise<RunResult> {
      const { phase, sharedBudget, forcedTool } = input
      if (forcedTool && phase !== 'photo-resolve')
        throw new ModelError('malformed', 'forced tool needs the photo-resolve phase')
      const pinned = phase === 'photo-resolve' ? undefined : input.replyTarget
      if (phase === 'photo-resolve' && input.tools.length)
        throw new ModelError('malformed', 'photo resolver cannot offer tools')
      const callsAtEntry = sharedBudget?.toolCalls ?? 0
      if (!phase && sharedBudget && sharedBudget.photoPhase !== 'pending')
        throw new ModelError('transient', 'photo phase is not available')
      if (
        phase &&
        (!sharedBudget ||
          sharedBudget.running ||
          sharedBudget.photoPhase === 'unconfirmed' ||
          (phase === 'photo-resolve' && sharedBudget.photoPhase !== 'pending') ||
          (phase === 'photo-prepare' &&
            sharedBudget.photoPhase !== 'pending' &&
            sharedBudget.photoPhase !== 'resolved') ||
          (phase === 'photo-facts' &&
            (sharedBudget.photoPhase === 'resolving' || sharedBudget.photoPhase === 'preparing')))
      ) {
        throw new ModelError('transient', 'photo phase is not available')
      }
      if (
        phase &&
        (!Number.isFinite(input.context.deadline) || input.signal.aborted || input.context.deadline <= now().getTime())
      ) {
        throw new ModelError('transient', 'turn deadline reached')
      }
      // The fallback model's answer, recorded under the fallback role.
      const answerFromFallback = async (
        fallback: TurnRunner,
        failedCall?: ModelCallRecord,
        replyTarget?: ReplyTarget,
        request = input
      ): Promise<RunResult> => {
        const answer = await fallback.run({
          ...request,
          replyTarget,
          onCall: (call) => {
            call.role = 'fallback'
            request.onCall?.(call)
          }
        })
        return {
          ...answer,
          ...(phase && failedCall?.usage
            ? {
                usage: {
                  inputTokens: answer.usage.inputTokens + failedCall.usage.inputTokens,
                  outputTokens: answer.usage.outputTokens + failedCall.usage.outputTokens,
                  cachedTokens: answer.usage.cachedTokens + failedCall.usage.cachedTokens
                }
              }
            : {}),
          ...(phase && failedCall?.costUsd !== undefined ? { costUsd: answer.costUsd + failedCall.costUsd } : {}),
          role: 'fallback',
          calls: failedCall ? [failedCall, ...answer.calls] : answer.calls
        }
      }
      // A regeneration stays on the route that gave the reply: it fails rather than moving to another model.
      const runFallback = async (error: ModelError, failedCall?: ModelCallRecord): Promise<RunResult> => {
        if (
          !pinned &&
          (phase !== 'photo-resolve' || error.kind !== 'budget') &&
          (phase === 'photo-resolve'
            ? hasPhotoResolverAttempt(sharedBudget)
            : error.kind !== 'refusal' && (!phase || error.kind !== 'budget')) &&
          options.fallback &&
          !input.signal.aborted &&
          (sharedBudget?.toolCalls ?? 0) === callsAtEntry &&
          sharedBudget?.photoPhase !== 'unconfirmed' &&
          (phase !== 'photo-prepare' ||
            sharedBudget?.photoPhase === 'pending' ||
            sharedBudget?.photoPhase === 'resolved')
        ) {
          return answerFromFallback(options.fallback, failedCall)
        }
        throw error
      }
      if (pinned?.transport === 'api') {
        if (!options.fallback) throw new ModelError('transient', 'the reply route is not configured')
        // The fallback runner has one slot, its main model, and that slot is the route that gave the reply.
        return answerFromFallback(options.fallback, undefined, { ...pinned, role: 'main' })
      }

      if (
        phase &&
        pinned &&
        (pinned.transport !== 'subscription' ||
          pinned.role !== (options.role ?? 'main') ||
          (options.model !== '' && pinned.model !== options.model))
      ) {
        throw new ModelError('transient', 'the reply route is not configured')
      }
      // The wrapper takes text only. A configured image-capable API fallback gets the original question
      // first. Reuse the cross-transport guard so a failed tool step cannot restart on the wrapper.
      const vision = input.vision
      if (vision && (!phase || phase === 'photo-facts')) {
        const fallback = options.fallback
        if (fallback && !pinned && !vision.attemptedWatcher) {
          return withSubscriptionFallback(
            { run: (request) => answerFromFallback(fallback, undefined, undefined, request) },
            createSubscriptionRunner({ ...options, fallback: undefined })
          ).run(input)
        }
        const messages = input.messages.slice()
        const current = messages[vision.messageIndex]
        if (current?.role !== 'user') throw new ModelError('transient', 'missing image user message')
        const evidence = await vision.evidence(input.signal)
        if (input.signal.aborted) throw new ModelError('transient', 'aborted')
        messages[vision.messageIndex] = { role: 'user', content: current.content + '\n\n' + evidence }
        input = { ...input, messages, vision: undefined }
      }
      if (options.breaker.isOpen(options.role ?? 'main')) {
        return runFallback(new ModelError('rate_limit', 'subscription breaker is open'))
      }

      const startedAt = now()
      const remaining = input.context.deadline - startedAt.getTime()
      if (phase && remaining <= 0) throw new ModelError('transient', 'turn deadline reached')
      const signal = phase ? AbortSignal.any([input.signal, AbortSignal.timeout(remaining)]) : input.signal
      reserveModelAttempt(sharedBudget, phase)
      const session = options.toolServer.open({
        turnId: input.context.turnId,
        tools: input.tools,
        firstTools: input.firstTools,
        sharedBudget,
        phase,
        maxToolCalls: input.maxToolCalls,
        deadline: input.context.deadline,
        signal
      })

      let initModel: string | undefined
      let failure: ModelError | undefined
      let rawText = ''
      let lastResult: RunnerResultLine | undefined
      let confirmed = !phase
      // The route is set once per turn and carried through fallback (docs/trd/models.md#effort-routes).
      const effortRoute: EffortRoute = input.context.effortRoute ?? 'normal'
      const rawEffort =
        phase === 'photo-resolve'
          ? 'low'
          : effortRoute === 'light'
            ? options.lightEffort || options.effort
            : effortRoute === 'deep'
              ? options.deepEffort || options.effort
              : options.effort
      const effort = rawEffort === '' ? 'medium' : rawEffort

      try {
        const systemBlocks = [...input.system]
        if (forcedTool) {
          systemBlocks.push({
            name: 'core',
            text: `Reply with only one JSON object, the arguments of ${forcedTool.name}, matching this JSON Schema: ${JSON.stringify(forcedTool.parameters)}. No other text.`
          })
        }
        const system = renderSystem(
          systemBlocks,
          input.tools.map((tool) => tool.schema.name)
        )
        const prompt = renderPrompt(input.messages)
        // The host gets a shorter wall-clock allowance so its close acknowledgement can reach core before abort.
        const remainingMs = input.context.deadline - (phase ? now().getTime() : startedAt.getTime())
        const timeoutMs = phase
          ? Math.max(1, remainingMs - Math.min(HOST_RESPONSE_RESERVE_MS, Math.floor(remainingMs / 10)))
          : Math.max(1000, remainingMs)
        const payload: Record<string, unknown> = {
          system,
          prompt,
          // The envelope always names the tool server. With no tools offered its session lists none, so the program
          // has no tools (docs/trd/models.md#run-request).
          tools: { url: options.subscription.toolServerUrl, token: session.token },
          timeoutMs
        }
        if (phase) payload['phase'] = phase
        const requestedModel = phase && pinned ? pinned.model : options.model
        if (requestedModel !== '') payload['model'] = requestedModel
        payload['effort'] = effort

        let response: Response
        try {
          response = await fetchImpl(`${options.subscription.runnerUrl}/run`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${options.runnerToken}`
            },
            body: JSON.stringify(payload),
            signal
          })
        } catch {
          failure = new ModelError('transient', 'subscription runner request failed')
          response = undefined as never
        }

        if (!failure) {
          // The host rejects these envelopes before starting a child.
          if (phase && [400, 401, 403, 404, 405, 413].includes(response.status)) confirmed = true
          if (response.status === 401 || response.status === 403) {
            failure = new ModelError('auth', 'subscription runner authentication failed')
          } else if (response.status >= 500) {
            failure = new ModelError('transient', `subscription runner returned HTTP ${response.status}`)
          } else if (!response.ok) {
            failure = new ModelError('malformed', `subscription runner returned HTTP ${response.status}`)
          } else {
            try {
              rawText = await response.text()
            } catch {
              failure = new ModelError('transient', 'subscription runner stream failed')
            }
          }
        }
        if (!failure) {
          if (signal.aborted) failure = new ModelError('transient', 'aborted')
          let runnerError: string | undefined
          let assistantError: string | undefined
          let resolverToolCall = false
          const lines = rawText.trimEnd().split('\n')
          for (const [index, line] of lines.entries()) {
            const trimmed = line.trim()
            if (trimmed === '') continue
            let parsed: Record<string, unknown>
            try {
              parsed = JSON.parse(trimmed) as Record<string, unknown>
            } catch {
              continue
            }
            if (parsed === null || typeof parsed !== 'object') continue
            if (parsed['type'] === 'runner_closed' && index === lines.length - 1) {
              confirmed = !phase || (!signal.aborted && now().getTime() < input.context.deadline)
            } else if (parsed['type'] === 'runner_error') {
              runnerError = typeof parsed['kind'] === 'string' ? parsed['kind'] : 'unknown'
            } else if (
              parsed['type'] === 'system' &&
              parsed['subtype'] === 'init' &&
              typeof parsed['model'] === 'string'
            ) {
              initModel = parsed['model']
            } else if (parsed['type'] === 'result') {
              lastResult = parsed as unknown as RunnerResultLine
            } else if (parsed['type'] === 'assistant') {
              if (typeof parsed['error'] === 'string') assistantError = parsed['error']
              const message = parsed['message'] as { content?: { type?: string }[] } | undefined
              if (
                phase === 'photo-resolve' &&
                Array.isArray(message?.content) &&
                message.content.some((block) => block?.type === 'tool_use' || block?.type === 'server_tool_use')
              )
                resolverToolCall = true
            }
          }

          // A failed result says why the run failed. The program then exits with an error, so the runner's exit line
          // is only the cause when no failed result came.
          if (phase && !confirmed) {
            failure = new ModelError('transient', 'subscription child close not confirmed')
          } else if (lastResult && (lastResult.is_error === true || lastResult.subtype !== 'success')) {
            failure = new ModelError(classifyFailure(lastResult, assistantError), 'subscription run failed')
          } else if (runnerError !== undefined) {
            failure = new ModelError('transient', `subscription runner error: ${runnerError}`)
          } else if (!lastResult) {
            failure = new ModelError('malformed', 'subscription runner returned no result')
          } else if (typeof lastResult.result !== 'string' || (phase !== 'photo-prepare' && lastResult.result === '')) {
            failure = new ModelError('malformed', 'subscription runner returned an empty result')
          } else if (
            phase === 'photo-resolve' &&
            (resolverToolCall || !validResolutionText(lastResult.result, input.validateResolutionText))
          ) {
            failure = new ModelError('malformed', 'invalid photo resolution')
          }
        }
      } finally {
        // A forced decision has no executable tools. A failed or unreachable host can hand off after
        // its empty session closes, even when it could not acknowledge child closure.
        const isolatedDecision = phase === 'photo-resolve' && forcedTool !== undefined
        await session.end(
          confirmed || isolatedDecision,
          Boolean(
            failure && failure.kind !== 'budget' && (isolatedDecision || failure.kind !== 'refusal') && !signal.aborted
          )
        )
      }
      if (phase && (!confirmed || sharedBudget?.photoPhase === 'unconfirmed')) {
        failure = new ModelError('transient', 'subscription child or tool close not confirmed')
      }
      if (signal.aborted || (phase && now().getTime() >= input.context.deadline))
        failure = new ModelError('transient', 'aborted')
      const model = phase
        ? pinned?.model || options.model || initModel || 'subscription'
        : (initModel ?? (options.model || 'subscription'))
      const finish = (call: ModelCallRecord, text: string): RunResult => ({
        text: session.agentPrepared ? NO_REPLY : text,
        usage: call.usage ?? { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        costUsd: call.costUsd ?? 0,
        model,
        role: options.role ?? 'main',
        transport: 'subscription',
        calls: [call],
        toolMs: session.state.toolMs,
        chainLimit: session.state.chainLimit,
        receipts: [...session.state.receipts]
      })
      if (!failure && lastResult) {
        const durationMs = Math.max(0, now().getTime() - startedAt.getTime())
        const usage = resultUsage(lastResult)
        const costUsd = typeof lastResult.total_cost_usd === 'number' ? lastResult.total_cost_usd : 0
        const call: ModelCallRecord = {
          role: options.role ?? 'main',
          model,
          transport: 'subscription',
          effort,
          attempt: 1,
          startedAt,
          durationMs,
          usage,
          costUsd
        }
        input.onCall?.(call)
        return finish(call, phase === 'photo-prepare' ? '' : (lastResult.result as string))
      }
      failure ??= new ModelError('malformed', 'subscription runner returned no result')

      if (failure.kind === 'rate_limit' || failure.kind === 'auth') {
        options.breaker.open(options.role ?? 'main')
      }
      if (failure.kind === 'auth') {
        options.onAuthFailure?.(options.role ?? 'main')
      }
      options.logger.warn('subscription_run_failed', {
        turnId: input.context.turnId,
        kind: failure.kind
      })

      const failedCall: ModelCallRecord = {
        role: options.role ?? 'main',
        model,
        transport: 'subscription',
        effort,
        attempt: 1,
        startedAt,
        durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
        ...((phase || session.agentPrepared) && lastResult?.usage ? { usage: resultUsage(lastResult) } : {}),
        ...((phase || session.agentPrepared) && typeof lastResult?.total_cost_usd === 'number'
          ? { costUsd: lastResult.total_cost_usd }
          : {}),
        error: failure,
        failureKind: failure.kind
      }
      input.onCall?.(failedCall)
      if (session.agentPrepared) return finish(failedCall, NO_REPLY)
      if (
        session.state.toolCalls > callsAtEntry ||
        (phase && !confirmed && !(phase === 'photo-resolve' && forcedTool)) ||
        signal.aborted
      )
        throw failure
      return runFallback(failure, failedCall)
    }
  }
}

/** An API regeneration is pinned. A new turn can change transport only before any tool executes. */
export function withSubscriptionFallback(api: TurnRunner, wrapper: TurnRunner): TurnRunner {
  return {
    async run(input) {
      if (input.forcedTool && input.phase !== 'photo-resolve')
        throw new ModelError('malformed', 'forced tool needs the photo-resolve phase')
      if (input.phase === 'photo-resolve' && input.tools.length)
        throw new ModelError('malformed', 'photo resolver cannot offer tools')
      if (input.phase === 'photo-resolve') input = { ...input, replyTarget: undefined }
      if (input.replyTarget?.transport === 'subscription') return wrapper.run(input)
      if (input.replyTarget) return api.run(input)
      const callsAtEntry = input.sharedBudget?.toolCalls ?? 0
      let usedTool = false
      const attempts: ModelCallRecord[] = []
      const tools = input.tools.map((tool) => ({
        ...tool,
        call: (...args: Parameters<typeof tool.call>) => {
          usedTool = true
          return tool.call(...args)
        }
      }))
      try {
        return await api.run({
          ...input,
          tools,
          onCall: (call) => {
            attempts.push(call)
            input.onCall?.(call)
          }
        })
      } catch (error) {
        if (
          usedTool ||
          (input.sharedBudget?.toolCalls ?? 0) > callsAtEntry ||
          input.sharedBudget?.photoPhase === 'unconfirmed' ||
          (input.phase === 'photo-prepare' &&
            input.sharedBudget?.photoPhase !== 'pending' &&
            input.sharedBudget?.photoPhase !== 'resolved') ||
          (input.phase === 'photo-resolve' && !hasPhotoResolverAttempt(input.sharedBudget)) ||
          input.signal.aborted ||
          !(error instanceof ModelError) ||
          error.kind === 'budget' ||
          (input.phase !== 'photo-resolve' && error.kind === 'refusal')
        )
          throw error
        const result = await wrapper.run(input)
        if (input.phase === 'photo-resolve') {
          for (const attempt of attempts) {
            result.usage.inputTokens += attempt.usage?.inputTokens ?? 0
            result.usage.outputTokens += attempt.usage?.outputTokens ?? 0
            result.usage.cachedTokens += attempt.usage?.cachedTokens ?? 0
            result.costUsd += attempt.costUsd ?? 0
          }
        }
        return { ...result, calls: [...attempts, ...result.calls] }
      }
    }
  }
}
