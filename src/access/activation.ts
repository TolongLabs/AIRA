import { ensureChat, getChat, setChatStatus } from '../settings/chats.js'
import { setSetting } from '../settings/settings.js'
import type { Db } from '../storage/database.js'
import { findBlock } from './blocks.js'
import type { AccessContext, Current, LoadAnswer, PreparedGrant, ScopeRow } from './context.js'
import { type Decision, decidable } from './decisions.js'
import { intact } from './intact.js'
import { AccessError, recordChange, recordForms } from './managed.js'

// Approval opens one scope in two phases; both sides stay closed until the last step
// (docs/trd/access-requests.md#activation).

const RUNTIME_SKEW_MS = 5000
const SERVER_SKEW_MS = 30_000
const ALLOWANCE_MS = 2000
const DEADLINE_MS = 30_000

export interface Approval extends Decision {
  character: string
  characterRevision: string
}

type Reason =
  'load_failed' | 'open_failed' | 'timeout' | 'clock_unverified' | 'restart' | 'changed' | 'membership_unverified'

export function computeCutoff(input: {
  coreNow: number
  runtimeNow: number
  seen: LoadAnswer['seen']
}): { ok: true; cutoff: number; allowanceMs: number } | { ok: false } {
  const { coreNow, runtimeNow, seen } = input
  const skew = Math.abs(coreNow - runtimeNow)
  if (!seen || !(skew <= RUNTIME_SKEW_MS)) return { ok: false }
  const server = seen.serverTime * 1000 + (runtimeNow - seen.localAt)
  if (!(Math.abs(server - coreNow) <= SERVER_SKEW_MS)) return { ok: false }
  const allowanceMs = skew + ALLOWANCE_MS
  return { ok: true, cutoff: Math.floor((Math.max(coreNow, runtimeNow, server) + allowanceMs) / 1000), allowanceMs }
}

