import { randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { LINK_TOKEN_FILE } from '../whatsapp/protocol.js'
import { ensurePrivateDirectory, readPrivateText, writePrivateText } from './private-store.js'

// The per-install owner credential (docs/trd/site.md#standalone-owner-authentication).
const tokenPattern = /^[0-9a-f]{64}\n$/

export function ensurePrivateToken(dataRoot: string, filename: string): string {
  const directory = join(dataRoot, 'standalone')
  ensurePrivateDirectory(directory)
  const path = join(directory, filename)
  let body = readPrivateText(path, 65)
  if (body === undefined) {
    const candidate = randomBytes(32).toString('hex') + '\n'
    body = writePrivateText(path, candidate) ? candidate : readPrivateText(path, 65)
  }
  if (body === undefined || !tokenPattern.test(body)) throw new Error('standalone private credential is invalid')
  return body.slice(0, 64)
}

export function ensureStandaloneOwnerToken(dataRoot: string): string {
  return ensurePrivateToken(dataRoot, 'owner.token')
}

/**
 * False when two of the owner, gateway and link credentials are equal: the managed runtime could then act as the owner.
 * A missing or unusable one authenticates nothing and is judged where it is loaded.
 */
export function privateCredentialsDiffer(dataRoot: string): boolean {
  const usable = ['owner.token', 'gateway.token', LINK_TOKEN_FILE].flatMap((name) => {
    try {
      const body = readPrivateText(join(dataRoot, 'standalone', name), 65)
      return body !== undefined && tokenPattern.test(body) ? [body] : []
    } catch {
      return []
    }
  })
  return new Set(usable).size === usable.length
}

export function verifyStandaloneOwnerToken(stored: string, candidate: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(candidate) || !/^[0-9a-f]{64}$/.test(stored)) return false
  return timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(candidate, 'hex'))
}
