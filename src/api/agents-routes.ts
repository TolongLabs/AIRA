import { z } from 'zod'
import type { AgentsAdmin } from '../agents/types.js'
import type { RouteResult } from './routes.js'
import { SITE_ACTOR } from './writes.js'

const changes = z.strictObject({
  change: z.enum(['allow', 'remove', 'disconnect', 'clear_conflict', 'decline', 'block', 'unblock']),
  requestedAt: z.iso.datetime().optional()
})

/** The caller has already checked the host, origin and owner credential. */
export async function agentsRoute(
  admin: AgentsAdmin | undefined,
  path: string,
  method: string,
  readBody: () => Promise<{ body: unknown } | { error: string; status: number }>
): Promise<RouteResult> {
  const person = /^\/api\/agents\/people\/(s_[A-Za-z0-9_-]{1,160})$/.exec(path)?.[1]
  if (!admin || (!person && path !== '/api/agents')) return { status: 404, body: { error: 'not_found' } }
  if (method !== (person ? 'PUT' : 'GET')) return { status: 405, body: { error: 'method_not_allowed' } }
  if (person) {
    const read = await readBody()
    if ('error' in read) return { status: read.status, body: { error: read.error } }
    const data = changes.safeParse(read.body)
    if (!data.success) return { status: 400, body: { error: 'invalid_body' } }
    try {
      admin.setPerson(person, data.data.change, SITE_ACTOR, data.data.requestedAt)
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        if (error.code === 'unknown_person') return { status: 404, body: { error: error.code } }
        if (error.code === 'stale_request' || error.code === 'identity_conflict')
          return { status: 409, body: { error: error.code } }
        if (error.code === 'pack_lines_missing') return { status: 400, body: { error: error.code } }
      }
      throw error
    }
  }
  return { status: 200, body: { status: admin.status(), people: admin.people() } }
}
