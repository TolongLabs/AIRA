import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { readPrivateText } from '../config/private-store.js'
import { verifyStandaloneOwnerToken } from '../config/standalone-owner.js'

const marker = z.strictObject({
  schemaVersion: z.literal(3),
  state: z.literal('active'),
  routeId: z.uuid(),
  profile: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  notBeforeMs: z.number().int().positive(),
  mimes: z.tuple([z.literal('image/jpeg'), z.literal('image/png')]),
  stickerReplies: z.literal(true).optional()
})

/** Owner-legacy route authority is separate from the standalone credential and old SSE seam. */
export function createLegacyPhotoAuthority(dataRoot: string) {
  const directory = join(dataRoot, 'legacy-photo')
  const readToken = () => {
    const token = readPrivateText(join(directory, 'gateway.token'), 65)
    return token && /^[0-9a-f]{64}\n$/.test(token) ? token.trim() : undefined
  }
  const status = () => {
    try {
      if (!readToken()) return null
      const text = readPrivateText(join(directory, 'route.json'), 4096)
      if (!text) return null
      const result = marker.safeParse(JSON.parse(text))
      return result.success ? result.data : null
    } catch {
      return null
    }
  }
  const authenticated = (authorization: string | undefined) => {
    try {
      const candidate = authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1]
      const token = readToken()
      return !!candidate && !!token && verifyStandaloneOwnerToken(token, candidate)
    } catch {
      return false
    }
  }
  return {
    status,
    selected: () => existsSync(join(directory, 'route.json')),
    authenticated,
    authorized(authorization: string | undefined, routeId: string, profile: string) {
      const route = status()
      return route?.routeId === routeId && route.profile === profile && authenticated(authorization)
    }
  }
}
