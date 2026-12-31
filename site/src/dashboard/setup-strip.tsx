import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui'
import { toast } from '@/lib/hooks'
import { type CoreChat, CoreError, type StandaloneConfiguration } from '@/lib/core'
import { failureText, isAddressRefused, isDenied, isSignInNeeded, refusalText } from './card-state'
import { credentialFeed } from './credential'
import { useRecheck } from './core-read'
import { Loading } from './loading'
import { dashboardHref } from './navigation'
import { setupAction, setupSteps } from './setup-progress'
import { setupProgress, setupStore } from './setup-store'

export function useSetup() {
  const [tick, reload] = useRecheck()
  const state = useSyncExternalStore(setupStore.subscribe, setupStore.get)
  // A view shows what was asked for since it opened, and never an older answer as if it were current.
  const [opened] = useState(setupStore.asked)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new tick asks again
  useEffect(() => void setupStore.read(), [tick])
  const fresh = state.from > opened
  return {
    progress: fresh ? setupProgress(state) : undefined,
    error: fresh ? state.error : undefined,
    completed: state.completedBy !== undefined,
    tick,
    reload,
    confirm: setupStore.confirm,
    failed: state.failed,
    busy: state.confirming === credentialFeed.epoch()
  }
}

export function SetupUnavailable({ error, reload }: { error: unknown; reload: () => void }) {
  const address = isAddressRefused(error)
  return (
    <>
      <div role="alert">
        <strong>{isDenied(error) ? refusalText(address, isSignInNeeded(error)) : 'Setup Progress Unavailable'}</strong>
        {(address || !isDenied(error)) && <p>{failureText(error)}</p>}
      </div>
      <Button size="sm" variant="outline" onClick={reload}>
        Retry
      </Button>
    </>
  )
}

/** Worded about the past, so that it stays true whatever a later read shows. */
export function ConfirmFailure({ failure }: { failure: unknown }) {
  if (!failure) return null
  const refused = failure instanceof CoreError && failure.status >= 400 && failure.status < 500
  return (
    <p role="alert" className="m-0">
      {isAddressRefused(failure)
        ? refusalText(true)
        : refused
          ? 'The core did not accept that confirmation. Check the setup steps.'
          : 'That confirmation may not have been recorded. Check the setup steps.'}
    </p>
  )
}

/** The control that was pressed leaves with the strip, so the outcome is said and the focus moves to the page. */
async function confirmReceived(confirm: () => Promise<void>) {
  await confirm()
  if (!setupStore.get().completedBy) return
  toast('Setup Is Complete.')
  document.getElementById('workspace')?.focus({ preventScroll: true })
}

export function SetupControl({ setup }: { setup: ReturnType<typeof useSetup> }) {
  const next = setup.progress?.next
  if (next === 'confirm')
    return (
      <Button size="sm" variant="primary" disabled={setup.busy} onClick={() => void confirmReceived(setup.confirm)}>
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
export function SetupStrip({
  chats,
  configuration
}: {
  chats: CoreChat[] | undefined
  configuration: StandaloneConfiguration | undefined
}) {
  const setup = useSetup()
  const { progress, error, failed, reload } = setup
  // The progress and the chat list are read apart. When they disagree, both are read once more.
  const disagree = !!progress && !!chats && progress.milestones.chat !== chats.some((chat) => chat.status === 'active')
  const rechecked = useRef(false)
  useEffect(() => {
    if (!disagree || rechecked.current) return
    rechecked.current = true
    reload()
  }, [disagree, reload])
  // Set once this view has drawn the strip.
  const drawn = useRef(false)
  // The mark says which answer leaves no strip, for the browser tests, and whether a strip was there before.
  if (setup.completed || (!progress && !error && !failed))
    return (
      <div
        hidden
        data-setup={setup.completed ? 'complete' : 'loading'}
        data-strip-left={drawn.current ? '' : undefined}
      />
    )
  drawn.current = true
  const steps = progress ? setupSteps(progress) : []
  return (
    <section className="setup-strip" aria-label="Setup">
      {progress ? (
        <>
          <span className="setup-meter" aria-hidden="true">
            {steps.map((step) => (
              <span key={step.label} data-done={step.done || undefined} />
            ))}
          </span>
          <strong>
            {steps.filter((step) => step.done).length} of {steps.length} Steps Done
          </strong>
          <p>{setupAction(progress, !chats?.length, { chats, configuration })}</p>
          <SetupControl setup={setup} />
        </>
      ) : error ? (
        <SetupUnavailable error={error} reload={setup.reload} />
      ) : (
        <Loading>Loading setup progress…</Loading>
      )}
      <ConfirmFailure failure={failed} />
    </section>
  )
}
