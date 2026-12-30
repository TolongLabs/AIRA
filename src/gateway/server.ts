import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { z } from 'zod'
import { isManagedAddress } from '../access/managed.js'
import { ACCESS_ACTIONS, ACCESS_PATH, type AccessAction } from '../access/wire.js'
import type { AgentsGateway } from '../agents/gateway.js'
import type { InstallationMode, StandaloneReadiness } from '../config/installation-mode.js'
import type { Autofetch, AutofetchBatch } from '../media/autofetch.js'
import type { FailureKind } from '../records/kinds.js'
import type { Logger } from '../records/logger.js'
import type { Redactor } from '../records/redact.js'
import { recordFailure } from '../records/turn-record.js'
import { getChatByWaId } from '../settings/chats.js'
import { type Storage, StorageError } from '../storage/database.js'
import type { GroupContextInput } from '../turn/group-context.js'
import type { TurnService } from '../turn/pipeline.js'
import { LinkError, type WhatsAppLink } from '../whatsapp/link.js'
import { LINK_EVENT_PATH, LINK_SYNC_PATH } from '../whatsapp/protocol.js'
import type { ManagedGateway } from './managed.js'
import { type GatewayRequest, MalformedRequestError, parseGatewayRequest } from './request.js'
import { NO_REPLY, openStream, writeReply } from './response.js'
import { type StandaloneGateway, StandaloneGatewayError } from './standalone.js'
import { standaloneReplyText, typedAnswer } from './standalone-delivery.js'
import { MAX_MEDIA_BODY } from './standalone-media.js'
import { gatewayAuthorized, type TokenMode } from './token.js'
import type { PhotoAction, PhotoGateway } from './web-photo-gateway.js'

// The OpenAI-compatible endpoint the gateway calls (docs/trd/system.md#gateway-contract).
// A turn always gets status 200 with a deliverable reply. An error status is only for a request the core
// cannot parse, which is a deployment fault.

export interface GatewayServerOptions {
  agentsGateway?: AgentsGateway
  agentsDrain?: {
    accepting(): boolean
    outstanding(id: string): boolean
    beginAck(): () => void
  }
  legacyAuth?: { mode: TokenMode; token?: string }
  turns: TurnService
  storage: Storage
  logger: Logger
  redactor: Redactor
  /** True once start-up has passed every step. The health endpoint reports it. */
  ready: () => boolean
  /** Standalone only: true once an applied model revision authorizes turns. Absent means inactive. */
  chatbotReady?: () => boolean
  /** Standalone only. Check an applied reader before ingest and the specific media kind after validation. */
  mediaReady?: (kind?: string) => boolean
  /** Standalone only. Legacy servers leave it absent and keep the exact legacy envelope. */
  installationMode?: InstallationMode
  standaloneReadiness?: () => StandaloneReadiness
  standaloneGateway?: StandaloneGateway
  photoGateway?: PhotoGateway
  /** Standalone only. The managed WhatsApp runtime's link routes, with their own credential. */
  whatsapp?: WhatsAppLink
  /** Set when that link could not be loaded: true while a bridge of an earlier process may still run. */
  whatsappUnloadedStart?: () => boolean
  /** Standalone only. The managed runtime's access routes, with the link's credential. */
  managed?: ManagedGateway
  /** More fields for the health report, such as the newest snapshot. The updater reads them. */
  health?: () => Record<string, unknown>
  /** Called after each turn request has been answered. It must not throw. */
  afterTurn?: () => void
  /** The fixed answer to a gateway chore such as a session title. */
  auxiliaryText?: string
  maxBodyBytes?: number
  now?: () => Date
  /** Absent: autofetch answers an empty list (docs/trd/system.md#autofetch). */
  autofetch?: Autofetch
  /** Absent: context endpoint answers `{ accepted: false }` (docs/trd/system.md#group-context). */
  groupContext?: (input: GroupContextInput) => boolean
}

const ackTarget = z.object({ id: z.string() })
const LEGACY_ROUTES = new Set([
  '/v1/chat/completions',
  '/v1/aira/context',
  '/v1/aira/autofetch',
  '/v1/aira/autofetch/claim',
  '/v1/aira/autofetch/complete'
])

