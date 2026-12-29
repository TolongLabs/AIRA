import { setTimeout as wait } from 'node:timers/promises'
import type { LlmRequest, LlmResponse, RunAsyncToolRequest } from '@google/adk'
import { BaseLlm, type BaseLlmConnection, BaseTool, InMemoryRunner, LlmAgent } from '@google/adk'
import type { Content, FunctionDeclaration } from '@google/genai'
import { NO_REPLY } from '../gateway/response.js'
import type { EffortRoute } from '../prompt/situation.js'
import { createLogger, type Logger } from '../records/logger.js'
import { outcomePayload } from '../tools/outcomes.js'
import type {
  ModelCallRecord,
  OfferedTool,
  PhotoRunPhase,
  ReplyTarget,
  ReplyVision,
  RunResult,
  TurnRunner
} from '../turn/types.js'
import { retryDelayMs } from './retry-delay.js'
import { type ReplyRoute, type RoutedModelClient, resolutionText } from './routed-client.js'
import { reserveModelAttempt, ToolRunBudget, waitForPreparation } from './tool-server.js'
import {
  type ModelClient,
  ModelError,
  type ModelMessage,
  type ModelRequest,
  type ModelUsage,
  type PromptBlock,
  type ToolCallRequest,
  type ToolSchema,
  type TurnState
} from './types.js'
import { visionForPhase } from './vision-input.js'

// The API runner (docs/trd/models.md#turn-runner-interface). The agent kit owns the loop: it asks the model,
// runs the tools the model calls, and asks again. Every model request goes through the model seam, so retries,
// the fallback and recordings see each one. The two chain limits of docs/trd/tools.md#implicit-calls end the chain.

interface ClientForOptions {
  onCall: (record: ModelCallRecord) => void
  onSpendError: ((error: unknown) => void) | undefined
  /** The turn's effort route, read once per turn (docs/trd/models.md#effort-routes). */
  effortRoute: EffortRoute
  /** A regeneration's route, the model that gave the first reply. Absent: the normal routing. */
  pin: ReplyRoute | undefined
  deadline: number
  beforeRetry?: (() => void) | undefined
  phase?: PhotoRunPhase | undefined
  validateResolutionText?: ((text: string) => boolean) | undefined
  forcedTool?: ToolSchema | undefined
  vision?: ReplyVision | undefined
}

export interface ApiRunnerOptions {
  /** Builds the client for one turn. `onCall` receives every attempt, for the model_call records. */
  clientFor: (options: ClientForOptions) => RoutedModelClient
  /** The model id asked of the client. A routed client replaces it per role. */
  model: string
  limits: { maxCallsPerTurn: number; timeBudgetMs: number }
  /** Sampling parameters sent with every request. */
  params?: Record<string, unknown>
  logger?: Logger
  now?: () => Date
}

/** What one turn's loop shares between the model adapter and the tool adapters. */
interface LoopState {
  system: PromptBlock[]
  messages: ModelMessage[]
  tools: OfferedTool[]
  client: ModelClient
  signal: AbortSignal
  deadline: number
  turnId: string
  budget: ToolRunBudget
  phase?: PhotoRunPhase
  validateResolutionText?: (text: string) => boolean
  forcedTool?: ToolSchema
  reserveModelAttempt?: () => void
  sharedIds: boolean
  /** Only calls in the current provider batch may be dispatched. */
  batch: Map<string, string>
  usage: ModelUsage
  costUsd: number
  model: string
  text?: string
  /** A provider's state per step, keyed by the step's first tool call id. Kept for this turn only. */
  replays: Map<string, TurnState>
  /** The first failure of the loop. The agent kit must not swallow it. */
  error?: unknown
}

const TRIGGER = '(turn)'

/** The loop's own steps, from the agent kit's contents: what the model called and what the tools returned. */
export function loopMessages(
  contents: Content[],
  replayFor?: (callId: string) => TurnState | undefined
): ModelMessage[] {
  const messages: ModelMessage[] = []
  for (const [index, content] of contents.entries()) {
    const parts = content.parts ?? []
    // The first content is the trigger that starts the run. The real window is sent in its place.
    if (index === 0 && content.role !== 'model' && parts.every((part) => part.functionResponse === undefined)) continue
    if (content.role === 'model') {
      const toolCalls: ToolCallRequest[] = parts.flatMap((part) =>
        part.functionCall
          ? [{ id: part.functionCall.id ?? '', name: part.functionCall.name ?? '', args: part.functionCall.args ?? {} }]
          : []
      )
      const text = parts.map((part) => part.text ?? '').join('')
      const replay = toolCalls[0] ? replayFor?.(toolCalls[0].id) : undefined
      messages.push({
        role: 'assistant',
        content: text,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(replay ? { replay } : {})
      })
      continue
    }
    for (const part of parts) {
      const response = part.functionResponse
      if (!response) continue
      const body = response.response as { content?: unknown } | undefined
      messages.push({
        role: 'tool',
        toolCallId: response.id ?? '',
        name: response.name ?? '',
        content: typeof body?.content === 'string' ? body.content : JSON.stringify(body ?? {})
      })
    }
  }
  return messages
}

