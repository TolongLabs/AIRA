import { useEffect, useState } from 'react'
import { core, type StandaloneControls } from '@/lib/core'

const unavailable: StandaloneControls = {
  reportDocuments: false,
  inboundMedia: false,
  outboundPhotos: false,
  scheduler: false,
  agents: false
}

/** Read only authenticated owner health; old or unreachable cores keep the control hidden. */
export function useStandaloneCapabilities(standalone: boolean): StandaloneControls {
  const [available, setAvailable] = useState(unavailable)
  useEffect(() => {
    if (!standalone) return
    let live = true
    let generation = 0
    const refresh = () => {
      const current = ++generation
      void core.health().then(
        (health) => {
          if (live && current === generation)
            setAvailable(
              health.installationMode === 'standalone'
                ? {
                    reportDocuments: health.capabilities?.reportDocuments === true,
                    inboundMedia: health.capabilities?.inboundMedia === true,
                    outboundPhotos: health.capabilities?.outboundPhotos === true,
                    scheduler: health.capabilities?.scheduler === true,
                    agents: health.capabilities?.agents === true
                  }
                : unavailable
            )
        },
        () => {
          if (live && current === generation) setAvailable(unavailable)
        }
      )
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      live = false
      window.removeEventListener('focus', refresh)
    }
  }, [standalone])
  return standalone ? available : unavailable
}

/** What the core last said about Agents. `unread` means that no look at health has succeeded yet. */
export type StandaloneAgents = 'checking' | 'unread' | 'on' | 'missing' | 'off'

/** One failed read proves nothing about Agents, so it keeps the last answer (docs/trd/site.md). */
export function useStandaloneAgents(enabled: boolean): StandaloneAgents {
  const [agents, setAgents] = useState<StandaloneAgents>('checking')
  useEffect(() => {
    if (!enabled) return
    let newest = 0
    const refresh = () => {
      const current = ++newest
      void core.health().then(
        ({ installationMode, capabilities, agentsReason }) => {
          if (current !== newest) return
          if (installationMode === 'standalone' && capabilities?.agents === true) setAgents('on')
          else setAgents(agentsReason === 'agents_transport_missing' ? 'missing' : 'off')
        },
        () => {
          if (current === newest) setAgents((last) => (last === 'checking' ? 'unread' : last))
        }
      )
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      newest = -1
      window.removeEventListener('focus', refresh)
    }
  }, [enabled])
  return agents
}
