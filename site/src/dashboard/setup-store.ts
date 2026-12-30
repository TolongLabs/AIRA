import { CoreError, core, type SetupProgress } from '../lib/core.js'
import { createAnswerGuard } from './answer-guard.js'
import { credentialFeed } from './credential.js'

/* The one copy of the setup answers in this page (docs/trd/site.md#setup-progress). Every view draws from it, so that
   an answer one view asked for cannot contradict a newer one that another view read. No React. */

export interface SetupState {
  /** The newest answer, or the failure of the newest read. */
  progress?: SetupProgress
  error?: unknown
  /** Advances with each answer or failure applied. */
  version: number
  /** Completion is permanent, so it outlives a later failed or overtaken answer. Nothing else does. */
  completedBy?: 'owner' | 'existing'
  /** The credential epoch of a confirmation that is out. */
  confirming?: string
}

/** What a failed confirmation leaves to say. `latest`: nothing newer was read since it was sent. */
export interface ConfirmFailure {
  failure: unknown
  latest: boolean
}

export function createSetupStore(source: {
  read: () => Promise<SetupProgress>
  confirm: () => Promise<SetupProgress>
}) {
  let state: SetupState = { version: 0 }
  const views = new Set<() => void>()
  const guard = createAnswerGuard({ readsDuringWrites: true })

  function set(next: SetupState) {
    state = next
    for (const changed of views) changed()
  }

  function apply({ progress, error }: { progress?: SetupProgress; error?: unknown }) {
    const { completedBy: known, confirming, version } = state
    const seen = progress?.completedBy ?? (error instanceof CoreError && error.completed ? 'owner' : undefined)
    set({ progress, error, version: version + 1, completedBy: known ?? seen, confirming })
  }

  async function read() {
    const current = guard.read()
    try {
      const progress = await source.read()
      if (current()) apply({ progress })
    } catch (error) {
      if (current()) apply({ error })
    }
  }

  async function confirm(): Promise<ConfirmFailure | undefined> {
    const epoch = credentialFeed.epoch()
    if (state.confirming === epoch) return undefined
    set({ ...state, confirming: epoch })
    const settled = guard.write()
    /** An answer that outlived its credential restores and says nothing. */
    const counts = () => epoch === credentialFeed.epoch()
    let failed: ConfirmFailure | undefined
    try {
      const progress = await source.confirm()
      const latest = settled()
      if (counts() && latest) apply({ progress })
      else if (counts()) set({ ...state, completedBy: state.completedBy ?? progress.completedBy ?? undefined })
    } catch (failure) {
      const latest = settled()
      if (counts() && failure instanceof CoreError && failure.completed)
        set({ ...state, completedBy: state.completedBy ?? 'owner' })
      if (counts() && !state.completedBy) failed = { failure, latest }
    }
    if (state.confirming === epoch) set({ ...state, confirming: undefined })
    credentialFeed.written(source.read)
    return failed
  }

  const again = () => void (views.size && read())
  credentialFeed.subscribe({
    refused() {
      guard.withdraw()
      apply({ error: new CoreError(401, 'owner_token_required') })
    },
    renewed: again,
    replaced() {
      guard.withdraw()
      again()
    },
    written(changed) {
      if (changed === source.read) again()
    }
  })

  return {
    get: () => state,
    subscribe(changed: () => void): () => void {
      views.add(changed)
      return () => void views.delete(changed)
    },
    read,
    confirm
  }
}

/** The progress to draw. A completion that is known turns an answer from before it into a finished one, and leaves
 *  its milestones as they were read. */
export function setupProgress({ progress, completedBy }: SetupState): SetupProgress | undefined {
  if (progress?.state !== 'open' || !completedBy) return progress
  return { ...progress, state: 'complete', completedBy, next: null }
}

export const setupStore = createSetupStore({ read: core.setup, confirm: core.confirmSetup })
