import { useState } from 'react'
import { Button } from '@/components/ui'
import { core, type CoreChat, CoreError, reasonText } from '@/lib/core'
import { toast } from '@/lib/hooks'
import { isAddressRefused, isDenied, refusalText } from './card-state'
import { credentialFeed } from './credential'
import { useCoreRead, useRecheck } from './core-read'
import { dashboardHref } from './navigation'
import { confirmFailure, setupAction, setupSteps } from './setup-progress'

// Completion is permanent, so once seen it outlives a later failed read. Nothing else from an old answer does.
let completionSeen = false

export function useSetup() {
  const [tick, reload] = useRecheck()
  const { data: progress, error, write } = useCoreRead(core.setup, tick)
  // A confirmation holds its control only under the credential it was sent with.
  const [out, setOut] = useState<{ epoch: string }>()
  if (progress?.state === 'complete' || (error instanceof CoreError && error.completed)) completionSeen = true
  async function confirm() {
    const mine = { epoch: credentialFeed.epoch() }
    setOut(mine)
    const written = write()
    try {
      const answer = await core.confirmSetup()
      if (written(answer).counts && answer.state === 'complete') completionSeen = true
    } catch (failure) {
      const reason = isAddressRefused(failure) ? refusalText(true) : reasonText(failure)
      const text = confirmFailure(written(), completionSeen, reason)
      if (text) toast(text, false)
    } finally {
      setOut((held) => (held === mine ? undefined : held))
    }
  }
  return {
    progress,
    error,
    completed: completionSeen,
    tick,
    reload,
    confirm,
    busy: out?.epoch === credentialFeed.epoch()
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
