import { useEffect, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui'
import { type CoreChat, reasonText } from '@/lib/core'
import { toast } from '@/lib/hooks'
import { isAddressRefused, isDenied, refusalText } from './card-state'
import { credentialFeed } from './credential'
import { useRecheck } from './core-read'
import { dashboardHref } from './navigation'
import { setupAction, setupSteps } from './setup-progress'
import { setupProgress, setupStore } from './setup-store'

export function useSetup() {
  const [tick, reload] = useRecheck()
  const state = useSyncExternalStore(setupStore.subscribe, setupStore.get)
  // A view shows what was read since it opened, and never an older answer as if it were current.
  const [opened] = useState(() => setupStore.get().version)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new tick asks again
  useEffect(() => void setupStore.read(), [tick])
  const fresh = state.version > opened
  async function confirm() {
    const failed = await setupStore.confirm()
    if (!failed) return
    const { failure, latest } = failed
    const reason = isAddressRefused(failure) ? refusalText(true) : reasonText(failure)
    // The reason describes the page as it was sent from, so a newer read leaves only the open question.
    toast(latest ? reason : 'That confirmation may not have been recorded. Check the setup steps.', false)
  }
  return {
    progress: fresh ? setupProgress(state) : undefined,
    error: fresh ? state.error : undefined,
    completed: state.completedBy !== undefined,
    tick,
    reload,
    confirm,
    busy: state.confirming === credentialFeed.epoch()
  }
}

export function SetupUnavailable({ error, reload }: { error: unknown; reload: () => void }) {
  const address = isAddressRefused(error)
  return (
    <>
      <div role="alert">
        <strong>{isDenied(error) ? refusalText(address) : 'Setup Progress Unavailable'}</strong>
        {(address || !isDenied(error)) && <p>{reasonText(error)}</p>}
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
export function SetupStrip({ chats }: { chats: CoreChat[] | undefined }) {
  const setup = useSetup()
  const { progress, error } = setup
  if (setup.completed || (!progress && !error)) return null
  const steps = progress ? setupSteps(progress) : []
  return (
    <section className="setup-strip" aria-label="Setup">
      {progress ? (
        <>
          <strong>
            {steps.filter((step) => step.done).length} of {steps.length} Steps Done
          </strong>
          <p>{setupAction(progress, !chats?.length)}</p>
          <SetupControl setup={setup} />
        </>
      ) : (
        <SetupUnavailable error={error} reload={setup.reload} />
      )}
    </section>
  )
}
