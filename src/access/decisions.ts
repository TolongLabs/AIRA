import type { Db } from '../storage/database.js'
import { blockForms, liftBlock } from './blocks.js'
import type { AccessContext, BindingId, Current, ScopeRow } from './context.js'
import { AccessError, type ChangeAction, recordChange } from './managed.js'
import { REQUEST_TTL_MS } from './store.js'

// The owner's decisions other than approval, and revocation (docs/trd/access-requests.md#owner-decisions).

const DECLINE_MS = 86_400_000

export interface Decision {
  nonce: string
  policyRevision: string
}

/** The checks every decision shares: a known scope, its live nonce and the current policy. Only `opens` needs its kind. */
export function decidable(
  context: AccessContext,
  db: Db,
  current: Current | undefined,
  id: string,
  decision: Decision,
  opens = false
): ScopeRow {
  const scope = context.scopeById(db, id)
  if (!scope) throw new AccessError(404, 'not_found')
  // What ends access never waits for the runtime.
  if (opens && scope.kind === 'group' && !current?.binding.groups) throw new AccessError(409, 'group_unavailable')
  if (scope.nonce !== decision.nonce || scope.nonce_expires_at! <= context.now().toISOString())
    throw new AccessError(409, 'stale_decision')
  if (decision.policyRevision !== context.policyRevision(current?.link) || scope.link_key !== current?.link)
    throw new AccessError(409, 'stale_policy')
  return scope
}

export function createDecisions(context: AccessContext) {
  const { now } = context

  function settle(
    id: string,
    decision: Decision,
    from: ScopeRow['state'],
    to: 'declined' | 'blocked' | 'unblocked',
    action: ChangeAction
  ): { state: ScopeRow['state'] } {
    const current = context.current(context.requireKey())
    return context.storage.tx((db) => {
      const scope = decidable(context, db, current, id, decision)
      if (scope.state !== from) throw new AccessError(409, 'invalid_state')
      const at = now()
      const owner = { key: current!.key, installationId: current!.binding.installationId, kind: scope.kind }
      if (to === 'blocked') {
        const blockId = blockForms(db, owner, [scope.address, scope.lid], at)
        db.prepare('UPDATE access_scope SET block_id = ? WHERE id = ?').run(blockId, id)
      }
      if (to === 'unblocked' && scope.block_id) liftBlock(db, scope.block_id)
      db.prepare(
        `UPDATE access_scope SET state = ?, declined_until = ?, expires_at = ?, nonce = NULL, nonce_expires_at = NULL
         WHERE id = ?`
      ).run(
        to,
        to === 'declined' ? new Date(at.getTime() + DECLINE_MS).toISOString() : null,
        new Date(at.getTime() + REQUEST_TTL_MS).toISOString(),
        id
      )
      recordChange(db, id, action, 'owner', scope.epoch, at)
      return { state: to }
    })
  }

  function revoke(id: string, decision: Decision): { state: 'revoked' } {
    const current = context.current(context.requireKey())
    const chats = context.storage.tx((db) => {
      const scope = decidable(context, db, current, id, decision)
      if (scope.state !== 'active' && scope.state !== 'activating') throw new AccessError(409, 'invalid_state')
      return context.revokeScope(db, scope, 'owner')
    })
    context.cancel(chats)
    return { state: 'revoked' }
  }

  /** The binding was invalidated: every grant ends. It needs no key, so a key fault cannot keep one open. */
  function revokeAll(): void {
    context.cancel(context.storage.tx((db) => context.closeOtherBindings(db, null)))
  }

  /** Ends every grant and request of exactly this binding. Without the key, those of every binding. */
  function revokeBinding(binding: BindingId): void {
    const key = context.key()
    if (!key) {
      revokeAll()
      return
    }
    context.cancel(context.storage.tx((db) => context.closeBinding(db, context.linkKey(key, binding))))
  }

  return {
    revokeBinding,
    decline: (id: string, decision: Decision) => settle(id, decision, 'requested', 'declined', 'declined'),
    block: (id: string, decision: Decision) => settle(id, decision, 'requested', 'blocked', 'blocked'),
    unblock: (id: string, decision: Decision) => settle(id, decision, 'blocked', 'unblocked', 'unblocked'),
    revoke,
    revokeAll
  }
}
