import { CoreError, type CoreHealth, reasonText, type WhatsAppView } from '../lib/core.js'

/** The one state an Overview card shows (docs/trd/site.md#standalone-first-run). */
export type CardState<T> =
  | { status: 'loading' }
  | { status: 'ready' | 'empty'; data: T }
  | { status: 'offline'; retry?: () => void }
  /** `address`: the core refused where the page was opened, not the credential. */
  /** `signIn`: no owner token had been given yet. */
  | { status: 'denied'; address?: true; signIn?: true }
  | { status: 'unsupported'; reason: string }

export function isDenied(error: unknown): boolean {
  return error instanceof CoreError && (error.status === 401 || error.status === 403)
}

export type FailureKind = 'credential' | 'address' | 'damage' | 'waiting' | 'other'

/** Asked before any reason is read: a 401 is the credential and every 403 the address, whatever they name. */
export function failureKind(error: unknown): FailureKind {
  if (!(error instanceof CoreError)) return 'other'
  if (error.status === 401) return 'credential'
  if (error.status === 403) return 'address'
  if (error.code === 'whatsapp_unavailable') return 'damage'
  return error.code === 'code_pending' || error.code === 'code_expired' ? 'waiting' : 'other'
}

export function isAddressRefused(error: unknown): boolean {
  return failureKind(error) === 'address'
}

/** The reason in words. A 403 with a reason this page does not know is still the address. */
export function failureText(error: unknown): string {
  const named = error instanceof CoreError && ['origin_refused', 'host_refused'].includes(error.code)
  return reasonText(isAddressRefused(error) && !named ? new CoreError(403, 'http_403') : error)
}

export const isSignInNeeded = (error: unknown) => error instanceof CoreError && error.code === 'sign_in_required'

export const refusalText = (address: boolean | undefined, signIn?: boolean) =>
  address ? 'The Core Refused This Address' : signIn ? 'Sign In Required' : 'The Core Refused the Owner Token'

export function cardState<T>(
  read: { data?: T | null; error?: unknown },
  isEmpty: (data: T) => boolean,
  retry?: () => void
): CardState<T> {
  if (read.data !== undefined && read.data !== null)
    return { status: isEmpty(read.data) ? 'empty' : 'ready', data: read.data }
  if (!read.error) return { status: 'loading' }
  if (isAddressRefused(read.error)) return { status: 'denied', address: true }
  if (isDenied(read.error))
    return isSignInNeeded(read.error) ? { status: 'denied', signIn: true } : { status: 'denied' }
  return retry ? { status: 'offline', retry } : { status: 'offline' }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The host summary Overview draws from. Without its service states it is a failed read; the library may be absent. */
export function hostSummary<T extends { services?: unknown; brain?: unknown }>(value: T): T | undefined {
  const services = isRecord(value) ? value.services : undefined
  const counts = (library: unknown) =>
    isRecord(library) && Object.values(library).every((n) => Number.isSafeInteger(n) && (n as number) >= 0)
  const valid =
    isRecord(services) &&
    Object.values(services).every((state) => typeof state === 'string' && state.trim() !== '') &&
    (value.brain === undefined || counts(value.brain))
  return valid ? value : undefined
}

/** Whether open breakers stop the loaded main model and leave no fallback to answer. */
function breakersStop({ main, fallback }: CoreHealth['roles']): boolean {
  const canAnswer = (role?: { configured: boolean; breakerOpen: boolean }) => !!role?.configured && !role.breakerOpen
  return !!main?.configured && !canAnswer(main) && !canAnswer(fallback)
}

/** What is stored and what can answer are separate facts, so the first match of the contract's table decides. */
function replyModel({ configuration, repliesBlocked, roles }: CoreHealth): string {
  if (configuration === 'pending_activation') return 'changes_pending'
  if (configuration === 'invalid') return 'invalid_configuration'
  if (!roles.main?.configured) return 'inactive'
  if (repliesBlocked === 'budget_reached') return repliesBlocked
  if (breakersStop(roles)) return 'breaker_open'
  return configuration === 'configured' ? 'active' : 'setup_required'
}

function core({ status, repliesBlocked }: CoreHealth): string {
  if (status !== 'ready') return 'inactive'
  return repliesBlocked === 'storage_failing' || repliesBlocked === 'no_characters' ? repliesBlocked : 'active'
}

/** The words for a unit's state, the same on every page. */
export const unitLabel = (state: string): string =>
  state === 'active' ? 'Online' : state.replace(/[-_]/g, ' ').replace(/\b\w/g, (first) => first.toUpperCase())

/** What stops every reply of an attached chatbot, if anything does, whatever is stored for the next model. */
export function replyStop({ status, repliesBlocked, roles }: CoreHealth): string | undefined {
  if (status !== 'ready') return undefined
  return repliesBlocked ?? (breakersStop(roles) ? 'breaker_open' : undefined)
}

/** What the standalone Service Health card is drawn from. The units wait for both reads. */
export function healthRead(
  health: { data?: CoreHealth; error?: unknown },
  runtime: { data?: Pick<WhatsAppView, 'state' | 'online'>; error?: unknown }
): { data?: Record<string, string>; error?: unknown } {
  // A refused address is the whole card's: its other units would say that the page is fine where it was opened.
  if (isAddressRefused(runtime.error)) return { error: runtime.error }
  const data = health.data && (runtime.data || runtime.error) ? standaloneUnits(health.data, runtime) : undefined
  return { data, error: health.error }
}

/** A route receipt that opens nothing is named, unless the managed runtime answers instead. */
function route(
  { hermes }: CoreHealth,
  runtime: { data?: Pick<WhatsAppView, 'state' | 'online'>; error?: unknown }
): string {
  if (hermes?.state === 'connected' || (runtime.data?.state === 'ready' && runtime.data.online)) return 'active'
  if (hermes?.state === 'invalid') return 'invalid_route_receipt'
  if (hermes?.state === 'unsupported') return 'unsupported_adapter'
  return runtime.error ? 'unavailable' : 'inactive'
}

/** Standalone Service Health: three units, online only when the authenticated answer proves it. */
export function standaloneUnits(
  health: CoreHealth,
  runtime: { data?: Pick<WhatsAppView, 'state' | 'online'>; error?: unknown } = {}
): Record<string, string> {
  return {
    'AIRA Core': core(health),
    'Reply Model': replyModel(health),
    'WhatsApp Route': route(health, runtime)
  }
}
