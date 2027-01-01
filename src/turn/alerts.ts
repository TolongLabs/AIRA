import { appendFileSync } from 'node:fs'
import type { AgentAlert } from '../agents/types.js'
import type { FailureKind } from '../records/kinds.js'
import type { Logger } from '../records/logger.js'
import type { Storage } from '../storage/database.js'
import { insertFailure } from '../storage/failures.js'

// Operator alerts (docs/trd/reliability.md#operator-alerts): rate limited per kind.

export type AlertKind =
  | AgentAlert
  | 'binding_invalid'
  | 'pack_invalid'
  | 'model_auth'
  | 'breaker_open'
  | 'memory_job_failed'
  | 'feedback_sync_failed'
  | 'spend'
  | 'deploy_health'
  | 'storage'
  | 'turn_interrupted'
  | 'social_layout'
  | 'social_check'

export interface Alerter {
  /** Raises one alert. Returns false when the same kind was raised less than minGapMs ago. */
  raise(kind: AlertKind, detail: Record<string, unknown>): boolean
}

export function createAlerter(options: {
  minGapMs: number
  logger: Logger
  storage?: Storage
  /** Durable delivery on the data volume. */
  deliveryFile?: string
  /** Optional additional delivery sink. */
  send?: (kind: AlertKind, detail: Record<string, unknown>) => void
  now?: () => Date
}): Alerter {
  const last = new Map<string, number>()
  const now = options.now ?? (() => new Date())
  return {
    raise(kind, detail) {
      const at = now().getTime()
      // One platform's or link type's unreadable page must not hide another's.
      const layout = kind === 'social_layout'
      const key = layout ? `${kind}:${detail['platform']}:${detail['linkType']}` : kind
      const previous = last.get(key)
      if (previous !== undefined && at - previous < options.minGapMs) return false
      last.set(key, at)
      const failureKind: FailureKind =
        kind === 'social_layout'
          ? 'media_unreadable'
          : kind === 'spend'
            ? 'budget'
            : kind === 'model_auth'
              ? 'auth'
              : kind === 'storage'
                ? 'storage_error'
                : kind === 'pack_invalid' || kind === 'deploy_health'
                  ? 'config_invalid'
                  : kind === 'breaker_open'
                    ? 'rate_limit'
                    : kind === 'agents_key_reuse' || kind === 'agents_keys_reset'
                      ? 'auth'
                      : kind === 'agents_neutral_line'
                        ? 'binding_invalid'
                        : kind === 'agents_spool_overdue'
                          ? 'storage_error'
                          : kind === 'agents_delivery_stuck' || kind === 'agents_adapter_silent'
                            ? 'transient'
                            : kind === 'social_check'
                              ? 'tool_error'
                              : kind
      options.storage?.tx((db) =>
        insertFailure(
          db,
          {
            turnId: typeof detail['turnId'] === 'string' ? detail['turnId'] : undefined,
            jobId: typeof detail['jobId'] === 'string' ? detail['jobId'] : undefined,
            stage: 'alert',
            kind: failureKind,
            message: `operator alert: ${kind}`,
            handledBy: 'operator'
          },
          now
        )
      )
      options.logger
        .child({ module: 'alerts', ...(typeof detail['turnId'] === 'string' ? { turnId: detail['turnId'] } : {}) })
        .error('alert', { kind, ...detail })
      try {
        if (options.deliveryFile)
          appendFileSync(
            options.deliveryFile,
            JSON.stringify({
              kind,
              time: new Date(at).toISOString(),
              ...(layout ? detail : {}),
              // Platform and case type, both fixed words. The job id stays out.
              ...(kind === 'social_check' ? { types: detail['types'] } : {})
            }) + '\n',
            { mode: 0o600 }
          )
        options.send?.(kind, detail)
      } catch (error) {
        options.logger.error('alert.send_failed', { kind, error })
      }
      return true
    }
  }
}
