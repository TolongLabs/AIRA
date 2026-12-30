import type { HostSettingsSnapshot } from '../../../src/config/dashboard-types.js'

/** An Apply on a host-managed installation (docs/trd/dashboard-state.md): the revision it is for, and when the page
 *  stops waiting for the host's next word. */
export interface HostApply {
  revision: string
  until: number
}

const LIMIT = 60_000
export const startHostApply = (revision: string, now: number): HostApply => ({ revision, until: now + LIMIT })

/** How long to wait before the next look at the host: never past the deadline. */
export const nextLook = (apply: HostApply, now: number, pause = 2000): number =>
  Math.max(0, Math.min(pause, apply.until - now))

/** What a settings read, or its failure, means for the Apply: how it ended, or what to wait for. */
export function followHost(
  apply: HostApply,
  next: Pick<HostSettingsSnapshot, 'state' | 'revision'> | undefined,
  now: number
): HostApply | 'active' | 'restored' | 'failed' | 'replaced' | 'silent' {
  // First of all: an answer that a suspended tab handles after the deadline proves nothing.
  if (now >= apply.until) return 'silent'
  if (!next) return apply
  if (next.state === 'applying') return { ...apply, until: now + LIMIT }
  if (next.state === 'restored' || next.state === 'failed') return next.state
  if (next.revision !== apply.revision) return 'replaced'
  return next.state === 'current' ? 'active' : apply
}