const DEFAULT_MAX_BODY = 20 * 1024 * 1024
/** One turn's text, escaped, or a full batch of reports. */
const ACCESS_MAX_BODY = 256 * 1024
/** A link event holds at most one drawn code of 177 modules a side. */
const LINK_MAX_BODY = 64 * 1024
const AUTOFETCH_MAX_BODY = 64 * 1024
/** Past this the connection is destroyed; between the two the request gets a 400. */
const AUTOFETCH_READ_LIMIT = 1024 * 1024
const autofetchDeliveryKey = z.uuid()
const autofetchBody = z.strictObject({
  chat: z.string().min(1).max(256),
  text: z.string(),
  mid: z.string().min(1).max(256).optional(),
  addressed: z.boolean().optional()
})
const groupContextBody = z.strictObject({
  chat: z.string().min(1).max(256),
  sender: z.string().min(1).max(256),
  mid: z.string().min(1).max(256),
  name: z.string().max(400),
  text: z.string(),
  addressed: z.boolean(),
  receivedAt: z.string().max(40).optional()
})
type StandaloneAction =
  | 'v1Attach'
  | 'v1Turn'
  | 'v2Attach'
  | 'v2Turn'
  | 'v2Media'
  | 'v2Claim'
  | 'v2Ack'
  | 'v2ReminderPoll'
  | 'v2ReminderClaim'
  | 'v2ReminderAck'
  | 'v3AttachPhoto'
  | 'v1AttachAgents'
const STANDALONE_ENDPOINTS = new Map<string, StandaloneAction>([
  ['/v1/aira/attach-check', 'v1Attach'],
  ['/v1/aira/turn', 'v1Turn'],
  ['/v2/aira/attach-check', 'v2Attach'],
  ['/v2/aira/turn', 'v2Turn'],
  ['/v2/aira/media-turn', 'v2Media'],
  ['/v2/aira/delivery/claim', 'v2Claim'],
  ['/v2/aira/delivery/ack', 'v2Ack'],
  ['/v2/aira/reminders/poll', 'v2ReminderPoll'],
  ['/v2/aira/reminders/claim', 'v2ReminderClaim'],
  ['/v2/aira/reminders/ack', 'v2ReminderAck'],
  ['/v3/aira/attach-photo', 'v3AttachPhoto'],
  ['/v1/aira/agents/attach', 'v1AttachAgents']
])
const PHOTO_ENDPOINTS = new Map<string, PhotoAction>([
  ['/v3/aira/photo/ingress', 'ingress'],
  ['/v3/aira/photo/resume', 'resume'],
  ['/v3/aira/photo/claim', 'claim'],
  ['/v3/aira/photo/ack', 'ack'],
  ['/v3/aira/photo/ordinary-text-receipt', 'ordinary-text-receipt']
])

function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new MalformedRequestError('the request body is too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function json(response: ServerResponse, status: number, body: unknown, log?: Logger): void {
  if (response.headersSent || response.destroyed || response.writableEnded) return
  try {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body))
  } catch (error) {
    log?.error('gateway.write_failed', { error })
    response.destroy()
  }
}

