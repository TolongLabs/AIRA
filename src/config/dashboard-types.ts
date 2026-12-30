/** Owner-visible readback of the configuration applied at startup. */
export interface DeploymentModel {
  model: string
  connection: string
  endpoint: string
  effort: string
  deepEffort: string
  credential: string
  configured: boolean
}
export interface DeploymentSettings {
  activation: 'current' | 'pending_restart' | 'invalid' | 'inaccessible' | 'memory_only'
  appliedAt: string
  models: { main: DeploymentModel; fallback: DeploymentModel }
  groups: Record<string, Record<string, string | number | boolean>>
  credentials: { name: string; purpose: string; present: boolean }[]
}

/** One reply model role's live status (docs/trd/site.md#model-status). */
export interface ModelRoleStatus {
  role: 'main' | 'fallback'
  model: string
  check: {
    state: 'ok' | 'auth_failed' | 'unreachable' | 'unsupported'
    checkedAt: string
    /** A fixed plain phrase, never provider text. */
    detail?: string
  }
  /** The newest model_call row of this role, or null when it has none. */
  lastCall: { at: string; ok: boolean; failureKind?: string } | null
  /** OpenRouter only. */
  balance?: { remainingUsd?: number; keyLimitRemainingUsd?: number; keyLimitReset?: string }
}
export interface ModelStatus {
  /** Standalone only: the model revision of the process that answered. */
  revision?: string | null
  /** Host-managed only: when the process that answered applied its configuration. */
  appliedAt?: string
  roles: ModelRoleStatus[]
}

export interface ConfigField {
  kind: 'string' | 'number' | 'boolean' | 'list'
  display: string
  value?: string | number | boolean
}
export interface HostSettingsSnapshot {
  revision: string
  state: 'current' | 'pending' | 'applying' | 'restored' | 'failed'
  fields: Record<string, Record<string, ConfigField>>
  credentials: { name: string; purpose: string; present: boolean }[]
  router: { available: boolean; status: string; legacy?: { available: boolean; status: string } }
}
