import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Logger } from '../records/logger.js'
import { outcomePayload } from '../tools/outcomes.js'
import type { OfferedTool, PhotoRunPhase, TurnToolBudget } from '../turn/types.js'
import { ModelError } from './types.js'

const MAX_BODY_BYTES = 1024 * 1024

const PHOTO_TOOL = 'send_photo'
const PREPARATION_CLOSE_MS = 250

type ToolLimits = { maxCallsPerTurn: number; timeBudgetMs: number }

export function createTurnToolBudget(
  options: {
    firstTools?: string[]
    maxToolCalls?: number
    maxModelAttempts?: number
    factualModelReserve?: number
    preparationTimeBudgetMs?: number
  } = {}
): TurnToolBudget {
  return {
    toolCalls: 0,
    toolMs: 0,
    preparationToolMs: 0,
    factualToolMs: 0,
    resolverAttempts: 0,
    modelAttempts: 0,
    maxModelAttempts: options.maxModelAttempts,
    factualModelReserve: options.factualModelReserve,
    preparationTimeBudgetMs: options.preparationTimeBudgetMs,
    receipts: [],
    maxToolCalls: options.maxToolCalls,
    firstTools: options.firstTools && [...new Set(options.firstTools)],
    photoPhase: 'pending',
    running: false
  }
}

/** Reopen resolution once, only after the previous resolver has confirmed closure. */
export function beginPhotoIdentification(budget: TurnToolBudget): boolean {
  if (budget.photoPhase !== 'resolved' || budget.running || budget.photoIdentificationStarted) return false
  budget.photoIdentificationStarted = true
  budget.resolverAttemptLimit = budget.resolverAttempts + 2
  if (budget.maxModelAttempts !== undefined) budget.maxModelAttempts += 2
  budget.photoPhase = 'pending'
  return true
}

/** A guarded direct lookup consumes one shared slot, leaving preparation and mixed facts room. */
export function reservePhotoIdentificationLookup(
  budget: TurnToolBudget,
  maxToolCalls: number,
  mixed: boolean
): boolean {
  if (
    budget.photoPhase !== 'resolved' ||
    budget.running ||
    budget.photoIdentificationStarted ||
    budget.photoIdentificationLookupReserved ||
    budget.chainLimit
  )
    return false
  const cap = Math.min(budget.maxToolCalls ?? Infinity, maxToolCalls)
  if (!(cap - budget.toolCalls >= (mixed ? 3 : 2))) return false
  budget.maxToolCalls = cap
  budget.photoIdentificationLookupReserved = true
  budget.toolCalls++
  return true
}

/** Charge the direct lookup once, including a failed lookup, without spending factual tool time. */
export function chargePhotoIdentificationLookup(budget: TurnToolBudget, durationMs: number): void {
  if (
    !budget.photoIdentificationLookupReserved ||
    budget.photoIdentificationLookupMs !== undefined ||
    !Number.isFinite(durationMs)
  )
    return
  budget.photoIdentificationLookupMs = Math.max(0, durationMs)
  budget.toolMs += budget.photoIdentificationLookupMs
}

export function hasPhotoResolverAttempt(budget: TurnToolBudget | undefined): boolean {
  return (budget?.resolverAttempts ?? 0) < (budget?.resolverAttemptLimit ?? 2)
}

/** Each actual model request or subscription child consumes the same turn allowance. */
export function reserveModelAttempt(budget: TurnToolBudget | undefined, phase: PhotoRunPhase | undefined): void {
  if (!budget || !phase) return
  const cap = (budget.maxModelAttempts ?? Infinity) - (phase !== 'photo-facts' ? (budget.factualModelReserve ?? 0) : 0)
  if (budget.modelAttempts >= cap || (phase === 'photo-resolve' && !hasPhotoResolverAttempt(budget)))
    throw new ModelError('budget', 'turn model attempt allowance reached')
  budget.modelAttempts++
  if (phase === 'photo-resolve') budget.resolverAttempts++
}

