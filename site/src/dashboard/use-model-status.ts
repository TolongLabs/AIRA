import { useCallback, useEffect, useRef, useState } from 'react'
import type { ModelStatus } from '../../../src/config/dashboard-types'
import { OwnerRequestError } from '@/lib/api'
import { CoreError } from '@/lib/core'
import { drawnStatus, isStatusAnswer } from '@/lib/model-answers'
import { credentialFeed } from './credential'

/** Model status for the cards (docs/trd/site.md#model-status). `read(false)` must never contact a provider.
 *  A change of `applied` drops the status of what ran before; `reload` then reads it again. Without `reload` the first
 *  read waits for `applied`, so that a status always belongs to settings that were read. */
export function useModelStatus({
  read,
  active,
  applied,
  reload = false,
  outdated
}: {
  read: (refresh: boolean) => Promise<unknown>
  active: boolean
  applied?: string
  reload?: boolean
  /** Host-managed only: a status answer came from other running settings than the shown ones. */
  outdated?: () => void
}) {
  const [status, setStatus] = useState<ModelStatus | null>(null)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  /** A refresh that met a refused credential was not sent again. */
  const [unsent, setUnsent] = useState(false)
  const generation = useRef(0)
  /** The newest refresh the owner asked for. Only its refusal is still worth telling. */
  const asked = useRef(0)
  const shown = useRef(applied)
  shown.current = applied
  const load = useCallback(
    async (refresh: boolean) => {
      const id = ++generation.current
      const mine = refresh ? ++asked.current : 0
      setLoading(true)
      // Only the standalone page reads under a credential that can change beneath it.
      const sent = reload ? credentialFeed.epoch() : null
      const until = Date.now() + 60_000
      const stop = window.setTimeout(() => {
        if (id !== generation.current) return
        generation.current++
        if (refresh) asked.current++
        setFailed(true)
        setLoading(false)
      }, 60_000)
      try {
        const next = await read(refresh)
        if (id !== generation.current || (reload && credentialFeed.epoch() !== sent)) return
        // A suspended tab can handle the answer after the deadline and before its timer.
        if (Date.now() >= until || !isStatusAnswer(next, reload)) throw new Error('invalid status answer')
        if (!reload && (next as ModelStatus).appliedAt !== shown.current) {
          setStatus({ roles: [] })
          setFailed(false)
          return outdated?.()
        }
        setStatus(next as ModelStatus)
        setFailed(false)
      } catch (error) {
        const refused = error instanceof CoreError || error instanceof OwnerRequestError ? error.status === 401 : false
        if (refresh && mine === asked.current && refused) setUnsent(true)
        // The last good answer stays.
        if (id === generation.current) setFailed(true)
      } finally {
        window.clearTimeout(stop)
        if (id === generation.current) setLoading(false)
      }
    },
    [read, reload, outdated]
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
  const on = active && (reload || applied !== undefined)
  useEffect(() => {
    if (!on) return
    void load(false)
    return () => {
      generation.current++
      setLoading(false)
    }
  }, [on, again, load])
  useEffect(
    () =>
      credentialFeed.subscribe({
        refused: () => discard(null),
        renewed: () => {
          if (on) void load(false)
        },
        replaced() {
          generation.current++
          setLoading(false)
          if (on) void load(false)
        },
        written: () => {}
      }),
    [on, load, discard]
  )
  const refresh = () => {
    setUnsent(false)
    void load(true)
  }
  return { status: drawnStatus(status, applied, reload) as ModelStatus | null, failed, loading, unsent, refresh }
}
