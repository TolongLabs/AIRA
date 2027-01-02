import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { RESEARCH_TOOLS } from '../format/footer.js'
import { loadSituationText } from '../prompt/situation-text.js'
import { recordSocialLookup } from '../records/autofetch.js'
import type { Logger } from '../records/logger.js'
import type { Redactor } from '../records/redact.js'
import { recordFailure, recordToolCall, type ToolCallSource } from '../records/turn-record.js'
import type { SocialLookupObservation, SocialLookupObserver } from '../social/types.js'
import { type Db, isoNow, type Storage } from '../storage/database.js'
import { bindPreparedPhoto } from '../storage/web-photo.js'
import {
  currentPhotoGrant,
  type PhotoPreparationArgs,
  type PhotoTurnControl,
  photoPhaseAllows,
  readBoundPhoto
} from '../turn/photo-phase.js'
import { photoPreparationFailureSchema, photoProviderDiagnosticsSchema } from '../turn/photo-resolution-types.js'
import { type SourceLookup, searchLookup } from '../turn/sources.js'
import type { OfferedTool, TurnContext } from '../turn/types.js'
import { ownedPhotoToolSchema } from './core/web.js'
import { outcomePayload } from './outcomes.js'
import type { CommitDraft, Receipt, ToolContext, ToolDefinition, ToolFailure, ToolResult } from './types.js'

const TOOL_NAME = /^[a-z][a-z0-9_]{1,39}$/
const EXTERNAL_TOOL_NAME = /^[a-z][a-z0-9_-]{0,31}\.[A-Za-z0-9_-]{1,64}$/
const COMMAND_NAME = /^[a-z][a-z0-9]{1,19}$/
const FORBIDDEN_ARG_KEYS = new Set(['action', 'operation', 'op'])
const MAX_EXTERNAL_TEXT_CHARS = 8_000

/** The name a model sees: model APIs accept no dot in a function name, so the dot is written as two underscores. */
export function wireName(name: string): string {
  return name.replace('.', '__')
}

export interface ExternalTool {
  /** `<server id>.<tool>`, for example `example.lookup`. */
  name: string
  description: string
  /** JSON Schema of the arguments, as the server gave it. */
  parameters: Record<string, unknown>
  /** The setting that must be true for a chat to use it: `mcp.<server id>`. */
  feature: string
  /** The chat ids that may use it. */
  chats: readonly string[]
  timeoutMs: number
  /** Calls the server. It may reject. */
  invoke(args: unknown, signal: AbortSignal): Promise<string>
}

export interface RegistryDeps {
  storage: Storage
  config: { tools: { defaultTimeoutMs: number }; judge?: { situational?: 'off' | 'on' } }
  logger: Logger
  redactor: Redactor
  now?: () => Date
}

/** A URL the reply footer names: one a page or post tool read, or one a search found. */
export interface SourceUse {
  url: string
  lookup: SourceLookup
  kind: 'read' | 'found' | 'social'
}

export interface CommandEntry {
  name: string
  tool: string
  kind: 'direct' | 'skill'
  usage: string
}

export interface ToolRegistry {
  /** Adds one tool. Throws on a fault in the definition (see "Registration"). */
  register<Args>(definition: ToolDefinition<Args>): void
  /** Adds one external tool from an MCP server. Throws on a bad or duplicate name. */
  registerExternal(tool: ExternalTool): void
  get(name: string): ToolDefinition | undefined
  all(): ToolDefinition[]
  /** Every registered tool name, for the cleaning chain's narration check. */
  toolNames(): string[]
  /** The URLs a turn read or found, pages read first, then search results in rank order. Read once, then gone. */
  takeSources(turnId: string): SourceUse[]
  /** May this chat use this tool, in any mode? Feature switch and permission. */
  enabled(name: string, context: TurnContext): boolean
  /** The tools the model may call this turn. */
  offered(context: TurnContext): OfferedTool[]
  /** The commands this chat may use, sorted by name. */
  commands(context: TurnContext): CommandEntry[]
  /** Runs one call. Never throws: every failure is a typed result. */
  call(
    name: string,
    args: unknown,
    context: TurnContext,
    call: { callId: string; source: ToolCallSource; signal?: AbortSignal; preparation?: boolean }
  ): Promise<ToolResult>
  /** Text for prompt block 3: one line per tool offered this turn (`- <name>: <description>`), under a short heading. */
  rulesText(context: TurnContext): string
}

const registryDepsMap = new WeakMap<ToolRegistry, RegistryDeps>()

export function registryDepsOf(registry: ToolRegistry): RegistryDeps {
  const deps = registryDepsMap.get(registry)
  if (!deps) throw new Error('registry was not created by createToolRegistry')
  return deps
}

interface StoredToolResultRow {
  tool: string
  chat_id: string
  result: string
}

interface StoredReceiptRow {
  receipt_id: string
  call_id: string
  tool: string
  kind: string
  target: string | null
  state: string | null
  chat_id: string
}

interface PhotoCall {
  args: PhotoPreparationArgs
  control: PhotoTurnControl
  source: ToolCallSource
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)'
      return `${path}: ${issue.message}`
    })
    .join('; ')
}

