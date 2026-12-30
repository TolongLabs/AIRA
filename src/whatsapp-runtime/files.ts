import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  assertPrivateDirectory,
  ensurePrivateDirectory,
  readPrivateText,
  syncDirectory
} from '../config/private-store.js'
import { type BundleRegistry, parseIdentity } from '../whatsapp/protocol.js'

// What must be true on disk before the bridge starts (docs/trd/whatsapp-runtime.md#closed-by-default).

/** What a failed call says when the entry is not there or is of another kind. */
const PROOF = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR'])

/**
 * Whether a failed read proves something: the entry is not there or is of another kind, or its content was read and
 * refused. Any other failure of a call proves nothing.
 */
function proves(error: unknown): boolean {
  const { code, cause } = error as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }
  const errno = code ?? cause?.code
  return typeof errno !== 'string' || PROOF.has(errno)
}

/** A proven difference. Anything that proves nothing is thrown. */
function differs(error: unknown): false {
  if (!proves(error)) throw error
  return false
}

export function bundleMatches(bridgeDir: string, bundleId: string, registry: BundleRegistry): boolean {
  if (bundleId !== registry.id) return false
  try {
    return Object.entries(registry.files).every(([name, hash]) => {
      const path = join(bridgeDir, name)
      return lstatSync(path).isFile() && createHash('sha256').update(readFileSync(path)).digest('hex') === hash
    })
  } catch (error) {
    return differs(error)
  }
}

const gateSchema = z.object({ source: z.string(), module: z.string() })

/**
 * The gate is the reviewed module, and was reviewed for exactly this bridge. It checks the patched bytes itself, but
 * only a module whose own bytes are proven here does that.
 */
export function gateMatches(gate: string, registry: BundleRegistry): boolean {
  try {
    if (!lstatSync(gate).isFile()) return false
    const raw = readFileSync(join(dirname(gate), 'registry.json'), 'utf8')
    const reviewed = gateSchema.parse(JSON.parse(raw))
    const own = createHash('sha256').update(readFileSync(gate)).digest('hex')
    return reviewed.source === registry.files['bridge.js'] && reviewed.module === own
  } catch (error) {
    // Absent or not a registry is proof. A read that failed proves nothing, and the caller reads again.
    const code = (error as NodeJS.ErrnoException).code
    if (code !== undefined && code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    return false
  }
}

/**
 * One line per file and symbolic link below `root`, `f <sha256> <path>` or `l <target> <path>`, sorted by the bytes of
 * the relative path, hashed together. Directories are not listed and any other entry type throws. The host CLI
 * computes the same value.
 */
export function treeId(root: string): string {
  const entries: { path: Buffer; line: Buffer }[] = []
  const slash = Buffer.from('/')
  const base = Buffer.from(root)
  const walk = (prefix: Buffer): void => {
    const directory = prefix.length ? Buffer.concat([base, slash, prefix]) : base
    for (const name of readdirSync(directory, { encoding: 'buffer' })) {
      const path = prefix.length ? Buffer.concat([prefix, slash, name]) : name
      const full = Buffer.concat([base, slash, path])
      const stats = lstatSync(full)
      if (stats.isDirectory()) {
        walk(path)
        continue
      }
      let head: Buffer
      if (stats.isSymbolicLink()) head = Buffer.concat([Buffer.from('l '), readlinkSync(full, { encoding: 'buffer' })])
      else if (stats.isFile()) head = Buffer.from('f ' + createHash('sha256').update(readFileSync(full)).digest('hex'))
      else throw new Error('unexpected bundle entry')
      entries.push({ path, line: Buffer.concat([head, Buffer.from(' '), path, Buffer.from('\n')]) })
    }
  }
  walk(Buffer.alloc(0))
  entries.sort((a, b) => Buffer.compare(a.path, b.path))
  const hash = createHash('sha256')
  for (const { line } of entries) hash.update(line)
  return hash.digest('hex')
}

export function treeMatches(bridgeDir: string, expected: string): boolean {
  try {
    return treeId(bridgeDir) === expected
  } catch (error) {
    return differs(error)
  }
}

/** A second hard link makes a file reachable from outside this directory: it is not the bridge's own. */
function assertSingleLinks(sessionDir: string): void {
  for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
    if (entry.isFile() && lstatSync(join(sessionDir, entry.name)).nlink > 1) throw new Error('linked session file')
  }
}

/** Throws unless the directory is private and holds only the bridge's session files. */
export function checkSession(sessionDir: string): void {
  assertPrivateDirectory(sessionDir)
  assertSingleLinks(sessionDir)
  for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) throw new Error('unexpected session entry')
  }
}

