import type { GroupInfo } from './bridge.js'

// Whether the linked account, and a sender, are in a group now, by the bridge's own metadata
// (docs/trd/access-requests.md#runtime-connection).

/** One answer of a group is reused this long, so that a busy group cannot flood the bridge. */
const REUSE_MS = 5000
const MAX_KEPT = 1000

export type Membership = { state: 'present'; group: GroupInfo } | { state: 'out' | 'unknown' }

export interface MembershipOptions {
  group?: (address: string) => Promise<GroupInfo | undefined>
  self?: () => string[]
  monotonic?: () => number
}

/** Without the agent and device parts, as the link reads an account. */
const bare = (address: string) => address.replace(/(?:_[0-9]+)?(?::[0-9]+)?@/, '@')

export function createMembership(options: MembershipOptions) {
  const monotonic = options.monotonic ?? (() => performance.now())
  const kept = new Map<string, { at: number; answer: Promise<GroupInfo | undefined> }>()

  function lookup(address: string, fresh: boolean): Promise<GroupInfo | undefined> {
    const found = kept.get(address)
    if (!fresh && found && monotonic() - found.at < REUSE_MS) return found.answer
    const answer = Promise.resolve(options.group?.(address)).catch(() => undefined)
    kept.delete(address)
    kept.set(address, { at: monotonic(), answer })
    if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!)
    return answer
  }

  return {
    /**
     * What one answer of the bridge says. `out`: it lists others and not the account. `unknown` proves nothing: an
     * empty list or a failed request, which the pinned bridge gives while it reconnects, unreadable own addresses, or
     * a sender who is not listed.
     */
    async verify(address: string, check: { fresh?: boolean; sender?: string[] }): Promise<Membership> {
      const found = await lookup(address, check.fresh === true)
      const own = options.self?.() ?? []
      if (!found?.members.length || !own.length) return { state: 'unknown' }
      const members = new Set(found.members.map(bare))
      if (!own.some((form) => members.has(form))) return { state: 'out' }
      if (check.sender && !check.sender.some((form) => members.has(form))) return { state: 'unknown' }
      return { state: 'present', group: found }
    },
    forget(address: string): void {
      kept.delete(address)
    }
  }
}
