import { Check } from 'lucide-react'
import { Button, Empty, Section } from '@/components/ui'
import { toast } from '@/lib/hooks'
import { core, type CoreHealth, type StandaloneConfigState } from '@/lib/core'
import { Loading } from './loading'
import { dashboardHref } from './navigation'
import { failureText, isAddressRefused, isSignInNeeded, refusalText, replyStop, unitLabel } from './card-state'
import { useCoreRead, useRecheck } from './core-read'
import { setupAction, setupSteps } from './setup-progress'
import { ConfirmFailure, SetupControl, SetupUnavailable, useSetup } from './setup-strip'
import { configurationLabel, shortRevision } from './standalone-model-adapter'
import { WhatsAppPairing } from './whatsapp-pairing'
import './setup.css'

/* Standalone first-run views (docs/trd/site.md#standalone-first-run). They use
   the existing diagnostic pane, status-list and form patterns, and they only
   call protected core routes — never the host owner service. */

function formatTime(value: string | null): string {
  if (!value) return '—'
  const parsed = new Date(value).getTime()
  return Number.isFinite(parsed) ? new Date(value).toLocaleString() : value
}

/** A failed read drops the earlier answer, and so does a refused credential. */
function useStandaloneSnapshot() {
  const [tick, reload] = useRecheck()
  const health = useCoreRead(core.checkedHealth, tick)
  const config = useCoreRead(core.standaloneConfig, tick)
  return {
    health: health.data ?? null,
    healthError: health.error,
    config: config.data ?? null,
    configError: config.error,
    reload
  }
}

function serviceLabel(health: CoreHealth | null): string {
  if (!health) return 'Checking…'
  return health.status === 'ready' ? 'Ready' : 'Starting'
}

function hermesLabel(health: CoreHealth | null): string {
  const hermes = health?.hermes
  if (!hermes) return 'Unknown'
  if (hermes.state === 'invalid') return 'Invalid route receipt'
  if (hermes.state === 'unsupported') return 'Unsupported adapter'
  if (hermes.state !== 'connected') return 'Not connected'
  return hermes.profile ? `Connected · ${hermes.profile}` : 'Connected'
}

function chatbotLabel(health: CoreHealth | null): string {
  if (!health?.chatbot) return 'Checking…'
  // A storage fault stops replies whether or not a route is attached.
  if (health.chatbot !== 'ready' && health.repliesBlocked === 'storage_failing')
    return `Not Replying · ${unitLabel(health.repliesBlocked)}`
  switch (health.chatbot) {
    case 'ready': {
      const stop = replyStop(health)
      return stop ? `Not Replying · ${unitLabel(stop)}` : 'Ready'
    }
    case 'degraded':
      return 'Degraded'
    default:
      return 'Inactive'
  }
}

async function copyCommand(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast('Copied.')
  } catch {
    toast('Copy failed. Select the command text instead.', false)
  }
}

/** The exact host commands for Hermes attachment, selectable and copyable.
 *  The dashboard never runs them (docs/trd/system.md#standalone-hermes-transport). */
function HermesCommands({ profile, typed }: { profile: string | null; typed?: boolean }) {
  // The host command refuses to guess the protocol of a typed route.
  const attach = `aira attach-hermes --profile ${profile ?? 'default'}${typed ? ' --protocol v2' : ''}`
  const commands = [`${attach} --dry-run`, `${attach} --apply`]
  return (
    <div className="flex flex-col gap-2">
      <p className="m-0 text-[0.8rem] text-faint">
        Run these on the host. The dashboard never runs host commands — recheck here after the operator runs them.
      </p>
      {commands.map((command) => (
        <div key={command} className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 basis-64 rounded-card border border-line bg-sunk px-3 py-2 font-mono text-[0.82rem] break-all select-all">
            {command}
          </code>
          <Button size="sm" variant="outline" onClick={() => void copyCommand(command)}>
            Copy
          </Button>
        </div>
      ))}
    </div>
  )
}

function StatusList({
  health,
  config,
  configError
}: {
  health: CoreHealth | null
  config: StandaloneConfigState | null
  configError: unknown
}) {
  return (
    <dl className="system-facts">
      <dt>Service</dt>
      <dd>{serviceLabel(health)}</dd>
      <dt>Models</dt>
      <dd>
        {configurationLabel(config?.configuration)}
        {configError ? ' · ' + (isAddressRefused(configError) ? failureText(configError) : 'readback failed') : ''}
      </dd>
      <dt>Hermes</dt>
      <dd>{hermesLabel(health)}</dd>
      <dt>Chatbot</dt>
      <dd>
        {chatbotLabel(health)}
        {health?.chatbotReason && health.chatbot !== 'ready' ? ` · ${health.chatbotReason}` : ''}
      </dd>
    </dl>
  )
}

