import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Db } from '../storage/database.js'
import { type BlockOwner, blockForms, blockStands, findBlock } from './blocks.js'
import type { AccessContext, Current, ScopeRow } from './context.js'
import { type AccessKind, type Address, keyedHash, parseAddress } from './keys.js'
import { pruneAccess, recordChange, recordForms } from './managed.js'

// The request record: reports from the bridge gate and the owner's list
// (docs/trd/access-requests.md#request-record).

const DAY_MS = 86_400_000
export const REQUEST_TTL_MS = 7 * DAY_MS
export const MARK_TTL_MS = 14 * DAY_MS
const NONCE_TTL_MS = 10 * 60_000
const HOUR_MS = 3_600_000

const reportSchema = z.strictObject({
  kind: z.enum(['dm', 'group']),
  address: z.string().max(64),
  /** The phone or LID form of the same person, when WhatsApp supplied one in this event. */
  twin: z.string().max(64).optional(),
  mid: z.string().min(1).max(200),
  /** The server timestamp, in whole seconds. */
  sentAt: z.number().int().positive(),
  name: z.string().max(1000).optional()
})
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
  chatId?: string
}

const isOpen = (state: ScopeRow['state']) => state === 'requested' || state === 'activating' || state === 'active'

export function markCount(db: Db, scopeId: string): number {
  return db.prepare('SELECT count(*) FROM access_seen WHERE scope_id = ?').pluck().get(scopeId) as number
}

