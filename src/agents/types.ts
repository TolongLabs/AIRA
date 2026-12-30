import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Config } from '../config/schema.js'
import type { Db, Storage } from '../storage/database.js'

export const AGENT_MOMENTS = [
  'finished',
  'question',
  'failed',
  'confirm',
  'saved',
  'pickedUp',
  'expired',
  'groupNext',
  'notOwner',
  'file',
  'connect',
  'connected',
  'cancelled',
  'notAllowed',
  'gone',
  'trouble'
] as const
export type AgentMoment = (typeof AGENT_MOMENTS)[number]
export type SessionState = 'working' | 'needs_you' | 'idle' | 'failed'
export type ClientApp = 'claude-code' | 'codex' | 'opencode' | 'unknown'

/** Built only by a door that proved it. Never from a tool argument. */
export type Actor =
  | { door: 'mcp'; connectionId: string; subjectId: string; app: ClientApp }
  | {
      door: 'whatsapp' | 'turn'
      subjectId: string
      chatId: string
      chatType: 'dm' | 'group'
      provenance?: InboundEvent['provenance']
      eventAtMs?: number
      quotedMid?: string
    }

export type Action =
  | { do: 'call'; session: string; clientSessionId: string }
  | { do: 'link' | 'list' | 'manage' }
  | { do: 'share'; session: string; chatId: string }
  | { do: 'draft' | 'answer' | 'explain'; session: string }
  | { do: 'confirm'; draft: string }
  | { do: 'deliver'; delivery: string }

export class AgentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message)
  }
}

export interface Authority {
  /** Throws AgentError. Reads only, inside the caller's transaction. */
  check(db: Db, actor: Actor, action: Action): void
  /** The allowed person behind a WhatsApp id, or null. A conflicted id is nobody. */
  person(db: Db, waId: string): string | null
}

export type EndScope =
  | { share: { session: string; chatId: string } }
  | { session: string }
  | { connection: string }
  | { person: string }
  | 'cards'
  /** Standalone: all work in flight, when its route ends. */
  | 'route'
  /** Standalone: all group work a legacy host left behind. */
  | 'groups'
  | 'everything'
/** Raises the counter on disk, runs `change` and the ending in one transaction, then unlinks the texts. */
export type EndAccess = (scope: EndScope, reason: string, change?: (db: Db) => void) => void

export interface SessionRow {
  id: string
  connectionId: string
  subjectId: string
  machine: string
  app: ClientApp
  name: string
  project: string
  state: SessionState
  statusOnly: boolean
  lastSeenAt: string
  shares: { chatId: string; shownName: string }[]
}
export type Kind = 'message' | 'draft' | 'file' | 'post' | 'login' | 'delivery'
export interface Store {
  /** One guarded change of state. False, and nothing changed, when the row was not in `from`. */
  move(db: Db, kind: Kind, id: string, from: string, to: string, set?: Record<string, string | number | null>): boolean
  add(db: Db, kind: Kind | 'outcome', row: Record<string, string | number | null>): string
  sessions(db: Db, who: { subjectId: string; sharedIn?: string }): SessionRow[]
  session(db: Db, id: string): SessionRow | null
  checkIn(
    db: Db,
    connectionId: string,
    i: { clientSessionId: string; name: string; project: string; state?: 'working' | 'idle' }
  ): SessionRow
}

export interface Membership {
  /** Whether both AIRA and the person are in the group, from data no older than `maxAgeMs`. Null when unknown. */
  has(db: Db, chat: string, subjectId: string, maxAgeMs: number): boolean | null
  put(chat: string, name: string, people: { id: string; alt?: string }[]): boolean
}

export interface Login {
  /** Serves the discovery and `/oauth/` routes. False when the path is not one of them. */
  handle(request: IncomingMessage, response: ServerResponse): Promise<boolean>
  verify(bearer: string): Actor | null
  link(subjectId: string, code: string): { machine: string; app: ClientApp; twin: boolean; verified: boolean } | null
  answer(subjectId: string, code: string, yes: boolean): boolean
}

