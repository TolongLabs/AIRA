import { useCallback, useEffect, useState } from 'react'
import { CoreError } from '@/lib/core'
import { createAnswerGuard } from './answer-guard'
import { credentialFeed } from './credential'

/** One core readback. A later tick keeps the last answer on screen until the next one arrives. */
export function useCoreRead<T>(read: () => Promise<T>, tick = 0) {
  const [result, setResult] = useState<{ data?: T; error?: unknown }>({})
  const [guard] = useState(() => createAnswerGuard({ readsDuringWrites: true }))
  const [renewals, setRenewals] = useState(0)
  useEffect(() => {
    const again = () => setRenewals((n) => n + 1)
    return credentialFeed.subscribe({
      refused() {
        guard.withdraw()
        setResult({ error: new CoreError(401, 'owner_token_required') })
      },
      renewed: again,
      /** What is out belongs to the old credential. What is shown stays until the fresh read answers or is refused. */
      replaced() {
        guard.withdraw()
        again()
      },
      written(changed) {
        if (changed === read) again()
      }
    })
  }, [guard, read])
  useEffect(() => {
    const current = guard.read()
    read().then(
      (data) => {
        if (current()) setResult({ data })
      },
      (error: unknown) => {
        if (current()) setResult({ error })
      }
    )
  }, [read, tick, renewals, guard])
  /** Holds back every read that a write overtakes. Once it settles, every mounted view of this read reads again.
   *  The settling call tells whether the answer still counts, and whether nothing newer was read since. */
  const write = useCallback(() => {
    const written = guard.write()
    const epoch = credentialFeed.epoch()
    return (data?: T) => {
      const latest = written()
      // An answer that outlived its credential restores nothing.
      const counts = epoch === credentialFeed.epoch()
      if (data !== undefined && counts && latest) setResult({ data })
      credentialFeed.written(read)
      return { counts, latest }
    }
  }, [guard, read])
  return { ...result, write }
}

/** A tick that advances on Retry and whenever the window regains focus. */
export function useRecheck() {
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((n) => n + 1), [])
  useEffect(() => {
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [reload])
  return [tick, reload] as const
}
