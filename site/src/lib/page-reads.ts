/** One of the page's reads as it stands. `read` numbers the latest success and `settled` the latest to settle either
 *  way; `error` is a failure newer than that success. */
export interface ReadsState<T> {
  data?: T
  error?: string
  loading: boolean
  read: number
  settled: number
}

export const unreadState = { loading: true, read: 0, settled: 0 }

/** Numbers the reads of one resource and orders their answers. No React, so a test can settle them in any order. */
export function pageReads<T>(
  fetcher: () => Promise<T>,
  publish: (next: ReadsState<T>) => void,
  describe: (error: unknown) => string,
  /** Drops every answer but that of the read that started last, as a host-managed page does. */
  latestOnly = false
) {
  let state: ReadsState<T> = unreadState
  let started = 0
  let out = 0
  const apply = (next: ReadsState<T>) => {
    state = next
    publish(next)
  }
  return {
    started: () => started,
    /** Reads now, applies the answer and also returns it. */
    async reread(): Promise<{ n: number; data: T }> {
      const n = ++started
      out++
      apply({ ...state, loading: true })
      try {
        const data = await fetcher()
        const loading = --out > 0
        if (latestOnly) {
          if (n === started) apply({ data, loading: false, read: n, settled: n })
        }
        // A success newer than the last one counts, even when a newer read has already failed.
        else if (n <= state.read) apply({ ...state, loading })
        else if (n > state.settled) apply({ data, loading, read: n, settled: n })
        else apply({ ...state, data, loading, read: n })
        return { n, data }
      } catch (error) {
        const loading = --out > 0
        if (latestOnly) {
          if (n === started) apply({ ...state, error: describe(error), loading: false, settled: n })
        } else if (n <= state.settled) apply({ ...state, loading })
        else apply({ ...state, error: describe(error), loading, settled: n })
        throw error
      }
    }
  }
}
