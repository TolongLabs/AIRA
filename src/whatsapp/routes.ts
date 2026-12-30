import { LinkError, type WhatsAppLink } from './link.js'

// The owner's routes (docs/trd/whatsapp-runtime.md#owner-routes). Authentication happens before this.

export const OWNER_PATH = '/api/whatsapp'
const ACTIONS = ['pair', 'code', 'cancel', 'confirm', 'unlink'] as const
type Action = (typeof ACTIONS)[number]

export function isWhatsAppPath(path: string): boolean {
  return path === OWNER_PATH || path.startsWith(OWNER_PATH + '/')
}

export async function whatsAppRoute(
  link: WhatsAppLink,
  path: string,
  method: string,
  read: () => Promise<{ body: unknown } | { error: string; status: number }>
): Promise<{ status: number; body: unknown }> {
  if (path === OWNER_PATH) {
    if (method !== 'GET') return { status: 405, body: { error: 'method_not_allowed' } }
    return answer(200, () => link.view())
  }
  const action = path.slice(OWNER_PATH.length + 1) as Action
  if (!ACTIONS.includes(action)) return { status: 404, body: { error: 'not_found' } }
  if (method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' } }
  const data = await read()
  if ('error' in data) return { status: data.status, body: { error: data.error } }
  return answer(action === 'pair' ? 202 : 200, () => link[action](data.body))
}

function answer(status: number, result: () => unknown): { status: number; body: unknown } {
  try {
    return { status, body: result() }
  } catch (error) {
    if (error instanceof LinkError) return { status: error.status, body: { error: error.code } }
    return { status: 503, body: { error: 'capability_unavailable' } }
  }
}
