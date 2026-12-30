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
  /** Completion is permanent and belongs to the installation: any answer the core gave proves it, whatever its order
   *  or the credential of now. Nothing else outlives a newer answer. */
  completedBy?: 'owner' | 'existing'
  /** The credential epoch of a confirmation that is out. */
  confirming?: string
  /** Why the last confirmation failed. It goes with completion, a new confirmation and its credential. */
  failed?: unknown
}

export function createSetupStore(source: {
  read: () => Promise<SetupProgress>
  confirm: () => Promise<SetupProgress>
}) {
  let state: SetupState = { version: 0 }
  const views = new Set<() => void>()
  const guard = createAnswerGuard({ readsDuringWrites: true })

  function set(change: Partial<SetupState>) {
    state = { ...state, ...change }
    for (const changed of views) changed()
  }
  const apply = (progress?: SetupProgress, error?: unknown) => set({ progress, error, version: state.version + 1 })

  function learn({ progress, error }: { progress?: SetupProgress; error?: unknown }) {
    const completedBy = progress?.completedBy ?? (error instanceof CoreError && error.completed ? 'owner' : undefined)
    if (completedBy && !state.completedBy) set({ completedBy, failed: undefined })
  }

  async function read() {
    const current = guard.read()
    try {
      const progress = await source.read()
      learn({ progress })
      if (current()) apply(progress)
    } catch (error) {
      learn({ error })
      if (current()) apply(undefined, error)
    }
  }

  async function confirm() {
    const epoch = credentialFeed.epoch()
    if (state.confirming === epoch) return
    set({ confirming: epoch, failed: undefined })
    const settled = guard.write()
    /** The milestones and the failure of an answer that outlived its credential are not shown. */
    const counts = () => epoch === credentialFeed.epoch()
    try {
      const progress = await source.confirm()
      learn({ progress })
      if (settled() && counts()) apply(progress)
    } catch (error) {
      settled()
      learn({ error })
      if (counts() && !state.completedBy) set({ failed: error })
    }
    if (state.confirming === epoch) set({ confirming: undefined })
    credentialFeed.written(source.read)
  }

  const again = () => void (views.size && read())
  credentialFeed.subscribe({
    refused() {
      guard.withdraw()
      set({ failed: undefined })
      apply(undefined, new CoreError(401, 'owner_token_required'))
    },
    renewed: again,
    replaced() {
      guard.withdraw()
      set({ failed: undefined })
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