export interface Spool {
  write(id: string, text: string, deadline: Date): void // file, fsync, then return
  read(id: string, now: Date): string | null // null once the deadline has passed
  take(id: string, now: Date): string | null // rename, read, unlink: only one caller gets it
  remove(id: string): void
  sweep(keep: ReadonlySet<string>, now: Date): number
}

/** Messages with no session to act on. A reply to one is ordinary chat, apart from commands and codes. */
export const NOTICES: readonly string[] = [
  'slash',
  'connected',
  'cancelled',
  'notAllowed',
  'notOwner',
  'gone',
  'trouble'
]

export interface OutboxItem {
  class: 'card' | 'reply'
  chatId: string
  moment: AgentMoment | 'slash' | 'explained'
  forSubject: string
  session?: string
  /** Message, draft, or original quoted id for a group refusal. Rendered at claim. */
  about?: string
  /** Only for a reply and an explanation. A group list has none: it is made at the claim. */
  text?: { body: string; deadline: Date }
  variant?: number
  fileId?: string
  replyTo?: string
  page?: number
  reason?: string
}
export interface Delivery {
  id: string
  chat: string
  text: string
  goodForMs: number
  mentions?: string[]
  replyTo?: string
  file?: { name: string; mime: string; base64: string }
}
export interface Outbox {
  queue(db: Db, item: OutboxItem): string
  due(now: Date): { id: string; group?: string }[]
  claim(id: string, now: Date): Delivery | null
  ack(id: string, chat: string, outcome: 'confirmed' | 'failed' | 'unknown', nativeIds: string[]): boolean
  quoted(chat: string, mid: string, hash: string): 'agent' | 'lost' | 'unsettled' | 'other'
  /** Whether the quoted message is a command answer or a notice, with no session to act on. */
  sessionless(chat: string, mid: string): boolean
}

export interface InboundEvent {
  kind: 'dm' | 'group'
  chat: string
  sender: string
  mid: string
  text: string
  /** From the raw checks. Only `authored` may act. */
  provenance: 'authored' | 'forwarded' | 'transcript' | 'unknown'
  quotedMid?: string
  mentionsBot: boolean
  /** The adapter is offering an unquoted DM for a pending decision only. */
  approvalOnly?: true
  /** The sender's own time. Without it, confirmation is refused. */
  eventAtMs?: number
}

export interface HandedMessage {
  id: string
  kind: 'instruction' | 'answer'
  text: string
  question_id?: string
  file_request?: { id: string; types: string[]; max_bytes: number }
}

/** What every MCP tool returns. */
export type Envelope<T> =
  | { ok: true; session: string; max_wait: number; status_only: boolean; messages: HandedMessage[]; result: T }
  | { ok: false; code: string; message: string; retry_after?: number }

/** Every call after check_in carries both. */
export interface Caller {
  session: string
  clientSessionId: string
}

