import { useCallback, useEffect, useState } from 'react'

/** One core readback. A later tick keeps the last answer on screen until the next one arrives. */
export function useCoreRead<T>(read: () => Promise<T>, tick = 0) {
  const [result, setResult] = useState<{ data?: T; error?: unknown }>({})
  useEffect(() => {
    let live = true
    read().then(
      (data) => {
        if (live) setResult({ data })
      },
      (error: unknown) => {
        if (live) setResult({ error })
      }
    )
    return () => {
      live = false
    }
  }, [read, tick])
  return result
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
