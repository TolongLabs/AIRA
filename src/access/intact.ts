import type { Db } from '../storage/database.js'
import type { Current, ScopeRow } from './context.js'
import { keyedHash } from './keys.js'

// The one check that a scope still says what it was made from (docs/trd/access-requests.md#request-record): its
// stored forms fit their keys, and its chat, once it has one, is the active chat of that person or group, with a floor.

export function intact(db: Db, { key, binding }: Current, scope: ScopeRow): boolean {
  const fits = (address: string, expected: string | null) =>
    keyedHash(key, 'scope', binding.installationId, binding.account, binding.generation, scope.kind, address) ===
    expected
  if (!scope.address || !fits(scope.address, scope.binding_key)) return false
  if (scope.lid !== null && !fits(scope.lid, scope.lid_key)) return false
  if (scope.chat_id === null) return true
  const chat = db
    .prepare(
      `SELECT c.wa_id, a.history_floor FROM chat c JOIN access_chat a ON a.chat_id = c.chat_id
       WHERE c.chat_id = ? AND c.type = ? AND c.status = 'active'`
    )
    .get(scope.chat_id, scope.kind) as { wa_id: string; history_floor: number | null } | undefined
  if (!chat || (chat.wa_id !== scope.address && chat.wa_id !== scope.lid)) return false
  return typeof chat.history_floor === 'number' && chat.history_floor >= 0
}
