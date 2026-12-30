import type { Db } from '../storage/database.js'
import { parseAddress } from './keys.js'

// What any writer needs to know about a managed chat, without the private key
// (docs/trd/access-requests.md#owner-decisions and #revocation).

const REQUEST_KEPT_MS = 7 * 86_400_000

export type ChangeAction =
  'requested' | 'prepared' | 'activated' | 'failed' | 'declined' | 'blocked' | 'unblocked' | 'revoked' | 'expired'
export type ChangeActor = 'sender' | 'owner' | 'core'

export class AccessError extends Error {
  override name = 'AccessError'
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code)
  }
}

export function recordChange(
  db: Db,
  scopeId: string,
  action: ChangeAction,
  actor: ChangeActor,
  epoch: number,
  at: Date
): void {
  db.prepare('INSERT INTO access_change (scope_id, action, actor, epoch, at) VALUES (?, ?, ?, ?, ?)').run(
    scopeId,
    action,
    actor,
    epoch,
    at.toISOString()
  )
}

// A scope belongs to a chat by its stored id, or by the address while that is still kept.
const OF_CHAT = `FROM access_scope s JOIN chat c ON c.chat_id = ?
  WHERE (s.chat_id = c.chat_id OR c.wa_id = s.address OR c.wa_id = s.lid)`

/**
 * Reads the request records. When their table is damaged, `fallback` answers from what else marks a managed chat,
 * so that only those chats are closed. Any other failure is not damage and is thrown.
 */
function ofScopes<T>(read: () => T, fallback: () => T): T {
  try {
    return read()
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'SQLITE_ERROR') throw error
    return fallback()
  }
}

/** Every address form that was approved for this chat, kept apart from the request records. */
export function recordForms(db: Db, chatId: string, forms: (string | null)[]): void {
  const kept = db.prepare('SELECT forms FROM access_chat WHERE chat_id = ?').pluck().get(chatId) as string
  const all = new Set([...(JSON.parse(kept) as string[]), ...forms.filter((form) => form !== null)])
  db.prepare('UPDATE access_chat SET forms = ? WHERE chat_id = ?').run(JSON.stringify([...all]), chatId)
}

/** True for a direct chat that this module governs: a request or a grant names it, or it holds a history floor. */
export function isManagedAddress(db: Db, address: string): boolean {
  const bare = parseAddress(address)?.value ?? address
  const approved = 'SELECT 1 FROM chat c JOIN access_chat a ON a.chat_id = c.chat_id WHERE c.wa_id IN (@address, @bare)'
  const find = (sql: string) => Boolean(db.prepare(sql).get({ address, bare }))
  const form = 'SELECT 1 FROM access_chat a, json_each(a.forms) f WHERE f.value IN (@address, @bare)'
  const kept = () =>
    find(approved) ||
    ofScopes(
      () => find(form),
      () => false
    )
  return ofScopes(() => find('SELECT 1 FROM access_scope WHERE address = @bare OR lid = @bare') || kept(), kept)
}

/** Refuses `active` for a managed chat that has no open grant. Other chats are not affected. */
export function assertMayActivate(db: Db, chatId: string): void {
  const scopes = ofScopes(
    () => db.prepare(`SELECT s.state, s.cutoff ${OF_CHAT}`).all(chatId) as { state: string; cutoff: number | null }[],
    () => []
  )
  if (scopes.some((s) => s.state === 'active' || (s.state === 'activating' && s.cutoff !== null))) return
  if (scopes.length === 0 && !db.prepare('SELECT 1 FROM access_chat WHERE chat_id = ?').get(chatId)) return
  throw new AccessError(409, 'approval_required')
}

/** Closes one open scope: a new epoch and `revoked`. The caller handles the chat. */
export function closeScope(db: Db, scope: { id: string; epoch: number }, actor: ChangeActor, at: Date): void {
  db.prepare(
    `UPDATE access_scope SET state = 'revoked', epoch = epoch + 1, cutoff = NULL, allowance_ms = NULL,
       nonce = NULL, nonce_expires_at = NULL, reason = NULL, expires_at = ? WHERE id = ?`
  ).run(new Date(at.getTime() + REQUEST_KEPT_MS).toISOString(), scope.id)
  recordChange(db, scope.id, 'revoked', actor, scope.epoch + 1, at)
}

/** Ends what is still waiting to be sent for a chat. */
export function endScheduled(db: Db, chatId: string, at: Date): void {
  const iso = at.toISOString()
  db.prepare(
    "UPDATE standalone_delivery SET expires_at = min(expires_at, ?) WHERE chat_id = ? AND state = 'pending'"
  ).run(iso, chatId)
  db.prepare("UPDATE reminder SET state = 'cancelled', updated_at = ? WHERE chat_id = ? AND state = 'active'").run(
    iso,
    chatId
  )
}

/** Setting a managed chat to pending revokes its grant. */
export function revokeGrantsOfChat(db: Db, chatId: string, at: Date): void {
  // Unreadable records hold no grant that anything would honour.
  const open = ofScopes(
    () =>
      db.prepare(`SELECT s.id, s.epoch ${OF_CHAT} AND s.state IN ('activating', 'active')`).all(chatId) as {
        id: string
        epoch: number
      }[],
    () => []
  )
  for (const scope of open) closeScope(db, scope, 'owner', at)
  if (open.length > 0) endScheduled(db, chatId, at)
}

/** Expiry and mark retention. An expired request loses its address and name; keyed hashes stay. */
export function pruneAccess(db: Db, at: Date): void {
  const iso = at.toISOString()
  db.prepare('DELETE FROM access_seen WHERE expires_at <= ?').run(iso)
  const expiring = db
    .prepare("SELECT id, epoch FROM access_scope WHERE state = 'requested' AND expires_at <= ?")
    .all(iso) as { id: string; epoch: number }[]
  for (const scope of expiring) {
    db.prepare("UPDATE access_scope SET state = 'expired', nonce = NULL, nonce_expires_at = NULL WHERE id = ?").run(
      scope.id
    )
    recordChange(db, scope.id, 'expired', 'core', scope.epoch, at)
  }
  const stale = `state NOT IN ('requested', 'activating', 'active') AND expires_at <= ?
    AND (address IS NOT NULL OR lid IS NOT NULL OR name IS NOT NULL)`
  // A chat that already holds this address stays managed after the address is gone.
  db.prepare(
    `INSERT OR IGNORE INTO access_chat (chat_id)
     SELECT c.chat_id FROM chat c JOIN access_scope s ON c.wa_id = s.address OR c.wa_id = s.lid
     WHERE ${stale.replace('expires_at', 's.expires_at')}`
  ).run(iso)
  db.prepare(`UPDATE access_scope SET address = NULL, lid = NULL, name = NULL WHERE ${stale}`).run(iso)
}
