import { AgentError } from './types.js'

/** One instance per listener. Keys are verified connection ids, never bearer secrets. */
export class AgentLimits {
  private readonly calls = new Map<string, number[]>()
  private readonly waits = new Map<string, Map<string, symbol>>()
  private total = 0
  private sweepAt = 0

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

  wait(key: string, session: string): () => void {
    const sessions = this.waits.get(key) ?? new Map<string, symbol>()
    if (!sessions.has(session)) {
      if (sessions.size >= 10 || this.total >= 100) throw new AgentError('slow_down', 'Wait limit reached.', 1)
      this.total++
    }
    // The service wakes the previous waiter. Its finally must leave the replacement counted.
    const slot = Symbol()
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
