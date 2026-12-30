import { CoreError, type CoreHealth } from '../lib/core.js'

/** The one state an Overview card shows (docs/trd/site.md#standalone-first-run). */
export type CardState<T> =
  | { status: 'loading' }
  | { status: 'ready' | 'empty'; data: T }
  | { status: 'offline'; retry?: () => void }
  /** `address`: the core refused where the page was opened, not the credential. */
  | { status: 'denied'; address?: true }
  | { status: 'unsupported'; reason: string }

export function isDenied(error: unknown): boolean {
  return error instanceof CoreError && (error.status === 401 || error.status === 403)
}

export function isAddressRefused(error: unknown): boolean {
  return error instanceof CoreError && (error.code === 'origin_refused' || error.code === 'host_refused')
}

export const refusalText = (address: boolean | undefined) =>
  address ? 'The Core Refused This Address' : 'The Core Refused the Owner Token'

export function cardState<T>(
  read: { data?: T | null; error?: unknown },
  isEmpty: (data: T) => boolean,
  retry?: () => void
): CardState<T> {
  if (read.data !== undefined && read.data !== null)
    return { status: isEmpty(read.data) ? 'empty' : 'ready', data: read.data }
  if (!read.error) return { status: 'loading' }
  if (isAddressRefused(read.error)) return { status: 'denied', address: true }
  if (isDenied(read.error)) return { status: 'denied' }
  return retry ? { status: 'offline', retry } : { status: 'offline' }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The host summary Overview draws from. Without its service states it is a failed read; the library may be absent. */
export function hostSummary<T extends { services?: unknown; brain?: unknown }>(value: T): T | undefined {
  const services = isRecord(value) ? value.services : undefined
  const valid =
    isRecord(services) &&
    Object.values(services).every((state) => typeof state === 'string') &&
    (value.brain === undefined || isRecord(value.brain))
  return valid ? value : undefined
}

/** The stored configuration and the model that runs are two facts: files can be repaired, changed or damaged while an
 *  earlier revision answers, or while nothing does. Only both together make the model online. */
function replyModel({ configuration, roles }: CoreHealth): string {
  if (configuration === 'pending_activation') return 'changes_pending'
  if (configuration === 'invalid') return 'invalid_configuration'
  return configuration === 'configured' && roles.main?.configured ? 'active' : 'inactive'
}

/** Standalone Service Health: three units, online only when the authenticated answer proves it. */
export function standaloneUnits(health: CoreHealth): Record<string, string> {
  const unit = (online: boolean) => (online ? 'active' : 'inactive')
  return {
    'AIRA Core': unit(health.status === 'ready'),
    'Reply Model': replyModel(health),
    'WhatsApp Route': unit(health.hermes?.state === 'connected')
  }
}
