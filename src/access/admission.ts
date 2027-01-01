import { z } from 'zod'
import { resolveSettings } from '../settings/settings.js'
import type { Db } from '../storage/database.js'
import type { AccessContext, Current, ScopeRow } from './context.js'
import { intact } from './intact.js'
import { type Address, keyedHash, parseAddress, parseGroup } from './keys.js'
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
  /** A group sender's other form, when WhatsApp supplied one. */
  twin: z.string().max(64).optional(),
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
  | 'sender_not_allowed'
  | 'stale_epoch'
  | 'duplicate'
  | 'seen_before_activation'
  | 'before_cutoff'
  | 'from_future'
  | 'too_old'
  | 'marks_full'

export type Admission =
  /** `allowedAs` is the sender's other form, when only that one is what an `allowedSenders` restriction knows. */
  | { ok: true; chatId: string; chat: string; sender: string; epoch: number; allowedAs?: string }
  /** `chatId` comes with `duplicate` alone, so the caller can return the first turn's stored result. */
  | { ok: false; code: Refusal; chatId?: string }

/** Asked about an accepted id: may its repeat run, because no turn settled, runs or waits for the message? */
export type MayRepeat = (db: Db, chatId: string, sender: string) => boolean

export interface Grant {
  requestId: string
  kind: 'dm' | 'group'
  chatId: string
  address: string
  lid: string | null
  epoch: number
  cutoff: number
}

export function createAdmission(context: AccessContext) {
  const { now, limits } = context
  const refuse = (code: Refusal): Admission => ({ ok: false, code })

  function check(db: Db, current: Current, turn: z.output<typeof turnSchema>, mayRepeat?: MayRepeat): Admission {
    const { key, binding, link } = current
    const group = turn.kind === 'group'
    if (group ? !binding.groups : turn.twin !== undefined) return refuse('not_granted')
    const chat = group ? parseGroup(turn.chat) : parseAddress(turn.chat)?.value
    const sender = parseAddress(turn.sender)
    const twin = turn.twin === undefined ? undefined : parseAddress(turn.twin)
    if (!chat || !sender || (turn.twin !== undefined && (!twin || twin.type === sender.type)))
      return refuse('not_granted')
    const forms = [sender, ...(twin ? [twin] : [])]
    // The account is never a sender of its own groups.
    if (group && forms.some((form) => form.value === `${binding.account}@s.whatsapp.net`)) return refuse('not_granted')
    const hash = (value: string) =>
      keyedHash(key, 'scope', binding.installationId, binding.account, binding.generation, turn.kind, value)
    const chatKey = hash(chat)
    const found = db
      .prepare('SELECT * FROM access_scope WHERE binding_key = ? OR lid_key = ?')
      .all(chatKey, chatKey) as ScopeRow[]
    const scope = found[0]
    if (found.length !== 1 || !scope || scope.state !== 'active' || scope.link_key !== link || scope.ambiguity)
      return refuse('not_granted')
    if (!intact(db, current, scope)) return refuse('not_granted')
    if (scope.epoch !== turn.epoch) return refuse('stale_epoch')
    // A group grant names the group, not its members.
    const senderKey = hash(sender.value)
    if (!group && senderKey !== scope.binding_key && senderKey !== scope.lid_key) return refuse('not_granted')
    const row = db.prepare("SELECT wa_id FROM chat WHERE chat_id = ? AND status = 'active'").get(scope.chat_id) as
      { wa_id: string } | undefined
    if (!row) return refuse('not_granted')
    const speaker = group ? speakerOf(db, scope.chat_id!, forms) : { sender: row.wa_id }
    if (speaker === undefined) return refuse('sender_not_allowed')

    const at = now().getTime()
    db.prepare('DELETE FROM access_seen WHERE scope_id = ? AND expires_at <= ?').run(scope.id, now().toISOString())
    const midHash = keyedHash(key, 'mid', turn.mid)
    const mark = db
      .prepare('SELECT accepted, sent_at FROM access_seen WHERE scope_id = ? AND mid_hash = ?')
      .get(scope.id, midHash) as { accepted: number; sent_at: number } | undefined
    if (mark?.accepted === 0) return refuse('seen_before_activation')
    if (mark && !mayRepeat?.(db, scope.chat_id!, speaker.sender))
      return { ok: false, code: 'duplicate', chatId: scope.chat_id! }
    // A repeat that may run is judged by the time of its first admission, and marks nothing again.
    const sentAt = mark?.sent_at ?? turn.sentAt
    if (sentAt <= scope.cutoff!) return refuse('before_cutoff')
    if (sentAt * 1000 > at + scope.allowance_ms!) return refuse('from_future')
    if (at - sentAt * 1000 > MAX_AGE_MS) return refuse('too_old')
    if (!mark) {
      if (markCount(db, scope.id) >= limits.marks) return refuse('marks_full')
      db.prepare(
        'INSERT INTO access_seen (scope_id, mid_hash, sent_at, accepted, expires_at) VALUES (?, ?, ?, 1, ?)'
      ).run(scope.id, midHash, turn.sentAt, new Date(at + MARK_TTL_MS).toISOString())
      db.prepare('UPDATE access_scope SET last_seen = ? WHERE id = ?').run(now().toISOString(), scope.id)
    }
    return {
      ok: true,
      chatId: scope.chat_id!,
      chat: row.wa_id,
      ...speaker,
      epoch: scope.epoch
    }
  }

  /**
   * A group sender takes a turn under the phone when WhatsApp supplied it, and an `allowedSenders` restriction of
   * the chat may know either form. Undefined when it admits neither.
   */
  function speakerOf(db: Db, chatId: string, forms: Address[]): { sender: string; allowedAs?: string } | undefined {
    const allowed = resolveSettings(context.storage, { chatId, type: 'group' })['allowedSenders']?.value
    const phoneFirst = [...forms].sort((a, b) => Number(a.type === 'lid') - Number(b.type === 'lid'))
    const sender = phoneFirst[0]!.value
    if (allowed === 'all') return { sender }
    const subject = db.prepare('SELECT subject_id FROM identity WHERE wa_id = ?').pluck()
    const known = phoneFirst.find((form) => Array.isArray(allowed) && allowed.includes(subject.get(form.value)))?.value
    if (known === undefined) return undefined
    return known === sender ? { sender } : { sender, allowedAs: known }
  }

  /** Every check and the replay mark in one transaction. */
  function admit(input: AccessTurn, mayRepeat?: MayRepeat): Admission {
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
      return check(db, current, turn.data, mayRepeat)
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
        .filter((scope) => (scope.kind === 'dm' || current.binding.groups) && intact(db, current, scope))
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
