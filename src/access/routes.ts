import { z } from 'zod'
import { AccessError } from './managed.js'
import type { Access } from './service.js'

// The owner's routes (docs/trd/access-requests.md#owner-decisions). Authentication happens before this.

export const OWNER_PATH = '/api/access'
const ACTION = /^\/api\/access\/([^/]+)\/(approve|decline|block|unblock|revoke)$/

const decision = z.strictObject({ nonce: z.string().min(1).max(64), policyRevision: z.string().min(1).max(64) })
const approval = decision.extend({
  character: z.string().min(1).max(128),
  characterRevision: z.string().min(1).max(128)
})

export function isAccessPath(path: string): boolean {
  return path === OWNER_PATH || path.startsWith(OWNER_PATH + '/')
}

export async function accessRoute(
  access: Access,
  path: string,
  method: string,
  read: () => Promise<{ body: unknown } | { error: string; status: number }>
): Promise<{ status: number; body: unknown }> {
  const match = ACTION.exec(path)
  if (path !== OWNER_PATH && !match) return { status: 404, body: { error: 'not_found' } }
  if (method !== (match ? 'POST' : 'GET')) return { status: 405, body: { error: 'method_not_allowed' } }
  try {
    if (!match) return { status: 200, body: access.list() }
    const data = await read()
    if ('error' in data) return { status: data.status, body: { error: data.error } }
    const id = match[1]!
    const action = match[2] as 'approve' | 'decline' | 'block' | 'unblock' | 'revoke'
    if (action === 'approve') {
      const body = approval.safeParse(data.body)
      if (!body.success) return { status: 400, body: { error: 'invalid_body' } }
      return { status: 200, body: await access.approve(id, body.data) }
    }
    const body = decision.safeParse(data.body)
    if (!body.success) return { status: 400, body: { error: 'invalid_body' } }
    return { status: 200, body: access[action](id, body.data) }
  } catch (error) {
    if (error instanceof AccessError) return { status: error.status, body: { error: error.code } }
    return { status: 503, body: { error: 'access_unavailable' } }
  }
}