export function createRequestStore(context: AccessContext) {
  const { limits, now } = context
  let dropped = 0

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

  /** One event named both forms, so the LID-only request is the phone request. */
  function merge(db: Db, into: ScopeRow, from: ScopeRow): void {
    db.prepare(
      `INSERT OR IGNORE INTO access_seen
       SELECT ?, mid_hash, sent_at, accepted, expires_at FROM access_seen WHERE scope_id = ?`
    ).run(into.id, from.id)
    db.prepare('DELETE FROM access_seen WHERE scope_id = ?').run(from.id)
    db.prepare('DELETE FROM access_scope WHERE id = ?').run(from.id)
  }

  function store(
    db: Db,
    current: Current,
    input: AccessReport,
    chats: string[],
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
      ((byPhone?.lid_key && byPhone.lid_key !== lidKey) || paired.some((scope) => scope.binding_key !== phoneKey))
    )
    // Contradicting evidence is kept even when a limit drops the rest of the report.
    const revoked = new Set<string>()
    if (contradiction) {
      for (const scope of [...paired, ...(byPhone ? [byPhone] : [])])
        if (contradict(db, scope, chats)) revoked.add(scope.id)
    }
    const midHash = keyedHash(key, 'mid', input.mid)
    for (const id of revoked) mark(db, id, midHash, input.sentAt)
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
    const recent = scope && at.getTime() - Date.parse(scope.last_seen) < limits.reportEveryMs
    if (!block && !teaches && recent && isOpen(scope!.state)) return 'dropped'

    if (phoneKey && lidKey && lidOnly && !(contradiction && byPhone)) {
      if (byPhone) merge(db, byPhone, lidOnly)
      else {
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
    if (scope && lid && !contradiction && (!scope.lid_key || (!scope.lid && scope.lid_key === lidKey))) {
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
        mark(db, scope.id, midHash, input.sentAt)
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
    if (teaches && scope?.state === 'active') {
      db.prepare('UPDATE access_scope SET epoch = epoch + 1 WHERE id = ?').run(scope.id)
      recordForms(db, scope.chat_id!, [lid!.value])
      // Its running turn was admitted without this form.
      chats.push(scope.chat_id!)
    } else if (teaches && scope?.state === 'activating') {
      chats.push(...context.revokeScope(db, scope, 'core'))
      db.prepare(
        "UPDATE access_scope SET state = 'requested', reason = 'changed', character = NULL, chat_id = NULL WHERE id = ?"
      ).run(scope.id)
      scope.state = 'requested'
    }

    function newScope(): string {
      const id = 'a_' + randomBytes(12).toString('hex')
      db.prepare(
        `INSERT INTO access_scope (id, binding_key, lid_key, link_key, kind, state, ambiguity, address, lid, name,
           policy_revision, first_seen, last_seen, expires_at)
         VALUES (?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        phoneKey ?? lidKey,
        lidKey,
        link,
        input.kind,
        ambiguity,
        address,
        lid?.value ?? null,
        name,
        revision,
        iso,
        iso,
        expires
      )
      return id
    }

    if (scope && isOpen(scope.state)) {
      db.prepare('UPDATE access_scope SET last_seen = ? WHERE id = ?').run(iso, scope.id)
      if (phone && scope.ambiguity === 'lid_only') {
        db.prepare('UPDATE access_scope SET address = ?, ambiguity = NULL, nonce = NULL WHERE id = ?').run(
          phone.value,
          scope.id
        )
      }
    } else {
      const marked =
        scope !== undefined &&
        db.prepare('SELECT 1 FROM access_seen WHERE scope_id = ? AND mid_hash = ?').get(scope.id, midHash) !== undefined
      // A message that was seen reopens nothing: its report is a repeat.
      if (marked) return 'ignored'
      // A request without room for the mark of its message is not made.
      const full = scope !== undefined && markCount(db, scope.id) >= limits.marks
      if (full || !underLimits(db, link, at)) {
        dropped++
        context.options.logger?.warn('access.report_dropped', { reason: 'limit' })
        return 'dropped'
      }
      if (scope) {
        db.prepare(
          `UPDATE access_scope SET state = 'requested', first_seen = ?, last_seen = ?, expires_at = ?, address = ?,
             lid = ?, name = ?, ambiguity = ?, policy_revision = ?, declined_until = NULL, reason = NULL, character = NULL,
             chat_id = NULL, block_id = NULL, nonce = NULL, nonce_expires_at = NULL WHERE id = ?`
        ).run(iso, iso, expires, address, lid?.value ?? scope.lid, name, ambiguity, revision, scope.id)
      } else scopeId = newScope()
      recordChange(db, scopeId!, 'requested', 'sender', scope?.epoch ?? 0, at)
    }

    // Seen after activation: a mark would say the opposite.
    if (scope?.state === 'active') return 'stored'
    if (markCount(db, scopeId!) >= limits.marks) return 'dropped'
    db.prepare(
      `INSERT OR IGNORE INTO access_seen (scope_id, mid_hash, sent_at, accepted, expires_at) VALUES (?, ?, ?, 0, ?)`
    ).run(scopeId, midHash, input.sentAt, new Date(at.getTime() + MARK_TTL_MS).toISOString())
    return 'stored'
  }

  /** A report from the gate. It never answers the sender and never throws for what the sender controls. */
  function report(input: AccessReport): ReportOutcome {
    const key = context.key()
    const current = key && context.current(key)
    const parsed = reportSchema.safeParse(input)
    // What cannot be judged now is told apart, so that evidence against a grant is never taken for done.
    if (!key) return 'unapplied'
    // Groups are offered from issue #610.
    if (!current?.binding.ready || !parsed.success || parsed.data.kind !== 'dm') return 'dropped'
    const address = parseAddress(parsed.data.address)
    const twin = parsed.data.twin === undefined ? undefined : parseAddress(parsed.data.twin)
    if (!address || (parsed.data.twin !== undefined && (!twin || twin.type === address.type))) return 'dropped'
    const phone = address.type === 'phone' ? address : twin
    const lid = address.type === 'lid' ? address : twin

    const chats: string[] = []
    const outcome = context.storage.tx((db) => {
      chats.push(...context.closeOtherBindings(db, current.link))
      pruneAccess(db, now())
      return store(db, current, parsed.data, chats, phone, lid)
    })
    context.cancel(chats)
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
          verified: row.ambiguity === null && row.address?.endsWith('@s.whatsapp.net') === true
        },
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        expiresAt: row.state === 'requested' || row.state === 'activating' ? row.expires_at : null,
        state: row.state,
        nonce: row.nonce!,
        ...(row.state === 'active' && row.chat_id ? { chatId: row.chat_id } : {})
      }))
    }
  }

  return { report, list, dropped: () => dropped }
}