function validateDefinition<Args>(
  definition: ToolDefinition<Args>,
  tools: Map<string, ToolDefinition>,
  commandOwners: Map<string, string>
): void {
  const { name } = definition
  if (!TOOL_NAME.test(name)) {
    throw new Error(`tool ${name}: name must match ${TOOL_NAME.source}`)
  }
  if (tools.has(name)) {
    throw new Error(`tool ${name}: already registered`)
  }
  if (!(definition.schema instanceof z.ZodObject)) {
    throw new Error(`tool ${name}: schema must be a z.object schema`)
  }
  for (const key of Object.keys(definition.schema.shape)) {
    if (FORBIDDEN_ARG_KEYS.has(key)) {
      throw new Error(`tool ${name}: schema must not have a key named ${key}`)
    }
  }
  if (definition.mode === 'implicit' && definition.command !== undefined) {
    throw new Error(`tool ${name}: implicit tool cannot have a command`)
  }
  if (definition.command !== undefined) {
    const seen = new Set<string>()
    for (const cmdName of definition.command.names) {
      if (!COMMAND_NAME.test(cmdName)) {
        throw new Error(`tool ${name}: command ${cmdName} must match ${COMMAND_NAME.source}`)
      }
      if (seen.has(cmdName) || commandOwners.has(cmdName)) {
        throw new Error(`tool ${name}: command ${cmdName} is already used`)
      }
      seen.add(cmdName)
    }
  }
  if (definition.timeoutMs !== undefined && (!Number.isInteger(definition.timeoutMs) || definition.timeoutMs <= 0)) {
    throw new Error(`tool ${name}: timeoutMs must be a positive integer`)
  }
}

