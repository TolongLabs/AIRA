import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { assertPrivateDirectory, ensurePrivateDirectory } from '../config/private-store.js'
import type { BundleRegistry } from '../whatsapp/protocol.js'

// What must be true on disk before the bridge starts (docs/trd/whatsapp-runtime.md#closed-by-default).

export function bundleMatches(bridgeDir: string, bundleId: string, registry: BundleRegistry): boolean {
  if (bundleId !== registry.id) return false
  try {
    return Object.entries(registry.files).every(([name, hash]) => {
      const path = join(bridgeDir, name)
      return lstatSync(path).isFile() && createHash('sha256').update(readFileSync(path)).digest('hex') === hash
    })
  } catch {
    return false
  }
}

/** Throws unless the directory is private and holds only the bridge's session files. */
export function checkSession(sessionDir: string): void {
  assertPrivateDirectory(sessionDir)
  for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) throw new Error('unexpected session entry')
  }
}

/**
 * Whether `creds.json` is usable. A running bridge rewrites the file in place, so then its presence is enough: a
 * half-written read must not end the binding.
 */
export function hasCredentials(sessionDir: string, beingWritten: boolean): boolean {
  const path = join(sessionDir, 'creds.json')
  try {
    if (!lstatSync(path).isFile()) return false
    if (beingWritten) return true
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return typeof value === 'object' && value !== null
  } catch {
    return false
  }
}

/** Empties the directory and keeps it: it is a mount point. Links are removed, never followed. */
export function deleteSession(sessionDir: string): void {
  ensurePrivateDirectory(sessionDir)
  for (const name of readdirSync(sessionDir)) rmSync(join(sessionDir, name), { recursive: true, force: true })
}