export function createActivation(context: AccessContext) {
  const { now, options } = context

  function checkCharacter(approval: Approval): void {
    const refusal = options.checkCharacter(approval.character, approval.characterRevision)
    if (refusal) throw new AccessError(refusal.status, refusal.code)
  }

  /** A request can keep waiting beside the block of one of its forms. It opens nothing. */
  function blocked(db: Db, { key, binding }: Current, scope: ScopeRow): boolean {
    const forms = [scope.address, scope.lid].map((value) => (value ? { value } : undefined))
    return findBlock(db, { key, installationId: binding.installationId, kind: scope.kind }, forms) !== undefined
  }

  function prepare(current: Current, id: string, approval: Approval): PreparedGrant {
    return context.storage.tx((db) => {
      const scope = decidable(context, db, current, id, approval, true)
      if (scope.state !== 'requested' || scope.expires_at <= now().toISOString())
        throw new AccessError(409, 'invalid_state')
      if (scope.ambiguity) throw new AccessError(409, 'ambiguous_identity')
      if (!intact(db, current, scope) || blocked(db, current, scope)) throw new AccessError(409, 'stale_decision')
      const grants = db
        .prepare("SELECT count(*) FROM access_scope WHERE state IN ('activating', 'active')")
        .pluck()
        .get() as number
      if (grants >= context.limits.grants) throw new AccessError(409, 'grant_limit')
      checkCharacter(approval)
      const epoch = scope.epoch + 1
      db.prepare(
        `UPDATE access_scope SET state = 'activating', epoch = ?, character = ?, reason = NULL, nonce = NULL,
           nonce_expires_at = NULL WHERE id = ?`
      ).run(epoch, approval.character, id)
      recordChange(db, id, 'prepared', 'owner', epoch, now())
      return { requestId: id, kind: scope.kind, address: scope.address!, lid: scope.lid, epoch }
    })
  }

  /** The prepared scope, only while nothing that the approval rested on has changed. */
  function unchanged(db: Db, grant: PreparedGrant, approval: Approval): ScopeRow {
    const key = context.requireKey()
    const current = context.current(key)
    const scope = context.scopeById(db, grant.requestId)
    if (
      !current?.binding.ready ||
      scope?.state !== 'activating' ||
      scope.epoch !== grant.epoch ||
      scope.link_key !== current.link ||
      scope.ambiguity ||
      !intact(db, current, scope) ||
      blocked(db, current, scope) ||
      scope.address !== grant.address ||
      scope.lid !== grant.lid ||
      approval.policyRevision !== context.policyRevision(current.link)
    )
      throw new AccessError(409, 'stale_decision')
    return scope
  }

  function commit(grant: PreparedGrant, approval: Approval, cutoff: number, allowanceMs: number): string {
    return context.storage.tx((db) => {
      const scope = unchanged(db, grant, approval)
      checkCharacter(approval)
      const existing =
        getChatByWaIdInTx(db, scope.address!, scope.kind) ??
        (scope.lid ? getChatByWaIdInTx(db, scope.lid, scope.kind) : undefined)
      const chatId = existing ?? ensureChat(context.storage, { waId: scope.address!, type: scope.kind }, now).chatId
      db.prepare(
        `INSERT INTO access_chat (chat_id, history_floor)
         VALUES (?, (SELECT coalesce(max(id), 0) FROM session_message WHERE chat_id = ?))
         ON CONFLICT (chat_id) DO UPDATE SET history_floor = excluded.history_floor`
      ).run(chatId, chatId)
      recordForms(db, chatId, [scope.address, scope.lid])
      // The cutoff is stored first: it is what lets the chat become active.
      db.prepare('UPDATE access_scope SET cutoff = ?, allowance_ms = ?, chat_id = ? WHERE id = ?').run(
        cutoff,
        allowanceMs,
        chatId,
        scope.id
      )
      setSetting(
        context.storage,
        { level: 'chat', scope: chatId, key: 'character', value: approval.character, actor: 'site' },
        now
      )
      setChatStatus(context.storage, { chatId, status: 'active', actor: 'site' }, now)
      return chatId
    })
  }

  function confirm(grant: PreparedGrant, approval: Approval): void {
    context.storage.tx((db) => {
      unchanged(db, grant, approval)
      db.prepare("UPDATE access_scope SET state = 'active' WHERE id = ?").run(grant.requestId)
      recordChange(db, grant.requestId, 'activated', 'core', grant.epoch, now())
    })
  }

  /** Back to `requested` with a reason. A scope that was revoked or prepared again meanwhile is left alone. */
  function rollback(db: Db, id: string, epoch: number, reason: Reason): string[] {
    const scope = context.scopeById(db, id)
    if (scope?.state !== 'activating' || scope.epoch !== epoch) return []
    const chats: string[] = []
    db.prepare(
      `UPDATE access_scope SET state = 'requested', epoch = epoch + 1, cutoff = NULL, allowance_ms = NULL,
         chat_id = NULL, character = NULL, reason = ? WHERE id = ?`
    ).run(reason, id)
    if (scope.chat_id && getChat(context.storage, scope.chat_id)) {
      setChatStatus(context.storage, { chatId: scope.chat_id, status: 'pending', actor: 'access' }, now)
      chats.push(scope.chat_id)
    }
    recordChange(db, id, 'failed', 'core', epoch + 1, now())
    options.logger?.warn('access.activation_failed', { reason })
    return chats
  }

  /** Waits for the runtime for what is left of the thirty seconds. */
  async function within<T>(started: number, work: Promise<T>): Promise<T> {
    const deadline = options.deadlineMs ?? DEADLINE_MS
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new AccessError(409, 'activation_timeout')),
        Math.max(0, deadline - (now().getTime() - started))
      )
      timer.unref()
    })
    try {
      const result = await Promise.race([work, late])
      if (now().getTime() - started > deadline) throw new AccessError(409, 'activation_timeout')
      return result
    } finally {
      clearTimeout(timer)
    }
  }

  async function approve(id: string, approval: Approval): Promise<{ state: 'active'; chatId: string }> {
    const current = context.current(context.requireKey())
    if (!current?.binding.ready) throw new AccessError(409, 'binding_unavailable')
    const started = now().getTime()
    const grant = prepare(current, id, approval)
    let step: Reason = 'load_failed'
    try {
      const answer = await within(started, options.runtime.load(grant))
      if (answer.epoch !== grant.epoch) throw new AccessError(409, step)
      const verdict = computeCutoff({ coreNow: now().getTime(), runtimeNow: answer.clock, seen: answer.seen })
      if (!verdict.ok) {
        step = 'clock_unverified'
        throw new AccessError(409, step)
      }
      step = 'changed'
      const chatId = commit(grant, approval, verdict.cutoff, verdict.allowanceMs)
      step = 'open_failed'
      if (!(await within(started, options.runtime.open({ ...grant, cutoff: verdict.cutoff }))))
        throw new AccessError(409, step)
      step = 'changed'
      confirm(grant, approval)
      return { state: 'active', chatId }
    } catch (error) {
      const refusal = error instanceof AccessError ? error : new AccessError(409, step)
      const reason: Reason =
        refusal.code === 'activation_timeout'
          ? 'timeout'
          : refusal.code === 'membership_unverified'
            ? refusal.code
            : step
      // The deadline here can end an activation whose command still waits.
      options.runtime.cancel?.(id, grant.epoch)
      context.cancel(context.storage.tx((db) => rollback(db, id, grant.epoch, reason)))
      throw refusal
    }
  }

  /** After a restart no activation is running, so each one returns to `requested`. */
  function recover(): void {
    context.storage.tx((db) => {
      const stuck = db.prepare("SELECT id, epoch FROM access_scope WHERE state = 'activating'").all() as {
        id: string
        epoch: number
      }[]
      for (const scope of stuck) rollback(db, scope.id, scope.epoch, 'restart')
    })
  }

  return { approve, recover }
}

// Read on the writer: the shared reader does not see what this transaction has not committed.
function getChatByWaIdInTx(db: Db, waId: string, type: 'dm' | 'group'): string | undefined {
  return db.prepare('SELECT chat_id FROM chat WHERE wa_id = ? AND type = ?').pluck().get(waId, type) as
    string | undefined
}
