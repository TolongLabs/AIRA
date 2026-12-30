import { useCallback, useEffect, useRef, useState } from 'react'
import type { ModelStatus } from '../../../src/config/dashboard-types'
import { get } from '@/lib/api'

/** Model status for the cards (docs/trd/site.md#model-status). Opening the page reads the cached answer; only
 *  `refresh` asks for a live check. A new `revision` drops the status of the models that ran before. */
export function useModelStatus(active: boolean, revision = '') {
  const [status, setStatus] = useState<ModelStatus | null>(null)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const generation = useRef(0)
  const load = useCallback(async (refresh: boolean) => {
    const id = ++generation.current
    setLoading(true)
    try {
      const next = await get<ModelStatus>('/api/core/model-status' + (refresh ? '?refresh=1' : ''))
      if (id !== generation.current) return
      setStatus(next)
      setFailed(false)
    } catch {
      // The last good answer stays.
      if (id === generation.current) setFailed(true)
    } finally {
      if (id === generation.current) setLoading(false)
    }
  }, [])
  useEffect(() => {
    setStatus(null)
    setFailed(false)
  }, [revision])
  useEffect(() => {
    if (!active) return
    void load(false)
    return () => {
      generation.current++
      setLoading(false)
    }
  }, [active, revision, load])
  return { status, failed, loading, refresh: () => void load(true) }
}
