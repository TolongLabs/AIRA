import { ChevronDown } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DeploymentSettings, HostSettingsSnapshot } from '../../../src/config/dashboard-types'
import { Input } from '@/components/ui'
import { get, post } from '@/lib/api'
import { createAnswerGuard } from './answer-guard'
import { followHost, type HostApply, nextLook, startHostApply } from './host-apply'
import { CredentialEditor, GroupEditor, ModelEditor, type SaveSettings, tregHelp } from './settings-editor'
import { useApi } from '@/lib/hooks'
import { Loading } from './loading'
import { ModelCards } from './model-card'
import { ModelsHead, SaveState } from './model-save-state'
import { ApplyButton } from './apply-button'
import { SaveBar } from './save-bar'
import { useModelStatus } from './use-model-status'
import './deployment-settings.css'

// A refresh asks the providers, so a refused one is not sent again after sign-in.
const readStatus = (refresh: boolean) =>
  get('/api/core/model-status' + (refresh ? '?refresh=1' : ''), { once: refresh })

/** A host write that is never answered is a lost one: the controls come back and the state is Unknown. */
const late = () => new Error('The host did not answer in 60 seconds.')
function answered<T>(request: Promise<T>, until = Date.now() + 60_000): Promise<T> {
  let timer = 0
  const silent = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(late()), until - Date.now())
  })
  // A suspended tab can hold the answer back past the deadline and handle it before the timer.
  const inTime = request.then((value) => {
    if (Date.now() >= until) throw late()
    return value
  })
  return Promise.race([inTime, silent]).finally(() => window.clearTimeout(timer))
}

const silentHost = 'The host did not report the result in 60 seconds. Refresh to read it again.'

export type CoreSettingsTab = 'models' | 'core-config' | 'credentials'
const titles: Record<string, string> = {
  llm: 'Reply Models',
  judge: 'Mood and Memory Judge',
  prompt: 'System Prompt',
  turn: 'Turn Batching',
  format: 'Reply Formatting',
  tools: 'Tool Limits',
  owner: 'Owner Tools',
  search: 'Web Search',
  research: 'Research',
  links: 'Signed Links',
  identify: 'Image Identification',
  lessons: 'Lessons',
  mcp: 'MCP Servers',
  memory: 'Memory',
  embeddings: 'Embeddings',
  media: 'Media Processing',
  social: 'Social Posts',
  render: 'Report Rendering',
  feedback: 'Feedback',
  shutdown: 'Shutdown',
  alerts: 'Alerts',
  records: 'Record Retention',
  log: 'Logging',
  gateway: 'WhatsApp Gateway',
  storage: 'Storage',
  backup: 'Backups',
  archive: 'Archive',
  site: 'Dashboard Server'
}
const states: Record<DeploymentSettings['activation'], string> = {
  current: 'Matches config.yml',
  pending_restart: 'File changes await restart',
  invalid: 'Running previous settings · config.yml is invalid',
  inaccessible: 'Running settings · config.yml is unavailable',
  memory_only: 'Running settings · no source file'
}

function ConfigGroups({
  groups,
  host,
  save,
  busy
}: {
  groups: DeploymentSettings['groups']
  host: HostSettingsSnapshot | null
  save: SaveSettings
  busy: boolean
}) {
  const [query, setQuery] = useState('')
  const term = query.trim().toLowerCase()
  const tokenSet = host?.credentials.some((c) => c.name === 'TREG_TOKEN' && c.present)
  const matches = Object.entries(groups)
    .map(([group, values]) => {
      const groupMatch = (group + ' ' + titles[group]).toLowerCase().includes(term)
      const rows = Object.entries(values).filter(([name, v]) => {
        const path = group + '.' + name
        return groupMatch || (path + ' ' + v + (tregHelp[path] ? ' Treg TREG_TOKEN' : '')).toLowerCase().includes(term)
      })
      return { group, rows }
    })
    .filter(({ rows }) => rows.length)
  return (
    <>
      <Input
        type="search"
        aria-label="Filter core configuration"
        placeholder="Filter by setting, group or value"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {matches.length === 0 && <p role="status">No Matching Settings.</p>}
      <div className="core-groups">
        {matches.map(({ group, rows }) => (
          <details className="dashboard-pane" key={group + (term ? ' search' : '')} open={term ? true : undefined}>
            <summary>
              <span>{titles[group] ?? group}</span>
              <small>{group}</small>
              <ChevronDown size={16} />
            </summary>
            {rows.map(([name]) => {
              const help = tregHelp[group + '.' + name]
              return (
                help && (
                  <p key={name}>
                    {help} <a href="#credentials">TREG_TOKEN</a>
                    {host && (tokenSet ? ' is set.' : ' is missing.')}
                  </p>
                )
              )
            })}
            <dl>
              {rows.map(([name, v]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{String(v)}</dd>
                </div>
              ))}
            </dl>
            {host?.fields[group] && (
              <GroupEditor
                revision={host.revision}
                name={group}
                fields={host.fields[group]}
                save={save}
                disabled={busy}
              />
            )}
          </details>
        ))}
      </div>
    </>
  )
}

