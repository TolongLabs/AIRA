import { ConfigError } from './loader.js'

// The install authority (docs/trd/deployment.md#installation-modes). Explicit in the private Compose
// environment as AIRA_INSTALL_MODE. Absent means the established host-managed install.
export type InstallationMode = 'legacy' | 'standalone'

export function installationModeFromEnv(env: NodeJS.ProcessEnv = process.env): InstallationMode {
  const raw = env['AIRA_INSTALL_MODE']
  if (raw === undefined) return 'legacy'
  if (raw === 'legacy' || raw === 'standalone') return raw
  throw new ConfigError('AIRA_INSTALL_MODE must be "legacy" or "standalone"')
}

/** What stops every ordinary reply although the service answers (docs/trd/site.md#standalone-first-run). */
export type RepliesBlocked = 'storage_failing' | 'no_characters' | 'budget_reached'

export interface StandaloneReadiness {
  configuration: 'setup_required' | 'configured' | 'invalid' | 'pending_activation'
  chatbot: 'inactive' | 'ready' | 'degraded'
  chatbotReason: string | null
  appliedRevision: string | null
  /** Present only when agents are on and the attached profile does not hold the capability. */
  agentsReason?: 'agents_transport_missing'
  hermes?: import('../gateway/standalone.js').HermesRouteStatus
}
