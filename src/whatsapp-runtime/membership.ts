import type { GroupInfo } from './bridge.js'

// Whether the linked account, and a sender, are in a group now, by the bridge's own metadata
// (docs/trd/access-requests.md#runtime-connection).

/** One answer of a group is reused this long, so that a busy group cannot flood the bridge. */
const REUSE_MS = 5000
const MAX_KEPT = 1000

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
    /** The group, only when it lists the account and, when asked, one of the sender's forms. */
    async verify(address: string, check: { fresh?: boolean; sender?: string[] }): Promise<GroupInfo | undefined> {
      const found = await lookup(address, check.fresh === true)
      const members = new Set(found?.members.map(bare))
      if (!options.self?.().some((own) => members.has(own))) return undefined
      if (check.sender && !check.sender.some((form) => members.has(form))) return undefined
      return found
    },
    /**
     * True when the last answer lists others and not the account. An empty list or a failed request says nothing:
     * the pinned bridge gives one while it reconnects.
     */
    async left(address: string): Promise<boolean> {
      const found = await lookup(address, false)
      const own = options.self?.() ?? []
      if (!found?.members.length || !own.length) return false
      const members = new Set(found.members.map(bare))
      return !own.some((form) => members.has(form))
    },
    forget(address: string): void {
      kept.delete(address)
    }
  }
}
