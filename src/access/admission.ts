import { z } from 'zod'
import type { Db } from '../storage/database.js'
import type { AccessContext, Current, ScopeRow } from './context.js'
import { keyedHash, parseAddress } from './keys.js'
import { MARK_TTL_MS, markCount } from './store.js'

// What a turn, a delivery claim and scheduled work of a managed chat must pass
// (docs/trd/access-requests.md#turns-and-delivery). Nothing else is written before admission.

const MAX_AGE_MS = 10 * 60_000

const turnSchema = z.strictObject({
  generation: z.number().int().nonnegative(),
  epoch: z.number().int().nonnegative(),
  kind: z.enum(['dm', 'group']),
  chat: z.string().max(64),
  sender: z.string().max(64),
  mid: z.string().min(1).max(200),
  sentAt: z.number().int().positive()
})
export type AccessTurn = z.input<typeof turnSchema>

export type Refusal =
  | 'access_unavailable'
  | 'binding_unavailable'
  | 'invalid_turn'
  | 'stale_binding'
  | 'not_granted'
  | 'stale_epoch'
  | 'duplicate'
  | 'seen_before_activation'
  | 'before_cutoff'
  | 'from_future'
  | 'too_old'
  | 'marks_full'

export type Admission =
  | { ok: true; chatId: string; chat: string; epoch: number }
  /** `chatId` comes with `duplicate` alone, so the caller can return the first turn's stored result. */
  | { ok: false; code: Refusal; chatId?: string }

export interface Grant {
  requestId: string
  kind: 'dm' | 'group'
  chatId: string
  address: string
  lid: string | null
  epoch: number
  cutoff: number
}

type ScopeKeys = Pick<ScopeRow, 'kind' | 'address' | 'lid' | 'binding_key' | 'lid_key' | 'chat_id'>

export function createAdmission(context: AccessContext) {
  const { now, limits } = context
  const refuse = (code: Refusal): Admission => ({ ok: false, code })

  const scopeKey = ({ key, binding }: Current, kind: string, address: string) =>
    keyedHash(key, 'scope', binding.installationId, binding.account, binding.generation, kind, address)

  /** The stored addresses are the ones that the scope is keyed by, and its chat has a history floor. */
  function intact(db: Db, current: Current, scope: ScopeKeys): boolean {
    const fits = (address: string, expected: string | null) => scopeKey(current, scope.kind, address) === expected
    if (!scope.address || !fits(scope.address, scope.binding_key)) return false
    if (scope.lid !== null && !fits(scope.lid, scope.lid_key)) return false
    const floor = db.prepare('SELECT history_floor FROM access_chat WHERE chat_id = ?').pluck().get(scope.chat_id)
    return typeof floor === 'number' && floor >= 0
  }

  function check(db: Db, current: Current, turn: z.output<typeof turnSchema>): Admission {
    const { key, link } = current
    const chat = parseAddress(turn.chat)
    const sender = parseAddress(turn.sender)
    if (!chat || !sender || turn.kind !== 'dm') return refuse('not_granted')
    const hash = (value: string) => scopeKey(current, turn.kind, value)
    const chatKey = hash(chat.value)
    const found = db
      .prepare('SELECT * FROM access_scope WHERE binding_key = ? OR lid_key = ?')
      .all(chatKey, chatKey) as ScopeRow[]
    const scope = found[0]
    if (found.length !== 1 || !scope || scope.state !== 'active' || scope.link_key !== link || scope.ambiguity)
      return refuse('not_granted')
    if (!intact(db, current, scope)) return refuse('not_granted')
    if (scope.epoch !== turn.epoch) return refuse('stale_epoch')
    const senderKey = hash(sender.value)
    if (senderKey !== scope.binding_key && senderKey !== scope.lid_key) return refuse('not_granted')
    const row = db.prepare("SELECT wa_id FROM chat WHERE chat_id = ? AND status = 'active'").get(scope.chat_id) as
      { wa_id: string } | undefined
    if (!row) return refuse('not_granted')

    const at = now().getTime()
    db.prepare('DELETE FROM access_seen WHERE scope_id = ? AND expires_at <= ?').run(scope.id, now().toISOString())
    const midHash = keyedHash(key, 'mid', turn.mid)
    const accepted = db
      .prepare('SELECT accepted FROM access_seen WHERE scope_id = ? AND mid_hash = ?')
      .pluck()
      .get(scope.id, midHash) as number | undefined
    if (accepted === 1) return { ok: false, code: 'duplicate', chatId: scope.chat_id! }
    if (accepted === 0) return refuse('seen_before_activation')
    if (turn.sentAt <= scope.cutoff!) return refuse('before_cutoff')
    if (turn.sentAt * 1000 > at + scope.allowance_ms!) return refuse('from_future')
    if (at - turn.sentAt * 1000 > MAX_AGE_MS) return refuse('too_old')
    if (markCount(db, scope.id) >= limits.marks) return refuse('marks_full')
    db.prepare(
      'INSERT INTO access_seen (scope_id, mid_hash, sent_at, accepted, expires_at) VALUES (?, ?, ?, 1, ?)'
    ).run(scope.id, midHash, turn.sentAt, new Date(at + MARK_TTL_MS).toISOString())
    db.prepare('UPDATE access_scope SET last_seen = ? WHERE id = ?').run(now().toISOString(), scope.id)
    return { ok: true, chatId: scope.chat_id!, chat: row.wa_id, epoch: scope.epoch }
  }

  /** Every check and the replay mark in one transaction. */
  function admit(input: AccessTurn): Admission {
    const key = context.key()
    if (!key) return refuse('access_unavailable')
    const current = context.current(key)
    if (!current?.binding.ready) return refuse('binding_unavailable')
    const turn = turnSchema.safeParse(input)
    if (!turn.success) return refuse('invalid_turn')
    if (turn.data.generation !== current.binding.generation) return refuse('stale_binding')
    let chats: string[] = []
    const result = context.storage.tx((db) => {
      chats = context.closeOtherBindings(db, current.link)
      return check(db, current, turn.data)
    })
    context.cancel(chats)
    return result
  }

  /** The open grants of the current binding: what the gate may hold, and what delivery and work must still see. */
  function grants(): Grant[] {
    const key = context.key()
    const current = key && context.current(key)
    if (!current?.binding.ready) return []
    return context.storage.read((db) =>
      (
        db
          .prepare(
            `SELECT s.* FROM access_scope s JOIN chat c ON c.chat_id = s.chat_id AND c.status = 'active'
             WHERE s.state = 'active' AND s.link_key = ? AND s.ambiguity IS NULL ORDER BY s.id`
          )
          .all(current.link) as ScopeRow[]
      )
        .filter((scope) => intact(db, current, scope))
        .map((scope) => ({
          requestId: scope.id,
          kind: scope.kind,
          chatId: scope.chat_id!,
          address: scope.address!,
          lid: scope.lid,
          epoch: scope.epoch,
          cutoff: scope.cutoff!
        }))
    )
  }

  return { admit, grants, grant: (chatId: string) => grants().find((grant) => grant.chatId === chatId) }
}