export function createGatewayServer(options: GatewayServerOptions): Server {
  const { turns, storage, logger } = options
  const now = options.now ?? (() => new Date())
  const log = logger.child({ module: 'gateway' })
  let mediaRequests = 0

  /** Why these routes are closed. No reason is reported while only the managed runtime makes the chatbot ready. */
  function inactiveReason(): string {
    const readiness = options.standaloneReadiness?.()
    return readiness ? (readiness.chatbotReason ?? 'hermes_disconnected') : 'model_setup_required'
  }

  function sendReply(
    response: ServerResponse,
    reply: { id: string; content: string },
    parsed: { stream: boolean; includeUsage: boolean }
  ): void {
    try {
      writeReply(response, reply, { ...parsed, now })
    } catch (error) {
      log.error('gateway.write_failed', { error })
      response.destroy()
    }
  }

  function chatIdFor(parsed: GatewayRequest): string | undefined {
    try {
      if (parsed.type === 'turn') {
        return getChatByWaId(storage, parsed.marker.chat)?.chatId ?? options.redactor.hash(parsed.marker.chat)
      }
      if (parsed.type === 'scheduled') {
        const readChatId = (sql: string, id: string) =>
          storage.read((db) => db.prepare(sql).pluck().get(id)) as string | undefined
        if (parsed.kind === 'reminder') {
          return readChatId('SELECT chat_id FROM reminder WHERE reminder_id = ?', parsed.reminderId)
        }
        if (parsed.kind === 'research') {
          return readChatId('SELECT chat_id FROM research_job WHERE job_id = ?', parsed.jobId)
        }
      }
    } catch {
      return parsed.type === 'turn' ? options.redactor.hash(parsed.marker.chat) : undefined
    }
    return undefined
  }

  function recordTurnFailure(error: unknown, handledBy: string, meta: { chatId?: string; jobId?: string }): void {
    log.error('gateway.turn_failed', {
      ...(meta.chatId ? { chatId: meta.chatId } : {}),
      ...(meta.jobId ? { jobId: meta.jobId } : {}),
      error
    })
    const kind: FailureKind = error instanceof StorageError ? error.kind : 'internal'
    try {
      storage.tx((db) =>
        recordFailure(
          db,
          {
            ...(meta.jobId ? { jobId: meta.jobId } : {}),
            stage: 'receive',
            kind,
            error,
            handledBy
          },
          options.redactor,
          now
        )
      )
    } catch (storageError) {
      log.error('gateway.turn_failure_not_recorded', {
        ...(meta.chatId ? { chatId: meta.chatId } : {}),
        error: storageError
      })
    }
  }

  /** Nothing goes to a chat, and the record shows it: the gateway's own work, or a scope stamp that is off. */
  function answerUnmarked(
    response: ServerResponse,
    parsed: { stream: boolean; includeUsage: boolean },
    reason: string
  ): void {
    log.error('gateway.unmarked', { reason })
    try {
      storage.tx((db) =>
        recordFailure(
          db,
          { stage: 'receive', kind: 'gateway_unmarked', error: new Error(reason), handledBy: 'no_reply' },
          options.redactor,
          now
        )
      )
    } catch (storageError) {
      log.error('gateway.unmarked_not_recorded', { error: storageError })
    }
    sendReply(response, { id: 'unmarked', content: NO_REPLY }, parsed)
  }

  async function completions(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let parsed: ReturnType<typeof parseGatewayRequest>
    try {
      parsed = parseGatewayRequest(JSON.parse(await readBody(request, options.maxBodyBytes ?? DEFAULT_MAX_BODY)))
    } catch (error) {
      // A request the core cannot read is a deployment fault: record it and answer with an error status.
      log.error('gateway.malformed', { error })
      try {
        storage.tx((db) =>
          recordFailure(
            db,
            { stage: 'receive', kind: 'gateway_malformed', error, handledBy: 'status:400' },
            options.redactor,
            now
          )
        )
      } catch (storageError) {
        log.error('gateway.malformed_not_recorded', { error: storageError })
      }
      const message = error instanceof MalformedRequestError ? error.message : 'the request body is not valid JSON'
      json(response, 400, { error: { message, type: 'invalid_request_error' } }, log)
      return
    }

    if (parsed.type === 'auxiliary') {
      // A gateway chore: fixed text, no model call, no turn record.
      sendReply(response, { id: 'auxiliary', content: options.auxiliaryText ?? 'Chat' }, parsed)
      return
    }

    if (parsed.type === 'unmarked') {
      answerUnmarked(response, parsed, 'a request with tools has no scope marker')
      return
    }

    if (parsed.type === 'scheduled') {
      // A firing of the gateway's schedule: not streamed, and answered in one body.
      try {
        const reply = await turns.handleScheduled(parsed)
        if (reply === null) {
          answerUnmarked(
            response,
            parsed,
            parsed.kind === 'job'
              ? 'a job tag names no listed job of an active chat'
              : parsed.kind === 'research'
                ? 'a research tag names no completed research job'
                : 'a scheduled tag names no reminder due at that time'
          )
          return
        }
        sendReply(response, { id: reply.turnId ?? 'none', content: reply.content }, parsed)
        options.afterTurn?.()
      } catch (error) {
        const chatId = chatIdFor(parsed)
        const jobId = parsed.kind === 'job' || parsed.kind === 'research' ? parsed.jobId : undefined
        recordTurnFailure(error, 'status:500', { chatId, jobId })
        json(response, 500, { error: { message: 'the turn could not be handled', type: 'server_error' } }, log)
      }
      return
    }

    try {
      // The stream opens at once, so the gateway sees an answer in progress while the turn runs.
      if (parsed.stream) openStream(response)
      const reply = await turns.handle(parsed)
      sendReply(response, { id: reply.turnId ?? 'none', content: reply.content }, parsed)
      options.afterTurn?.()
    } catch (error) {
      // Nothing was acknowledged. Dropping the connection makes the gateway send the same request again.
      const chatId = chatIdFor(parsed)
      recordTurnFailure(error, response.headersSent ? 'drop' : 'status:500', { chatId })
      if (response.headersSent) response.destroy()
      else json(response, 500, { error: { message: 'the turn could not be handled', type: 'server_error' } }, log)
    }
  }

  // A group message the gateway drops, offered for its post links' media. Nothing here keeps the text.
  async function autofetch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let input: z.infer<typeof autofetchBody>
    try {
      const raw = await readBody(request, Math.min(options.maxBodyBytes ?? DEFAULT_MAX_BODY, AUTOFETCH_READ_LIMIT))
      if (Buffer.byteLength(raw) > AUTOFETCH_MAX_BODY) throw new MalformedRequestError('the request body is too large')
      input = autofetchBody.parse(JSON.parse(raw))
    } catch {
      json(response, 400, { error: { message: 'the request could not be parsed', type: 'invalid_request_error' } }, log)
      return
    }
    // A gateway that closed before the answer never gets the key: end the batch now, not at its timer.
    try {
      const batch: AutofetchBatch = (await options.autofetch?.fetch(input)) ?? { media: [] }
      const key = batch.deliveryKey
      if (key !== undefined) {
        if (response.destroyed) {
          options.autofetch?.abandon(key)
          return
        }
        response.once('close', () => {
          if (!response.writableFinished) options.autofetch?.abandon(key)
        })
      }
      json(response, 200, batch, log)
    } catch (error) {
      log.error('autofetch.failed', { kind: error instanceof Error ? error.name : 'unknown' })
      json(response, 200, { media: [] }, log)
    }
  }

  async function autofetchDelivery(request: IncomingMessage, response: ServerResponse, claim: boolean): Promise<void> {
    let input: { key: string; outcomes?: boolean[] }
    try {
      const raw = await readBody(request, 4096)
      const shape = claim
        ? z.strictObject({ key: autofetchDeliveryKey })
        : z.strictObject({ key: autofetchDeliveryKey, outcomes: z.array(z.boolean()).min(1).max(30) })
      input = shape.parse(JSON.parse(raw))
    } catch {
      json(response, 400, { accepted: false }, log)
      return
    }
    try {
      const accepted =
        options.autofetch === undefined
          ? false
          : claim
            ? options.autofetch.claim(input.key)
            : options.autofetch.complete(input.key, input.outcomes ?? [])
      json(response, 200, { accepted }, log)
    } catch {
      log.warn('autofetch.record_failed', { phase: claim ? 'claim' : 'receipt' })
      json(response, 503, { accepted: false }, log)
    }
  }

  async function groupContext(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let input: z.infer<typeof groupContextBody>
    try {
      const raw = await readBody(request, Math.min(options.maxBodyBytes ?? DEFAULT_MAX_BODY, AUTOFETCH_READ_LIMIT))
      if (Buffer.byteLength(raw) > AUTOFETCH_MAX_BODY) throw new MalformedRequestError('the request body is too large')
      input = groupContextBody.parse(JSON.parse(raw))
    } catch {
      json(response, 400, { error: { message: 'the request could not be parsed', type: 'invalid_request_error' } }, log)
      return
    }
    try {
      const accepted = options.groupContext?.(input) ?? false
      json(response, 200, { accepted }, log)
    } catch (error) {
      log.error('context.failed', { kind: error instanceof Error ? error.name : 'unknown' })
      json(response, 200, { accepted: false }, log)
    }
  }

  async function standaloneRequest(
    request: IncomingMessage,
    response: ServerResponse,
    action: StandaloneAction
  ): Promise<void> {
    const adapter = options.standaloneGateway
    if (!adapter?.authorized(request.headers.authorization)) {
      json(response, 401, { error: { code: 'gateway_auth_required' } }, log)
      return
    }
    const needsChatbot =
      action === 'v1Turn' ||
      action === 'v2Turn' ||
      action === 'v2Media' ||
      action === 'v2Claim' ||
      action === 'v2ReminderPoll' ||
      action === 'v2ReminderClaim'
    if (!options.ready() || (needsChatbot && !options.chatbotReady?.())) {
      json(
        response,
        503,
        {
          error: {
            code: !options.ready() ? 'service_unavailable' : inactiveReason()
          }
        },
        log
      )
      return
    }
    const isMedia = action === 'v2Media'
    if (isMedia && !options.mediaReady?.()) {
      json(response, 503, { error: { code: 'media_unavailable' } }, log)
      return
    }
    if (isMedia && mediaRequests >= 4) {
      json(response, 429, { error: { code: 'media_busy' } }, log)
      return
    }
    if (isMedia) mediaRequests++
    try {
      let input: unknown
      try {
        const attachment = action === 'v3AttachPhoto' || action === 'v1AttachAgents'
        const raw = await readBody(request, attachment ? 4096 : isMedia ? MAX_MEDIA_BODY : 256 * 1024)
        input = JSON.parse(raw)
        if (attachment) {
          // These contracts are flat. Reject duplicate keys (including escaped aliases) before negotiation.
          const keys = new Set<string>()
          for (const token of raw.matchAll(/("(?:[^"\\]|\\.)*")\s*(:)?/gs)) {
            if (!token[2]) continue
            const key = JSON.parse(token[1]!) as string
            if (keys.has(key)) throw new Error('duplicate attachment key')
            keys.add(key)
          }
        }
      } catch {
        json(response, 400, { error: { code: 'gateway_malformed' } }, log)
        return
      }
      let parsed: Extract<GatewayRequest, { type: 'turn' }> | undefined
      const attaches = action === 'v1Attach' || action === 'v2Attach' || action === 'v3AttachPhoto'
      try {
        // Disconnect and downgrade stay allowed (docs/trd/whatsapp-runtime.md#runtime-at-a-glance).
        const managed = (): boolean => Boolean(options.whatsapp?.active() || options.whatsappUnloadedStart?.())
        if (attaches && (input as { action?: unknown } | null)?.action === 'connect' && managed())
          throw new StandaloneGatewayError(409, 'whatsapp_runtime_active')
        if (action === 'v1Attach') {
          if (response.destroyed) return
          json(response, 200, { schemaVersion: 1, hermes: adapter.attach(input) }, log)
          return
        }
        if (action === 'v2Attach') {
          if (response.destroyed) return
          json(response, 200, { schemaVersion: 2, hermes: adapter.attachTyped(input) }, log)
          return
        }
        if (action === 'v3AttachPhoto') {
          if (response.destroyed) return
          if (!options.ready()) {
            json(response, 503, { error: { code: 'service_unavailable' } }, log)
            return
          }
          json(response, 200, { schemaVersion: 3, photo: adapter.attachPhoto(input) }, log)
          return
        }
        if (action === 'v1AttachAgents') {
          if (response.destroyed) return
          json(response, 200, { schemaVersion: 1, agents: adapter.attachAgents(input) }, log)
          return
        }
        if (action === 'v2Claim') {
          json(response, 200, { schemaVersion: 2, delivery: adapter.claimTyped(input) }, log)
          return
        }
        if (action === 'v2Ack') {
          adapter.ackTyped(input)
          json(response, 200, { schemaVersion: 2, accepted: true }, log)
          return
        }
        if (action === 'v2ReminderPoll') {
          const delivery = await adapter.pollReminder(input, async (occurrence) => {
            const reply = await turns.handleStandaloneReminder(occurrence)
            if (reply) options.afterTurn?.()
            return reply
          })
          json(response, 200, { schemaVersion: 2, delivery }, log)
          return
        }
        if (action === 'v2ReminderClaim') {
          json(response, 200, { schemaVersion: 2, delivery: adapter.claimReminder(input) }, log)
          return
        }
        if (action === 'v2ReminderAck') {
          adapter.ackReminder(input)
          json(response, 200, { schemaVersion: 2, accepted: true }, log)
          return
        }
        const typed = isMedia
          ? adapter.parseMediaTurn(input)
          : action === 'v2Turn'
            ? adapter.parseTypedTurn(input)
            : undefined
        parsed = typed?.request ?? adapter.parseTurn(input)
        if (isMedia && !options.mediaReady?.(parsed.attachments?.[0]?.kind))
          throw new StandaloneGatewayError(503, 'media_unavailable')
        // A managed chat is reached through its own route only (docs/trd/access-requests.md#access-rules).
        // Whatever kind the caller declares.
        if (storage.read((db) => isManagedAddress(db, parsed!.marker.chat)))
          throw new StandaloneGatewayError(409, 'managed_chat')
        const ingress = typed ? undefined : adapter.status()
        const known = getChatByWaId(storage, parsed.marker.chat)
        if (known && known.type !== parsed.marker.kind)
          throw new StandaloneGatewayError(409, 'gateway_chat_kind_conflict')
        const reply = await turns.handle(parsed)
        const chat = known ?? getChatByWaId(storage, parsed.marker.chat)
        const binding =
          chat && reply.turnId ? { chatId: chat.chatId, mid: parsed.marker.mid, turnId: reply.turnId } : null
        if (typed) {
          const answered = typedAnswer(
            adapter.delivery,
            binding && { ...binding, routeId: typed.routeId },
            reply.replayed
          )
          json(response, 200, { schemaVersion: 2, ...answered }, log)
        } else {
          const attemptedByTyped = binding && adapter.delivery.hasIssued(binding)
          const content =
            ingress && adapter.isSameV1Route(ingress) && !attemptedByTyped ? standaloneReplyText(reply.content) : null
          json(
            response,
            200,
            { schemaVersion: 1, disposition: content === null ? 'no_reply' : 'reply', reply: content },
            log
          )
        }
        options.afterTurn?.()
      } catch (error) {
        if (error instanceof StandaloneGatewayError) {
          json(response, error.status, { error: { code: error.code } }, log)
        } else {
          const chatId = parsed ? chatIdFor(parsed) : undefined
          recordTurnFailure(error, 'status:500', chatId ? { chatId } : {})
          json(response, 500, { error: { code: 'gateway_failed' } }, log)
        }
      }
    } finally {
      if (isMedia) mediaRequests--
    }
  }

  /** The runtime's routes take the link credential and nothing else. */
  function linkRefused(request: IncomingMessage, response: ServerResponse): boolean {
    response.setHeader('cache-control', 'no-store')
    if (!options.whatsapp?.authorized(request.headers.authorization)) {
      response.setHeader('connection', 'close')
      json(response, 401, { error: { code: 'gateway_auth_required' } }, log)
      return true
    }
    if (!options.ready()) {
      json(response, 503, { error: { code: 'service_unavailable' } }, log)
      return true
    }
    return false
  }

  async function accessRequest(request: IncomingMessage, response: ServerResponse, action: AccessAction) {
    if (linkRefused(request, response)) return
    let input: unknown
    try {
      input = JSON.parse(await readBody(request, ACCESS_MAX_BODY))
    } catch {
      json(response, 400, { error: { code: 'invalid_body' } }, log)
      return
    }
    try {
      const { status, body } = options.managed
        ? await options.managed.handle(action, input)
        : { status: 503, body: { error: { code: 'access_unavailable' } } }
      json(response, status, body, log)
      if (action === 'turn' && status === 200) options.afterTurn?.()
    } catch {
      // The body names a chat and holds its words, so the error is not logged.
      log.error('gateway.access_failed', { action })
      json(response, 500, { error: { code: 'gateway_failed' } }, log)
    }
  }

  async function linkRequest(request: IncomingMessage, response: ServerResponse, event: boolean): Promise<void> {
    if (linkRefused(request, response)) return
    const link = options.whatsapp!
    try {
      let input: unknown
      try {
        input = JSON.parse(await readBody(request, LINK_MAX_BODY))
      } catch {
        // A synchronization that cannot be read still ends the judgement of the one before it.
        if (!event) link.unreadable()
        json(response, 400, { error: { code: 'gateway_malformed' } }, log)
        return
      }
      if (event) {
        link.event(input)
        json(response, 200, { accepted: true }, log)
      } else {
        json(response, 200, link.sync(input), log)
      }
    } catch (error) {
      if (error instanceof LinkError) {
        json(response, error.status, { error: { code: error.code } }, log)
        return
      }
      // The body can name an account, so the error is not logged.
      log.error('gateway.link_failed')
      json(response, 500, { error: { code: 'gateway_failed' } }, log)
    }
  }

  return createServer((request, response) => {
    const path = (request.url ?? '').split('?')[0] ?? ''
    const standalone = options.installationMode === 'standalone'
    const action = /^\/v1\/aira\/agents\/(quote|ingress|poll|claim|ack|members)$/.exec(path)?.[1]
    if (action && request.method === 'POST') {
      const handle = options.agentsGateway
      const drain = action === 'ack' ? options.agentsDrain : undefined
      response.setHeader('cache-control', 'no-store')
      // Standalone also needs the current capability route. Both checks read headers only.
      const routeHeader = request.headers['x-aira-agents-route']
      const routeId = typeof routeHeader === 'string' ? routeHeader : undefined
      // A poll proves the helper is alive. An ack only records what the bridge did. The rest needs that proof.
      const door = () =>
        options.standaloneGateway?.agentsDoor(
          request.headers.authorization,
          routeId,
          action !== 'poll' && action !== 'ack'
        ) ?? 'refused'
      const refuse = (state: 'refused' | 'waiting') => {
        // The adapter ends a refused route for good, so a lapse or a disk fault has its own answer.
        const code = state === 'refused' ? 'agents_route_refused' : 'agents_route_waiting'
        log.warn('gateway.' + code, { route: path })
        response.setHeader('connection', 'close')
        json(response, state === 'refused' ? 403 : 503, { error: { code } })
      }
      const first = standalone ? door() : 'open'
      if (first !== 'open') {
        refuse(first)
      } else if (!standalone && !gatewayAuthorized(request.headers.authorization, options.legacyAuth?.token)) {
        log.warn('gateway.token_missing', { route: path })
        response.setHeader('connection', 'close')
        json(response, 401, { error: { code: 'gateway_auth_required' } })
      } else if (!handle || (!options.ready() && !drain?.accepting())) {
        json(response, 503, { accepted: false })
      } else {
        void readBody(request, action === 'members' ? 1024 * 1024 : 128 * 1024)
          .then(async (raw) => {
            let body: unknown
            try {
              body = JSON.parse(raw)
            } catch {
              return json(response, 400, { error: { code: 'invalid_request' } })
            }
            // Shutdown can start while the authenticated request body is in flight.
            if (!options.ready()) {
              const target = ackTarget.safeParse(body).data
              if (!drain?.accepting() || !target || !drain.outstanding(target.id))
                return json(response, 503, { accepted: false })
            }
            // The route can be revoked while the body is in flight.
            const state = standalone ? door() : 'open'
            if (state !== 'open') return refuse(state)
            // A claim may be settled just before shutdown begins. Keep its response in the drain too.
            const finishAck = drain?.beginAck()
            try {
              // Before a valid poll is answered, so that the answer and the listener agree.
              const result = await handle(action, body, () => {
                if (standalone && action === 'poll' && routeId) options.standaloneGateway?.agentsPolled(routeId)
              })
              if (finishAck && !options.ready()) response.setHeader('connection', 'close')
              if (result === undefined) json(response, 400, { error: { code: 'invalid_request' } })
              else json(response, 200, result)
            } finally {
              if (finishAck) {
                if (response.destroyed || response.closed) finishAck()
                else response.once('close', finishAck)
              }
            }
          })
          .catch(() => {
            log.error('gateway.agents_failed')
            json(response, 500, { error: { code: 'gateway_failed' } })
          })
      }
      return
    }
    if (standalone && request.method === 'POST' && (path === LINK_SYNC_PATH || path === LINK_EVENT_PATH)) {
      void linkRequest(request, response, path === LINK_EVENT_PATH).catch(() => response.destroy())
      return
    }
    const access = ACCESS_ACTIONS.find((name) => path === ACCESS_PATH + name)
    if (standalone && request.method === 'POST' && access) {
      void accessRequest(request, response, access).catch(() => response.destroy())
      return
    }
    const photo = PHOTO_ENDPOINTS.get(path)
    if (request.method === 'POST' && photo) {
      const adapter = options.photoGateway
      if (!adapter) {
        json(response, 401, { error: { code: 'gateway_auth_required' } }, log)
        return
      }
      void adapter
        .handle(
          photo,
          request,
          () => options.ready() && (!standalone || options.chatbotReady?.() === true),
          options.maxBodyBytes
        )
        .then(({ status, body }) => json(response, status, body, log))
        .catch(() => {
          log.error('gateway.photo_failed')
          json(response, 500, { error: { code: 'gateway_failed' } }, log)
        })
      return
    }
    const chatbotActive = !standalone || (options.chatbotReady?.() ?? false)
    if (request.method === 'GET' && path === '/health') {
      const ready = options.ready()
      if (standalone) {
        json(
          response,
          ready ? 200 : 503,
          {
            ...options.health?.(),
            status: ready ? 'ready' : 'starting',
            activeTurns: turns.active(),
            schemaVersion: 1,
            installationMode: 'standalone',
            configuration: chatbotActive ? 'configured' : 'setup_required',
            chatbot: chatbotActive ? 'ready' : 'inactive',
            chatbotReason: chatbotActive ? null : 'model_setup_required',
            ...options.standaloneReadiness?.()
          },
          log
        )
        return
      }
      json(
        response,
        ready ? 200 : 503,
        {
          ...options.health?.(),
          status: ready ? 'ready' : 'starting',
          activeTurns: turns.active()
        },
        log
      )
      return
    }
    const standaloneAction = STANDALONE_ENDPOINTS.get(path)
    if (standalone && request.method === 'POST' && standaloneAction) {
      void standaloneRequest(request, response, standaloneAction).catch(() =>
        json(response, 500, { error: { code: 'gateway_failed' } }, log)
      )
      return
    }
    const legacyRequest = request.method === 'POST' && LEGACY_ROUTES.has(path)
    const auth = options.legacyAuth
    if (
      !standalone &&
      legacyRequest &&
      auth &&
      auth.mode !== 'off' &&
      !gatewayAuthorized(request.headers.authorization, auth.token)
    ) {
      if (auth.mode === 'on') {
        response.setHeader('connection', 'close')
        json(response, 401, { error: { code: 'gateway_auth_required' } }, log)
        return
      }
      log.warn('gateway.token_missing', { route: path })
    }
    if (standalone && legacyRequest) {
      // Standalone with no applied model: refuse before parsing, without a turn record or a reply.
      if (options.ready() && !chatbotActive) {
        if (path === '/v1/aira/autofetch/claim' || path === '/v1/aira/autofetch/complete') {
          json(response, 503, { accepted: false }, log)
        } else {
          json(
            response,
            503,
            {
              error: {
                message: 'the standalone chatbot is inactive',
                type: 'server_error',
                code: inactiveReason()
              }
            },
            log
          )
        }
        return
      }
      if (options.ready()) {
        json(response, 403, { error: { code: 'capability_unavailable' } }, log)
        return
      }
    }
    if (request.method === 'POST' && path === '/v1/chat/completions') {
      if (!options.ready()) {
        json(response, 503, { error: { message: 'the core is not ready', type: 'server_error' } }, log)
        return
      }
      void completions(request, response).catch((error: unknown) => {
        log.error('gateway.request_failed', { error })
        if (response.headersSent) response.destroy()
        else json(response, 500, { error: { message: 'the request could not be handled', type: 'server_error' } }, log)
      })
      return
    }
    if (request.method === 'POST' && (path === '/v1/aira/autofetch/claim' || path === '/v1/aira/autofetch/complete')) {
      if (!options.ready()) {
        json(response, 503, { accepted: false }, log)
        return
      }
      void autofetchDelivery(request, response, path.endsWith('/claim'))
      return
    }
    if (request.method === 'POST' && path === '/v1/aira/autofetch') {
      if (!options.ready()) {
        json(response, 503, { error: { message: 'the core is not ready', type: 'server_error' } }, log)
        return
      }
      void autofetch(request, response)
      return
    }
    if (request.method === 'POST' && path === '/v1/aira/context') {
      if (!options.ready()) {
        json(response, 503, { error: { message: 'the core is not ready', type: 'server_error' } }, log)
        return
      }
      void groupContext(request, response)
      return
    }
    json(response, 404, { error: { message: 'not found', type: 'invalid_request_error' } }, log)
  })
}
