import { useCallback, useEffect, useState } from 'react'
import { CoreError } from '@/lib/core'
import { createAnswerGuard } from './answer-guard'

/* The standalone transport announces a refused owner credential before its sign-in prompt waits, and the renewed one
   after it. A host-managed installation announces neither (docs/trd/site.md#setup-progress). */
export const CREDENTIAL_REFUSED = 'aira:credential-refused'
export const CREDENTIAL_RENEWED = 'aira:credential-renewed'

/** One core readback. A later tick keeps the last answer on screen until the next one arrives. */
export function useCoreRead<T>(read: () => Promise<T>, tick = 0) {
  const [result, setResult] = useState<{ data?: T; error?: unknown }>({})
  const [guard] = useState(createAnswerGuard)
  const [renewals, setRenewals] = useState(0)
  useEffect(() => {
    function withdraw() {
      guard.write()()
      setResult({ error: new CoreError(401, 'owner_token_required') })
    }
    const renew = () => setRenewals((n) => n + 1)
    window.addEventListener(CREDENTIAL_REFUSED, withdraw)
    window.addEventListener(CREDENTIAL_RENEWED, renew)
    return () => {
      window.removeEventListener(CREDENTIAL_REFUSED, withdraw)
      window.removeEventListener(CREDENTIAL_RENEWED, renew)
    }
  }, [guard])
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
  /** Holds back every read while a write is out. Its answer, if any, replaces the readback. */
  const write = useCallback(() => {
    const written = guard.write()
    return (data?: T) => {
      written()
      if (data !== undefined) setResult({ data })
    }
  }, [guard])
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
