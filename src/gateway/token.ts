import { randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { ConfigError } from '../config/loader.js'
import {
  assertPrivateDirectory,
  ensurePrivateDirectory,
  readPrivateText,
  writePrivateText
} from '../config/private-store.js'

export type TokenMode = 'off' | 'warn' | 'on'

/** Warn is the provisioning step. Strict mode never silently replaces a lost credential. */
export function gatewayToken(root: string, mode: TokenMode): string | undefined {
  if (mode === 'off') return
  const dir = join(root, 'agents')
  const file = join(dir, 'gateway.token')
  try {
    if (mode === 'warn') ensurePrivateDirectory(dir)
    else assertPrivateDirectory(dir)
    let raw = readPrivateText(file, 65)
    if (raw === undefined && mode === 'warn') {
      writePrivateText(file, randomBytes(32).toString('hex') + '\n')
      raw = readPrivateText(file, 65)
    }
    if (raw && /^[0-9a-f]{64}\n$/.test(raw)) return raw.trim()
  } catch {
    // A deployment error must never include the secret or a host path.
  }
  throw new ConfigError('Invalid or missing gateway token. Provision in warn mode with private file permissions.')
}

export function gatewayAuthorized(header: string | undefined, token?: string): boolean {
  if (!token || !header) return false
  const supplied = Buffer.from(header)
  const expected = Buffer.from(`Bearer ${token}`)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}
