import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { isoNow, type Storage } from './database.js'
import { insertFailure } from './failures.js'

// File writes (docs/trd/storage.md#what-a-write-promises): temporary name, flush, rename, then the row.

const TMP_SUFFIX = '.tmp'

export function syncDir(dir: string): void {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Writes a file so that a reader sees the old content or the new content, never a part of either. */
export function writeFileAtomic(path: string, data: Buffer | string): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString('hex')}${TMP_SUFFIX}`)
  const fd = openSync(tmp, 'wx', 0o644)
  try {
    try {
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
      let offset = 0
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
  syncDir(dir)
}

export interface StoredFile {
  sha256: string
  /** Path relative to the files folder. */
  path: string
  bytes: number
}

const FILE_HASH = /^[a-f0-9]{64}$/
const EXTENSION = /^(\.[a-z0-9]{1,8})?$/

function canonicalExtension(ext: string): string {
  const lower = ext.toLowerCase()
  if (!EXTENSION.test(lower)) throw new Error('unsupported file extension')
  return lower === '.jpeg' ? '.jpg' : lower
}

function owned(entry: { uid: number }): boolean {
  return process.getuid === undefined || entry.uid === process.getuid()
}

function ownedDirectory(path: string): boolean {
  return realpathSync(path) === path && lstatSync(path).isDirectory() && owned(lstatSync(path))
}

function canonicalPath(file: StoredFile): boolean {
  if (!FILE_HASH.test(file.sha256)) return false
  const prefix = `${file.sha256.slice(0, 2)}/${file.sha256}`
  const ext = file.path.slice(prefix.length)
  return file.path.startsWith(prefix) && EXTENSION.test(ext) && ext !== '.jpeg'
}

/**
 * Reads only the canonical, owned regular file named by a trusted row, with exact size and digest.
 * For a photo claim, the caller must first bind the receipt and kind, then check the negotiated MIME
 * and signature on the returned bytes. A missing or changed file is not a claimable file.
 */
export function readOwnedFile(filesDir: string, file: StoredFile, maxBytes: number): Buffer | undefined {
  if (
    !canonicalPath(file) ||
    !Number.isSafeInteger(file.bytes) ||
    file.bytes < 0 ||
    !Number.isSafeInteger(maxBytes) ||
    file.bytes > maxBytes
  )
    return
  const root = resolve(filesDir)
  const path = join(root, file.path)
  try {
    if (!ownedDirectory(root) || !ownedDirectory(dirname(path))) return
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || !owned(info) || info.size !== file.bytes) return
      const data = Buffer.alloc(file.bytes + 1)
      let offset = 0
      while (offset < data.length) {
        const count = readSync(fd, data, offset, data.length - offset, null)
        if (!count) break
        offset += count
      }
      if (offset !== file.bytes) return
      const bytes = data.subarray(0, offset)
      if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) return
      return bytes
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

function present(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Stores content under its hash and writes its row after the rename. Compatible content can be
 * reused or repaired if missing; incompatible metadata never writes a second path or reclassifies it.
 * MIME-aware callers use a validated MIME's canonical extension.
 */
export function putFile(
  storage: Storage,
  filesDir: string,
  input: { data: Buffer; ext: string; kind: string },
  now: () => Date = () => new Date()
): StoredFile {
  const ext = canonicalExtension(input.ext)
  const sha256 = createHash('sha256').update(input.data).digest('hex')
  const path = `${sha256.slice(0, 2)}/${sha256}${ext}`
  const stored: StoredFile = { sha256, path, bytes: input.data.length }
  const root = resolve(filesDir)
  const absolute = join(root, path)
  return storage.tx((db) => {
    const select = db.prepare('SELECT sha256, path, bytes, kind FROM file WHERE sha256 = ?')
    const known = select.get(sha256) as (StoredFile & { kind: string }) | undefined
    const compatible = (row: StoredFile & { kind: string }): boolean =>
      row.kind === input.kind && row.path === path && row.bytes === stored.bytes
    if (known && !compatible(known)) throw new Error('file metadata conflict')

    // A dangling symlink is present too. Only a truly absent compatible file can be repaired.
    for (const dir of [root, dirname(absolute)]) {
      if (!present(dir)) mkdirSync(dir, { recursive: true })
      if (!ownedDirectory(dir)) throw new Error('file ownership conflict')
    }
    if (present(absolute)) {
      if (!readOwnedFile(root, stored, stored.bytes)) throw new Error('file content or ownership conflict')
    } else {
      writeFileAtomic(absolute, input.data)
    }
    if (!known) {
      db.prepare(
        `INSERT INTO file (sha256, path, bytes, kind, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (sha256) DO NOTHING`
      ).run(sha256, path, input.data.length, input.kind, isoNow(now))
    }
    const winner = select.get(sha256) as (StoredFile & { kind: string }) | undefined
    if (!winner || !compatible(winner)) throw new Error('file metadata conflict')
    return stored
  })
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else out.push(path)
  }
  return out
}

export interface SweepResult {
  /** Files with no row, removed. Paths relative to the files folder. */
  removed: string[]
  /** Rows with no file. Each got a failure record. */
  missing: string[]
}

/** The start-up sweep: a file with no row is removed; a row with no file is a failure record. */
export function sweepFiles(storage: Storage, filesDir: string, now: () => Date = () => new Date()): SweepResult {
  mkdirSync(filesDir, { recursive: true })
  const rows = new Set(storage.read((db) => db.prepare('SELECT path FROM file').pluck().all() as string[]))
  const removed: string[] = []
  const onDisk = new Set<string>()
  for (const path of walk(filesDir)) {
    const rel = relative(filesDir, path).split(sep).join('/')
    if (rows.has(rel)) {
      onDisk.add(rel)
    } else {
      rmSync(path, { force: true })
      removed.push(rel)
    }
  }
  const missing = [...rows].filter((path) => !onDisk.has(path))
  if (missing.length > 0) {
    storage.tx((db) => {
      for (const path of missing) {
        insertFailure(
          db,
          {
            stage: 'file_sweep',
            kind: 'storage_error',
            message: `file row has no file: ${path}`,
            handledBy: 'recovery'
          },
          now
        )
      }
    })
  }
  return { removed, missing }
}
