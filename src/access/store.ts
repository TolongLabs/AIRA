import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Db } from '../storage/database.js'
import { type BlockOwner, blockForms, blockStands, findBlock } from './blocks.js'
import type { AccessContext, Current, ScopeRow } from './context.js'
import { type AccessKind, type Address, keyedHash, parseAddress, parseGroup } from './keys.js'
import { pruneAccess, recordChange, recordForms } from './managed.js'

// The request record: reports from the bridge gate and the owner's list
// (docs/trd/access-requests.md#request-record).

const DAY_MS = 86_400_000
export const REQUEST_TTL_MS = 7 * DAY_MS
export const MARK_TTL_MS = 14 * DAY_MS
const NONCE_TTL_MS = 10 * 60_000
const HOUR_MS = 3_600_000

const groupReportSchema = z.strictObject({
  kind: z.literal('group'),
  address: z.string().max(64),
  event: z.enum(['join', 'mention', 'removed', 'unverified']),
  mid: z.string().min(1).max(200),
  sentAt: z.number().int().positive(),
  /** The group's name, from the runtime's membership check. */
  name: z.string().max(1000).optional()
})
type GroupReport = z.output<typeof groupReportSchema>

const directReportSchema = z.strictObject({
  kind: z.literal('dm'),
  address: z.string().max(64),
  /** The phone or LID form of the same person, when the event or the session supplied one. */
  twin: z.string().max(64).optional(),
  /** The session's own records contradict that pair. */
  conflict: z.literal(true).optional(),
  mid: z.string().min(1).max(200),
  /** The server timestamp, in whole seconds. */
  sentAt: z.number().int().positive(),
  name: z.string().max(1000).optional()
})
const reportSchema = z.discriminatedUnion('kind', [directReportSchema, groupReportSchema])
export type AccessReport = z.input<typeof reportSchema>
/** `unapplied`: the core cannot read what it would have to judge. The runtime keeps what closed a grant. */
export type ReportOutcome = 'stored' | 'ignored' | 'dropped' | 'unapplied'

export interface AccessRequest {
  requestId: string
  kind: AccessKind
  identity: { name: string | null; address: string | null; verified: boolean }
  firstSeen: string
  lastSeen: string
  expiresAt: string | null
  state: ScopeRow['state']
  nonce: string
  /** A group while the runtime does not support groups: nothing about it can be decided. */
  unavailable?: boolean
  /** Why an approval ended, where the owner has to be told. */
  reason?: 'membership_unverified'
  chatId?: string
}

/** Far more than the runtime keeps for another try, also while a blocked sender writes a lot. */
const JUDGED = 5000

const isOpen = (state: ScopeRow['state']) => state === 'requested' || state === 'activating' || state === 'active'

/** The `sent_at` of a mark that takes no room: of a join, or of the message that ended an approval. */
const APART = 0

/** The marks that fill a scope. A join happens once for a record, and each ended approval was the owner's. */
export function markCount(db: Db, scopeId: string): number {
  return db
    .prepare(`SELECT count(*) FROM access_seen WHERE scope_id = ? AND sent_at <> ${APART}`)
    .pluck()
    .get(scopeId) as number
}

