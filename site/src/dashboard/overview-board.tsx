import { ArrowUpRight, CalendarClock, CircleCheck, CirclePause, LibraryBig, MessagesSquare, Radio } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui'
import type { CronJob } from '@/lib/api'
import type { CoreChat, InboundActivity } from '@/lib/core'
import { type CardState, refusalText } from './card-state'
import { dashboardHref } from './navigation'
import { Loading } from './loading'
import { ActivityCalendar, ChatStatusBars } from './overview-activity'
import './overview.css'

const stamp = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' })

export interface BoardCards {
  health: CardState<Record<string, string>>
  chats: CardState<CoreChat[]>
  routines: CardState<CronJob[]>
  library: CardState<Record<string, number>>
  activity: CardState<InboundActivity>
}

function Card({
  route,
  kind,
  title,
  icon,
  children,
  tone,
  state
}: {
  tone?: string
  route: string
  kind: string
  title: string
  icon: ReactNode
  children: ReactNode
  state: CardState<unknown>
}) {
  const heading = (
    <>
      {icon}
      <h2>{title}</h2>
      <ArrowUpRight aria-hidden="true" />
    </>
  )
  // A card that offers Retry cannot itself be the link: the heading is.
  if (state.status === 'offline' && state.retry)
    return (
      <section className={'insight insight-' + kind} data-tone={tone}>
        <a className="insight-heading" href={dashboardHref(route)}>
          {heading}
        </a>
        {children}
      </section>
    )
  return (
    <a className={'insight insight-' + kind} data-tone={tone} href={dashboardHref(route)}>
      <div className="insight-heading">{heading}</div>
      {children}
    </a>
  )
}

export function OverviewBoard({ health, chats, routines, library, activity }: BoardCards) {
  return (
    <div className="operations-board">
      <HealthCard state={health} />
      <ChatsCard state={chats} />
      <RoutinesCard state={routines} />
      <LibraryCard state={library} />
      <ActivityCalendar state={activity} />
    </div>
  )
}