/** Stop waiting on preparation at its own deadline, without claiming the handler has settled. */
export async function waitForPreparation<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => {}
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new ModelError('transient', 'photo preparation time allowance reached'))
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
    ])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** A run-local fence around the turn's shared counters. Preparation cannot be entered twice. */
export class ToolRunBudget {
  readonly state: TurnToolBudget
  private active = true
  private slotUsed = false
  private readonly preparationAbort = new AbortController()
  private preparationCloseDeadline = Infinity
  private readonly entryPhase: TurnToolBudget['photoPhase']
  private readonly inFlight = new Map<Promise<void>, number>()

  constructor(
    private readonly input: {
      tools: OfferedTool[]
      firstTools?: string[]
      maxToolCalls?: number
      sharedBudget?: TurnToolBudget
      phase?: PhotoRunPhase
      signal: AbortSignal
      deadline?: number
    },
    limits: ToolLimits,
    private readonly now: () => Date
  ) {
    if (input.phase && !input.sharedBudget) throw new ModelError('transient', 'photo phase needs a shared budget')
    if (input.phase === 'photo-resolve' && input.tools.length)
      throw new ModelError('malformed', 'photo resolver cannot offer tools')
    const state = input.sharedBudget ?? createTurnToolBudget()
    if (
      state.running ||
      (!input.phase && state.photoPhase !== 'pending') ||
      (input.phase === 'photo-resolve' && state.photoPhase !== 'pending') ||
      (input.phase === 'photo-prepare' && state.photoPhase !== 'pending' && state.photoPhase !== 'resolved') ||
      (input.phase === 'photo-facts' &&
        (state.photoPhase === 'resolving' || state.photoPhase === 'preparing' || state.photoPhase === 'unconfirmed'))
    ) {
      throw new ModelError('transient', 'photo phase is not available')
    }
    this.state = state
    this.entryPhase = state.photoPhase
    if (input.phase === 'photo-resolve') {
      state.photoPhase = 'resolving'
      state.running = true
      return
    }
    state.maxToolCalls = Math.min(
      state.maxToolCalls ?? Infinity,
      input.maxToolCalls ?? Infinity,
      limits.maxCallsPerTurn
    )
    if (input.phase === 'photo-prepare') state.preparationTimeBudgetMs ??= limits.timeBudgetMs
    else state.timeBudgetMs = Math.min(state.timeBudgetMs ?? Infinity, limits.timeBudgetMs)
    state.firstTools ??= [...new Set(input.firstTools ?? [])]
    if (input.phase === 'photo-prepare') state.photoPhase = 'preparing'
    else {
      if (input.phase === 'photo-facts' && (state.photoPhase === 'pending' || state.photoPhase === 'resolved'))
        state.photoPhase = 'skipped'
      const names = new Set(input.tools.map((tool) => tool.schema.name))
      state.firstTools = state.firstTools.filter(
        (name) => names.has(name) && (input.phase !== 'photo-facts' || name !== PHOTO_TOOL)
      )
    }
    state.running = true
    this.refreshLimit()
  }

  get firstTools(): string[] {
    return this.state.firstTools ?? []
  }

  private refreshLimit(): void {
    if (this.input.phase === 'photo-resolve') return
    if (this.state.toolCalls >= (this.state.maxToolCalls ?? Infinity)) this.state.chainLimit ??= 'calls'
    else {
      const pendingMs = this.input.phase
        ? [...this.inFlight.values()].reduce((total, start) => total + Math.max(0, this.now().getTime() - start), 0)
        : 0
      if (
        this.input.phase !== 'photo-prepare' &&
        this.state.factualToolMs + pendingMs >= (this.state.timeBudgetMs ?? Infinity)
      )
        this.state.chainLimit ??= 'time'
    }
  }