export function createRequestStore(context: AccessContext) {
  const { limits, now } = context
  let dropped = 0
  /**
   * Keyed hashes of the private reports judged since the start, oldest first. The runtime sends a report again when its
   * answer was lost, and what the owner decided in between must stand. Scopes join and close, so this is not kept with
   * them. After a restart only the marks of a scope tell a repeat.
   */
  const judged = new Set<string>()

  function underLimits(db: Db, link: string, at: Date): boolean {
    const open = db
      .prepare("SELECT count(*) FROM access_scope WHERE link_key = ? AND state IN ('requested', 'activating')")
      .pluck()
      .get(link) as number
    const recent = db
      .prepare("SELECT count(*) FROM access_change WHERE action = 'requested' AND at > ?")
      .pluck()
      .get(new Date(at.getTime() - HOUR_MS).toISOString()) as number
    return open < limits.open && recent < limits.newPerHour
  }

  /**
   * The one order for both kinds: a report first ends what it ends, and only then is a request made, reopened or
   * counted again, within the limits and with room for the mark of its message.
   */
  function mayRequest(db: Db, link: string, at: Date, scope: ScopeRow | undefined, midHash: string): boolean {
    const full =
      scope !== undefined &&
      markCount(db, scope.id) >= limits.marks &&
      !db.prepare('SELECT 1 FROM access_seen WHERE scope_id = ? AND mid_hash = ?').get(scope.id, midHash)
    // A request that waits is counted among the open ones already.
    if (!full && (scope?.state === 'requested' || underLimits(db, link, at))) return true
    dropped++
    context.options.logger?.warn('access.report_dropped', { reason: 'limit' })
    return false
  }

  /** Contradicting evidence ends an open grant. Returns true when it did. */
  function contradict(db: Db, scope: ScopeRow, chats: string[]): boolean {
    db.prepare("UPDATE access_scope SET ambiguity = 'contradiction' WHERE id = ?").run(scope.id)
    scope.ambiguity = 'contradiction'
    if (scope.state !== 'active' && scope.state !== 'activating') return false
    chats.push(...context.revokeScope(db, scope, 'core'))
    scope.state = 'revoked'
    return true
  }

  /** A repeat of a report that ended a grant finds its mark and reopens nothing. */
  function mark(db: Db, scopeId: string, midHash: string, sentAt: number): void {
    db.prepare(
      'INSERT OR IGNORE INTO access_seen (scope_id, mid_hash, sent_at, accepted, expires_at) VALUES (?, ?, ?, 0, ?)'
    ).run(scopeId, midHash, sentAt, new Date(now().getTime() + MARK_TTL_MS).toISOString())
  }

  /** A mark that takes no room. One that the message has already becomes such a mark, and lasts as long as a new one. */
  function markApart(db: Db, scopeId: string, midHash: string): void {
    db.prepare(
      `INSERT INTO access_seen (scope_id, mid_hash, sent_at, accepted, expires_at) VALUES (?, ?, ${APART}, 0, ?)
       ON CONFLICT DO UPDATE SET sent_at = ${APART}, expires_at = max(expires_at, excluded.expires_at)`
    ).run(scopeId, midHash, new Date(now().getTime() + MARK_TTL_MS).toISOString())
  }

  /** One event named both forms, so the LID-only request is the phone request. */
  function merge(db: Db, into: ScopeRow, from: ScopeRow): void {
    db.prepare(
      `INSERT INTO access_seen (scope_id, mid_hash, sent_at, accepted, expires_at)
       SELECT ?, mid_hash, sent_at, accepted, expires_at FROM access_seen WHERE scope_id = ?
       ON CONFLICT DO UPDATE SET accepted = max(accepted, excluded.accepted),
         expires_at = max(expires_at, excluded.expires_at)`
    ).run(into.id, from.id)
    db.prepare('DELETE FROM access_seen WHERE scope_id = ?').run(from.id)
    db.prepare('UPDATE access_change SET scope_id = ? WHERE scope_id = ?').run(into.id, from.id)
    db.prepare('DELETE FROM access_scope WHERE id = ?').run(from.id)
  }

  /**
   * What the joined scope takes over from its LID-only half: a decline that still runs, or a request that still waits.
   * A grant, a running activation and a block stand above both, and a running decline above a request.
   */
  function carry(db: Db, into: ScopeRow, from: ScopeRow, phone: Address, at: Date): void {
    if (into.state === 'active' || into.state === 'activating') return
    if (into.state === 'requested' && from.state === 'requested') {
      // One request with the time of both, so that neither message waits shorter than it would have alone.
      db.prepare(
        `UPDATE access_scope SET first_seen = min(first_seen, ?), last_seen = max(last_seen, ?),
           expires_at = max(expires_at, ?), name = coalesce(name, ?) WHERE id = ?`
      ).run(from.first_seen, from.last_seen, from.expires_at, from.name, into.id)
      return
    }
    const runs = (row: ScopeRow) => row.state === 'declined' && row.declined_until! > at.toISOString()
    const declined = runs(from) && !(runs(into) && into.declined_until! >= from.declined_until!)
    const waits = from.state === 'requested' && !runs(into)
    if (!declined && !waits) {
      db.prepare('UPDATE access_scope SET last_seen = max(last_seen, ?) WHERE id = ?').run(from.last_seen, into.id)
      return
    }
    db.prepare(
      `UPDATE access_scope SET state = ?, declined_until = ?, first_seen = ?, last_seen = max(last_seen, ?),
         expires_at = ?, address = ?, name = ?, reason = NULL, character = NULL, chat_id = NULL, block_id = NULL
       WHERE id = ?`
    ).run(
      from.state,
      from.declined_until,
      from.first_seen,
      from.last_seen,
      from.expires_at,
      phone.value,
      from.name,
      into.id
    )
  }

  function store(
    db: Db,
    current: Current,
    input: z.output<typeof directReportSchema>,
    chats: string[],
    judgedBefore: boolean,
    phone?: Address,
    lid?: Address
  ): ReportOutcome {
    const at = now()
    const iso = at.toISOString()
    const { key, link, binding } = current
    const hash = (address: Address) =>
      keyedHash(key, 'scope', binding.installationId, binding.account, binding.generation, input.kind, address.value)
    const phoneKey = phone ? hash(phone) : null
    const lidKey = lid ? hash(lid) : null

    const byPhone = phoneKey
      ? (db.prepare('SELECT * FROM access_scope WHERE binding_key = ?').get(phoneKey) as ScopeRow | undefined)
      : undefined
    const byLid = lidKey
      ? (db.prepare('SELECT * FROM access_scope WHERE lid_key = ? ORDER BY rowid').all(lidKey) as ScopeRow[])
      : []
    const lidOnly = byLid.find((scope) => scope.binding_key === lidKey)
    const paired = byLid.filter((scope) => scope.binding_key !== lidKey)

    const contradiction = Boolean(
      phoneKey &&
      lidKey &&
      (input.conflict ||
        (byPhone?.lid_key && byPhone.lid_key !== lidKey) ||
        paired.some((scope) => scope.binding_key !== phoneKey))
    )
    const known = (byPhone ?? lidOnly)?.ambiguity
    // Contradicting evidence is kept even when a limit drops the rest of the report.
    const revoked = new Set<string>()
    if (contradiction) {
      // The scope of the pair itself is among both.
      const apart = paired.filter((scope) => scope.id !== byPhone?.id)
      // A repeat of this very report ends a grant that was opened since. It marks no request that is newer than it.
      const named = [...apart, ...(byPhone ? [byPhone] : [])].filter(
        (scope) => !judgedBefore || scope.state === 'active' || scope.state === 'activating'
      )
      for (const scope of named) if (contradict(db, scope, chats)) revoked.add(scope.id)
    }
    const midHash = keyedHash(key, 'mid', input.mid)
    // Apart from the mark of the message, which would refuse it under a grant.
    const joinHash = keyedHash(key, 'join', input.mid)
    for (const id of revoked) markApart(db, id, midHash)
    const owner: BlockOwner = { key, installationId: binding.installationId, kind: input.kind }
    let scope = phoneKey ? (byPhone ?? lidOnly) : (lidOnly ?? paired[0])
    // An expired request lost its address, so a later block can miss a form that only the hashes of the scope still know.
    const own =
      scope?.state === 'blocked' && scope.block_id && blockStands(db, scope.block_id) ? scope.block_id : undefined
    const block = own ?? findBlock(db, owner, [phone, lid])

    // The owner sees the revocation. A later message makes the new request.
    if (scope && revoked.has(scope.id)) return 'stored'
    // A form that an open grant or activation does not hold. It is joined or ends the grant, and no limit drops it.
    const teaches = Boolean(
      lid && !contradiction && byPhone && !byPhone.lid && (byPhone.state === 'active' || byPhone.state === 'activating')
    )
    // The one event that names both forms of two records is judged at once: a later one might not name both.
    const joins = Boolean(phoneKey && lidKey && byPhone && lidOnly && !contradiction)
    // Likewise the first event that shows a record a form it does not hold. An expiry deletes both but keeps their
    // hashes, so one form alone can bring back the other. It is stored below, so it teaches once.
    const learns = !contradiction && Boolean((lid && scope && !scope.lid) || (phone && scope?.ambiguity === 'lid_only'))
    const recent = scope && at.getTime() - Date.parse(scope.last_seen) < limits.reportEveryMs
    // And the first one that contradicts it: a later pair could otherwise make it approvable.
    const spoils = contradiction && known !== 'contradiction'
    const marked = (hash: string) =>
      scope !== undefined &&
      db.prepare('SELECT 1 FROM access_seen WHERE scope_id = ? AND mid_hash = ?').get(scope.id, hash) !== undefined
    // A mark says that the message was judged, not which forms its report named. So it does not stop a first join, a
    // first learn or the first contradiction of a request known by its LID alone, unless a block is on either side.
    const fresh = joins || (learns && !teaches) || (spoils && known === 'lid_only')
    const repeat = judgedBefore || marked(joinHash) || ((!fresh || Boolean(block)) && marked(midHash))
    // A repeat ends what it must end, here, above or below, and changes nothing else.
    if (repeat && !teaches && !(block && scope && isOpen(scope.state))) {
      if (block && !contradiction) blockForms(db, owner, [phone?.value, lid?.value], at, block)
      return 'ignored'
    }
    // A repeat that goes on, for its block or its new form, joins nothing that the owner has listed apart.
    const still = repeat && (!teaches || Boolean(block))
    if (!block && !teaches && !joins && !learns && !spoils && recent && isOpen(scope!.state)) return 'dropped'

    if (!still && phoneKey && lidKey && lidOnly && !(contradiction && byPhone)) {
      if (byPhone) {
        merge(db, byPhone, lidOnly)
        if (!block) carry(db, byPhone, lidOnly, phone!, at)
        // A repeat of this report is no new message, whatever becomes of the scope meanwhile.
        markApart(db, byPhone.id, joinHash)
      } else {
        db.prepare('UPDATE access_scope SET binding_key = ?, address = ?, ambiguity = ? WHERE id = ?').run(
          phoneKey,
          phone!.value,
          contradiction ? 'contradiction' : null,
          lidOnly.id
        )
      }
      scope = context.scopeById(db, (byPhone ?? lidOnly).id)!
      // The owner has not seen the joined address, so a page that is already open cannot decide on it.
      db.prepare('UPDATE access_scope SET nonce = NULL, nonce_expires_at = NULL WHERE id = ?').run(scope.id)
    }
    // Also a LID whose hash was kept when the address itself was deleted.
    if (!still && scope && lid && !contradiction && (!scope.lid_key || (!scope.lid && scope.lid_key === lidKey))) {
      db.prepare('UPDATE access_scope SET lid_key = ?, lid = ? WHERE id = ?').run(lidKey, lid.value, scope.id)
    }

    if (!block && scope?.state === 'declined' && scope.declined_until! > iso) return 'ignored'

    // A LID alone never replaces a stored phone. Without any phone the scope cannot be approved.
    const address = phone?.value ?? scope?.address ?? lid!.value
    const ambiguity =
      contradiction || scope?.ambiguity === 'contradiction'
        ? 'contradiction'
        : address.endsWith('@s.whatsapp.net')
          ? null
          : 'lid_only'
    const name = input.name ? [...input.name].slice(0, limits.name).join('') : null
    const expires = new Date(at.getTime() + REQUEST_TTL_MS).toISOString()
    const revision = context.policyRevision(link)
    let scopeId = scope?.id

    if (block) {
      // A blocked sender makes no request. The current link lists it, so that the owner can unblock.
      const blockId = contradiction ? block : blockForms(db, owner, [phone?.value, lid?.value], at, block)
      // Revoked first: the grant ends also when an entry for this block is there already.
      if (scope && isOpen(scope.state) && scope.state !== 'requested') {
        chats.push(...context.revokeScope(db, scope, 'core'))
        scope.state = 'revoked'
        markApart(db, scope.id, midHash)
      }
      // One entry for each block, whichever form of the address this event named.
      const listed = db
        .prepare("SELECT 1 FROM access_scope WHERE block_id = ? AND link_key = ? AND state = 'blocked'")
        .get(blockId, link)
      if (listed) return 'ignored'
      scopeId ??= newScope()
      db.prepare(
        `UPDATE access_scope SET state = 'blocked', block_id = ?, declined_until = NULL, nonce = NULL,
           nonce_expires_at = NULL, expires_at = ? WHERE id = ?`
      ).run(blockId, expires, scopeId)
      recordChange(db, scopeId, 'blocked', 'core', scope?.epoch ?? 0, at)
      return 'ignored'
    }

    // The next list holds the new epoch, which is what lets the runtime use the grant again. An activation was
    // prepared without this form, so the owner approves again.
    let cancelled = false
    if (teaches && scope?.state === 'active') {
      db.prepare('UPDATE access_scope SET epoch = epoch + 1 WHERE id = ?').run(scope.id)
      recordForms(db, scope.chat_id!, [lid!.value])
      // Its running turn was admitted without this form.
      chats.push(scope.chat_id!)
    } else if (teaches && scope?.state === 'activating') {
      chats.push(...context.revokeScope(db, scope, 'core'))
      db.prepare(
        `UPDATE access_scope SET state = 'requested', reason = 'changed', character = NULL, chat_id = NULL, expires_at = ?
         WHERE id = ?`
      ).run(scope.expires_at, scope.id)
      markApart(db, scope.id, midHash)
      scope.state = 'requested'
      cancelled = true
    }

    function newScope(): string {
      return insertScope(db, {
        bindingKey: (phoneKey ?? lidKey)!,
        lidKey,
        link,
        kind: input.kind,
        ambiguity,
        address,
        lid: lid?.value ?? null,
        name,
        revision,
        at: iso,
        expires
      })
    }

    if (scope && isOpen(scope.state)) {
      if (phone && scope.ambiguity === 'lid_only') {
        db.prepare('UPDATE access_scope SET address = ?, ambiguity = NULL, nonce = NULL WHERE id = ?').run(
          phone.value,
          scope.id
        )
      }
      // A repeat is no new contact, also where it taught the grant a form.
      if (!repeat) db.prepare('UPDATE access_scope SET last_seen = ? WHERE id = ?').run(iso, scope.id)
    } else {
      // A message that was seen reopens nothing, also where it taught the pair.
      if (marked(midHash)) return 'ignored'
      if (!mayRequest(db, link, at, scope, midHash)) return 'dropped'
      if (scope) {
        db.prepare(
          `UPDATE access_scope SET state = 'requested', first_seen = ?, last_seen = ?, expires_at = ?, address = ?,
             lid = ?, name = ?, ambiguity = ?, policy_revision = ?, declined_until = NULL, reason = NULL, character = NULL,
             chat_id = NULL, block_id = NULL, nonce = NULL, nonce_expires_at = NULL WHERE id = ?`
        ).run(iso, iso, expires, address, lid?.value ?? scope.lid, name, ambiguity, revision, scope.id)
      } else scopeId = newScope()
      recordChange(db, scopeId!, 'requested', 'sender', scope?.epoch ?? 0, at)
    }

    // Seen after activation: a mark would say the opposite. A cancelled activation has its mark.
    if (scope?.state === 'active' || cancelled) return 'stored'
    return markWithin(db, scopeId!, midHash, input.sentAt) ? 'stored' : 'dropped'
  }

  function insertScope(
    db: Db,
    row: {
      bindingKey: string
      lidKey: string | null
      link: string
      kind: AccessKind
      ambiguity: ScopeRow['ambiguity']
      address: string
      lid: string | null
      name: string | null
      revision: string
      at: string
      expires: string
    }
  ): string {
    const id = 'a_' + randomBytes(12).toString('hex')
    db.prepare(
      `INSERT INTO access_scope (id, binding_key, lid_key, link_key, kind, state, ambiguity, address, lid, name,
         policy_revision, first_seen, last_seen, expires_at)
       VALUES (?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      row.bindingKey,
      row.lidKey,
      row.link,
      row.kind,
      row.ambiguity,
      row.address,
      row.lid,
      row.name,
      row.revision,
      row.at,
      row.at,
      row.expires
    )
    return id
  }

  /** The replay mark of a reported message. False when the scope holds no room for it. */
  function markWithin(db: Db, scopeId: string, midHash: string, sentAt: number): boolean {
    if (markCount(db, scopeId) >= limits.marks) return false
    mark(db, scopeId, midHash, sentAt)
    return true
  }

  /**
   * One event of a group's membership. An event whose id was seen opens nothing; a seen notice still ends
   * an approval. A join or a mention that reopens a closed scope starts a new membership generation.
   */
  function storeGroup(db: Db, current: Current, input: GroupReport, chats: string[]): ReportOutcome {
    const at = now()
    const iso = at.toISOString()
    const { key, link, binding } = current
    const groupKey = keyedHash(
      key,
      'scope',
      binding.installationId,
      binding.account,
      binding.generation,
      'group',
      input.address
    )
    const scope = db.prepare('SELECT * FROM access_scope WHERE binding_key = ?').get(groupKey) as ScopeRow | undefined
    const midHash = keyedHash(key, 'mid', input.mid)
    const open = scope !== undefined && isOpen(scope.state)
    /** Ends what is open; a failed membership check names itself as the reason of an approval that it ended. */
    const end = (ending: ScopeRow) => {
      chats.push(...context.revokeScope(db, ending, 'core'))
      if (input.event === 'unverified' && ending.state !== 'requested')
        db.prepare("UPDATE access_scope SET reason = 'membership_unverified' WHERE id = ?").run(ending.id)
    }
    if (scope && db.prepare('SELECT 1 FROM access_seen WHERE scope_id = ? AND mid_hash = ?').get(scope.id, midHash)) {
      // The gate closes on every notice, a redelivered one too. An approval it no longer serves ends here as well.
      if (input.event === 'mention' || !open || scope.state === 'requested') return 'ignored'
      end(scope)
      markApart(db, scope.id, midHash)
      return 'stored'
    }

    if (input.event === 'removed' || input.event === 'unverified') {
      if (!scope) return 'ignored'
      // A waiting request ends too; a group without a chat has nothing else to close.
      if (open) end(scope)
      // What ended a grant is always marked, so that its repeat finds the mark. The mark of an approval takes no room.
      if (open && scope.state !== 'requested') markApart(db, scope.id, midHash)
      else if (open) mark(db, scope.id, midHash, input.sentAt)
      else markWithin(db, scope.id, midHash, input.sentAt)
      return 'stored'
    }

    const owner: BlockOwner = { key, installationId: binding.installationId, kind: 'group' }
    const block = findBlock(db, owner, [{ value: input.address }])
    if (!block && scope?.state === 'declined' && scope.declined_until! > iso) return 'ignored'
    const name = input.name ? [...input.name].slice(0, limits.name).join('') : null
    const expires = new Date(at.getTime() + REQUEST_TTL_MS).toISOString()
    const fresh = {
      bindingKey: groupKey,
      lidKey: null,
      link,
      kind: 'group' as const,
      ambiguity: null,
      address: input.address,
      lid: null,
      name,
      revision: context.policyRevision(link),
      at: iso,
      expires
    }

    if (block) {
      // Revoked first: the grant ends also when an entry for this block is there already.
      if (scope && open) {
        chats.push(...context.revokeScope(db, scope, 'core'))
        if (scope.state !== 'requested') markApart(db, scope.id, midHash)
        else mark(db, scope.id, midHash, input.sentAt)
      }
      const listed = db
        .prepare("SELECT 1 FROM access_scope WHERE block_id = ? AND link_key = ? AND state = 'blocked'")
        .get(block, link)
      if (listed) return 'ignored'
      const id = scope?.id ?? insertScope(db, fresh)
      db.prepare(
        `UPDATE access_scope SET state = 'blocked', block_id = ?, declined_until = NULL, nonce = NULL,
           nonce_expires_at = NULL, expires_at = ? WHERE id = ?`
      ).run(block, expires, id)
      recordChange(db, id, 'blocked', 'core', scope?.epoch ?? 0, at)
      return 'ignored'
    }

    // A mention says nothing new about an open scope. A join says that the earlier membership has ended.
    if (open && input.event === 'mention') {
      // Marked even when nothing else changes, so that its replay reopens nothing later.
      if (!markWithin(db, scope.id, midHash, input.sentAt)) return 'dropped'
      if (at.getTime() - Date.parse(scope.last_seen) < limits.reportEveryMs) return 'dropped'
      db.prepare('UPDATE access_scope SET last_seen = ?, name = coalesce(?, name) WHERE id = ?').run(
        iso,
        name,
        scope.id
      )
      return 'stored'
    }
    // The revocation comes first and stands, whatever refuses the new request.
    const ended = scope !== undefined && open && scope.state !== 'requested'
    if (ended) chats.push(...context.revokeScope(db, scope, 'core'))
    // No decision on the older membership follows this event, also when the new request is refused.
    if (scope) db.prepare('UPDATE access_scope SET nonce = NULL, nonce_expires_at = NULL WHERE id = ?').run(scope.id)
    // `scope` still holds the state from before the revocation, so only a request that waited skips the limits.
    if (!mayRequest(db, link, at, scope, midHash)) {
      if (ended) markApart(db, scope.id, midHash)
      return 'dropped'
    }

    let id = scope?.id
    if (id === undefined) id = insertScope(db, fresh)
    else {
      db.prepare(
        `UPDATE access_scope SET state = 'requested', first_seen = ?, last_seen = ?, expires_at = ?, address = ?,
           name = coalesce(?, name), policy_revision = ?, declined_until = NULL, reason = NULL, character = NULL,
           cutoff = NULL, allowance_ms = NULL, chat_id = NULL, block_id = NULL, nonce = NULL, nonce_expires_at = NULL
         WHERE id = ?`
      ).run(iso, iso, expires, input.address, name, fresh.revision, id)
    }
    db.prepare('UPDATE access_scope SET membership = membership + 1 WHERE id = ?').run(id)
    if (scope?.state !== 'requested') recordChange(db, id, 'requested', 'sender', context.scopeById(db, id)!.epoch, at)
    if (!ended) return markWithin(db, id, midHash, input.sentAt) ? 'stored' : 'dropped'
    markApart(db, id, midHash)
    return 'stored'
  }

  /** A report from the gate. It never answers the sender and never throws for what the sender controls. */
  function report(input: AccessReport): ReportOutcome {
    const key = context.key()
    const current = key && context.current(key)
    const parsed = reportSchema.safeParse(input)
    // What cannot be judged now is told apart, so that evidence against a grant is never taken for done.
    if (!key) return 'unapplied'
    // So is a closure of a group that cannot be applied now.
    const closing = input.kind === 'group' && ['join', 'removed', 'unverified'].includes(input.event)
    if (!current?.binding.ready || !parsed.success) return closing ? 'unapplied' : 'dropped'
    const chats: string[] = []
    const apply = (work: (db: Db) => ReportOutcome): ReportOutcome => {
      const outcome = context.storage.tx((db) => {
        chats.push(...context.closeOtherBindings(db, current.link))
        pruneAccess(db, now())
        return work(db)
      })
      context.cancel(chats)
      return outcome
    }
    if (parsed.data.kind === 'group') {
      const group = parsed.data
      if (!parseGroup(group.address)) return 'dropped'
      if (current.binding.groups) return apply((db) => storeGroup(db, current, group, chats))
      // Without group support nothing is requested, and what a notice closes still closes.
      if (closing) apply((db) => storeGroup(db, current, { ...group, event: 'removed' }, chats))
      return 'dropped'
    }
    const direct = parsed.data
    const address = parseAddress(direct.address)
    const twin = direct.twin === undefined ? undefined : parseAddress(direct.twin)
    if (!address || (direct.twin !== undefined && (!twin || twin.type === address.type))) return 'dropped'
    const phone = address.type === 'phone' ? address : twin
    const lid = address.type === 'lid' ? address : twin

    const event = keyedHash(
      key,
      'report',
      current.link,
      direct.mid,
      phone?.value ?? '',
      lid?.value ?? '',
      String(direct.conflict ?? '')
    )
    const outcome = apply((db) => store(db, current, direct, chats, judged.has(event), phone, lid))
    judged.add(event)
    if (judged.size > JUDGED) judged.delete(judged.values().next().value!)
    return outcome
  }

  function list(): { policyRevision: string; requests: AccessRequest[] } {
    const key = context.requireKey()
    const current = context.current(key)
    let chats: string[] = []
    const rows = context.storage.tx((db) => {
      const at = now()
      if (current?.binding.ready) chats = context.closeOtherBindings(db, current.link)
      pruneAccess(db, at)
      if (!current) return []
      const found = db
        .prepare(
          `SELECT * FROM access_scope
           WHERE link_key = ? AND state <> 'expired' AND (address IS NOT NULL OR state = 'blocked') ORDER BY rowid`
        )
        .all(current.link) as ScopeRow[]
      const renew = db.prepare('UPDATE access_scope SET nonce = ?, nonce_expires_at = ? WHERE id = ?')
      for (const row of found) {
        // Two open pages share one nonce, so only the first decision wins.
        if (row.nonce && row.nonce_expires_at! > at.toISOString()) continue
        row.nonce = randomBytes(18).toString('base64url')
        renew.run(row.nonce, new Date(at.getTime() + NONCE_TTL_MS).toISOString(), row.id)
      }
      return found
    })
    context.cancel(chats)
    return {
      policyRevision: context.policyRevision(current?.link),
      requests: rows.map((row) => ({
        requestId: row.id,
        kind: row.kind,
        identity: {
          name: row.name,
          address: row.address,
          // A group is listed only after its membership was verified.
          verified:
            row.ambiguity === null && (row.kind === 'group' || row.address?.endsWith('@s.whatsapp.net') === true)
        },
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        expiresAt: row.state === 'requested' || row.state === 'activating' ? row.expires_at : null,
        state: row.state,
        nonce: row.nonce!,
        ...(row.state === 'revoked' && row.reason === 'membership_unverified' ? { reason: row.reason } : {}),
        ...(row.kind === 'group' && !current?.binding.groups ? { unavailable: true } : {}),
        ...(row.state === 'active' && row.chat_id ? { chatId: row.chat_id } : {})
      }))
    }
  }

  return { report, list, dropped: () => dropped }
}