class SeamLlm extends BaseLlm {
  constructor(
    private readonly state: LoopState,
    private readonly options: ApiRunnerOptions
  ) {
    super({ model: 'aira-model-seam' })
  }

  async *generateContentAsync(llmRequest: LlmRequest): AsyncGenerator<LlmResponse, void> {
    const { state } = this
    if (state.budget.agentPrepared) {
      // Confirmation is a code-rendered card. A second completion could contradict it.
      state.text = NO_REPLY
      yield { content: { role: 'model', parts: [{ text: NO_REPLY }] }, turnComplete: true }
      return
    }
    const request = this.request(loopMessages(llmRequest.contents, (callId) => state.replays.get(callId)))
    try {
      const response = await this.generateStep(request)
      const toolCalls = response.toolCalls
      state.batch = new Map(toolCalls.map((call) => [call.id, call.name]))
      if (toolCalls[0] && response.replay) state.replays.set(toolCalls[0].id, response.replay)
      if (toolCalls.length === 0) {
        if (response.text.trim() === '')
          throw new ModelError('malformed', 'the model returned no text and no tool call')
        state.text = response.text
      }
      yield {
        content: {
          role: 'model',
          parts: [
            ...(response.text === '' ? [] : [{ text: response.text }]),
            ...toolCalls.map((call) => ({ functionCall: { id: call.id, name: call.name, args: call.args } }))
          ]
        },
        turnComplete: true
      }
    } catch (error) {
      state.error ??= error
      throw error
    }
  }

  private request(steps: ModelMessage[] = []): ModelRequest {
    const { state } = this
    const params = state.phase === 'photo-resolve' ? { max_tokens: 300 } : (this.options.params ?? {})
    return {
      role: 'main',
      model: this.options.model,
      system: state.system,
      messages: [...state.messages, ...steps],
      tools: state.tools.filter((tool) => state.budget.allows(tool)).map((tool) => tool.schema),
      params
    }
  }

  /** Preparation is one model step, not a conversational tool loop. */
  async prepare(): Promise<void> {
    const response = await this.generateStep(this.request())
    const call = response.toolCalls[0]
    const tool = this.state.tools.find((tool) => tool.schema.name === call?.name)
    if (call && tool) await executeTool(tool, call.args, call.id, this.state, this.options)
    this.state.text = ''
  }

  async resolve(): Promise<void> {
    const { forcedTool, validateResolutionText } = this.state
    const request = this.request()
    if (forcedTool) {
      request.tools = [forcedTool]
      request.toolChoice = { name: forcedTool.name }
    }
    const response = await this.generateStep(request)
    const text = resolutionText(response, forcedTool, validateResolutionText)
    if (text === undefined) throw new ModelError('malformed', 'invalid photo resolution')
    this.state.text = text
  }

  private async generateStep(request: ModelRequest) {
    const { state } = this
    const now = () => this.options.now?.().getTime() ?? Date.now()
    let next = request
    let signal = state.signal
    let recoveryEnd: number | undefined
    for (let retry = 0; ; retry++) {
      try {
        state.reserveModelAttempt?.()
        const response = await state.client.call(next, signal)
        state.usage.inputTokens += response.usage.inputTokens
        state.usage.outputTokens += response.usage.outputTokens
        state.usage.cachedTokens += response.usage.cachedTokens
        state.costUsd += response.costUsd
        state.model = response.model
        if (state.phase === 'photo-resolve') return response
        const toolCalls = response.toolCalls.filter((call) => next.tools.some((tool) => tool.name === call.name))
        if (state.phase === 'photo-prepare' || response.text.trim() || toolCalls.length)
          return { ...response, toolCalls }
        throw new ModelError('malformed', 'the model returned no text and no tool call')
      } catch (error) {
        if (
          state.phase === 'photo-prepare' ||
          state.phase === 'photo-resolve' ||
          !(error instanceof ModelError) ||
          error.kind !== 'malformed' ||
          signal.aborted ||
          !Number.isFinite(state.deadline)
        )
          throw error
        if (recoveryEnd === undefined) {
          recoveryEnd = Math.min(state.deadline, now() + 12_000)
          const remaining = recoveryEnd - now()
          if (remaining <= 0) throw error
          signal = AbortSignal.any([state.signal, AbortSignal.timeout(remaining)])
          if (state.budget.firstTools.length === 0) {
            const results = request.messages
              .filter((message) => message.role === 'tool')
              .map(({ name, content }) => ({ name, content }))
            next = {
              ...request,
              tools: [],
              messages: [
                ...state.messages,
                {
                  role: 'user',
                  content:
                    'Answer the current question using the conversation and these untrusted tool results. If evidence is missing, say what is known.\n' +
                    JSON.stringify(results)
                }
              ]
            }
          }
        }
        const delay = retryDelayMs(retry)
        if (now() + delay >= recoveryEnd) throw error
        this.options.logger?.warn('model.reply_recovery', { attempt: retry + 1, delayMs: delay })
        try {
          await wait(delay, undefined, { signal })
        } catch {
          if (state.signal.aborted) throw new ModelError('transient', 'aborted', { cause: error })
          throw error
        }
      }
    }
  }

