/* The answers of the access owner routes (docs/trd/access-requests.md#owner-decisions), checked whole. A
   malformed or truncated success gives undefined, never an empty list and never a success. */

const STATES = ['requested', 'activating', 'active', 'revoked', 'declined', 'blocked', 'unblocked', 'expired'] as const
const RESULTS = {
  approve: 'active',
  decline: 'declined',
  block: 'blocked',
  unblock: 'unblocked',
  revoke: 'revoked'
} as const

export type AccessState = (typeof STATES)[number]
export type AccessAction = keyof typeof RESULTS

export interface AccessRow {
  requestId: string
  kind: 'dm' | 'group'
  identity: { name: string | null; address: string | null; verified: boolean }
  firstSeen: string
  lastSeen: string
  expiresAt: string | null
  state: AccessState
  nonce: string
  /** A group while the runtime does not support groups. */
  unavailable?: boolean
  /** Why an approval ended, where the owner has to be told. */
  reason?: 'membership_unverified'
  chatId?: string
}

export interface AccessList {
  policyRevision: string
  requests: AccessRow[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown) => typeof value === 'string' && value !== ''
const time = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value))

function accessRow(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.identity)) return false
  const { name, address, verified } = value.identity
  // A direct chat's address is a number or a LID, and only a number can be verified. A group's is its group id.
  const form = value.kind === 'group' ? /^\d{5,20}(-\d{5,20})?@g\.us$/ : /^\d{5,20}@(s\.whatsapp\.net|lid)$/
  const known = address === null || (typeof address === 'string' && form.test(address))
  return (
    typeof value.requestId === 'string' &&
    /^[A-Za-z0-9_-]{1,64}$/.test(value.requestId) &&
    (value.kind === 'dm' || value.kind === 'group') &&
    (name === null || typeof name === 'string') &&
    known &&
    typeof verified === 'boolean' &&
    (!verified || value.kind !== 'dm' || (typeof address === 'string' && address.endsWith('@s.whatsapp.net'))) &&
    time(value.firstSeen) &&
    time(value.lastSeen) &&
    (value.expiresAt === null || time(value.expiresAt)) &&
    STATES.includes(value.state as AccessState) &&
    text(value.nonce) &&
    (value.unavailable === undefined || typeof value.unavailable === 'boolean') &&
    (value.reason === undefined || value.reason === 'membership_unverified') &&
    (value.chatId === undefined || text(value.chatId))
  )
}

export function accessList(value: unknown): AccessList | undefined {
  if (!isRecord(value) || !text(value.policyRevision) || !Array.isArray(value.requests)) return undefined
  if (!value.requests.every(accessRow)) return undefined
  const rows = value.requests as AccessRow[]
  return new Set(rows.map((row) => row.requestId)).size === rows.length ? (value as unknown as AccessList) : undefined
}

export function accessAnswer(action: AccessAction, value: unknown): { state: AccessState } | undefined {
  if (!isRecord(value) || value.state !== RESULTS[action]) return undefined
  if (action === 'approve' && !text(value.chatId)) return undefined
  return { state: RESULTS[action] }
}
