import { setChatStatus } from '../settings/chats.js'
import type { Db, Storage } from '../storage/database.js'
import { keyedHash, loadAccessKey, plainHash } from './keys.js'
import { AccessError, type ChangeActor, closeScope, endScheduled } from './managed.js'

// What every access operation shares: the injected binding, the policy, the key and the scope rows.

export interface AccessBinding {
  installationId: string
  account: string
  generation: number
  /** The managed link is in `ready`. */
  ready: boolean
  /** Group requests are supported now: the runtime names them and could be given grants. */
  groups?: boolean
  /** The runtime names group support, served or not. The policy revision follows this; `groups` without it. */
  supportsGroups?: boolean
}

/** The kinds that can be requested and approved on this binding. */
const kindsOf = (groups: boolean | undefined) => (groups ? ['dm', 'group'] : ['dm'])

/** What grants belong to, without the state of the link. */
export type BindingId = Omit<AccessBinding, 'ready' | 'groups' | 'supportsGroups'>

export interface AccessLimits {
  /** Open requests per installation. */
  open: number
  newPerHour: number
  reportEveryMs: number
  name: number
  grants: number
  marks: number
}

export const LIMITS: AccessLimits = {
  open: 100,
  newPerHour: 30,
  reportEveryMs: 10_000,
  name: 80,
  grants: 500,
  marks: 2000
}

export interface PreparedGrant {
  requestId: string
  kind: 'dm' | 'group'
  address: string
  lid: string | null
  epoch: number
}

export interface LoadAnswer {
  epoch: number
  /** The runtime's clock, in milliseconds. */
  clock: number
  /** The newest server time seen on this connection, with the runtime's local time of that event. */
  seen: { serverTime: number; localAt: number } | null
}

export interface AccessRuntime {
  load(grant: PreparedGrant): Promise<LoadAnswer>
  /** True only when the runtime confirms that its gate is open for this epoch. */
  open(grant: PreparedGrant & { cutoff: number }): Promise<boolean>
  /** This activation is over: whatever still waits for it is refused. */
  cancel?(requestId: string, epoch: number): void
}

export interface AccessLogger {
  info(event: string, fields?: Record<string, unknown>): void
  warn(event: string, fields?: Record<string, unknown>): void
  error(event: string, fields?: Record<string, unknown>): void
}

export interface AccessOptions {
  storage: Storage
  dataRoot: string
  now?: () => Date
  binding: () => AccessBinding | undefined
  runtime: AccessRuntime
  /** The refusal of docs/trd/site.md for a missing or changed character, or undefined. */
  checkCharacter: (character: string, revision: string) => { status: number; code: string } | undefined
  cancelTurn?: (chatId: string) => void
  logger?: AccessLogger
  limits?: Partial<AccessLimits>
  /** Prepare to Open. */
  deadlineMs?: number
}

export interface ScopeRow {
  id: string
  binding_key: string
  lid_key: string | null
  link_key: string
  kind: 'dm' | 'group'
  state: 'requested' | 'activating' | 'active' | 'revoked' | 'declined' | 'blocked' | 'unblocked' | 'expired'
  ambiguity: 'lid_only' | 'contradiction' | null
  address: string | null
  lid: string | null
  name: string | null
  epoch: number
  membership: number
  first_seen: string
  last_seen: string
  expires_at: string
  declined_until: string | null
  character: string | null
  reason: string | null
  cutoff: number | null
  allowance_ms: number | null
  chat_id: string | null
  nonce: string | null
  nonce_expires_at: string | null
  block_id: string | null
}

export interface Current {
  key: Buffer
  link: string
  binding: AccessBinding
}

export type AccessContext = ReturnType<typeof createContext>

export function createContext(options: AccessOptions) {
  const now = options.now ?? (() => new Date())
  const limits = { ...LIMITS, ...options.limits }

  const key = () => loadAccessKey(options.storage, options.dataRoot)

  function requireKey(): Buffer {
    const found = key()
    if (!found) throw new AccessError(503, 'access_unavailable')
    return found
  }

  const linkKey = (secret: Buffer, b: BindingId) => keyedHash(secret, 'link', b.installationId, b.account, b.generation)

  function current(secret: Buffer): Current | undefined {
    const binding = options.binding()
    return binding ? { key: secret, link: linkKey(secret, binding), binding } : undefined
  }

  const policyRevision = (link: string | undefined) => {
    const binding = options.binding()
    return plainHash([limits, kindsOf(binding?.supportsGroups ?? binding?.groups), link ?? null]).slice(0, 32)
  }

  const scopeById = (db: Db, id: string) =>
    db.prepare('SELECT * FROM access_scope WHERE id = ?').get(id) as ScopeRow | undefined

  /**
   * Revokes the grants and ends the requests of every binding other than `link`, or of every binding without
   * one. Returns the chats it closed.
   */
  function closeOtherBindings(db: Db, link: string | null): string[] {
    return close(db, '? IS NULL OR link_key <> ?', link, link)
  }

  /** The same for exactly this binding. */
  function closeBinding(db: Db, link: string): string[] {
    return close(db, 'link_key = ?', link)
  }

  function close(db: Db, where: string, ...values: (string | null)[]): string[] {
    const at = now()
    const stale = db
      .prepare(`SELECT * FROM access_scope WHERE state IN ('requested', 'activating', 'active') AND (${where})`)
      .all(...values) as ScopeRow[]
    const chats: string[] = []
    for (const scope of stale) {
      if (scope.state === 'requested') {
        db.prepare(
          `UPDATE access_scope SET state = 'expired', expires_at = ?, address = NULL, lid = NULL, name = NULL,
             nonce = NULL, nonce_expires_at = NULL WHERE id = ?`
        ).run(at.toISOString(), scope.id)
        continue
      }
      chats.push(...revokeScope(db, scope, 'core'))
    }
    return chats
  }

  /** Closes an open grant with its chat, deliveries and reminders. Returns the chat to cancel, if it has one. */
  function revokeScope(db: Db, scope: ScopeRow, actor: ChangeActor): string[] {
    const at = now()
    // Its waiting command would hold every other activation back.
    if (scope.state === 'activating') options.runtime.cancel?.(scope.id, scope.epoch)
    closeScope(db, scope, actor, at)
    if (!scope.chat_id) return []
    setChatStatus(options.storage, { chatId: scope.chat_id, status: 'pending', actor: 'access' }, now)
    endScheduled(db, scope.chat_id, at)
    return [scope.chat_id]
  }

  /** Runs after the transaction that closed the chats has committed. */
  const cancel = (chats: string[]) => {
    for (const chatId of chats) options.cancelTurn?.(chatId)
  }

  return {
    options,
    storage: options.storage,
    now,
    limits,
    key,
    requireKey,
    current,
    linkKey,
    policyRevision,
    scopeById,
    closeOtherBindings,
    closeBinding,
    revokeScope,
    cancel
  }
}
