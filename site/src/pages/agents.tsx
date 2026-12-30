import { useEffect, useRef, useState } from 'react'
import { Button, ConfirmAction, Field, Input } from '@/components/ui'
import { Loading } from '@/dashboard/loading'
import SelectionTable from '@/dashboard/selection-table'
import { type AgentChange, type AgentDashboard, type AgentPerson, core, reasonText } from '@/lib/core'
import '@/dashboard/automations.css'

const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const numbers = new Intl.NumberFormat()
function time(stamp: string | null) {
  if (!stamp || !Number.isFinite(Date.parse(stamp))) return 'Never'
  return <time dateTime={stamp}>{dates.format(new Date(stamp))}</time>
}

function Status({ status }: { status: AgentDashboard['status'] }) {
  const { listener, publicUrl, adapterSeenAt, capabilities, packsMissingLines } = status
  const supported = capabilities
    ? [
        capabilities.send && 'Sending',
        capabilities.mentions && 'Mentions',
        capabilities.groups && 'Group directory',
        capabilities.resolveLid && 'Linked identities'
      ]
        .filter(Boolean)
        .join(', ')
    : null
  return (
    <section className="dashboard-pane">
      <h2 className="dashboard-pane-title">Connection</h2>
      <dl className="system-facts">
        <dt>Listener</dt>
        <dd>{listener ? 'On' : 'Off'}</dd>
        <dt>Public address</dt>
        <dd translate="no">{publicUrl || 'Not configured'}</dd>
        <dt>Adapter last seen</dt>
        <dd>{time(adapterSeenAt)}</dd>
        <dt>Bridge support</dt>
        <dd>{supported === null ? 'Waiting for the adapter' : supported || 'None reported'}</dd>
        <dt>Missing agent lines</dt>
        <dd>{packsMissingLines.join(', ') || 'None'}</dd>
      </dl>
      {!listener && (
        <p>
          Access changes are saved while the listener is off. People can connect when you turn it on in the core
          configuration.
        </p>
      )}
    </section>
  )
}

