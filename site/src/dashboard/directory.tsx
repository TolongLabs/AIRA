import { Loading } from '@/dashboard/loading'
import { useContext, useEffect, useState } from 'react'
import { ChevronRight, Search } from 'lucide-react'
import { Input } from '@/components/ui'
import { ChatGlyph } from './profile-image'
import { FormSelect } from './form-select'
import { WorkspaceTools } from './workspace-tools'
import { core, CoreError, reasonText, type CoreCharacter, type CoreChat } from '@/lib/core'
import { pageReads, type ReadsState, unreadState } from '@/lib/page-reads'
import { Unconfirmed } from './selection-result'
import { personaChoices, personaLabel, STARTER_ID } from '@/lib/chat-view-model'
import { InstallationContext } from './context'
import { chatHref } from './navigation'
import { RequestsLink } from './access-requests'
import SelectionTable from './selection-table'

function inbound(iso: string | null | undefined): string {
  if (!iso) return 'Never'
  const date = new Date(iso)
  return Number.isFinite(date.getTime())
    ? date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
    : 'Unknown'
}

const isUnconfirmed = (error: unknown) => error instanceof CoreError && error.code === 'unconfirmed_write'

export default function Directory() {
  const [hostRows, setRows] = useState<CoreChat[] | null>(null)
  const installation = useContext(InstallationContext)
  /* A standalone directory draws only what the checked reader answered, in the order its reads started. */
  const standalone = installation === 'standalone'
  const [read, setRead] = useState<ReadsState<{ chats: CoreChat[] }>>(unreadState)
  const [reads] = useState(() => pageReads(core.settingsChats, setRead, reasonText))
  const rows = standalone ? (read.data?.chats ?? null) : hostRows
  const [packs, setPacks] = useState<CoreCharacter[] | null>(null)
  const personas = packs && new Map(packs.map((pack) => [pack.id, pack.displayName]))
  const [hostError, setError] = useState(false)
  const [personaId, setPersonaId] = useState('')
  const [hostReadbackFailed, setReadbackFailed] = useState(false)
  const error = standalone ? !read.data && read.error !== undefined : hostError
  const readbackFailed = standalone ? !!read.data && read.error !== undefined : hostReadbackFailed
  const params = new URLSearchParams(location.search)
  const [query, setQuery] = useState(params.get('search') ?? '')
  const [status, setStatus] = useState(params.get('status') ?? 'all')
  const [order, setOrder] = useState(params.get('order') ?? 'recent')
  const [page, setPage] = useState(Math.max(1, Number(params.get('page')) || 1))

  useEffect(() => {
    let live = true
    // A failure is in the state.
    if (standalone) reads.reread().catch(() => undefined)
    else
      core.chats().then(
        (data) => {
          if (live) setRows(data.chats)
        },
        () => {
          if (live) setError(true)
        }
      )
    core.characters().then(
      (data) => {
        if (live) setPacks(data.characters)
      },
      () => {
        if (live) setPacks([])
      }
    )
    return () => {
      live = false
    }
  }, [standalone, reads])

  const named = new Map<string, string>()
  const unnamed = { group: 0, dm: 0 }
  for (const chat of rows ?? []) {
    named.set(
      chat.chatId,
      chat.label.trim() || (chat.type === 'group' ? 'Unnamed group ' : 'Unnamed direct chat ') + ++unnamed[chat.type]
    )
  }
  const label = (chat: CoreChat) => named.get(chat.chatId) ?? 'Unnamed chat'
  const filtered = rows
    ?.filter(
      (chat) =>
        (status === 'all' || chat.status === status) && label(chat).toLowerCase().includes(query.trim().toLowerCase())
    )
    .sort(
      (a, b) =>
        (order === 'recent' ? (b.lastInboundAt ?? '').localeCompare(a.lastInboundAt ?? '') : 0) ||
        label(a).localeCompare(label(b), undefined, { numeric: true })
    )
  async function changeAccess(chat: CoreChat, status: CoreChat['status']) {
    // The read after the action draws a standalone row.
    if (standalone)
      return void (await core.confirmStatus(chat.chatId, status).catch((error: unknown) => {
        if (isUnconfirmed(error)) throw new Unconfirmed(reasonText(error))
        throw error
      }))
    await core.setStatus(chat.chatId, status)
    setRows((previous) => previous?.map((row) => (row.chatId === chat.chatId ? { ...row, status } : row)) ?? null)
  }
  async function reloadAssignments() {
    if (standalone) return void (await reads.reread().catch(() => undefined))
    try {
      setRows((await core.chats()).chats)
      setReadbackFailed(false)
    } catch {
      setReadbackFailed(true)
    }
  }
  async function assignPersona(chat: CoreChat) {
    if (!chat.settingsRevision) throw new Error('Chat revision unavailable. Refresh the directory.')
    const args = ['chat', chat.chatId, 'character', personaId, chat.settingsRevision] as const
    if (!standalone) return void (await core.setSetting(...args))
    await core.confirmSetting(...args).catch((error: unknown) => {
      throw new (isUnconfirmed(error) ? Unconfirmed : Error)(reasonText(error))
    })
  }

  const viewParams = new URLSearchParams(location.search)
  for (const [key, value] of [
    ['search', query],
    ['status', status === 'all' ? '' : status],
    ['order', order === 'recent' ? '' : order],
    ['page', page === 1 ? '' : String(page)]
  ]) {
    if (value) viewParams.set(key, value)
    else viewParams.delete(key)
  }
  const viewQuery = viewParams.toString()
  useEffect(() => {
    const url = new URL(location.href)
    url.search = viewQuery
    history.replaceState(history.state, '', url)
  }, [viewQuery])
  function fromDirectory(path: string) {
    return chatHref(path, viewParams)
  }
  return (
    <section className="directory">
      <WorkspaceTools>
        <a className="workspace-tool" href={fromDirectory('chats/defaults')}>
          Chat Defaults
        </a>
      </WorkspaceTools>
      <RequestsLink />
      <div className="directory-filters">
        <div className="directory-search">
          <Search aria-hidden="true" size={16} />
          <Input
            type="search"
            aria-label="Search chats"
            placeholder="Search Chats"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setPage(1)
            }}
          />
        </div>
        <FormSelect
          label="Filter replies"
          options={[
            { value: 'all', label: 'All Statuses' },
            { value: 'active', label: 'Active' },
            { value: 'pending', label: 'Pending' }
          ]}
          value={status}
          onChange={(value) => {
            setStatus(value)
            setPage(1)
          }}
        />
        <FormSelect
          label="Sort chats"
          options={[
            { value: 'recent', label: 'Recent Activity' },
            { value: 'name', label: 'Chat Name' }
          ]}
          value={order}
          onChange={(value) => {
            setOrder(value)
            setPage(1)
          }}
        />
      </div>
      {readbackFailed && (
        <p role="alert">
          Could not reload persona assignments. <button onClick={() => void reloadAssignments()}>Retry</button>
        </p>
      )}
      {error ? (
        <p role="alert">Chat Directory Unavailable.</p>
      ) : !filtered ? (
        <Loading>Loading…</Loading>
      ) : !filtered.length ? (
        <p>No Matching Chats.</p>
      ) : (
        <SelectionTable
          rows={filtered}
          caption="Chat Directory"
          viewId={JSON.stringify([query, status, order])}
          page={page}
          pageSize={10}
          onPageChange={setPage}
          getKey={(chat) => chat.chatId}
          getRowLabel={label}
          columns={[
            {
              id: 'name',
              header: 'Chat',
              render: (chat) => (
                <div className="directory-chat">
                  <ChatGlyph chat={chat} />
                  <div>
                    <a href={fromDirectory('chats/' + encodeURIComponent(chat.chatId) + '/settings')}>{label(chat)}</a>
                    <small>{chat.type === 'group' ? 'Group Chat' : 'Direct Chat'}</small>
                  </div>
                </div>
              )
            },
            {
              id: 'persona',
              header: 'Persona',
              render: (chat) => {
                const id = chat.settings['character']?.value
                if (typeof id !== 'string' || !id) return 'Unassigned'
                return personas ? (personas.get(id) ?? 'Unavailable') : 'Loading…'
              }
            },
            {
              id: 'status',
              header: 'Replies',
              render: (chat) => (
                <span className="directory-replies" data-active={chat.status === 'active'}>
                  {chat.status === 'active' ? 'Active' : 'Pending'}
                </span>
              )
            },
            { id: 'activity', header: 'Last Inbound', render: (chat) => inbound(chat.lastInboundAt) },
            {
              id: 'settings',
              header: 'Actions',
              render: (chat) => (
                <a
                  className="directory-settings"
                  aria-label={'Settings for ' + label(chat)}
                  href={fromDirectory('chats/' + encodeURIComponent(chat.chatId) + '/settings')}
                >
                  Settings <ChevronRight size={14} aria-hidden="true" />
                </a>
              )
            }
          ]}
          bulkActions={[
            ...(!readbackFailed && personas?.size
              ? [
                  {
                    id: 'assign',
                    primary: true,
                    label: 'Assign Persona',
                    confirmMessage: 'Choose a Persona for the Selected Chats.',
                    configure: (
                      <FormSelect
                        label="Persona to assign"
                        placeholder="Choose a persona"
                        value={personaId}
                        // A host lists every loaded pack here, so the starter counts as current.
                        options={personaChoices(packs ?? [], STARTER_ID, installation).map((pack) => ({
                          value: pack.id,
                          label: personaLabel(pack, installation)
                        }))}
                        onChange={setPersonaId}
                      />
                    ),
                    confirmDisabled: !personaId,
                    run: assignPersona,
                    onFinish: reloadAssignments
                  }
                ]
              : []),
            {
              id: 'activate',
              label: 'Activate',
              confirmMessage: 'Allow AIRA to Respond in These Selected Chats Under Their Sender Policies?',
              run: (chat) => changeAccess(chat, 'active'),
              onFinish: standalone ? reloadAssignments : undefined
            },
            {
              id: 'pending',
              label: 'Set Pending',
              confirmMessage: 'Stop AIRA from Answering in These Selected Chats?',
              run: (chat) => changeAccess(chat, 'pending'),
              onFinish: standalone ? reloadAssignments : undefined
            }
          ]}
        />
      )}
    </section>
  )
}
