import { type CoreHealth, core, type StandaloneControls } from '../lib/core.js'
import { credentialFeed } from './credential.js'

/* The one copy of what health says this standalone installation can do (docs/trd/site.md#standalone-first-run). Every
   view draws from it, so two views cannot disagree. No React. */

/** What the core last said about Agents. `unread` means that every look so far has failed. */
export type StandaloneAgents = 'checking' | 'unread' | 'on' | 'missing' | 'off'

export interface CapabilityState {
  controls: StandaloneControls
  agents: StandaloneAgents
}

const NONE: StandaloneControls = {
  reportDocuments: false,
  inboundMedia: false,
  outboundPhotos: false,
  scheduler: false,
  agents: false
}

function agentsOf(health: CoreHealth): StandaloneAgents {
  if (health.capabilities?.agents === true) return 'on'
  return health.agentsReason === 'agents_transport_missing' ? 'missing' : 'off'
}

export function createCapabilityStore(source: () => Promise<CoreHealth>) {
  let state: CapabilityState = { controls: NONE, agents: 'checking' }
  const views = new Set<() => void>()
  let asked = 0
  /** The newest success and the newest failure, each by when it was asked for. */
  let answer: { from: number; health: CoreHealth } | undefined
  let failed = 0
  /** Everything asked for up to here belongs to a credential that was refused or replaced. */
  let withdrawn = 0
  /** Looks that have not settled. */
  let out = 0
  /** A page that never looked has nothing to read again, although its views are listening. */
  let looked = false

  function draw() {
    const has = answer?.health.capabilities
    // One failed look proves nothing about Agents. The other controls stay hidden until a newer look succeeds.
    const fresh = answer !== undefined && answer.from > failed
    state = {
      controls: {
        reportDocuments: fresh && has?.reportDocuments === true,
        inboundMedia: fresh && has?.inboundMedia === true,
        outboundPhotos: fresh && has?.outboundPhotos === true,
        scheduler: fresh && has?.scheduler === true,
        agents: has?.agents === true
      },
      agents: answer ? agentsOf(answer.health) : failed > withdrawn ? 'unread' : 'checking'
    }
    for (const changed of views) changed()
  }

  async function read() {
    const from = ++asked
    looked = true
    out++
    try {
      const health = await source().finally(() => out--)
      if (from <= Math.max(withdrawn, answer?.from ?? 0)) return
      answer = { from, health }
    } catch {
      if (from <= Math.max(withdrawn, failed)) return
      failed = from
    }
    draw()
  }

  function withdraw() {
    withdrawn = ++asked
    answer = undefined
    draw()
  }
  // A look from before the first sign-in is sent again with it.
  const again = () => void (views.size && looked && !(credentialFeed.unsigned() && out) && read())
  const close = credentialFeed.subscribe({
    refused(unsigned) {
      if (!unsigned) withdraw()
    },
    renewed: again,
    replaced() {
      if (!credentialFeed.unsigned()) withdraw()
      again()
    },
    written() {}
  })

  return {
    get: () => state,
    subscribe(changed: () => void): () => void {
      views.add(changed)
      return () => void views.delete(changed)
    },
    read,
    /** Stops following the credential. The page's own store never does. */
    close
  }
}

export const capabilityStore = createCapabilityStore(core.checkedHealth)