export default function AgentsPage() {
  const [data, setData] = useState<AgentDashboard>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState(true)
  const [page, setPage] = useState(1)
  const [query, setQuery] = useState('')
  const current = useRef(0)
  async function request(work: () => Promise<AgentDashboard>, success = '', inDialog = false) {
    const version = ++current.current
    setPending(true)
    setError('')
    setNotice('')
    try {
      const updated = await work()
      if (version !== current.current) return
      setData(updated)
      setNotice(success)
    } catch (reason) {
      if (version === current.current) setError(reasonText(reason))
      if (inDialog) throw reason
    } finally {
      if (version === current.current) setPending(false)
    }
  }
  function refresh() {
    return request(core.agents)
  }
  function changeAccess(person: AgentPerson, change: AgentChange) {
    const messages = {
      allow: 'Access allowed',
      remove: 'Access removed',
      disconnect: 'Agents disconnected',
      clear_conflict: 'Conflict cleared',
      decline: 'Request declined',
      block: 'Requests blocked',
      unblock: 'Requests unblocked'
    }
    return request(
      () =>
        core.changeAgentPerson(
          person.subjectId,
          change,
          ['allow', 'decline', 'block', 'unblock'].includes(change) ? person.request?.at : undefined
        ),
      messages[change] + ' for ' + person.name + '.',
      !['allow', 'decline', 'unblock'].includes(change)
    )
  }
  useEffect(() => {
    void refresh()
    return () => {
      current.current++
    }
  }, [])
  function actions(person: AgentPerson) {
    const { allowed, conflicted, name, connections, request } = person
    const asked = request?.state === 'pending'
    return (
      <div className="agent-actions" role="group" aria-label={'Access for ' + name}>
        {conflicted && (
          <ConfirmAction
            label="Clear Conflict"
            question={'Clear the Identity Conflict for ' + name + '?'}
            warning="The bridge must verify the identity again."
            disabled={pending}
            failureText={error}
            onConfirm={() => changeAccess(person, 'clear_conflict')}
          />
        )}
        {allowed && connections > 0 && (
          <ConfirmAction
            label="Disconnect All"
            question={'Disconnect All Agents for ' + name + '?'}
            warning="This deletes their sessions and waiting messages. They can connect again."
            disabled={pending}
            failureText={error}
            onConfirm={() => changeAccess(person, 'disconnect')}
          />
        )}
        {allowed ? (
          <ConfirmAction
            label="Remove"
            question={'Remove Agent Access for ' + name + '?'}
            warning="This disconnects every machine and deletes sessions and waiting messages. They will need your permission to reconnect."
            disabled={pending}
            failureText={error}
            onConfirm={() => changeAccess(person, 'remove')}
          />
        ) : null}
        {request?.state === 'blocked' && (
          <Button size="sm" disabled={pending} onClick={() => void changeAccess(person, 'unblock')}>
            Unblock
          </Button>
        )}
        {asked && (
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={pending || conflicted}
              onClick={() => void changeAccess(person, 'allow')}
            >
              Approve
            </Button>
            <Button size="sm" disabled={pending} onClick={() => void changeAccess(person, 'decline')}>
              Decline
            </Button>
            <ConfirmAction
              label="Block"
              question={'Block Agent Requests from ' + name + '?'}
              warning={
                (allowed ? 'This also removes their agent access. ' : '') +
                'They can still chat with AIRA. You can unblock them here later.'
              }
              disabled={pending}
              failureText={error}
              onConfirm={() => changeAccess(person, 'block')}
            />
          </>
        )}
      </div>
    )
  }
  const search = query.trim().toLocaleLowerCase()
  // Someone who has no access and has not asked has nothing to act on here.
  const listed = data?.people.filter((p) => p.allowed || p.conflicted || p.request) ?? []
  const people = listed.filter((p) => p.name.toLocaleLowerCase().includes(search))
  return (
    <div className="automations-wrap agent-access">
      <section className="automations-list" aria-busy={pending}>
        <div className="automations-list-head">
          <h2 className="automations-kicker">People</h2>
          <Button size="sm" onClick={() => void refresh()} disabled={pending}>
            Refresh
          </Button>
        </div>
        <p>
          People ask for access by sending <code>/dev</code> to AIRA. Approving someone also turns on Agents in their
          direct chat.
        </p>
        {error && (
          <p className="automations-alert" role="alert">
            {error}
          </p>
        )}
        <div role="status">{notice}</div>
        {!data && pending && <Loading>Loading people…</Loading>}
        {data && (
          <>
            {(listed.length > 0 || query) && (
              <Field label="Search people">
                <Input
                  type="search"
                  name="person"
                  autoComplete="off"
                  aria-label="Search people"
                  placeholder="Name…"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    setPage(1)
                  }}
                />
              </Field>
            )}
            <SelectionTable<AgentPerson>
              caption="Agent access"
              itemLabel="People"
              rows={people}
              viewId={'agents-' + search}
              getKey={(p) => p.subjectId}
              getRowLabel={(p) => p.name}
              page={page}
              onPageChange={setPage}
              emptyMessage={
                search
                  ? 'No matching people. Clear the search to see everyone.'
                  : 'Nobody has asked yet. People you chat with can send /dev to AIRA.'
              }
              columns={[
                {
                  id: 'person',
                  header: 'Person',
                  render: (p) => (
                    <>
                      <bdi>{p.name}</bdi>
                      <small>
                        {p.request?.state === 'pending' ? (
                          <span className="agent-request">Requested access · {time(p.request.at)}</span>
                        ) : p.allowed ? (
                          'Allowed'
                        ) : p.request ? (
                          'Blocked'
                        ) : (
                          'No access'
                        )}
                        {p.conflicted ? ' · Identity conflict' : ''}
                      </small>
                    </>
                  )
                },
                {
                  id: 'usage',
                  header: 'Connections',
                  render: (p) =>
                    p.allowed ? (
                      <>
                        {numbers.format(p.machines)} {p.machines === 1 ? 'machine' : 'machines'} ·{' '}
                        {numbers.format(p.apps)} {p.apps === 1 ? 'app' : 'apps'}
                      </>
                    ) : null
                },
                { id: 'last', header: 'Last used', render: (p) => (p.allowed ? time(p.lastUsedAt) : null) },
                { id: 'access', header: 'Actions', render: actions }
              ]}
            />
          </>
        )}
      </section>
      {data && <Status status={data.status} />}
    </div>
  )
}