  allows(tool: OfferedTool, catalog = false, dispatch = false): boolean {
    this.refreshLimit()
    if (
      !this.active ||
      this.input.signal.aborted ||
      this.state.chainLimit ||
      (this.input.phase && this.input.deadline !== undefined && this.now().getTime() >= this.input.deadline)
    )
      return false
    const name = tool.schema.name
    if (this.input.phase === 'photo-resolve') return false
    if (this.input.phase === 'photo-prepare') {
      if (this.state.preparationToolMs >= (this.state.preparationTimeBudgetMs ?? Infinity)) return false
      if (name !== PHOTO_TOOL || this.slotUsed || (this.firstTools.length && this.firstTools[0] !== PHOTO_TOOL))
        return false
    } else {
      if (this.input.phase === 'photo-facts' && name === PHOTO_TOOL) return false
      if (
        !catalog &&
        this.firstTools.length &&
        (this.input.phase === 'photo-facts' ? this.firstTools[0] !== name : !this.firstTools.includes(name))
      )
        return false
    }
    // Legacy dispatch lets the registry record its own post-read refusals.
    return (dispatch && !this.input.sharedBudget) || tool.available?.() !== false
  }

  /** Reserves synchronously before the handler runs. The registry still owns access and commit checks. */
  reserve(tool: OfferedTool): { number: number; signal: AbortSignal; finish: () => void } | undefined {
    if (!this.allows(tool, false, true)) return undefined
    if (this.input.phase === 'photo-prepare') this.slotUsed = true
    const number = ++this.state.toolCalls
    const firstIndex = this.firstTools.indexOf(tool.schema.name)
    if (firstIndex !== -1) this.firstTools.splice(firstIndex, 1)
    const started = this.now().getTime()
    const remaining =
      this.input.phase === 'photo-prepare'
        ? Math.min(
            (this.state.preparationTimeBudgetMs ?? Infinity) - this.state.preparationToolMs,
            (this.input.deadline ?? Infinity) - started
          )
        : Infinity
    let signal = this.input.signal
    if (this.input.phase === 'photo-prepare') {
      // Spend part of the existing allowance on settling cancellation, not on starting more work.
      this.preparationCloseDeadline = started + remaining
      const closeReserve = Math.min(PREPARATION_CLOSE_MS, Math.floor(remaining / 4))
      const signals = [signal, this.preparationAbort.signal]
      if (Number.isFinite(remaining)) signals.push(AbortSignal.timeout(Math.max(0, remaining - closeReserve)))
      signal = AbortSignal.any(signals)
    }
    let resolve!: () => void
    const pending = new Promise<void>((done) => {
      resolve = done
    })
    this.inFlight.set(pending, started)
    return {
      number,
      signal,
      finish: () => {
        const elapsed = Math.max(0, this.now().getTime() - started)
        this.state.toolMs += elapsed
        if (this.input.phase === 'photo-prepare') this.state.preparationToolMs += elapsed
        else this.state.factualToolMs += elapsed
        this.inFlight.delete(pending)
        this.refreshLimit()
        resolve()
      }
    }
  }

  recordResult(callId: string, result: { ok: boolean; content: string; receiptId?: string }): void {
    if (result.receiptId) this.state.receipts.push(result.receiptId)
    if (this.input.phase === 'photo-prepare') {
      this.state.preparation = { callId, ok: result.ok, content: result.content, receiptId: result.receiptId }
    }
  }