export interface AgentsService {
  /** Validate a caller even for a read or a wait. No other connection may inspect the handle. */
  inspect(a: Actor, i: Caller): { maxWait: number; statusOnly: boolean }
  /** No caller to check: it moves the sessions with this client id to Not Active and does nothing else. */
  leave(clientSessionId: string): void
  // MCP door. Errors are thrown as AgentError, and the door builds the envelope.
  checkIn(
    a: Actor,
    i: { clientSessionId: string; name: string; project: string; state: 'working' | 'idle' }
  ): { session: string; name: string; maxWait: number; statusOnly: boolean }
  report(
    a: Actor,
    i: Caller & { outcome: 'finished' | 'failed'; text: string; operationId?: string }
  ): { repeated?: boolean; delivery: 'dm' | 'dm_and_group' | 'list_only' | 'held' }
  ask(
    a: Actor,
    i: Caller & { question: string; operationId?: string }
  ):
    | { repeated?: boolean; question_id: string; delivery: 'dm' | 'held'; expires_at: string }
    | { repeated: true; delivery: 'dm' | 'dm_and_group' | 'list_only' | 'held' }
  startFile(
    a: Actor,
    i: Caller & { requestId: string; filename: string; bytes: number }
  ): { token: string; expires_at: string }
  storeFile(token: string, length: number, body: AsyncIterable<Buffer>): Promise<void>
  /** Reserves waiting messages for this call. With seconds, waits for the first one. */
  reserve(
    a: Actor,
    i: Caller & { call: string; seconds: number; resend: boolean },
    signal: AbortSignal
  ): Promise<HandedMessage[]>
  /** The response was written in full (`true`), or the connection closed first (`false`). */
  settle(call: string, written: boolean): void
  // WhatsApp door
  ingress(event: InboundEvent): Promise<boolean>
  poll(capabilities: BridgeCapabilities): {
    deliveries: { id: string; group?: string }[]
    members: string[]
    chats: { id: string; on: boolean; outage: string; approval?: true }[]
    /** DMs where Agents is off and the person may ask for access with /dev. */
    requests: string[]
  }
  // Turn door
  factsLine(a: Actor, enabledHere: boolean): string
  lookup(a: Actor, topic: 'sessions' | 'setup' | 'problem' | 'help'): unknown
  prepare(
    db: Db,
    a: Actor,
    i: { session: string; want: 'message' | 'file' | 'next_result_here'; fileTo?: 'dm' | 'here'; instruction?: string }
  ): { status: 'ready'; draftId: string } | { status: 'which'; options: string[] }
  shutdown(): void
  sweep(now: Date): { expired: number; purged: number }
}

export type Explain = (i: { packId: string; request: string; text: string }) => Promise<string | null>

export type PersonChange = 'allow' | 'remove' | 'disconnect' | 'clear_conflict' | 'decline' | 'block' | 'unblock'

export interface AgentsAdmin {
  status(): {
    listener: boolean
    publicUrl: string
    capabilities: BridgeCapabilities | null
    adapterSeenAt: string | null
    packsMissingLines: string[]
  }
  people(): {
    subjectId: string
    name: string
    allowed: boolean
    connections: number
    machines: number
    apps: number
    lastUsedAt: string | null
    conflicted: boolean
    request: { state: 'pending' | 'blocked'; at: string } | null
  }[]
  /** `requestedAt` names the request the owner saw. A decision on any other one is refused. */
  setPerson(subjectId: string, change: PersonChange, actor: string, requestedAt?: string): void
}

export interface CardInput {
  moment: AgentMoment
  line: string
  session?: string
  status?: string
  machine?: string
  quote?: string
  next?: string[]
  mentionName?: string
}
export type RenderCard = (input: CardInput) => string // WhatsApp marks, at most 3,900 characters

export type BridgeCapabilities = Record<'send' | 'mentions' | 'groups' | 'resolveLid', boolean>
export type AgentAlert =
  | 'agents_adapter_silent'
  | 'agents_delivery_stuck'
  | 'agents_spool_overdue'
  | 'agents_key_reuse'
  | 'agents_keys_reset'
  | 'agents_neutral_line'

/** Internal chat ids in the store. Only the adapter boundary takes and returns native ids. */
export interface AgentRuntime {
  storage: Storage
  root: string
  now: () => Date
  config: Config['agents']
  timeZone?: string
  diskOk: () => boolean
  /** A candidate core starts no retention sweep. */
  standby?: boolean
  enabledHere: (chatId: string) => boolean
  /**
   * Standalone: whether the attached profile holds the capability now. Absent on the legacy gateway. Its
   * presence also limits the service to direct messages.
   */
  held?: () => boolean
  /** Standalone: the negotiated route, held or lapsed. Work is bound to the one it arrived on. */
  route?: () => string | null
  alert: (kind: AgentAlert) => void
  log: (event: string, fields: Record<string, string | number | boolean>) => void
}

export const TEXT_TTL_MS = (23 * 60 + 50) * 60_000
export const FILE_TYPES = ['pdf', 'html', 'md', 'txt', 'csv', 'json', 'png', 'jpg'] as const