export default function CoreSettings({ tab }: { tab: CoreSettingsTab }) {
  const result = useApi<DeploymentSettings>('/api/core/deployment-settings', true)
  const file = useApi<HostSettingsSnapshot>('/api/settings/core_config')
  const host = file.data
  const [saving, setSaving] = useState(false)
  /** The Apply in hand, of this page or found under way. */
  const [applied, setApplied] = useState<HostApply | null>(null)
  const applying = applied !== null
  const [notice, setNotice] = useState('')
  /** The revision that the host confirmed as active after an Apply. */
  const [confirmed, setConfirmed] = useState('')
  const [failure, setFailure] = useState('')
  /** A Save or Apply that was refused or lost: the last read no longer speaks for the host. */
  const [unconfirmed, setUnconfirmed] = useState(false)
  const data = result.data
  /** What the host last said. The running settings are shown only while they were read under the same word. */
  const word = host ? host.state + ' ' + host.revision : ''
  /** The host's word when the shown running settings were asked for. Undefined once an Apply has ended, in any way. */
  const [basis, setBasis] = useState<string>()
  const stale = basis !== word
  /** The host has nothing to apply, but its file was changed by hand after the core had read it. */
  const behind = host?.state === 'current' && !stale && data?.activation === 'pending_restart'
  const { reload: reloadRunning, forget: forgetRunning } = result
  const withdrawRunning = useCallback(() => {
    forgetRunning()
    setBasis(undefined)
  }, [forgetRunning])
  /** Another Refresh. The running settings are read after the host has answered it, or failed to. */
  const [asked, setAsked] = useState(0)
  // Orders settings reads against writes: only a read that started after the last write settled speaks for the host.
  const [guard] = useState(createAnswerGuard)
  const reload = file.reload
  const readHost = useCallback(
    async (until = Infinity) => {
      const counts = guard.read()
      // One that does not count is never shown: the page would offer to apply its revision.
      const next = await reload(() => counts() && Date.now() < until)
      if (!next) return null
      setUnconfirmed(false)
      setFailure((text) => (text === silentHost ? '' : text))
      return next
    },
    [guard, reload]
  )
  const refresh = useCallback(() => void readHost().finally(() => setAsked((n) => n + 1)), [readHost])
  const modelStatus = useModelStatus({
    read: readStatus,
    active: tab === 'models',
    applied: data?.appliedAt,
    outdated: refresh
  })
  /** An Apply that this page did not start. In doubt, what was read before no longer counts. */
  const found = host?.state === 'applying' && !unconfirmed
  const busy = saving || applying || found
  useEffect(() => {
    if (found && !applied) setApplied(startHostApply(host.revision, Date.now()))
  }, [found, applied, host])
  /** The state and revision of the settings read before. Any other pair can mean an activation that this page missed. */
  const before = useRef('')
  useLayoutEffect(() => {
    const changed = before.current !== '' && before.current !== word
    before.current = word
    // What an earlier Apply failed with does not describe this revision.
    if (changed && !word.startsWith('applying')) setFailure('')
  }, [word])
  // Only once the host has said what it does now: before that, an Apply can still be on its way.
  const settled = (host !== null || file.error !== null) && !unconfirmed && !applying && !found
  // biome-ignore lint/correctness/useExhaustiveDependencies: another Refresh reads again under the same word.
  useEffect(() => {
    if (!settled) return
    let live = true
    void reloadRunning(() => live).then((next) => {
      if (next && live) setBasis(word)
    })
    return () => {
      live = false
    }
  }, [settled, word, asked, reloadRunning])
  useEffect(() => {
    if (!applied) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function poll(apply: HostApply) {
      const late = Date.now() >= apply.until
      const next = late ? undefined : await answered(readHost(apply.until), apply.until).catch(() => undefined)
      if (!live) return
      const now = followHost(apply, next ?? undefined, Date.now())
      if (now === apply) {
        timer = setTimeout(() => void poll(apply), nextLook(apply, Date.now()))
        return
      }
      if (typeof now === 'object') return setApplied(now)
      setApplied(null)
      setNotice('')
      if (now === 'active') setConfirmed(apply.revision)
      if (now === 'restored') setFailure('Previous settings restored after a failed health check.')
      if (now === 'failed') setFailure('Recovery needs attention on the host.')
      withdrawRunning()
      if (now !== 'silent') return
      setUnconfirmed(true)
      setFailure(silentHost)
    }
    timer = setTimeout(() => void poll(applied), nextLook(applied, Date.now(), 1500))
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [applied, readHost, withdrawRunning])
  const save: SaveSettings = async (payload) => {
    if (!host || busy) return false
    setSaving(true)
    setFailure('')
    setNotice('')
    const settled = guard.write()
    // The Save and the read that follows it share one deadline.
    const until = Date.now() + 60_000
    try {
      await answered(post('/api/settings/core_save', { revision: host.revision, ...payload }, { once: true }), until)
      settled()
      // What was read before this Save no longer speaks for the host.
      setUnconfirmed(true)
      // A read that is still out at the deadline ends no doubt, whenever it answers.
      await answered(readHost(until), until).catch(() => guard.withdraw())
      setNotice('Saved on the host.')
      return true
    } catch (e) {
      settled()
      setUnconfirmed(true)
      setFailure(e instanceof Error ? e.message : 'Save failed')
      return false
    } finally {
      setSaving(false)
    }
  }
  async function apply() {
    if (!host || busy) return
    setSaving(true)
    setFailure('')
    setNotice('')
    const settled = guard.write()
    try {
      const next = startHostApply(host.revision, Date.now())
      await answered(post('/api/settings/core_apply', { revision: host.revision }, { once: true }), next.until)
      settled()
      setConfirmed('')
      setApplied(next)
    } catch (e) {
      settled()
      withdrawRunning()
      setUnconfirmed(true)
      setFailure(e instanceof Error ? e.message : 'Could not apply settings')
    } finally {
      setSaving(false)
    }
  }
  const groups = host
    ? Object.fromEntries(
        Object.entries(host.fields).map(([group, fields]) => [
          group,
          Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.display]))
        ])
      )
    : data?.groups
  const unknown = Boolean(file.error) || unconfirmed
  const waitsForApply = Boolean(host && (host.state === 'pending' || applying || found))
  // A read that fails while the core restarts changes nothing: the page waits until its deadline.
  const activating = applying || found
  return (
    <div className="core-settings">
      <ModelsHead
        title={tab === 'models' ? 'Reply Models' : tab === 'credentials' ? 'Core Credentials' : 'Core Configuration'}
        intro={
          tab === 'models'
            ? 'The primary route handles WhatsApp replies. The fallback takes eligible failures.'
            : tab === 'credentials'
              ? 'Set or replace a credential. Existing values stay private.'
              : 'Edit the Installed config.yml, Then Apply Saved Changes to the Core.'
        }
        disabled={result.loading || busy}
        onRefresh={refresh}
      />
      {(host || file.error) && (
        <SaveState
          state={
            applying
              ? 'Applying'
              : file.error || unconfirmed
                ? 'Unknown'
                : found
                  ? 'Applying'
                  : host?.state === 'pending' || behind
                    ? 'Saved'
                    : host?.state === 'current'
                      ? 'Active'
                      : 'Failed'
          }
        >
          <span>
            {applying || found
              ? 'Applying changes. Reconnecting to the core…'
              : file.error
                ? 'The last settings read failed.'
                : unconfirmed
                  ? 'The last change is unconfirmed. Refresh to read the host again.'
                  : host?.state === 'pending'
                    ? 'Saved changes are waiting. Applying restarts the core.'
                    : behind
                      ? 'The installed file has changes that need a core restart.'
                      : host?.state === 'current'
                        ? 'The core runs the saved settings.'
                        : host?.state === 'restored'
                          ? 'The previous settings still run.'
                          : 'The running settings are not confirmed.'}
          </span>
        </SaveState>
      )}
      {file.error && <p role="alert">The host settings middleware is unavailable. Refresh to reconnect.</p>}
      {/* The bar announces what waits, so this line speaks only without one. */}
      {notice && <p role={waitsForApply ? undefined : 'status'}>{notice}</p>}
      {confirmed &&
        host?.state === 'current' &&
        host.revision === confirmed &&
        !behind &&
        !file.error &&
        !unconfirmed && <p role="status">Changes are active.</p>}
      {failure && <p role="alert">{failure}</p>}
      {host?.state === 'restored' && !failure && (
        <p role="status">The previous settings were restored after a failed health check.</p>
      )}
      {host?.state === 'failed' && !failure && <p role="alert">Recovery needs attention on the host.</p>}
      {result.error && <p role="alert">Could not read the running core settings. Use Refresh to retry.</p>}
      {stale && unconfirmed && !result.error && (
        <p role="status">Which models run now is not known. Refresh to read the host again.</p>
      )}
      {(stale ? !unconfirmed : !data) && !result.error && <Loading layout="metric" />}
      {data && (
        <>
          {!stale && (
            <p className="core-activation" role="status">
              {states[data.activation]} · Applied {new Date(data.appliedAt).toLocaleString()}
            </p>
          )}
          {tab === 'models' && (
            <>
              {!stale && (
                <ModelCards
                  models={data.models}
                  status={modelStatus}
                  credential={(model) =>
                    model.credential === 'Host Claude login' ? (
                      model.credential
                    ) : (
                      <a href="#credentials">{model.credential}</a>
                    )
                  }
                />
              )}
              {host && <ModelEditor host={host} save={save} disabled={busy} />}
              {!stale && (
                <section className="dashboard-pane">
                  <h2>Routing Limits</h2>
                  <dl className="core-limits">
                    {[
                      ['Turn deadline', data.groups.llm?.turnDeadlineMs + ' ms'],
                      ['Retries', data.groups.llm?.maxRetries],
                      ['Breaker cooldown', data.groups.llm?.breakerMs + ' ms'],
                      ['Monthly budget', 'US$' + data.groups.llm?.monthlyBudgetUsd]
                    ].map(([label, value]) => (
                      <div key={String(label)}>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                  <a href="#core-config">View core configuration</a>
                </section>
              )}
            </>
          )}
          {tab === 'core-config' && groups && <ConfigGroups groups={groups} host={host} save={save} busy={busy} />}
          {tab === 'credentials' && (
            <section className="dashboard-pane">
              <h2>Deployment Environment</h2>
              <ul className="core-credentials">
                {(host?.credentials ?? data.credentials).map((c) => (
                  <li key={c.name}>
                    <div>
                      <strong>{c.purpose}</strong>
                      <code>{c.name}</code>
                    </div>
                    <span data-configured={c.present}>{c.present ? 'Set' : 'Not set'}</span>
                    {host && (
                      <CredentialEditor
                        revision={host.revision}
                        name={c.name}
                        present={c.present}
                        save={save}
                        disabled={busy}
                      />
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      <SaveBar
        open={waitsForApply}
        title={activating ? 'Applying changes' : unknown ? 'Saved, not confirmed' : 'Saved, not applied'}
        busy={activating}
        detail={activating ? null : 'Applying restarts the core.'}
      >
        {!activating && (
          <ApplyButton blocked={busy} onPress={() => void apply()}>
            Apply saved changes
          </ApplyButton>
        )}
      </SaveBar>
    </div>
  )
}
