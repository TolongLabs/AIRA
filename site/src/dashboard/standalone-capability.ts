import { useEffect, useSyncExternalStore } from 'react'
import type { StandaloneControls } from '@/lib/core'
import { type CapabilityState, capabilityStore, type StandaloneAgents } from './capability-store'

const none: CapabilityState = {
  controls: { reportDocuments: false, inboundMedia: false, outboundPhotos: false, scheduler: false, agents: false },
  agents: 'checking'
}

function useCapabilities(enabled: boolean): CapabilityState {
  const state = useSyncExternalStore(capabilityStore.subscribe, capabilityStore.get)
  useEffect(() => {
    if (!enabled) return
    const refresh = () => void capabilityStore.read()
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [enabled])
  return enabled ? state : none
}

/** Read only authenticated owner health; old or unreachable cores keep the control hidden. */
export const useStandaloneCapabilities = (standalone: boolean): StandaloneControls =>
  useCapabilities(standalone).controls

/** What the core last said about Agents (docs/trd/agents.md#standalone-limits). */
export const useStandaloneAgents = (enabled: boolean): StandaloneAgents => useCapabilities(enabled).agents
