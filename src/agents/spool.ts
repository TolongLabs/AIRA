import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import type { Db } from '../storage/database.js'
import { AgentError, type AgentRuntime, type Spool, TEXT_TTL_MS } from './types.js'

const LIMIT = 200 * 1024 * 1024
// Two UTC millisecond timestamps, creation and absolute expiry, before the UTF-8 body.
const HEADER = 16

export function privateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!lstatSync(path).isDirectory()) throw new Error('Invalid agent directory')
  chmodSync(path, 0o700)
  return path
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function writePrivate(path: string, data: Buffer | string): void {
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } catch (error) {
    unlinkSync(path)
    throw error
  } finally {
    closeSync(fd)
  }
}

function validId(id: string): boolean {
  return /^[a-z0-9_-]{1,128}$/.test(id)
}

export function agentPath(dir: string, id: string): string {
  if (!validId(id)) throw new AgentError('invalid_request', 'Invalid spool id')
  return join(dir, id)
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if (!missing(error)) throw error
  }
}

function bytesIn(dir: string, reservations = new Map<string, number>()): number {
  let bytes = 0
  for (const name of readdirSync(dir)) {
    bytes += Math.max(lstatSync(join(dir, name)).size, reservations.get(name) ?? 0)
    reservations.delete(name)
  }
  for (const size of reservations.values()) bytes += size
  return bytes
}

// Charge only files still on disk: explanations consume text, and rows outlive the spool.
export function requireTextSlot(db: Db, runtime: AgentRuntime, subject: string): void {
  const dir = join(runtime.root, 'agents', 'text')
  const names = new Set(readdirSync(dir))
  if (names.size < 400) return
  const rows = db
    .prepare<[string, string, string], string>(
      `SELECT message_id FROM agent_message JOIN agent_session USING(session_id)
    JOIN agent_connection USING(connection_id) WHERE subject_id=?
    UNION ALL SELECT draft_id FROM agent_draft WHERE sender_subject_id=?
    UNION ALL SELECT delivery_id FROM agent_outbox WHERE for_subject_id=?`
    )
    .pluck()
    .iterate(subject, subject, subject)
  let count = 0
  for (const id of rows)
    if (names.has(id) && ++count >= 400) throw new AgentError('slow_down', 'Text limit reached.', 60)
}

/** Also used by the upload writer before accepting bytes. */
export function checkSpoolCapacity(runtime: AgentRuntime, size: number): void {
  const dir = join(runtime.root, 'agents')
  // Charge a grant when it is issued. During streaming, only the remainder is still reserved.
  const grants = runtime.storage.read((db) =>
    db
      .prepare<[string], { file_id: string; bytes: number }>(
        "SELECT file_id, bytes FROM agent_file WHERE state='uploading' OR (state='issued' AND upload_expires_at>?)"
      )
      .all(runtime.now().toISOString())
  )
  const reserved = new Map(grants.map((row) => [row.file_id, row.bytes]))
  if (!runtime.diskOk() || size + bytesIn(join(dir, 'text')) + bytesIn(join(dir, 'files'), reserved) > LIMIT) {
    throw new AgentError('unavailable', 'Spool unavailable')
  }
}

export function createSpool(runtime: AgentRuntime): Spool {
  const root = privateDirectory(join(runtime.root, 'agents'))
  const text = privateDirectory(join(root, 'text'))
  const files = privateDirectory(join(root, 'files'))
  // Anchor elapsed time at startup and at each forward jump of the wall clock.
  let offset = runtime.now().getTime() - performance.now()
  function effectiveTime(now: Date): number {
    const elapsed = performance.now()
    offset = Math.max(offset, now.getTime() - elapsed)
    return offset + elapsed
  }

  function readPath(path: string, now: Date): string | null {
    try {
      if (lstatSync(path).isFile()) {
        const data = readFileSync(path)
        if (data.length >= HEADER) {
          const created = data.readDoubleBE(0)
          const deadline = data.readDoubleBE(8)
          if (deadline + 300_000 <= effectiveTime(now)) runtime.alert('agents_spool_overdue')
          if (created <= now.getTime() && deadline <= created + TEXT_TTL_MS && effectiveTime(now) < deadline) {
            return data.toString('utf8', HEADER)
          }
        }
      }
      unlinkIfPresent(path)
      return null
    } catch (error) {
      if (missing(error)) return null
      throw error
    }
  }

  return {
    write(id, body, deadline) {
      const path = agentPath(text, id)
      const now = runtime.now()
      const end = Math.min(deadline.getTime(), now.getTime() + TEXT_TTL_MS)
      const size = HEADER + Buffer.byteLength(body)
      if (!(end > effectiveTime(now))) throw new AgentError('unavailable', 'Text expired')
      checkSpoolCapacity(runtime, size)
      const data = Buffer.alloc(size)
      data.writeDoubleBE(now.getTime(), 0)
      data.writeDoubleBE(end, 8)
      data.write(body, HEADER)
      writePrivate(path, data)
      syncDirectory(text)
    },
    read(id, now) {
      return readPath(agentPath(text, id), now)
    },
    take(id, now) {
      const temporary = join(text, '.' + randomUUID())
      try {
        renameSync(agentPath(text, id), temporary)
      } catch (error) {
        if (missing(error)) return null
        throw error
      }
      try {
        return readPath(temporary, now)
      } finally {
        unlinkIfPresent(temporary)
      }
    },
    remove(id) {
      unlinkIfPresent(agentPath(text, id))
    },
    sweep(keep, now) {
      let count = 0
      for (const name of readdirSync(text)) {
        const path = join(text, name)
        if (validId(name) && readPath(path, now) !== null && keep.has(name)) continue
        unlinkIfPresent(path)
        count++
      }
      const uploads = readdirSync(files)
      if (uploads.length) {
        const live = runtime.storage.tx(
          (db) =>
            new Set(
              db
                .prepare("SELECT file_id FROM agent_file WHERE state IN ('uploading','stored') AND expires_at>?")
                .pluck()
                .all(now.toISOString())
            )
        )
        for (const name of uploads) {
          if (live.has(name)) continue
          unlinkIfPresent(join(files, name))
          count++
        }
      }
      return count
    }
  }
}
