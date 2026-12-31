import { CoreError, core, type SetupProgress } from '../lib/core.js'
import { credentialFeed } from './credential.js'

/* The one copy of the setup answers in this page (docs/trd/site.md#setup-progress). Every view draws from it, so that
   an answer one view asked for cannot contradict a newer one that another view read. No React. */

export interface SetupState {
  /** The answer, or the failure, that was asked for last of all that arrived. */
  progress?: SetupProgress
  error?: unknown
  /** When it was asked for, as `asked()` counts. A view that opened later does not show it. */
  from: number
  /** Completion is permanent and belongs to the installation: any answer the core gave proves it, whatever its order
   *  or the credential of now. Nothing else outlives a newer answer. */
  completedBy?: 'owner' | 'existing'
  /** The credential epoch of a confirmation that is out. */
  confirming?: string
  /** Why the last confirmation failed. It goes with completion and with a new confirmation. */
  failed?: unknown
}

const FAILED = 'aira-setup-confirm-failed'

/** What holds the last failed confirmation across a page load in this tab. */
type Memory = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function recall(memory: Memory | undefined): CoreError | undefined {
  try {
    const { status, code } = JSON.parse(memory?.getItem(FAILED) ?? 'null') ?? {}
    return typeof status === 'number' && typeof code === 'string' ? new CoreError(status, code) : undefined
  } catch {
    return undefined
  }
}

function remember(memory: Memory | undefined, failed: unknown) {
  try {
    if (!failed) return memory?.removeItem(FAILED)
    const { status, code } = failed instanceof CoreError ? failed : new CoreError(0, 'unknown')
    memory?.setItem(FAILED, JSON.stringify({ status, code }))
  } catch {
    // The browser refuses its storage. The failure lasts as long as the page.
  }
}

export function createSetupStore(source: {
  read: () => Promise<SetupProgress>
  confirm: () => Promise<SetupProgress>
  /** The reads that show what the milestones come from. A settled confirmation has the page repeat them. */
  evidence: readonly unknown[]
  /** The chat list, which a refused confirmation proves old. */
  chats?: unknown
  memory?: Memory
}) {
  const kept = recall(source.memory)
  let state: SetupState = { from: 0, ...(kept ? { failed: kept } : {}) }
  const views = new Set<() => void>()
  let asked = 0
  /** When the last confirmation was asked for. */
  let confirmed = 0
  /** Everything asked for up to here belongs to a credential that was refused or replaced, or is older than a refused
   *  confirmation. */
  let withdrawn = 0
  /** Reads that have not settled. */
  let out = 0

  function set(change: Partial<SetupState>) {
    state = { ...state, ...change }
    if ('failed' in change) remember(source.memory, change.failed)
    for (const changed of views) changed()
  }

  /** Takes what any answer proves, and tells whether the rest of it is newer than what is shown. */
  function learn(from: number, { progress, error }: { progress?: SetupProgress; error?: unknown }) {
    const completedBy = progress?.completedBy ?? (error instanceof CoreError && error.completed ? 'owner' : undefined)
    if (completedBy && !state.completedBy) set({ completedBy, failed: undefined })
    // Equal only for a read that was out at the refusal of a request sent before any sign-in.
    return from >= state.from && from > withdrawn
  }

  async function read() {
    const from = ++asked
    out++
    try {
      const progress = await source.read().finally(() => out--)
      if (learn(from, { progress })) set({ progress, error: undefined, from })
    } catch (error) {
      if (learn(from, { error })) set({ progress: undefined, error, from })
    }
  }

  async function confirm() {
    const epoch = credentialFeed.epoch()
    if (state.confirming === epoch) return
    set({ confirming: epoch, failed: undefined })
    const from = ++asked
    confirmed = from
    try {
      const progress = await source.confirm()
      if (learn(from, { progress })) set({ progress, error: undefined, from })
    } catch (error) {
      learn(from, { error })
      // An earlier confirmation that a new credential replaced says nothing about the last one.
      if (!state.completedBy && from === confirmed) set({ failed: error })
      if (error instanceof CoreError && error.status === 409) {
        withdrawn = Math.max(withdrawn, from)
        credentialFeed.outdated(source.chats)
      }
    }
    if (from === confirmed) set({ confirming: undefined })
    for (const reading of [source.read, ...source.evidence]) credentialFeed.written(reading)
  }

  const again = () => void (views.size && !(credentialFeed.unsigned() && out) && read())
  const close = credentialFeed.subscribe({
    refused(unsigned) {
      if (unsigned) return set({ progress: undefined, error: new CoreError(401, 'sign_in_required'), from: asked })
      withdrawn = ++asked
      set({ progress: undefined, error: new CoreError(401, 'owner_token_required'), from: ++asked })
    },
    renewed: again,
    resent(path) {
      // The confirmation that is out goes again, with the credential of now: it stays busy.
      if (path === '/api/setup/confirm' && state.confirming !== undefined) set({ confirming: credentialFeed.epoch() })
    },
    replaced() {
      if (!credentialFeed.unsigned()) withdrawn = ++asked
      again()
    },
    written(changed) {
      if (changed === source.read) again()
    }
  })

  return {
    get: () => state,
    asked: () => asked,
    subscribe(changed: () => void): () => void {
      views.add(changed)
      return () => void views.delete(changed)
    },
    read,
    confirm,
    /** Stops following the credential. The page's own store never does. */
    close
  }
}

/** The progress to draw. A completion that is known turns an answer from before it into a finished one, and leaves
 *  its milestones as they were read. */
export function setupProgress({ progress, completedBy }: SetupState): SetupProgress | undefined {
  if (progress?.state !== 'open' || !completedBy) return progress
  return { ...progress, state: 'complete', completedBy, next: null }
}

/** None where the browser refuses its storage: reading the property alone throws there. */
function tabMemory(): Storage | undefined {
  try {
    return sessionStorage
  } catch {
    return undefined
  }
}

export const setupStore = createSetupStore({
  read: core.setup,
  confirm: core.confirmSetup,
  evidence: [core.checkedChats, core.checkedHealth, core.checkedActivity, core.standaloneConfig],
  chats: core.checkedChats,
  memory: tabMemory()
})
