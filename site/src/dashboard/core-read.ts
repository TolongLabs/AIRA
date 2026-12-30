import { useEffect, useState } from 'react'
import { CoreError } from '@/lib/core'
import { createAnswerGuard } from './answer-guard'
import { credentialFeed } from './credential'

/** One core readback. A later tick keeps the last answer on screen until the next one arrives. */
export function useCoreRead<T>(read: () => Promise<T>, tick = 0) {
  const [result, setResult] = useState<{ data?: T; error?: unknown }>({})
  const [guard] = useState(() => createAnswerGuard())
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
  return result
}

const rechecks = new Set<() => void>()

/** Every reading on the page again. One that is repeated alone could contradict the others. */
function recheck() {
  for (const again of rechecks) again()
}

/** A tick that advances on any Retry on the page and whenever the window regains focus. */
export function useRecheck() {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const again = () => setTick((n) => n + 1)
    rechecks.add(again)
    window.addEventListener('focus', again)
    return () => {
      rechecks.delete(again)
      window.removeEventListener('focus', again)
    }
  }, [])
  return [tick, recheck] as const
}