export function createToolRegistry(deps: RegistryDeps): ToolRegistry {
  const now = deps.now ?? (() => new Date())
  const tools = new Map<string, ToolDefinition>()
  const externalTools = new Map<string, ExternalTool>()
  const commandOwners = new Map<string, string>()

  const isExternalEnabled = (ext: ExternalTool, context: TurnContext): boolean =>
    !context.portableReminder &&
    ext.chats.includes(context.chat.chatId) &&
    context.settings[ext.feature]?.value === true

  const enabled = (name: string, context: TurnContext): boolean => {
    if (context.portableReminder) return false
    const def = tools.get(name)
    if (def) {
      if (def.feature !== undefined && context.settings[def.feature]?.value !== true) return false
      if (def.permission !== undefined && !def.permission(context)) return false
      return true
    }
    const ext = externalTools.get(name)
    if (ext) return isExternalEnabled(ext, context)
    return false
  }

  const phaseAvailable = (name: string, context: TurnContext): boolean => {
    if (!photoPhaseAllows(name, context)) return false
    const photo = context.photo
    if (name !== 'send_photo' || !photo) return true
    try {
      return photo.slot === 'unused' && deps.storage.read((db) => currentPhotoGrant(db, context, photo, now))
    } catch {
      return false
    }
  }

  const offeredDefs = (context: TurnContext): ToolDefinition[] =>
    [...tools.values()].filter(
      (def) =>
        (def.mode === 'both' || def.mode === 'implicit') &&
        phaseAvailable(def.name, context) &&
        enabled(def.name, context)
    )

  // Only the member's direct command can change state after research. Owned photos stay stricter.
  const readTainted = (def: ToolDefinition, context: TurnContext, source: ToolCallSource): ToolFailure | undefined => {
    if (!def.mutates || !context.sources.readThisTurn()) return undefined
    if (
      source === 'command' &&
      context.kind === 'command' &&
      context.commandTool === def.name &&
      !(context.photo && def.name === 'send_photo')
    )
      return undefined
    return { ok: false, kind: 'refused', reason: 'state change after a lookup', code: 'after_read' }
  }

  const offeredExternals = (context: TurnContext): ExternalTool[] =>
    context.sources.hasSearchResults()
      ? []
      : [...externalTools.values()].filter(
          (ext) => isExternalEnabled(ext, context) && phaseAvailable(ext.name, context)
        )

  const offeredDescription = (def: ToolDefinition, context: TurnContext): string =>
    def.name === 'send_photo' && context.photo
      ? 'Show the member one real photo of something they asked to see.'
      : def.description

  const checkAccess = (def: ToolDefinition, source: ToolCallSource, context: TurnContext): ToolFailure | undefined => {
    if (context.portableReminder) return { ok: false, kind: 'refused', reason: 'standalone reminder is text only' }
    if (source === 'policy' && (def.name !== 'send_photo' || context.photo?.phase !== 'prepare'))
      return { ok: false, kind: 'refused', reason: 'policy preparation is not authorized' }
    if (def.mode === 'explicit' && source === 'model') {
      return { ok: false, kind: 'refused', reason: 'tool is explicit only' }
    }
    if (def.mode === 'implicit' && source === 'command') {
      return { ok: false, kind: 'refused', reason: 'tool is implicit only' }
    }
    if (def.feature !== undefined && context.settings[def.feature]?.value !== true) {
      return { ok: false, kind: 'refused', reason: `feature ${def.feature} is disabled` }
    }
    if (def.permission !== undefined && !def.permission(context)) {
      return { ok: false, kind: 'refused', reason: 'permission denied' }
    }
    return undefined
  }

  const readStoredResult = (def: ToolDefinition, callId: string, chatId: string): ToolResult | undefined => {
    const row = deps.storage.read((db) => {
      const q = 'SELECT tool, chat_id, result FROM tool_result WHERE call_id = ?'
      return db.prepare(q).get(callId) as StoredToolResultRow | undefined
    })
    if (!row) return undefined
    if (row.tool !== def.name || row.chat_id !== chatId) {
      return { ok: false, kind: 'invalid', reason: 'call id belongs to another call' }
    }
    const parsed = JSON.parse(row.result) as { ok: true; data: unknown; receiptId?: string; expired?: true }
    if (parsed.expired) return { ok: false, kind: 'refused', reason: 'stored tool result has expired' }
    if (def.name === 'send_photo' && (parsed.data as { prepared?: boolean } | null)?.prepared === true) {
      return { ok: false, kind: 'refused', reason: 'a native preparation receipt is not a legacy attachment' }
    }
    const receiptRow = deps.storage.read(
      (db) =>
        db
          .prepare(
            `SELECT receipt_id, call_id, chat_id, tool, kind, target, state FROM receipt
             WHERE ${parsed.receiptId === undefined ? 'call_id' : 'receipt_id'} = ?`
          )
          .get(parsed.receiptId ?? callId) as StoredReceiptRow | undefined
    )
    if (!receiptRow && def.mutates) {
      return { ok: false, kind: 'error', reason: 'stored tool result has no receipt' }
    }
    if (receiptRow && (receiptRow.chat_id !== chatId || receiptRow.tool !== def.name)) {
      return { ok: false, kind: 'invalid', reason: 'stored receipt belongs to another call' }
    }
    const receipt: Receipt | undefined = receiptRow
      ? {
          receiptId: receiptRow.receipt_id,
          callId: receiptRow.call_id,
          tool: receiptRow.tool,
          kind: receiptRow.kind,
          ...(receiptRow.target !== null ? { target: receiptRow.target } : {}),
          ...(receiptRow.state !== null ? { state: JSON.parse(receiptRow.state) as Record<string, unknown> } : {})
        }
      : undefined
    return receipt ? { ok: true, data: parsed.data, receipt } : { ok: true, data: parsed.data }
  }

  const runHandler = async (
    def: ToolDefinition,
    parsedArgs: unknown,
    context: TurnContext,
    call: { callId: string; signal?: AbortSignal },
    observeSocialLookup?: SocialLookupObserver,
    photoCall?: PhotoCall
  ): Promise<{ result: ToolResult; error?: unknown }> => {
    const timeoutMs = def.timeoutMs ?? deps.config.tools.defaultTimeoutMs
    const controller = new AbortController()
    const onParentAbort = () => controller.abort(call.signal?.reason)
    if (call.signal) {
      if (call.signal.aborted) controller.abort(call.signal.reason)
      else call.signal.addEventListener('abort', onParentAbort, { once: true })
    }

    const checkPhotoCommit = (db: Db) => {
      if (!photoCall) return
      const { control, source } = photoCall
      if (
        controller.signal.aborted ||
        control.phase !== 'prepare' ||
        control.slot !== 'used' ||
        !currentPhotoGrant(db, context, control, now) ||
        checkAccess(def, source, context)
      ) {
        throw new Error('photo preparation authority expired')
      }
    }

    let committedResult: { ok: true; data: unknown; receipt: Receipt } | undefined
    let commitCalled = false
    // Set when the call has returned. A handler that is still running after its timeout must not commit: the
    // caller was already told the call failed.
    let ended = false

    const commit = <T>(write: (db: Db) => CommitDraft<T>): { data: T; receipt: Receipt } => {
      if (!def.mutates) {
        throw new Error(`tool ${def.name} cannot commit because mutates is false`)
      }
      if (commitCalled) {
        throw new Error(`tool ${def.name} already committed in this call`)
      }
      if (ended) {
        throw new Error(`tool ${def.name} tried to commit after its call ended`)
      }
      // A grant can end while the handler waits.
      if (context.mayAct?.() === false) throw new Error(`tool ${def.name} tried to commit without its approval`)
      commitCalled = true
      const out = deps.storage.tx((db) => {
        checkPhotoCommit(db)
        const { data, stored = data, receipt: draft } = write(db)
        const at = isoNow(now)
        const reused = draft.reuseReceiptId
          ? (db
              .prepare(
                'SELECT receipt_id, call_id, chat_id, tool, kind, target, state FROM receipt WHERE receipt_id = ?'
              )
              .get(draft.reuseReceiptId) as StoredReceiptRow | undefined)
          : undefined
        if (draft.reuseReceiptId !== undefined) {
          if (
            reused === undefined ||
            reused.chat_id !== context.chat.chatId ||
            reused.tool !== def.name ||
            reused.kind !== draft.kind ||
            reused.target !== (draft.target ?? null)
          ) {
            throw new Error(`tool ${def.name} tried to reuse an unrelated receipt`)
          }
        }
        const receiptId = reused?.receipt_id ?? `r_${randomBytes(6).toString('hex')}`
        db.prepare(
          `INSERT INTO tool_result (call_id, turn_id, chat_id, tool, result, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(
          call.callId,
          context.turnId,
          context.chat.chatId,
          def.name,
          JSON.stringify({ ok: true, data: stored, ...(reused ? { receiptId: reused.receipt_id } : {}) }),
          at
        )

        if (!reused) {
          const stateJson = draft.state === undefined ? null : JSON.stringify(draft.state)
          db.prepare(
            `INSERT INTO receipt (receipt_id, call_id, turn_id, chat_id, tool, kind, target, state, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            receiptId,
            call.callId,
            context.turnId,
            context.chat.chatId,
            def.name,
            draft.kind,
            draft.target ?? null,
            stateJson,
            at
          )
        }

        if (photoCall) {
          const { control, args } = photoCall
          checkPhotoCommit(db)
          const bound = readBoundPhoto(db, control.attempt)
          if (args.reuse) {
            if (
              !bound ||
              !reused ||
              bound.receiptId !== args.reuse.receiptId ||
              bound.callId !== args.reuse.callId ||
              bound.sha256 !== args.reuse.sha256 ||
              bound.path !== args.reuse.path ||
              bound.bytes !== args.reuse.bytes ||
              receiptId !== bound.receiptId ||
              draft.target !== bound.sha256
            ) {
              throw new Error('photo receipt reuse is not the bound preparation')
            }
          } else if (
            bound !== undefined ||
            reused ||
            !draft.target ||
            !bindPreparedPhoto(
              db,
              control.attempt,
              {
                callId: call.callId,
                receiptId,
                sha256: draft.target
              },
              now
            )
          ) {
            throw new Error('photo receipt could not bind to its request')
          }
        }

        const receipt: Receipt = {
          receiptId,
          callId: reused?.call_id ?? call.callId,
          tool: def.name,
          kind: reused?.kind ?? draft.kind,
          ...((reused?.target ?? draft.target) !== undefined && (reused?.target ?? draft.target) !== null
            ? { target: (reused?.target ?? draft.target) as string }
            : {}),
          ...(reused?.state !== undefined && reused.state !== null
            ? { state: JSON.parse(reused.state) as Record<string, unknown> }
            : draft.state !== undefined
              ? { state: draft.state }
              : {})
        }
        return { data, receipt }
      })
      committedResult = { ok: true, data: out.data, receipt: out.receipt }
      return out
    }

    const toolContext: ToolContext = {
      ...context,
      callId: call.callId,
      signal: controller.signal,
      callDeadline: now().getTime() + timeoutMs,
      observeSocialLookup:
        observeSocialLookup &&
        ((observation) => {
          if (!ended) observeSocialLookup(observation)
        }),
      now,
      commit
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new Error(`${def.name} timed out`))
        resolve({ timedOut: true })
      }, timeoutMs)
    })

    const handlerPromise = Promise.resolve()
      .then(() => {
        // The grant can close between reserving the slot and this handler microtask.
        if (photoCall) deps.storage.read(checkPhotoCommit)
        return def.handler(parsedArgs, toolContext)
      })
      .then((value) => ({ timedOut: false as const, value }))
      .catch((err: unknown) => ({ timedOut: false as const, err }))

    try {
      const race = await Promise.race([handlerPromise, timeoutPromise])
      if (committedResult !== undefined) {
        return { result: committedResult }
      }
      if (race.timedOut) {
        return {
          result: { ok: false, kind: 'timeout', reason: photoCall ? 'budget_exhausted' : 'tool timed out' },
          error: new Error(`${def.name} timed out`)
        }
      }
      if ('err' in race) {
        return {
          result: { ok: false, kind: 'error', reason: 'the tool failed' },
          error: race.err
        }
      }
      const res = race.value
      if (res.ok) {
        if (def.mutates) {
          return {
            result: { ok: false, kind: 'error', reason: 'mutating tool did not commit' },
            error: new Error(`${def.name} did not commit`)
          }
        }
        return { result: { ok: true, data: res.data } }
      }
      return {
        result: res,
        error:
          res.cause !== undefined
            ? res.cause
            : res.kind === 'timeout'
              ? new Error(res.reason || `${def.name} timed out`)
              : res.kind === 'error'
                ? new Error(res.reason || `${def.name} failed`)
                : undefined
      }
    } finally {
      ended = true
      if (timer !== undefined) clearTimeout(timer)
      call.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  const preparePhoto = async (
    def: ToolDefinition,
    args: unknown,
    context: TurnContext,
    control: PhotoTurnControl,
    call: { callId: string; source: ToolCallSource; signal?: AbortSignal; preparation?: boolean }
  ): Promise<{ result: ToolResult; error?: unknown }> => {
    const finish = (result: ToolFailure, outcome: PhotoTurnControl['outcome']) => {
      if (control.outcome === 'unresolved') control.outcome = outcome
      return { result }
    }
    try {
      const refused = checkAccess(def, call.source, context) ?? readTainted(def, context, call.source)
      if (refused) return finish(refused, 'disabled')
      const prep = deps.storage.tx((db) => {
        if (call.signal?.aborted || control.slot !== 'used' || !currentPhotoGrant(db, context, control, now))
          return undefined
        const plan = control.plan
        const source = plan?.source === 'forced' ? 'policy' : 'model'
        if (
          !plan ||
          call.source !== source ||
          (source === 'model' && !call.preparation) ||
          !isDeepStrictEqual(args, {
            subject: plan.subject,
            count: plan.count,
            source: plan.source
          })
        )
          return undefined
        if (db.prepare('SELECT 1 FROM tool_result WHERE call_id = ?').get(call.callId)) return undefined
        const reuse = readBoundPhoto(db, control.attempt)
        if (reuse === null) return 'failed' as const
        // "Another", "a different one", "same pic": never send this chat's last file of the same subject again.
        const previous = db
          .prepare(
            `SELECT file_sha256 FROM web_photo_ingress WHERE chat_id = ? AND inbound_mid <> ? AND file_sha256 IS NOT NULL
               AND subject IS NOT NULL AND lower(subject) = lower(?) ORDER BY created_at DESC LIMIT 1`
          )
          .pluck()
          .get(control.attempt.chatId, control.attempt.mid, plan.subject) as string | undefined
        return {
          query: plan.subject,
          subject: plan.subject,
          depiction: 'photo' as const,
          ...(previous && !reuse ? { excludeImageSha256: previous, excludePreferred: true } : {}),
          ...(reuse ? { reuse } : {})
        }
      })
      if (prep === undefined)
        return finish({ ok: false, kind: 'refused', reason: 'photo preparation is not authorized' }, 'disabled')
      if (prep === 'failed')
        return finish({ ok: false, kind: 'error', reason: 'bound photo evidence is unavailable' }, 'failed')
      const ran = await runHandler(def, prep, context, call, undefined, { control, args: prep, source: call.source })
      if (control.outcome === 'unresolved') control.outcome = ran.result.ok ? 'prepared' : 'failed'
      return ran
    } catch (error) {
      const failed = finish({ ok: false, kind: 'error', reason: 'photo preparation failed' }, 'failed')
      return { ...failed, error }
    }
  }

  // Keep sources for the reply footer in memory for this turn only (docs/trd/prompt-engine.md#tool-footer).
  // A successful read or nonempty search withdraws state changes (see readTainted).
  const footer = new Map<string, Map<string, SourceUse[]>>()
  const MAX_FOOTER_TURNS = 64
  // A turn that ends before cleaning never takes its sources; the oldest such entries fall away.
  const trimFooter = (): void => {
    for (const turnId of footer.keys()) {
      if (footer.size <= MAX_FOOTER_TURNS) break
      footer.delete(turnId)
    }
  }
  const noteSources = (name: string, args: unknown, data: unknown, context: TurnContext, callId: string): void => {
    const byCall = footer.get(context.turnId) ?? new Map<string, SourceUse[]>()
    const uses: SourceUse[] = []
    if (name === 'read_page' || name === 'read_post') {
      context.sources.markRead()
      const seen = context.sources.find(args as { url?: string; source?: string })
      if (seen === undefined) return
      const url = (data as { url?: string })?.url ?? seen.url
      uses.push({ url, lookup: seen.lookup, kind: 'read' })
    } else if (name === 'web_search' || name === 'social_search') {
      const lookup = searchLookup(callId)
      const search = data as { results?: { url?: unknown }[]; brief?: { passages: { url: string }[] } }
      const results = search?.results?.length ? search.results : (search?.brief?.passages ?? [])
      if (results.length > 0) context.sources.markRead('search')
      for (const result of results) {
        if (typeof result.url !== 'string') continue
        context.sources.add(result.url, lookup)
        uses.push({ url: result.url, lookup, kind: name === 'social_search' ? 'social' : 'found' })
      }
    } else return
    byCall.set(callId, uses)
    footer.set(context.turnId, byCall)
    trimFooter()
  }

  const recordOutcome = (
    name: string,
    args: unknown,
    context: TurnContext,
    call: { callId: string; source: ToolCallSource },
    startedAt: Date,
    outcome: ToolResult,
    error: unknown,
    socialLookup?: SocialLookupObservation
  ): number | undefined => {
    if (outcome.ok) noteSources(name, args, outcome.data, context, call.callId)
    const durationMs = Math.max(0, now().getTime() - startedAt.getTime())
    const outcomeLabel = outcome.ok ? 'ok' : outcome.kind
    const photoFailure =
      name === 'send_photo' && context.photo && !outcome.ok
        ? photoPreparationFailureSchema.safeParse(outcome.reason)
        : undefined
    const photoFailureReason = photoFailure?.success ? photoFailure.data : undefined
    const diagnostics =
      name === 'send_photo' && context.photo
        ? photoProviderDiagnosticsSchema.safeParse(context.photo.discoveryDiagnostics)
        : undefined
    const photoProviderDiagnostics = diagnostics?.success ? diagnostics.data : undefined
    if (
      name === 'send_photo' &&
      !outcome.ok &&
      (outcome.kind === 'unavailable' || outcome.kind === 'timeout' || outcome.kind === 'error')
    )
      deps.logger.info('photo.preparation_unavailable', {
        turnId: context.turnId,
        reason: photoFailureReason ?? outcome.kind
      })

    const receiptId = outcome.ok ? outcome.receipt?.receiptId : undefined
    try {
      const toolCallId = deps.storage.tx((db) => {
        const previous =
          context.photo?.phase === 'prepare' && context.photo.persona?.callId === call.callId
            ? context.photo.persona.auditId
            : undefined
        const id =
          previous ??
          recordToolCall(db, {
            turnId: context.turnId,
            tool: name,
            // Attribute a skill to its command without granting the model direct command privileges.
            source:
              call.source === 'model' && context.kind === 'command' && context.commandTool === name
                ? 'command'
                : call.source,
            startedAt,
            durationMs,
            outcome: outcomeLabel,
            receiptId,
            photoFailureReason,
            photoProviderDiagnostics,
            args
          })
        if (previous !== undefined) {
          db.prepare(
            `UPDATE tool_call SET duration_ms=duration_ms+?,outcome=?,receipt_id=?,
             photo_failure_reason=?,photo_provider_diagnostics=? WHERE id=? AND turn_id=?`
          ).run(
            durationMs,
            outcomeLabel,
            receiptId ?? null,
            photoFailureReason ?? null,
            photoProviderDiagnostics ? JSON.stringify(photoProviderDiagnostics) : null,
            previous,
            context.turnId
          )
        }
        if (!outcome.ok && (outcome.kind === 'timeout' || outcome.kind === 'error' || outcome.kind === 'refused')) {
          const failureKind =
            outcome.kind === 'timeout' ? 'tool_timeout' : outcome.kind === 'error' ? 'tool_error' : 'tool_refused'
          const failureError =
            error !== undefined
              ? error
              : outcome.kind === 'refused'
                ? new Error(`${name} refused${outcome.code ? ` (${outcome.code})` : ''}`)
                : outcome.kind === 'timeout'
                  ? new Error(`${name} timed out`)
                  : new Error(`${name} failed`)
          recordFailure(
            db,
            {
              turnId: context.turnId,
              stage: 'tool',
              kind: failureKind,
              error: failureError,
              handledBy: 'tool_result'
            },
            deps.redactor,
            now
          )
        }
        return id
      })
      if (socialLookup) {
        try {
          deps.storage.tx((db) => recordSocialLookup(db, { toolCallId }, socialLookup))
        } catch {
          deps.logger.warn('social.lookup_record_failed', { consumer: 'tool' })
        }
      }
      return toolCallId
    } catch (err) {
      deps.logger.warn('tool_record_failed', { turnId: context.turnId, tool: name, error: err })
    }
  }

  const checkExternalAccess = (
    ext: ExternalTool,
    source: ToolCallSource,
    context: TurnContext
  ): ToolResult | undefined => {
    if (source !== 'model') {
      return { ok: false, kind: 'refused', reason: 'tool is implicit only' }
    }
    if (!ext.chats.includes(context.chat.chatId)) {
      return { ok: false, kind: 'refused', reason: 'chat is not allowed to use this tool' }
    }
    if (context.settings[ext.feature]?.value !== true) {
      return { ok: false, kind: 'refused', reason: `feature ${ext.feature} is disabled` }
    }
    if (context.sources.hasSearchResults()) {
      return { ok: false, kind: 'refused', reason: 'external tool after search results', code: 'after_read' }
    }
    return undefined
  }

  const runExternal = async (
    ext: ExternalTool,
    args: unknown,
    callSignal?: AbortSignal
  ): Promise<{ result: ToolResult; error?: unknown }> => {
    const controller = new AbortController()
    const onParentAbort = () => controller.abort(callSignal?.reason)
    if (callSignal) {
      if (callSignal.aborted) controller.abort(callSignal.reason)
      else callSignal.addEventListener('abort', onParentAbort, { once: true })
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new Error(`${ext.name} timed out`))
        resolve({ timedOut: true })
      }, ext.timeoutMs)
    })

    const invokePromise = Promise.resolve()
      .then(() => ext.invoke(args, controller.signal))
      .then((text) => ({ timedOut: false as const, text }))
      .catch((err: unknown) => ({ timedOut: false as const, err }))

    try {
      const race = await Promise.race([invokePromise, timeoutPromise])
      if (race.timedOut) {
        return {
          result: { ok: false, kind: 'timeout', reason: 'tool timed out' },
          error: new Error(`${ext.name} timed out`)
        }
      }
      if ('err' in race) {
        return {
          result: { ok: false, kind: 'unavailable', reason: 'the external tool failed' },
          error: race.err
        }
      }
      return {
        result: {
          ok: true,
          data: {
            untrusted: true,
            source: ext.name,
            text: race.text.slice(0, MAX_EXTERNAL_TEXT_CHARS)
          }
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      callSignal?.removeEventListener('abort', onParentAbort)
    }
  }

  const makeOfferedCall =
    (name: string, context: TurnContext, prepare = false) =>
    async (args: unknown, callId: string, signal: AbortSignal) => {
      // The policy entry point exists only on the core-owned photo tool, not the model schema.
      const source = prepare && context.photo?.plan?.source === 'forced' ? 'policy' : 'model'
      const result = await registry.call(name, args, context, {
        callId,
        source,
        signal,
        ...(prepare ? { preparation: true } : {})
      })
      if (result.ok) {
        return {
          ok: true,
          content: typeof result.data === 'string' ? result.data : JSON.stringify(result.data),
          ...(result.receipt ? { receiptId: result.receipt.receiptId } : {})
        }
      }
      return { ok: false, content: outcomePayload(result) }
    }

  // One call, without the waiting and tracking `call` adds. A failure is a typed result, never a throw.
  const dispatch = async (
    name: string,
    args: unknown,
    context: TurnContext,
    call: { callId: string; source: ToolCallSource; signal?: AbortSignal; preparation?: boolean },
    startedPhoto: PhotoTurnControl | undefined,
    startedPhase: PhotoTurnControl['phase'] | undefined,
    reserved: boolean
  ): Promise<ToolResult> => {
    const startedAt = now()
    if (RESEARCH_TOOLS.has(name)) {
      const byCall = footer.get(context.turnId) ?? new Map<string, SourceUse[]>()
      if (!byCall.has(call.callId)) byCall.set(call.callId, [])
      footer.set(context.turnId, byCall)
      trimFooter()
    }
    let result: ToolResult
    let error: unknown

    let socialLookup: SocialLookupObservation | undefined
    const def = tools.get(name)
    const ext = def ? undefined : externalTools.get(name)
    if (
      (call.source === 'policy' && (name !== 'send_photo' || !startedPhoto)) ||
      startedPhoto !== context.photo ||
      startedPhase !== context.photo?.phase ||
      !photoPhaseAllows(name, context) ||
      (name === 'send_photo' && startedPhoto && !reserved)
    ) {
      result = { ok: false, kind: 'refused', reason: 'tool is not available in this photo phase' }
    } else if (name === 'send_photo' && startedPhoto) {
      if (def && startedPhase === 'facts' && call.source === 'model') {
        const refused = checkAccess(def, call.source, context) ?? readTainted(def, context, call.source)
        if (refused) result = refused
        else {
          const parsed = ownedPhotoToolSchema.safeParse(args)
          if (!parsed.success) {
            result = { ok: false, kind: 'invalid', reason: formatZodIssues(parsed.error), code: 'schema' }
          } else if (
            call.signal?.aborted ||
            !deps.storage.read(
              (db) =>
                currentPhotoGrant(db, context, startedPhoto, now) && startedPhoto.mayNominate(db, parsed.data.subject)
            )
          ) {
            result = { ok: false, kind: 'refused', reason: 'photo request is not authorized' }
          } else {
            const { subject, count } = parsed.data
            const accepted = {
              ok: true,
              data: `You will show a photo of ${subject} with your reply. Do not describe it.`
            } as const
            const auditId = recordOutcome(name, args, context, call, startedAt, accepted, undefined)
            startedPhoto.persona = { subject, count: count as 1 | 2 | 3, callId: call.callId, auditId }
            return accepted
          }
        }
        startedPhoto.slot = 'unused'
      } else if (!def) {
        startedPhoto.outcome = 'disabled'
        result = { ok: false, kind: 'unavailable', reason: 'photo preparation is not set up' }
      } else {
        const ran = await preparePhoto(def, args, context, startedPhoto, call)
        result = ran.result
        error = ran.error
      }
    } else if (def) {
      const refused = checkAccess(def, call.source, context) ?? readTainted(def, context, call.source)
      if (refused) {
        result = refused
      } else {
        const stored = readStoredResult(def, call.callId, context.chat.chatId)
        if (stored) {
          result = stored
        } else {
          const parsed = def.schema.safeParse(args)
          if (!parsed.success) {
            result = { ok: false, kind: 'invalid', reason: formatZodIssues(parsed.error), code: 'schema' }
          } else {
            const ran = await runHandler(
              def,
              parsed.data,
              context,
              call,
              name === 'read_post'
                ? (value) => {
                    socialLookup = value
                  }
                : undefined
            )
            result = ran.result
            error = ran.error
          }
        }
      }
    } else if (ext) {
      const refused = checkExternalAccess(ext, call.source, context)
      if (refused) {
        result = refused
      } else if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        result = { ok: false, kind: 'invalid', reason: 'arguments must be an object' }
      } else {
        const ran = await runExternal(ext, args, call.signal)
        result = ran.result
        error = ran.error
      }
    } else {
      result = { ok: false, kind: 'unavailable', reason: 'no such tool' }
    }

    recordOutcome(name, args, context, call, startedAt, result, error, socialLookup)
    return result
  }

  const registry: ToolRegistry = {
    register<Args>(definition: ToolDefinition<Args>): void {
      validateDefinition(definition, tools, commandOwners)
      tools.set(definition.name, definition as ToolDefinition)
      if (definition.command) {
        for (const cmdName of definition.command.names) {
          commandOwners.set(cmdName, definition.name)
        }
      }
    },

    registerExternal(tool: ExternalTool): void {
      if (!EXTERNAL_TOOL_NAME.test(tool.name)) {
        throw new Error(`tool ${tool.name}: name must match ${EXTERNAL_TOOL_NAME.source}`)
      }
      if (tools.has(tool.name) || externalTools.has(tool.name) || tools.has(wireName(tool.name))) {
        throw new Error(`tool ${tool.name}: already registered`)
      }
      if (!Number.isInteger(tool.timeoutMs) || tool.timeoutMs <= 0) {
        throw new Error(`tool ${tool.name}: timeoutMs must be a positive integer`)
      }
      externalTools.set(tool.name, tool)
    },

    get(name: string): ToolDefinition | undefined {
      return tools.get(name)
    },

    all(): ToolDefinition[] {
      return [...tools.values()]
    },

    takeSources(turnId: string): SourceUse[] {
      const entry = footer.get(turnId)
      footer.delete(turnId)
      return entry ? [...entry.values()].flat() : []
    },

    toolNames(): string[] {
      return [...tools.keys(), ...externalTools.keys(), ...[...externalTools.keys()].map(wireName)]
    },

    enabled,

    offered(context: TurnContext): OfferedTool[] {
      const coreOffered: OfferedTool[] = offeredDefs(context).map((def) => ({
        schema: {
          name: def.name,
          description: offeredDescription(def, context),
          parameters: (def.name === 'send_photo' && context.photo
            ? z.toJSONSchema(ownedPhotoToolSchema, { io: 'input' })
            : z.toJSONSchema(def.schema)) as Record<string, unknown>
        },
        call: makeOfferedCall(def.name, context),
        ...(def.name === 'send_photo' && context.photo?.phase === 'facts' ? { deferredPhoto: true as const } : {}),
        ...(def.name === 'send_photo' && context.photo?.phase === 'prepare'
          ? { policyCall: makeOfferedCall(def.name, context, true) }
          : {}),
        available: () =>
          phaseAvailable(def.name, context) &&
          readTainted(def, context, 'model') === undefined &&
          (def.name !== 'send_photo' || !context.photo || enabled(def.name, context))
      }))
      const extOffered: OfferedTool[] = offeredExternals(context).map((ext) => ({
        schema: {
          name: wireName(ext.name),
          description: ext.description,
          parameters: ext.parameters
        },
        call: makeOfferedCall(ext.name, context),
        available: () => !context.sources.hasSearchResults() && phaseAvailable(ext.name, context)
      }))
      return [...coreOffered, ...extOffered]
    },

    commands(context: TurnContext): CommandEntry[] {
      const entries: CommandEntry[] = []
      for (const def of tools.values()) {
        if (!def.command || !enabled(def.name, context)) continue
        for (const cmdName of def.command.names) {
          entries.push({
            name: cmdName,
            tool: def.name,
            kind: def.command.kind,
            usage: def.command.usage
          })
        }
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      return entries
    },

    async call(name, args, context, call): Promise<ToolResult> {
      const unapproved = (): ToolResult => ({ ok: false, kind: 'refused', reason: 'this chat is no longer approved' })
      if (context.mayAct?.() === false) return unapproved()
      const def = tools.get(name)
      const startedPhoto = context.photo
      const startedPhase = startedPhoto?.phase
      // Claim the only photo slot synchronously, before waiting for pending reads or running any handler.
      const reserved =
        name === 'send_photo' &&
        startedPhoto !== undefined &&
        photoPhaseAllows(name, context) &&
        startedPhoto.slot === 'unused' &&
        startedPhoto.outcome === 'unresolved'
      if (reserved) startedPhoto.slot = 'used'
      // Wait for pending research before allowing a write or a call with unknown effects.
      if (
        (def?.mutates || externalTools.has(name)) &&
        photoPhaseAllows(name, context) &&
        (name !== 'send_photo' || !startedPhoto || reserved)
      )
        await context.sources.settled()
      // The grant can end during that wait.
      if (context.mayAct?.() === false) return unapproved()
      const run = dispatch(name, args, context, call, startedPhoto, startedPhase, reserved)
      if (RESEARCH_TOOLS.has(name)) context.sources.track(run)
      return run
    },

    rulesText(context: TurnContext): string {
      const items = [
        ...offeredDefs(context).map((def) => ({ name: def.name, description: offeredDescription(def, context) })),
        ...offeredExternals(context).map((ext) => ({ name: wireName(ext.name), description: ext.description }))
      ]
      if (items.length === 0) return 'Tools: none available this turn.'
      const lines = ['Tools:', ...items.map((item) => `- ${item.name}: ${item.description}`)]
      // Lookup guidance is static text (docs/trd/prompt-engine.md#situations): appended once when a lookup tool is
      // offered and situational depth is on, so the tool rules do not vary per turn and the prompt cache holds.
      if (deps.config.judge?.situational === 'on' && items.some((item) => RESEARCH_TOOLS.has(item.name))) {
        const lookup = loadSituationText('lookup')
        if (lookup !== undefined) lines.push(lookup)
      }
      return lines.join('\n')
    }
  }

  registryDepsMap.set(registry, deps)
  return registry
}