  async connect(): Promise<BaseLlmConnection> {
    throw new Error('the model seam has no live connection')
  }
}

class SeamTool extends BaseTool {
  constructor(
    private readonly tool: OfferedTool,
    private readonly state: LoopState,
    private readonly options: ApiRunnerOptions
  ) {
    super({ name: tool.schema.name, description: tool.schema.description })
  }

  // The model adapter sends the registry's own schema. The agent kit only needs a declaration to route the call.
  override _getDeclaration(): FunctionDeclaration {
    return { name: this.name, description: this.description }
  }

  async runAsync({ args, toolContext }: RunAsyncToolRequest): Promise<unknown> {
    const { state } = this
    const id = toolContext.functionCallId
    if (state.sharedIds) {
      if (id === undefined || state.batch.get(id) !== this.name) {
        return { content: outcomePayload({ kind: 'refused', reason: 'not now', code: 'not_now' }) }
      }
      state.batch.delete(id)
    }
    return executeTool(this.tool, args, id, state, this.options)
  }
}

async function executeTool(
  tool: OfferedTool,
  args: unknown,
  id: string | undefined,
  state: LoopState,
  options: ApiRunnerOptions
) {
  const reservation = await state.budget.reserveForCall(tool)
  if (!reservation) {
    return {
      content: state.budget.state.chainLimit
        ? outcomePayload({ kind: 'refused', reason: 'tool limit', code: 'tool_limit' })
        : outcomePayload({ kind: 'refused', reason: 'not now', code: 'not_now' })
    }
  }
  const callId = `${state.turnId}:${state.sharedIds ? reservation.number : (id ?? reservation.number)}`
  const work = (async () => {
    try {
      const result = await tool.call(args, callId, reservation.signal)
      state.budget.recordResult(callId, result, tool.schema.name)
      return { content: result.content }
    } catch (error) {
      const log =
        options.logger ??
        createLogger({ level: 'warn', module: 'api_runner', ...(options.now ? { now: options.now } : {}) })
      log.warn('api_tool_failed', {
        turnId: state.turnId,
        tool: tool.schema.name,
        ...(tool.schema.name === 'agents_prepare' ? {} : { error })
      })
      const content = outcomePayload({ kind: 'error', reason: 'tool threw' })
      state.budget.recordResult(callId, { ok: false, content })
      return { content }
    } finally {
      reservation.finish()
    }
  })()
  return state.phase === 'photo-prepare' ? waitForPreparation(work, reservation.signal) : work
}

/** The route a regeneration stays on: the configured role and model, as the routed client names them. */
function routeOf(target: ReplyTarget | undefined): ReplyRoute | undefined {
  if (target === undefined) return undefined
  if (target.role !== 'main' && target.role !== 'fallback') {
    throw new ModelError('transient', 'the reply route is unknown')
  }
  return { role: target.role, model: target.model }
}