function SetupList({
  setup,
  refresh,
  configuration
}: {
  setup: ReturnType<typeof useSetup>
  refresh: () => void
  configuration: CoreHealth['configuration']
}) {
  const chats = useCoreRead(core.checkedChats, setup.tick)
  const { progress } = setup
  const steps = progress ? setupSteps(progress) : []
  const next = progress?.next
  const current = next ? ['model', 'whatsapp', 'chat', 'reply', 'confirm'].indexOf(next) : -1
  return (
    <section className="dashboard-pane health-setup">
      <h2 className="dashboard-pane-title">Setup Progress</h2>
      {progress ? (
        <>
          <ol className="setup-steps">
            {steps.map((step, at) => (
              <li
                key={step.label}
                aria-current={at === current ? 'step' : undefined}
                data-next={at === current || undefined}
                data-done={step.done || undefined}
              >
                <span className="setup-mark" aria-hidden="true">
                  {step.done ? <Check size={14} /> : step.done === null ? '–' : at + 1}
                </span>
                <span>{step.done === null ? step.label : `${step.label}: ${step.done ? 'Done' : 'Not Done'}`}</span>
                {/* The next step has its control below. The route step is finished on this page, so it keeps its link. */}
                {step.path && (at !== current || next === 'whatsapp') && (
                  <a href={dashboardHref(step.path)}>{step.link}</a>
                )}
                {at === current && (
                  <div className="setup-now">
                    <p>
                      {setupAction(progress, !chats.data?.chats.length, { chats: chats.data?.chats, configuration })}
                    </p>
                    {next !== 'whatsapp' && <SetupControl setup={setup} />}
                  </div>
                )}
              </li>
            ))}
          </ol>
          {!progress.milestones.chat && (
            <p className="m-0 mt-3 text-muted">
              To let AIRA answer in a chat, open the chat in <a href={dashboardHref('chats')}>Chats</a> and go to
              Access. Choose its character (Example on a new installation), check the preview and press Turn replies on.
            </p>
          )}
        </>
      ) : setup.error ? (
        <SetupUnavailable error={setup.error} reload={refresh} />
      ) : (
        <Loading>Loading setup progress…</Loading>
      )}
      <ConfirmFailure failure={setup.failed} />
    </section>
  )
}

export function StandaloneHealth() {
  const { health, healthError, config, configError, reload: refresh } = useStandaloneSnapshot()
  const setup = useSetup()
  const roles = health ? Object.entries(health.roles ?? {}) : []
  const breakerCount = roles.filter(([, role]) => role.breakerOpen).length
  const roleLabels: Record<string, string> = {
    main: 'Conversation',
    fallback: 'Fallback',
    judge: 'Judge',
    media: 'Vision'
  }
  return (
    <div className="system-health standalone-health">
      <SetupList setup={setup} refresh={refresh} configuration={health?.configuration} />
      <WhatsAppPairing />
      <section className="dashboard-pane health-diagnostics">
        <h2 className="dashboard-pane-title">Core Diagnostics</h2>
        {!health && !healthError ? (
          <Loading>Loading diagnostics…</Loading>
        ) : healthError || !health ? (
          <div role="alert">
            <p>
              {isAddressRefused(healthError) || isSignInNeeded(healthError)
                ? refusalText(isAddressRefused(healthError), isSignInNeeded(healthError))
                : 'Core Diagnostics Unavailable'}
            </p>
            {isAddressRefused(healthError) && <p>{failureText(healthError)}</p>}
            <Button size="sm" onClick={refresh}>
              Retry
            </Button>
          </div>
        ) : (
          <>
            <StatusList health={health} config={config} configError={configError} />
            <dl className="system-facts">
              <dt>Active Turns</dt>
              <dd>{health.activeTurns}</dd>
              <dt>Model Breakers</dt>
              <dd>{breakerCount ? breakerCount + ' open' : 'Closed'}</dd>
              <dt>Applied Revision</dt>
              <dd title={health.appliedRevision ?? config?.appliedRevision ?? ''}>
                <code>{shortRevision(health.appliedRevision ?? config?.appliedRevision ?? null)}</code>
              </dd>
            </dl>
          </>
        )}
      </section>
      {roles.length > 0 && (
        <section className="dashboard-pane health-roles">
          <h2 className="dashboard-pane-title">Model Roles</h2>
          <ul className="system-roles">
            {roles.map(([name, role]) => (
              <li key={name}>
                <div>{roleLabels[name] ?? name}</div>
                <span>{role.breakerOpen ? 'Breaker open' : role.configured ? 'Configured' : 'Disabled'}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="dashboard-pane health-hermes">
        <h2 className="dashboard-pane-title">Hermes Route</h2>
        {!health && !healthError ? (
          <Loading>Loading Hermes status…</Loading>
        ) : !health?.hermes ? (
          <>
            {/* Without an answer nobody knows which profile and protocol a command would need. */}
            <p role="status">Hermes Route Unavailable</p>
            <Button size="sm" variant="outline" onClick={refresh}>
              Refresh status
            </Button>
          </>
        ) : (
          <>
            <dl className="system-facts">
              <dt>State</dt>
              <dd>{hermesLabel(health)}</dd>
              <dt>Profile</dt>
              <dd>{health.hermes.profile ?? '—'}</dd>
              <dt>Adapter</dt>
              <dd>{health.hermes.adapterVersion ?? '—'}</dd>
              <dt>Verified</dt>
              <dd>{formatTime(health.hermes.verifiedAt)}</dd>
            </dl>
            <HermesCommands profile={health.hermes.profile} typed={health.hermes.protocolVersion === 2} />
            <Button size="sm" variant="outline" onClick={refresh}>
              Refresh status
            </Button>
          </>
        )}
      </section>
    </div>
  )
}

/** A direct link to a host-only destination in standalone: a clear
 *  capability-unavailable message that makes no host request. */
/** Agents is on in the configuration, but nothing carries it: `agentsReason` in docs/trd/agents.md. */
export function AgentsTransportMissing() {
  return (
    <Section title="Agents">
      <Empty>
        Agents is on, but no connected Hermes profile offers it right now. Nobody can use it until one does.
      </Empty>
      <p className="m-0">
        <a href={dashboardHref('system/health')}>Check the Hermes Route</a>
      </p>
    </Section>
  )
}

export function CapabilityUnavailable({ label }: { label: string }) {
  return (
    <Section title={label}>
      <Empty>
        {label} is not available on this standalone installation (capability_unavailable). Chats, characters and host
        settings above remain usable.
      </Empty>
      <p className="m-0">
        <a href={dashboardHref('overview')}>Back to Overview</a>
      </p>
    </Section>
  )
}
