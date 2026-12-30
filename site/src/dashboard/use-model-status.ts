import { useCallback, useEffect, useRef, useState } from 'react'
import type { ModelStatus } from '../../../src/config/dashboard-types'
import { isStatusAnswer } from '@/lib/model-answers'
import { credentialFeed } from './credential'

/** Model status for the cards (docs/trd/site.md#model-status). `read(false)` must never contact a provider.
 *  A change of `applied` drops the status of what ran before; `reload` then reads it again. */
export function useModelStatus({
  read,
  active,
  applied,
  reload = false
}: {
  read: (refresh: boolean) => Promise<unknown>
  active: boolean
  applied?: string
  reload?: boolean
}) {
  const [status, setStatus] = useState<ModelStatus | null>(null)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const generation = useRef(0)
  const load = useCallback(
    async (refresh: boolean) => {
      const id = ++generation.current
      setLoading(true)
      try {
        const next = await read(refresh)
        if (id !== generation.current) return
        if (!isStatusAnswer(next)) throw new Error('invalid status answer')
        setStatus(next as ModelStatus)
        setFailed(false)
      } catch {
        // The last good answer stays.
        if (id === generation.current) setFailed(true)
      } finally {
        if (id === generation.current) setLoading(false)
      }
    },
    [read]
  )
  const discard = useCallback((next: ModelStatus | null) => {
    generation.current++
    setStatus(next)
    setFailed(false)
    setLoading(false)
  }, [])
  const known = useRef(applied)
  useEffect(() => {
    if (applied === undefined) return
    const before = known.current
    known.current = applied
    // Without a new read, no status line stands for the dropped one.
    if (before !== undefined && before !== applied) discard(reload ? null : { roles: [] })
  }, [applied, reload, discard])
  const again = reload ? applied : undefined
  useEffect(() => {
    if (!active) return
    void load(false)
    return () => {
      generation.current++
      setLoading(false)
    }
  }, [active, again, load])
  useEffect(
    () =>
      credentialFeed.subscribe({
        refused: () => discard(null),
        renewed: () => {
          if (active) void load(false)
        },
        written: () => {}
      }),
    [active, load, discard]
  )
  return { status, failed, loading, refresh: () => void load(true) }
}
