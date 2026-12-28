import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigError } from '../config/loader.js'

export type TokenMode = 'off' | 'warn' | 'on'

/** Warn is the provisioning step. Strict mode never silently replaces a lost credential. */
export function gatewayToken(root: string, mode: TokenMode): string | undefined {
  if (mode === 'off') return
  const dir = join(root, 'agents')
  const file = join(dir, 'gateway.token')
  try {
    if (mode === 'warn') mkdirSync(dir, { recursive: true, mode: 0o700 })
    const folder = lstatSync(dir)
    if (!folder.isDirectory() || folder.mode & 0o077) throw new Error()
    if (mode === 'warn' && !lstatSync(file, { throwIfNoEntry: false })) {
      writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600, flush: true })
    }
    const stat = lstatSync(file)
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > 45) throw new Error()
    const key = readFileSync(file, 'utf8').trim()
    if (/^[A-Za-z0-9_-]{43}$/.test(key)) return key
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