  /** Disable dispatch immediately. A handoff with an unsettled handler is never considered closed. */
  async close(confirmed = true, retryable = false): Promise<void> {
    if (!this.active) return
    this.active = false
    if (this.input.phase === 'photo-prepare' && this.inFlight.size) {
      this.preparationAbort.abort()
      const remaining = Math.min(PREPARATION_CLOSE_MS, this.preparationCloseDeadline - this.now().getTime())
      if (remaining > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            Promise.all(this.inFlight.keys()),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, remaining)
            })
          ])
        } finally {
          clearTimeout(timer)
        }
      }
    } else if (this.input.phase && this.inFlight.size) {
      const signal = this.input.signal
      if (!signal.aborted) {
        let onAbort: () => void = () => {}
        try {
          await Promise.race([
            Promise.all(this.inFlight.keys()),
            new Promise<void>((resolve) => {
              onAbort = resolve
              signal.addEventListener('abort', onAbort, { once: true })
            })
          ])
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
      }
    }
    if (this.input.phase && (!confirmed || this.inFlight.size)) {
      this.state.photoPhase = 'unconfirmed'
    } else if (this.input.phase === 'photo-resolve') {
      this.state.photoPhase = retryable ? 'pending' : 'resolved'
    } else if (this.input.phase === 'photo-prepare') {
      if (retryable && !this.slotUsed) this.state.photoPhase = this.entryPhase
      else {
        this.state.photoPhase = 'closed'
        this.state.firstTools = this.firstTools.filter((name) => name !== PHOTO_TOOL)
      }
    }
    this.state.running = false
  }
}

export interface ToolSession {
  /** A random token: 32 bytes from randomBytes, as hex. It names this turn to the tool server. */
  token: string
  /** What the turn's tool calls did so far. */
  state: TurnToolBudget
  /** Ends the session. Its token is refused from now on. Safe to call twice. */
  end(confirmed?: boolean, retryable?: boolean): Promise<void>
}

export interface ToolServer {
  /** Starts listening on host 127.0.0.1. Port 0 picks a free port. Resolves with the port. */
  listen(port: number): Promise<number>
  open(turn: {
    turnId: string
    tools: OfferedTool[]
    firstTool?: string
    firstTools?: string[]
    phase?: PhotoRunPhase
    sharedBudget?: TurnToolBudget
    maxToolCalls?: number
    deadline?: number
    signal: AbortSignal
  }): ToolSession
  close(): Promise<void>
}

interface ActiveSession {
  turnId: string
  tools: OfferedTool[]
  toolsByName: Map<string, OfferedTool>
  phase?: PhotoRunPhase
  signal: AbortSignal
  abort: AbortController
  budget: ToolRunBudget
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined
  const token = header.slice('Bearer '.length)
  return token === '' ? undefined : token
}

function readJsonBody(req: IncomingMessage): Promise<{ ok: true; body: unknown } | { ok: false; status: 400 | 413 }> {
  const contentLength = req.headers['content-length']
  if (contentLength !== undefined && Number(contentLength) > MAX_BODY_BYTES) {
    return Promise.resolve({ ok: false, status: 413 })
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    req.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        done = true
        req.destroy()
        resolve({ ok: false, status: 413 })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve({ ok: true, body: JSON.parse(raw) })
      } catch {
        resolve({ ok: false, status: 400 })
      }
    })
    req.on('error', () => {
      if (done) return
      done = true
      resolve({ ok: false, status: 400 })
    })
  })
}