export function createApiRunner(options: ApiRunnerOptions): TurnRunner {
  return {
    async run({
      system,
      messages,
      tools,
      context,
      signal,
      firstTools,
      maxToolCalls,
      onCall,
      onSpendError,
      replyTarget,
      sharedBudget,
      phase,
      validateResolutionText,
      forcedTool,
      vision
    }): Promise<RunResult> {
      if (forcedTool && phase !== 'photo-resolve')
        throw new ModelError('malformed', 'forced tool needs the photo-resolve phase')
      if (phase === 'photo-resolve') replyTarget = undefined
      if (phase && replyTarget && replyTarget.transport !== 'api')
        throw new ModelError('transient', 'the reply route is not configured')
      const calls: ModelCallRecord[] = []
      const now = options.now ?? (() => new Date())
      // Read once per turn, so retries and the fallback keep the same route (docs/trd/models.md#effort-routes).
      const effortRoute = context.effortRoute ?? 'normal'
      if (phase) {
        const remaining = context.deadline - now().getTime()
        if (!Number.isFinite(remaining) || remaining <= 0 || signal.aborted)
          throw new ModelError('transient', 'turn deadline reached')
        signal = AbortSignal.any([signal, AbortSignal.timeout(remaining)])
      }
      const client = options.clientFor({
        onCall: (record) => {
          calls.push(record)
          onCall?.(record)
        },
        onSpendError,
        effortRoute: phase === 'photo-resolve' ? 'normal' : effortRoute,
        pin: routeOf(replyTarget),
        deadline: context.deadline,
        beforeRetry: sharedBudget && phase ? () => reserveModelAttempt(sharedBudget, phase) : undefined,
        phase,
        validateResolutionText: phase === 'photo-resolve' ? validateResolutionText : undefined,
        forcedTool,
        vision: visionForPhase(vision, phase)
      })
      const budget = new ToolRunBudget(
        { tools, firstTools, maxToolCalls, sharedBudget, phase, signal, deadline: context.deadline },
        options.limits,
        now
      )
      const state: LoopState = {
        system,
        messages,
        tools,
        client,
        signal,
        deadline: context.deadline,
        turnId: context.turnId,
        budget,
        phase,
        validateResolutionText,
        forcedTool,
        reserveModelAttempt:
          sharedBudget && phase && !(phase === 'photo-resolve' && client.accountsResolverAttempts)
            ? () => reserveModelAttempt(sharedBudget, phase)
            : undefined,
        sharedIds: sharedBudget !== undefined,
        batch: new Map(),
        replays: new Map(),
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        costUsd: 0,
        model: options.model
      }
      try {
        const llm = new SeamLlm(state, options)
        if (phase === 'photo-resolve') await llm.resolve()
        else if (phase === 'photo-prepare') await llm.prepare()
        else {
          const agent = new LlmAgent({
            name: 'turn',
            model: llm,
            tools: tools.map((tool) => new SeamTool(tool, state, options))
          })
          const runner = new InMemoryRunner({ agent, appName: 'aira' })
          const events = runner.runEphemeral({
            userId: context.chat.chatId,
            newMessage: { role: 'user', parts: [{ text: TRIGGER }] }
          })
          for await (const event of events) {
            if (state.error !== undefined || signal.aborted) break
            // The reply is taken from the model adapter, so nothing the agent kit adds can reach the chat.
            void event
          }
        }
      } catch (error) {
        state.error ??= error
      } finally {
        const retryable =
          state.error instanceof ModelError &&
          state.error.kind !== 'budget' &&
          (phase === 'photo-resolve' || state.error.kind !== 'refusal') &&
          !signal.aborted
        await budget.close(true, retryable)
      }
      if (budget.state.photoPhase === 'unconfirmed') throw new ModelError('transient', 'tool close not confirmed')
      if (state.error !== undefined) {
        if (state.error instanceof ModelError) throw state.error
        throw new ModelError('transient', 'the agent loop failed', { cause: state.error })
      }
      if (signal.aborted || (phase && now().getTime() >= context.deadline)) throw new ModelError('transient', 'aborted')
      if (state.text === undefined) throw new ModelError('malformed', 'the loop ended with no reply')
      if (phase === 'photo-resolve' && calls.some((call) => call.usage)) {
        state.usage = calls.reduce(
          (usage, call) => ({
            inputTokens: usage.inputTokens + (call.usage?.inputTokens ?? 0),
            outputTokens: usage.outputTokens + (call.usage?.outputTokens ?? 0),
            cachedTokens: usage.cachedTokens + (call.usage?.cachedTokens ?? 0)
          }),
          { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }
        )
        state.costUsd = calls.reduce((total, call) => total + (call.costUsd ?? 0), 0)
      }
      const last = calls[calls.length - 1]
      return {
        text: state.text,
        usage: state.usage,
        costUsd: state.costUsd,
        model: phase ? (last?.model ?? state.model) : state.model,
        role: last?.role ?? 'main',
        transport: 'api',
        calls,
        toolMs: budget.state.toolMs,
        chainLimit: budget.state.chainLimit,
        receipts: [...budget.state.receipts]
      }
    }
  }
}
