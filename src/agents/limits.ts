import { AgentError } from './types.js'

interface LegacyWait {
  id: string | number
  cancel: () => void
}

/** One instance per listener. Keys are verified connection ids, never bearer secrets. */
export class AgentLimits {
  private readonly calls = new Map<string, number[]>()
  private readonly waits = new Map<string, Map<string, { legacy?: LegacyWait }>>()
  private total = 0
  private sweepAt = 0
  private left: { address: string; at: number }[] = []

  /** For the route without a login: 10 a minute for each address and 60 in total. Only an admitted call counts. */
  admitLeave(address: string, now: number): boolean {
    this.left = this.left.filter(({ at }) => at > now - 60_000)
    if (this.left.length >= 60 || this.left.filter((call) => call.address === address).length >= 10) return false
    this.left.push({ address, at: now })
    return true
  }

  retryAfter(key: string, now: number): number {
    const cutoff = now - 60_000
    if (now >= this.sweepAt) {
      for (const [id, times] of this.calls) {
        if ((times.at(-1) ?? 0) <= cutoff) this.calls.delete(id)
      }
      this.sweepAt = now + 60_000
    }
    const times = (this.calls.get(key) ?? []).filter((time) => time > cutoff)
    if (times.length >= 60) return Math.ceil(((times[0] ?? now) - cutoff) / 1000)
    times.push(now)
    this.calls.set(key, times)
    return 0
  }

  cancel(key: string, id: string | number) {
    const sessions = this.waits.get(key)
    if (!sessions) return
    // Legacy processes sharing a grant may reuse a request id. Wake all matches without consuming a message.
    for (const { legacy } of sessions.values()) if (legacy?.id === id) legacy.cancel()
  }

  wait(key: string, session: string, legacy?: LegacyWait): () => void {
    const sessions = this.waits.get(key) ?? new Map<string, { legacy?: LegacyWait }>()
    if (!sessions.has(session)) {
      if (sessions.size >= 10 || this.total >= 100) throw new AgentError('slow_down', 'Wait limit reached.', 1)
      this.total++
    }
    // The service wakes the previous waiter. Its finally must leave the replacement counted.
    const slot = { legacy }
    sessions.set(session, slot)
    this.waits.set(key, sessions)
    return () => {
      if (sessions.get(session) !== slot) return
      sessions.delete(session)
      this.total--
      if (!sessions.size) this.waits.delete(key)
    }
  }
}
