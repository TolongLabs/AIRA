import { createHash, createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { ensurePrivateDirectory, readPrivateText, writePrivateText } from '../config/private-store.js'
import type { Storage } from '../storage/database.js'

// The private key of the access hashes and the addresses it hashes (docs/trd/access-requests.md#request-record).

export type AccessKind = 'dm' | 'group'

export interface Address {
  type: 'phone' | 'lid'
  value: string
}

const ADDRESS = /^([0-9]{5,20})(?::[0-9]{1,4})?@(s\.whatsapp\.net|lid)$/

/** A person's address without its device part, or undefined for anything else. */
export function parseAddress(input: unknown): Address | undefined {
  const match = typeof input === 'string' ? ADDRESS.exec(input) : null
  if (!match) return undefined
  return { type: match[2] === 'lid' ? 'lid' : 'phone', value: `${match[1]}@${match[2]}` }
}

const GROUP = /^[0-9]{5,20}(-[0-9]{5,20})?@g\.us$/

/** A group's address, or undefined for anything else. */
export function parseGroup(input: unknown): string | undefined {
  return typeof input === 'string' && GROUP.test(input) ? input : undefined
}

export function keyedHash(key: Buffer, ...parts: (string | number)[]): string {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex')
}

export function plainHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

const READS = [
  `SELECT id, binding_key, lid_key, link_key, kind, state, ambiguity, address, lid, name, epoch, membership,
     policy_revision, first_seen, last_seen, expires_at, declined_until, character, cutoff, allowance_ms, chat_id,
     reason, nonce, nonce_expires_at, block_id FROM access_scope`,
  'SELECT scope_id, mid_hash, sent_at, accepted, expires_at FROM access_seen',
  'SELECT id, scope_id, action, actor, epoch, at FROM access_change',
  'SELECT block_key, block_id, blocked_at FROM access_block',
  'SELECT chat_id, history_floor, forms FROM access_chat',
  'SELECT id, key_check FROM access_meta'
]

/**
 * The key, read again on every use. It is created only while the access tables are empty. A missing, damaged or
 * different key gives undefined, and nothing is replaced.
 */
export function loadAccessKey(storage: Storage, dataRoot: string): Buffer | undefined {
  const directory = join(dataRoot, 'standalone')
  const path = join(directory, 'access.key')
  try {
    return storage.tx((db) => {
      // Preparing names every column that the access reads need, so a missing one closes access as a whole.
      for (const read of READS) db.prepare(read)
      const empty = !db
        .prepare(
          `SELECT 1 FROM access_scope UNION ALL SELECT 1 FROM access_seen UNION ALL SELECT 1 FROM access_change
           UNION ALL SELECT 1 FROM access_block LIMIT 1`
        )
        .get()
      ensurePrivateDirectory(directory)
      let body = readPrivateText(path, 65)
      if (body === undefined && empty) {
        writePrivateText(path, randomBytes(32).toString('hex') + '\n')
        body = readPrivateText(path, 65)
      }
      if (body === undefined || !/^[0-9a-f]{64}\n$/.test(body)) return undefined
      const key = Buffer.from(body.slice(0, 64), 'hex')
      const check = keyedHash(key, 'check')
      if (empty) {
        db.prepare(
          'INSERT INTO access_meta (id, key_check) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET key_check = ?'
        ).run(check, check)
        return key
      }
      return db.prepare('SELECT key_check FROM access_meta').pluck().get() === check ? key : undefined
    })
  } catch {
    // An unreadable or foreign private file closes access; it must not stop the core.
    return undefined
  }
}
