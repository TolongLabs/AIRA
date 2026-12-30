import { randomBytes } from 'node:crypto'
import type { Db } from '../storage/database.js'
import { type AccessKind, type Address, keyedHash } from './keys.js'

// A block outlives the link: its key has no account and no generation
// (docs/trd/access-requests.md#request-record).

const blockKey = (key: Buffer, installationId: string, kind: AccessKind, address: string) =>
  keyedHash(key, 'block', installationId, kind, address)

export interface BlockOwner {
  key: Buffer
  installationId: string
  kind: AccessKind
}

/** The block that holds any of these forms, or undefined. */
export function findBlock(db: Db, owner: BlockOwner, forms: (Address | undefined)[]): string | undefined {
  const find = db.prepare('SELECT block_id FROM access_block WHERE block_key = ?').pluck()
  for (const form of forms) {
    const id = form && find.get(blockKey(owner.key, owner.installationId, owner.kind, form.value))
    if (typeof id === 'string') return id
  }
}

/** Whether this block still stands. An unblock deletes it. */
export const blockStands = (db: Db, blockId: string): boolean =>
  Boolean(db.prepare('SELECT 1 FROM access_block WHERE block_id = ?').get(blockId))

/** Blocks every form together, joining `known` and any block that already holds one of them. Returns the block's id. */
export function blockForms(
  db: Db,
  owner: BlockOwner,
  forms: (string | null | undefined)[],
  at: Date,
  known?: string
): string {
  const keys = forms.flatMap((form) => (form ? [blockKey(owner.key, owner.installationId, owner.kind, form)] : []))
  const find = db.prepare('SELECT block_id FROM access_block WHERE block_key = ?').pluck()
  const held = [...(known ? [known] : []), ...keys.flatMap((key) => (find.get(key) as string | undefined) ?? [])]
  const id = held[0] ?? 'b_' + randomBytes(12).toString('hex')
  for (const other of new Set(held.slice(1))) {
    if (other === id) continue
    db.prepare('UPDATE access_block SET block_id = ? WHERE block_id = ?').run(id, other)
    db.prepare('UPDATE access_scope SET block_id = ? WHERE block_id = ?').run(id, other)
  }
  const insert = db.prepare('INSERT OR IGNORE INTO access_block (block_key, block_id, blocked_at) VALUES (?, ?, ?)')
  for (const key of keys) insert.run(key, id, at.toISOString())
  return id
}

export function liftBlock(db: Db, blockId: string): void {
  db.prepare('DELETE FROM access_block WHERE block_id = ?').run(blockId)
  db.prepare("UPDATE access_scope SET state = 'unblocked' WHERE block_id = ? AND state = 'blocked'").run(blockId)
}