function HealthCard({ state }: { state: BoardCards['health'] }) {
  const units = Object.entries(state.status === 'ready' ? state.data : {}).sort(
    ([, a], [, b]) => Number(a === 'active') - Number(b === 'active')
  )
  const online = units.filter(([, unit]) => unit === 'active').length
  return (
    <Card
      kind="health"
      tone={
        !units.length
          ? 'unknown'
          : online === units.length
            ? 'healthy'
            : units.some(([, s]) => s === 'failed')
              ? 'failed'
              : 'attention'
      }
      route="system/health"
      title="Service Health"
      icon={<Radio aria-hidden="true" />}
      state={state}
    >
      {state.status === 'ready' ? (
        <>
          <div className="readiness">
            <div className="readiness-ring">
              <svg viewBox="0 0 96 96" aria-hidden="true">
                <circle cx="48" cy="48" r="40" />
                <circle
                  cx="48"
                  cy="48"
                  r="40"
                  pathLength="100"
                  strokeDasharray={`${(100 * online) / units.length} 100`}
                />
              </svg>
              <strong>
                {online}/{units.length}
              </strong>
            </div>
            <div>
              <strong>{online === units.length ? 'Healthy' : 'Needs Attention'}</strong>
              <span>
                {online} of {units.length} Online
              </span>
            </div>
          </div>
          <ul className="unit-matrix">
            {units.map(([name, unit]) => (
              <li key={name} data-state={unit}>
                {unit === 'active' ? <CircleCheck aria-hidden="true" /> : <CirclePause aria-hidden="true" />}
                <span>
                  {name}
                  <small>
                    {unit === 'active' ? 'Online' : unit.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}
                  </small>
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : state.status === 'empty' ? (
        <p>No Services Reported</p>
      ) : (
        <CardNotice state={state} loading={<Loading layout="metric" />} offline="Unavailable" />
      )}
    </Card>
  )
}

function ChatsCard({ state }: { state: BoardCards['chats'] }) {
  const chats = state.status === 'ready' || state.status === 'empty' ? state.data : undefined
  const active = chats?.filter((chat) => chat.status === 'active').length ?? 0
  const groups = chats?.filter((chat) => chat.type === 'group').length ?? 0
  return (
    <section className="insight insight-chats">
      <a href={dashboardHref('chats')} className="insight-heading">
        <MessagesSquare aria-hidden="true" />
        <h2>Chats</h2>
        <ArrowUpRight aria-hidden="true" />
      </a>
      {chats ? (
        <>
          <div className="insight-count">
            {chats.length}
            <span>total chats</span>
          </div>
          <ChatStatusBars chats={chats} />
          <div className="chat-legend">
            <strong>{active} Active</strong>
            <span>{chats.length - active} Pending</span>
          </div>
          <small>
            {groups} group · {chats.length - groups} direct
          </small>
        </>
      ) : (
        <CardNotice state={state} loading={<Loading layout="metric" />} offline={<p>Chats Unavailable</p>} />
      )}
    </section>
  )
}

function RoutinesCard({ state }: { state: BoardCards['routines'] }) {
  const jobs =
    state.status === 'ready' || state.status === 'empty' ? state.data.filter((job) => job.enabled) : undefined
  const agenda = (jobs ?? [])
    .flatMap((job) => {
      const time = Date.parse(job.next_run_at ?? '')
      return Number.isFinite(time) ? [{ job, time }] : []
    })
    .sort((a, b) => a.time - b.time)
  return (
    <Card
      kind="agenda"
      route="automations/routines"
      title="Routines"
      icon={<CalendarClock aria-hidden="true" />}
      state={state}
    >
      {!jobs ? (
        <CardNotice state={state} loading={<Loading />} offline={<p>Schedule Unavailable</p>} />
      ) : (
        <>
          <div className="agenda-summary">
            <strong>{agenda.length ? 'Next Runs' : 'No Upcoming Run'}</strong>
            <span>{jobs.length} scheduled</span>
          </div>
          {agenda.length > 0 && (
            <ol className="run-agenda">
              {agenda.slice(0, 3).map(({ job, time }) => (
                <li key={job.job_id}>
                  <time dateTime={new Date(time).toISOString()}>{stamp.format(time)}</time>
                  <span>
                    <b>{job.name || 'Unnamed routine'}</b>
                    <small>{date.format(time)}</small>
                  </span>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </Card>
  )
}

function LibraryCard({ state }: { state: BoardCards['library'] }) {
  const brain = state.status === 'ready' || state.status === 'empty' ? state.data : undefined
  const shelves = Object.entries(brain ?? {})
    .filter(([, n]) => Number.isFinite(n) && n > 0)
    .sort(([, a], [, b]) => b - a)
  const total = shelves.reduce((sum, [, n]) => sum + n, 0)
  return (
    <Card kind="library" route="library" title="Library" icon={<LibraryBig aria-hidden="true" />} state={state}>
      {!brain ? (
        <CardNotice state={state} loading={<Loading layout="metric" />} offline="Unavailable" />
      ) : (
        <>
          <strong className="collection-count">{total} Saved Items</strong>
          {shelves.length > 0 ? (
            <ol className="shelf-chart">
              {shelves.slice(0, 4).map(([name, n]) => (
                <li key={name}>
                  <span>{name.replaceAll('_', ' ')}</span>
                  <i aria-hidden="true">
                    <i style={{ width: (100 * n) / shelves[0]![1] + '%' }} />
                  </i>
                  <b>{n}</b>
                </li>
              ))}
            </ol>
          ) : (
            <p>The Collection Is Empty</p>
          )}
        </>
      )}
    </Card>
  )
}

/** What a card without data says. */
export function CardNotice({
  state,
  loading,
  offline
}: {
  state: CardState<unknown>
  loading: ReactNode
  offline: ReactNode
}) {
  switch (state.status) {
    case 'loading':
      return loading
    case 'offline':
      return (
        <>
          {offline}
          {state.retry && (
            <Button size="sm" variant="outline" onClick={state.retry}>
              Retry
            </Button>
          )}
        </>
      )
    case 'denied':
      return <p>{refusalText(state.address)}</p>
    case 'unsupported':
      return <p>{state.reason}</p>
    default:
      return null
  }
}
