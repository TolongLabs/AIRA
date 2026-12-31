import type { CronJob, Dashboard } from '@/lib/api'
import { core } from '@/lib/core'
import { useApi } from '@/lib/hooks'
import { cardState, healthRead, hostSummary } from './card-state'
import { useCoreRead, useRecheck } from './core-read'
import { OverviewBoard } from './overview-board'
import { SetupStrip } from './setup-strip'

/* One board, two sources (docs/trd/dashboard-routes.md#standalone-overview-sources). */

const none = () => false
const noRows = (rows: unknown[]) => rows.length === 0
const noEntries = (record: object) => Object.keys(record).length === 0

/** Host-managed installation: the host service answers Health, Routines and Library. */
export function Overview() {
  const host = useApi<Dashboard>('/api/dashboard')
  const routines = useApi<{ jobs: CronJob[] }>('/api/cron')
  const chats = useCoreRead(core.checkedChats)
  const activity = useCoreRead(core.checkedActivity)
  const summary = host.data ? hostSummary(host.data) : undefined
  // A success without the fields the board draws is a failed read, worded as any other.
  const hostError = host.error ?? (host.data && !summary ? 'invalid_answer' : null)
  return (
    <OverviewBoard
      health={cardState({ data: summary?.services, error: hostError }, noEntries)}
      // The host board words every core failure the same way, a refused credential included.
      chats={cardState({ data: chats.data?.chats, error: chats.error !== undefined }, noRows)}
      routines={cardState({ data: routines.data?.jobs, error: routines.error }, noRows)}
      library={cardState({ data: summary && (summary.brain ?? {}), error: hostError }, noEntries)}
      activity={cardState({ data: activity.data, error: activity.error !== undefined }, none)}
    />
  )
}

/** Standalone installation: protected core routes only, never a host request. */
export function StandaloneOverview() {
  const [tick, reload] = useRecheck()
  const health = useCoreRead(core.checkedHealth, tick)
  const runtime = useCoreRead(core.whatsapp, tick)
  const chats = useCoreRead(core.checkedChats, tick)
  const activity = useCoreRead(core.checkedActivity, tick)
  return (
    <>
      <SetupStrip chats={chats.data?.chats} configuration={health.data?.configuration} />
      <OverviewBoard
        health={cardState(healthRead(health, runtime), none, reload)}
        chats={cardState({ data: chats.data?.chats, error: chats.error }, noRows, reload)}
        routines={{ status: 'unsupported', reason: 'No Host Scheduler on This Installation' }}
        library={{ status: 'unsupported', reason: 'No Host Library on This Installation' }}
        activity={cardState({ data: activity.data, error: activity.error }, none, reload)}
      />
    </>
  )
}
