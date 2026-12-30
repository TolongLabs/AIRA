// What this runtime has closed stays closed until the core has taken it (docs/trd/access-requests.md#closures).
// It outlives the bridge and is held in memory alone. A scope is any string, with one entry: its newest closure wins.
// `R` is what the core has to be told.

interface Entry<R> {
  /** The number of the newest closure. Work that started under an earlier one is worth nothing. */
  latest: number
  /** The newest epoch named for this scope, and the newest one that a closure ended. */
  known: number
  closed: number
  /** The report that the core has not taken. */
  owed?: R
  /** The bridge that gave the newest closure before it was told its binding. */
  unbound?: object
}

export type Closures<R> = ReturnType<typeof createClosures<R>>

export function createClosures<R>() {
  const entries = new Map<string, Entry<R>>()
  let generation: number | undefined
  let count = 0

  function entry(scope: string): Entry<R> {
    const found = entries.get(scope) ?? { latest: 0, known: 0, closed: 0 }
    entries.set(scope, found)
    return found
  }

  return {
    /**
     * The core has ended every grant of an earlier generation, and the new one counts its epochs again. What `bridge`
     * closed before it was told this generation is of this one, and stays.
     */
    binding(next: number, bridge?: object): void {
      const ended = generation !== undefined && generation !== next
      generation = next
      for (const [scope, each] of entries) {
        const own = bridge !== undefined && each.unbound === bridge
        if (own) delete each.unbound
        if (!ended) continue
        if (own && each.owed !== undefined) each.known = each.closed = 0
        else entries.delete(scope)
      }
    },
    /** An epoch that a list or a load of the core names. */
    epoch(scope: string, epoch: number): void {
      const found = entry(scope)
      found.known = Math.max(found.known, epoch)
      // Listed while the core has not taken the closure: it is one of those that the closure ended.
      if (found.owed !== undefined) found.closed = found.known
    },
    /** Closes what is known to be open, at once. Returns the number of this closure. */
    close(scope: string, report: R, unbound?: object): number {
      const found = entry(scope)
      if (unbound) found.unbound = unbound
      else delete found.unbound
      found.latest = ++count
      found.closed = found.known
      found.owed = report
      return found.latest
    },
    /** A better report for closure `number`. False when a later closure has overtaken it. */
    amend(scope: string, number: number, report: R): boolean {
      const found = entry(scope)
      if (found.latest !== number) return false
      found.owed = report
      return true
    },
    latest: (scope: string): number => entries.get(scope)?.latest ?? 0,
    /** True while the core has not taken the closure of this scope. */
    owes: (scope: string): boolean => entries.get(scope)?.owed !== undefined,
    /** False for an epoch that a closure ended, and for every epoch while the core has not taken that. */
    allows(scope: string, epoch: number): boolean {
      const found = entries.get(scope)
      return !found || (found.owed === undefined && epoch > found.closed)
    },
    owed(): { number: number; report: R }[] {
      return [...entries.values()].flatMap((each) =>
        each.owed === undefined ? [] : [{ number: each.latest, report: each.owed }]
      )
    },
    /** The core has applied these, or knew them already. */
    taken(numbers: number[]): void {
      for (const each of entries.values()) if (numbers.includes(each.latest)) delete each.owed
    }
  }
}
