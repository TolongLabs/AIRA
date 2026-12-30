import { useEffect, useState } from 'react'
import { Button } from '@/components/ui'
import { core, reasonText, type SetupProgress } from '@/lib/core'
import { toast } from '@/lib/hooks'
import { isDenied } from './card-state'
import { useCoreRead, useRecheck } from './core-read'
import { dashboardHref } from './navigation'
import { latestProgress, setupAction, setupSteps } from './setup-progress'

export function useSetup() {
  const [tick, reload] = useRecheck()
  const read = useCoreRead(core.setup, tick)
  const chats = useCoreRead(core.chats, tick)
  const [answer, setAnswer] = useState<SetupProgress>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const next = read.data
    if (next) setAnswer((previous) => latestProgress(previous, next))
  }, [read.data])
  async function confirm() {
    setBusy(true)
    try {
      const next = await core.confirmSetup()
      setAnswer((previous) => latestProgress(previous, next))
    } catch (error) {
      toast(reasonText(error), false)
      reload()
    } finally {
      setBusy(false)
    }
  }
  const complete = answer?.state === 'complete'
  const error = complete ? undefined : read.error
  const progress = error ? undefined : answer
  const action = progress ? setupAction(progress, chats.data?.chats.length === 0) : ''
  return { progress, error, action, reload, confirm, busy }
}

export function SetupUnavailable({ error, reload }: { error: unknown; reload: () => void }) {
  return (
    <>
      <div role="alert">
        <strong>{isDenied(error) ? 'The Core Refused the Owner Token' : 'Setup Progress Unavailable'}</strong>
        {!isDenied(error) && <p>{reasonText(error)}</p>}
      </div>
      <Button size="sm" variant="outline" onClick={reload}>
        Retry
      </Button>
    </>
  )
}

export function SetupControl({ setup }: { setup: ReturnType<typeof useSetup> }) {
  const next = setup.progress?.next
  if (next === 'confirm')
    return (
      <Button size="sm" variant="primary" disabled={setup.busy} onClick={() => void setup.confirm()}>
        I received the reply
      </Button>
    )
  const step = setup.progress && setupSteps(setup.progress)[['model', 'whatsapp', 'chat', 'reply'].indexOf(next ?? '')]
  if (!step?.path) return null
  return (
    <Button asChild size="sm" variant="primary">
      <a href={dashboardHref(step.path)}>{step.link}</a>
    </Button>
  )
}

/** The only setup element on Overview. It leaves once the owner confirms a reply. */
export function SetupStrip() {
  const setup = useSetup()
  const { progress, error } = setup
  if (progress?.state === 'complete' || (!progress && !error)) return null
  const steps = progress ? setupSteps(progress) : []
  return (
    <section className="setup-strip" aria-label="Setup">
      {progress ? (
        <>
          <strong>
            {steps.filter((step) => step.done).length} of {steps.length} Steps Done
          </strong>
          <p>{setup.action}</p>
          <SetupControl setup={setup} />
        </>
      ) : (
        <SetupUnavailable error={error} reload={setup.reload} />
      )}
    </section>
  )
}