/** Bytes as the library stores them. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const bytes = (length: number) =>
  z.object({
    type: z.literal('Buffer'),
    data: z
      .string()
      .regex(BASE64)
      .refine((data) => Buffer.from(data, 'base64').length === length)
  })
const identity = z.string().refine((id) => parseIdentity(id) !== undefined)
const keyPair = z.object({ private: bytes(32), public: bytes(32) })
/**
 * What the pinned library needs to log in again instead of showing a code: the account and device it logs in as, the
 * noise key of the handshake, and the Signal identity, signed pre-key and registration id of its sessions.
 */
const credsSchema = z.object({
  me: z.object({ id: identity, lid: identity.optional() }),
  noiseKey: keyPair,
  signedIdentityKey: keyPair,
  signedPreKey: z.object({ keyPair, signature: bytes(64), keyId: z.number().int().nonnegative() }),
  registrationId: z.number().int().nonnegative()
})

/**
 * Whether `creds.json` is usable. A running bridge rewrites the file in place, so then its presence is enough: a
 * half-written read must not end the binding.
 */
function hasCredentials(sessionDir: string, beingWritten: boolean): boolean | 'unknown' {
  const path = join(sessionDir, 'creds.json')
  try {
    if (!lstatSync(path).isFile()) return false
    if (beingWritten) return true
    return credsSchema.safeParse(JSON.parse(readFileSync(path, 'utf8'))).success
  } catch (error) {
    return proves(error) ? false : 'unknown'
  }
}

/** The linked account's own addresses without a device part: its phone, and its LID when the session names one. */
export function sessionSelf(sessionDir: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(join(sessionDir, 'creds.json'), 'utf8'))
    const { me } = credsSchema.parse(raw)
    return [me.id, me.lid].flatMap((id) => {
      const known = id && parseIdentity(id)
      return known ? [`${known.number}@${known.server}`] : []
    })
  } catch {
    return []
  }
}

/** Beside the bridge's own files: the pairing attempt that created this session. */
const ATTEMPT_FILE = 'aira-attempt.json'
const attemptSchema = z.strictObject({ attemptId: z.uuid() })

/**
 * Creates the marker only if there is none, so that a runtime which stood still never replaces its successor's. It asks
 * `allowed` right before. False: the answer went stale, or a marker is there already.
 */
export function markSession(sessionDir: string, attemptId: string, allowed: () => boolean = () => true): boolean {
  const path = join(sessionDir, ATTEMPT_FILE)
  if (!allowed()) return false
  let fd: number
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    writeFileSync(fd, JSON.stringify({ attemptId }) + '\n', 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  syncDirectory(sessionDir)
  return true
}

/** The attempt that created the usable session, null without one, or `unknown` when a read failed. */
export function sessionAttempt(sessionDir: string, beingWritten: boolean): string | null {
  const usable = hasCredentials(sessionDir, beingWritten)
  if (usable !== true) return usable || null
  try {
    const raw = readPrivateText(join(sessionDir, ATTEMPT_FILE), 256)
    return raw === undefined ? null : attemptSchema.parse(JSON.parse(raw)).attemptId
  } catch (error) {
    return proves(error) ? null : 'unknown'
  }
}

/** The staging name that an earlier marker write left behind when its process died before the rename. */
const STAGING_FILE = /^\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/

const ownStaging = (path: string, name: string): boolean =>
  STAGING_FILE.test(name) && (typeof process.getuid !== 'function' || lstatSync(path).uid === process.getuid())

/**
 * Removes the session files: regular `*.json` files at the top level, and the marker's own staging files. Anything else
 * is left alone. It returns true only once the removal is on the disk. Each removal asks `allowed` first, because
 * deleting cannot be undone: false means that it stopped half-way.
 */
export function deleteSession(sessionDir: string, allowed: () => boolean = () => true): boolean {
  ensurePrivateDirectory(sessionDir)
  // Foreign content of this kind is refused before anything is deleted.
  assertSingleLinks(sessionDir)
  const entries = readdirSync(sessionDir, { withFileTypes: true })
  // Listing takes time too.
  if (!allowed()) return false
  for (const entry of entries) {
    const path = join(sessionDir, entry.name)
    if (!entry.isFile() || !(entry.name.endsWith('.json') || ownStaging(path, entry.name))) continue
    if (!allowed()) return false
    rmSync(path, { force: true })
  }
  syncDirectory(sessionDir)
  return true
}