export function createToolServer(options: {
  limits: { maxCallsPerTurn: number; timeBudgetMs: number }
  logger: Logger
  now?: () => Date
}): ToolServer {
  const now = options.now ?? (() => new Date())
  const sessions = new Map<string, ActiveSession>()

  const buildMcpServer = (session: ActiveSession): Server => {
    const server = new Server({ name: 'aira-tools', version: '1.0.0' }, { capabilities: { tools: {} } })

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const visible = session.tools.filter((tool) => session.budget.allows(tool, session.phase === 'photo-facts'))
      return {
        tools: visible.map((tool) => ({
          name: tool.schema.name,
          description: tool.schema.description,
          inputSchema: tool.schema.parameters
        }))
      }
    })

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const toolName = request.params.name
      const args = request.params.arguments ?? {}
      options.logger.debug('mcp_tool_call', { turnId: session.turnId, tool: toolName })

      const tool = session.toolsByName.get(toolName)
      if (!tool) {
        return {
          isError: true,
          content: [{ type: 'text', text: outcomePayload({ kind: 'refused', reason: 'unknown tool' }) }]
        }
      }
      const reservation = session.budget.reserve(tool)
      const { state } = session.budget
      if (!reservation) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: state.chainLimit
                ? outcomePayload({ kind: 'refused', reason: 'tool limit', code: 'tool_limit' })
                : outcomePayload({ kind: 'refused', reason: 'not now', code: 'not_now' })
            }
          ]
        }
      }
      const callId = `${session.turnId}:${reservation.number}`
      const work = (async () => {
        try {
          // A handler never throws into the MCP server: a failure is a typed result the model can read.
          const result = await tool.call(
            args,
            callId,
            session.phase ? AbortSignal.any([session.signal, reservation.signal]) : session.signal
          )
          session.budget.recordResult(callId, result)
          return {
            ...(result.ok ? {} : { isError: true }),
            content: [{ type: 'text', text: result.content }]
          }
        } catch (error) {
          options.logger.warn('mcp_tool_failed', { turnId: session.turnId, tool: toolName, error })
          const content = outcomePayload({ kind: 'error', reason: 'tool threw' })
          session.budget.recordResult(callId, { ok: false, content })
          return { isError: true, content: [{ type: 'text', text: content }] }
        } finally {
          reservation.finish()
        }
      })()
      if (session.phase !== 'photo-prepare') return work
      try {
        return await waitForPreparation(work, reservation.signal)
      } catch {
        return {
          isError: true,
          content: [{ type: 'text', text: outcomePayload({ kind: 'error', reason: 'photo preparation timed out' }) }]
        }
      }
    })

    return server
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? '').split('?')[0]
    if (path !== '/mcp') {
      res.writeHead(404).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    const token = bearerToken(req)
    const session = token === undefined ? undefined : sessions.get(token)
    if (!session) {
      res.writeHead(401).end()
      return
    }
    const parsed = await readJsonBody(req)
    if (!parsed.ok) {
      res.writeHead(parsed.status).end()
      return
    }

    if (token === undefined || sessions.get(token) !== session) {
      res.writeHead(401).end()
      return
    }
    const mcpServer = buildMcpServer(session)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    })
    res.on('close', () => {
      void transport.close()
      void mcpServer.close()
    })
    await mcpServer.connect(transport)
    await transport.handleRequest(req, res, parsed.body)
  }

  const httpServer = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end()
      else res.end()
    })
  })

  return {
    listen(port: number): Promise<number> {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject)
        httpServer.listen(port, '127.0.0.1', () => {
          httpServer.off('error', reject)
          resolve((httpServer.address() as AddressInfo).port)
        })
      })
    },

    open(turn): ToolSession {
      const token = randomBytes(32).toString('hex')
      const abort = new AbortController()
      const budget = new ToolRunBudget(
        { ...turn, firstTools: turn.firstTools ?? (turn.firstTool ? [turn.firstTool] : undefined) },
        options.limits,
        now
      )
      const session: ActiveSession = {
        turnId: turn.turnId,
        tools: turn.tools,
        toolsByName: new Map(turn.tools.map((tool) => [tool.schema.name, tool])),
        phase: turn.phase,
        signal: turn.phase ? AbortSignal.any([turn.signal, abort.signal]) : turn.signal,
        abort,
        budget
      }
      sessions.set(token, session)
      return {
        token,
        state: budget.state,
        end(confirmed = true, retryable = false) {
          sessions.delete(token)
          if (turn.phase) abort.abort()
          return budget.close(confirmed, retryable)
        }
      }
    },

    close(): Promise<void> {
      for (const session of sessions.values()) {
        session.abort.abort()
        void session.budget.close(false)
      }
      sessions.clear()
      if (!httpServer.listening) return Promise.resolve()
      return new Promise((resolve, reject) => {
        httpServer.close((err) => {
          if (err) reject(err)
          else resolve()
        })
      })
    }
  }
}
