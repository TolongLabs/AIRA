import type { CronJob, Dashboard } from '@/lib/api'
import { core } from '@/lib/core'
import { useApi } from '@/lib/hooks'
import { cardState, standaloneUnits } from './card-state'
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
  const activity = useCoreRead(core.activity)
  return (
    <OverviewBoard
      health={cardState({ data: host.data && (host.data.services ?? {}), error: host.error }, noEntries)}
      // The host board words every core failure the same way, a refused credential included.
      chats={cardState({ data: chats.data?.chats, error: chats.error !== undefined }, noRows)}
      routines={cardState({ data: routines.data?.jobs, error: routines.error }, noRows)}
      library={cardState({ data: host.data && (host.data.brain ?? {}), error: host.error }, noEntries)}
      activity={cardState({ data: activity.data, error: activity.error !== undefined }, none)}
    />
  )
}

/** Standalone installation: protected core routes only, never a host request. */
export function StandaloneOverview() {
  const [tick, reload] = useRecheck()
  const health = useCoreRead(core.health, tick)
  const chats = useCoreRead(core.checkedChats, tick)
  const activity = useCoreRead(core.activity, tick)
  return (
    <>
      <SetupStrip chats={chats.data?.chats} />
      <OverviewBoard
        health={cardState({ data: health.data && standaloneUnits(health.data), error: health.error }, none, reload)}
        chats={cardState({ data: chats.data?.chats, error: chats.error }, noRows, reload)}
        routines={{ status: 'unsupported', reason: 'No Host Scheduler on This Installation' }}
        library={{ status: 'unsupported', reason: 'No Host Library on This Installation' }}
        activity={cardState({ data: activity.data, error: activity.error }, none, reload)}
      />
    </>
  )
}
