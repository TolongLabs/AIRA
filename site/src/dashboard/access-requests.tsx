import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Button, Empty, Picker, Section } from '@/components/ui'
import type { AccessAction, AccessRow } from '@/lib/access-answers'
import { personaChoices, personaLabel } from '@/lib/chat-view-model'
import { core, type CoreCharacter, CoreError } from '@/lib/core'
import {
  allowed,
  confirmable,
  countText,
  type Decision,
  displayName,
  expired,
  headingText,
  initial,
  loaded,
  managedRuntime,
  readIsOut,
  referenceText,
  reduce,
  refusalText,
  relativeText,
  type RequestsEvent,
  type RequestsState,
  rowRefusal,
  sections,
  stateText,
  unreadText
} from './access-requests-state'
import { isAddressRefused, isDenied } from './card-state'
import { InstallationContext } from './context'
import { useCoreRead, useRecheck } from './core-read'
import { credentialFeed } from './credential'
import { Loading } from './loading'
import { dashboardHref } from './navigation'
import { WorkspaceTools } from './workspace-tools'
import './access-requests.css'

/* Silent chat requests of the managed WhatsApp runtime (docs/trd/access-requests.md#requests-page). Numbers and
   names stay in this page's memory and on screen: no URL, title, storage, toast or log holds one. */

const REFRESH_MS = 30_000
const TOP = 'access-requests'
const titleId = (id: string) => `access-${id}-title`
const buttonId = (id: string, action: AccessAction) => `access-${id}-${action}`
const DIALOG = 'access-decision'
/** The usual double-click interval. */
const SETTLE_MS = 500

const labels: Record<AccessAction, string> = {
  approve: 'Approve DM',
  decline: 'Decline',
  block: 'Block',
  unblock: 'Unblock',
  revoke: 'Revoke'
}

function useRequests() {
  const current = useRef(initial)
  const [state, setState] = useState<RequestsState>(initial)
  const sequence = useRef(0)
  /** Where the focus goes when the dialog closes: the first of these that can take it. */
  const back = useRef<string[]>([])
  /** The row that held focus, in case the next render takes its control away. */
  const focusedRow = useRef<string>(undefined)

  const dispatch = useCallback((event: RequestsEvent) => {
    const next = reduce(current.current, event)
    if (next !== current.current) {
      focusedRow.current = document.activeElement?.closest('[data-request]')?.getAttribute('data-request') ?? undefined
      current.current = next
      setState(next)
    }
    return next
  }, [])

  useLayoutEffect(() => {
    const row = focusedRow.current
    focusedRow.current = undefined
    const active = document.activeElement
    if (!row || (active && active !== document.body && !active.matches(':disabled'))) return
    const target = document.getElementById(titleId(row)) ?? document.getElementById(TOP)
    target?.focus({ preventScroll: true })
  }, [state])

  const read = useCallback(async () => {
    const seq = ++sequence.current
    dispatch({ type: 'readStarted', seq })
    try {
      dispatch({ type: 'readDone', seq, list: await core.access() })
    } catch (error) {
      dispatch({ type: 'readFailed', seq, denied: isDenied(error), address: isAddressRefused(error) })
    }
  }, [dispatch])

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void read()
    }
    const unsubscribe = credentialFeed.subscribe({
      refused: () => void dispatch({ type: 'refused' }),
      renewed: () => void read(),
      // What another tab's sign-in replaced was read with the old credential.
      replaced: () => {
        dispatch({ type: 'refused' })
        void read()
      },
      written: () => undefined
    })
    void read()
    const timer = window.setInterval(refresh, REFRESH_MS)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      unsubscribe()
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [dispatch, read])

  /** One owner decision, as the dialog on the screen shows it. It is never sent again by this page. */
  async function decide(dialog: Decision) {
    const { id, action, nonce, policyRevision } = dialog
    const seq = ++sequence.current
    const card = dispatch({ type: 'send', seq, shown: dialog, now: Date.now() }).cards[id]
    if (card?.sending !== seq) return
    back.current = [titleId(id), TOP]
    const choice = action === 'approve' && { character: card.choice!.id, characterRevision: card.choice!.revision! }
    let result: 'ok' | 'unknown' | { refused: string } = 'ok'
    let address = false
    try {
      await core.decideAccess(id, action, { nonce, policyRevision, ...choice })
    } catch (error) {
      address = isAddressRefused(error)
      // Only a 4xx says that nothing was decided.
      result = error instanceof CoreError && error.status < 500 ? { refused: error.code } : 'unknown'
    }
    // Nothing was decided, and the page was withdrawn since. The sign-in reads the list, and one more read could only
    // fail and withdraw it again.
    const over = typeof result === 'object' && current.current.cards[id]?.void
    const again = readIsOut(current.current)
    dispatch({ type: 'answered', id, seq, result, address })
    // A withdrawn page reads again after the sign-in. This answer can overtake a read that a sign-in has sent already.
    if (!over && (again || !current.current.denied)) void read()
  }

  function open(id: string, action: AccessAction) {
    if (dispatch({ type: 'open', id, action }).dialog) back.current = [buttonId(id, action), titleId(id), TOP]
  }

  function review() {
    // Its button goes, and the focus stays in the dialog.
    document.getElementById(DIALOG)?.focus()
    dispatch({ type: 'review' })
  }

  function restoreFocus() {
    const active = document.activeElement
    if (active && active !== document.body) return
    for (const id of back.current) {
      const target = document.getElementById(id)
      target?.focus()
      if (target && document.activeElement === target) return
    }
  }

  return { state, dispatch, read, decide, open, review, restoreFocus }
}

type Requests = ReturnType<typeof useRequests>

const parts = { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' } as const

/** Redraws its own words only, and only when they change, so no control moves with the clock. */
function Time({ iso, past }: { iso: string; past: boolean }) {
  const [, setText] = useState('')
  const text = relativeText(iso, Date.now(), past)
  useEffect(() => {
    const timer = window.setInterval(() => setText(relativeText(iso, Date.now(), past)), 1000)
    return () => window.clearInterval(timer)
  }, [iso, past])
  return (
    <time dateTime={iso}>
      {text} <small>{new Date(iso).toLocaleString([], { ...parts, timeZoneName: 'short' })}</small>
    </time>
  )
}

const labelOf = (row: AccessRow, action: AccessAction) =>
  action === 'approve' && row.kind === 'group' ? 'Approve Mentions' : labels[action]

/** The characters and preview of one review. `children` gets the list that was read. */
function CharacterChoice({
  requests,
  dialog,
  children
}: {
  requests: Requests
  dialog: Decision
  children: (characters: CoreCharacter[] | undefined, choosing: boolean) => ReactNode
}) {
  const [tick, reload] = useRecheck()
  const read = useCoreRead(core.checkedCharacters, tick)
  const characters = read.data?.characters
  const chosen = dialog.choice
  // The open list lies between the dialog's words and its buttons, and moves them when it closes.
  const [choosing, setChoosing] = useState(false)
  const previewId = useId()
  return (
    <>
      {read.error !== undefined && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-down">The Character List Could Not Be Read.</p>
          <Button size="sm" variant="outline" onClick={reload}>
            Retry
          </Button>
        </div>
      )}
      {!characters && read.error === undefined && <Loading>Loading characters…</Loading>}
      {characters && !characters.length && <Empty>No Character Pack Is Loaded.</Empty>}
      {characters && characters.length > 0 && (
        <div className="flex flex-col gap-1">
          <span>Character</span>
          <Picker
            ariaLabel="Character"
            options={personaChoices(characters, null, 'standalone').map((pack) => ({
              value: pack.id,
              label: personaLabel(pack, 'standalone'),
              hint: `${pack.id} · ${pack.source === 'data' ? 'uploaded' : 'built in'}`
            }))}
            value={chosen?.id ?? null}
            placeholder={chosen ? personaLabel(chosen, 'standalone') : 'Choose a character'}
            onOpenChange={setChoosing}
            onChange={(id) => {
              const choice = characters.find((pack) => pack.id === id)
              if (choice) requests.dispatch({ type: 'choose', choice })
            }}
          />
        </div>
      )}
      {chosen && (
        <div>
          <span id={previewId} className="text-muted">
            Preview
          </span>
          <dl aria-labelledby={previewId} className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
            <dt className="text-muted">Name</dt>
            <dd className="m-0 [overflow-wrap:anywhere]">{chosen.displayName}</dd>
            <dt className="text-muted">ID</dt>
            <dd className="m-0 font-mono break-all">{chosen.id}</dd>
            <dt className="text-muted">Languages</dt>
            <dd className="m-0 [overflow-wrap:anywhere]">{chosen.languages.join(', ') || 'No language set'}</dd>
            <dt className="text-muted">Source</dt>
            <dd className="m-0">{chosen.source === 'data' ? 'Uploaded' : 'Built in'}</dd>
          </dl>
        </div>
      )}
      {chosen && characters && !loaded(chosen, characters) && (
        <p className="m-0 text-down">This character changed or is no longer loaded. Choose a character again.</p>
      )}
      {chosen && !chosen.revision && (
        <p className="m-0 text-down">This character’s files could not be read in full, so it cannot be used.</p>
      )}
      {children(characters, choosing)}
    </>
  )
}

function questionOf({ action }: Decision, group: boolean): string {
  const chat = group ? 'Group' : 'Chat'
  if (action === 'approve') return group ? 'Approve Mentions in This Group' : 'Approve This Private Chat'
  if (action === 'revoke') return 'Revoke This Approval?'
  if (action === 'block') return `Block This ${group ? 'Group' : 'Number'}?`
  return `${labels[action]} This ${chat}?`
}

function effectOf({ action, choice }: Decision, group: boolean): string {
  if (action === 'approve')
    return group
      ? `${choice?.displayName ?? 'The character you choose'} will answer in this group. Every current and future ` +
          'member can ask by mentioning AIRA. Everyone in the group can read the replies. No private chat is ' +
          'approved. Nothing is sent now, and earlier messages stay unanswered.'
      : 'Only this private chat is approved. Nothing is sent, and earlier messages stay unanswered.'
  if (action === 'decline')
    return group
      ? 'AIRA stays silent in this group for 24 hours and does not leave it.'
      : 'Requests from this chat are paused for 24 hours.'
  if (action === 'block') return 'The block lasts until you lift it, also after a new link.'
  if (action === 'revoke') return 'New replies stop. One reply that was already on its way can still arrive.'
  return `Nothing is approved. ${group ? 'A new mention of AIRA' : 'A new message'} makes a new request.`
}

const useHidden = () =>
  useSyncExternalStore(
    (changed) => {
      document.addEventListener('visibilitychange', changed)
      return () => document.removeEventListener('visibilitychange', changed)
    },
    () => document.visibilityState === 'hidden'
  )

/**
 * The button that sends the decision. It is disabled until what it would send has stood on a visible screen for a
 * while, so that the second click of a double click never decides. A change of the decision makes it another button.
 */
function DecideButton({ blocked, onPress, children }: { blocked: boolean; onPress: () => void; children: ReactNode }) {
  const [ready, setReady] = useState(false)
  const hidden = useHidden()
  useEffect(() => {
    setReady(false)
    if (blocked || hidden) return
    const timer = window.setTimeout(() => setReady(true), SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [blocked, hidden])
  return (
    <button type="button" disabled={blocked || hidden || !ready} onClick={onPress}>
      {children}
    </button>
  )
}

const unread = 'The requests could not be read. Nothing can be decided until they are.'

/** What a row and its dialog say of a chat below its number. */
function Identity({ row, rows }: { row: AccessRow; rows: readonly AccessRow[] }) {
  const name = displayName(row.identity.name)
  const reference = referenceText(row, rows)
  return (
    <>
      {reference && (
        <p className="m-0">
          <span className="text-muted">Reference: </span>
          <code>{reference}</code>
        </p>
      )}
      <p className="m-0 [overflow-wrap:anywhere]">
        <span className="text-muted">Name on WhatsApp: </span>
        {name ? (
          <>
            “<bdi dir="auto">{name}</bdi>”
          </>
        ) : (
          'Not given'
        )}
      </p>
    </>
  )
}

/** The one dialog of the page, where every decision is reviewed and sent. */
function DecisionDialog({ requests }: { requests: Requests }) {
  const { state } = requests
  const content = useRef<HTMLDivElement>(null)
  const { dialog } = state
  const row = dialog && state.list?.requests.find((each) => each.requestId === dialog.id)
  const group = row?.kind === 'group'
  const { dispatch } = requests
  const expiresAt = row?.state === 'requested' ? row.expiresAt : null
  useEffect(() => {
    if (!expiresAt) return
    // At most a week away, and it needs no further read.
    const wait = Math.max(0, Date.parse(expiresAt) - Date.now()) + 1
    const timer = window.setTimeout(() => dispatch({ type: 'expire', now: Date.now() }), wait)
    return () => window.clearTimeout(timer)
  }, [expiresAt, dispatch])
  const actions = (characters?: CoreCharacter[], choosing = false) =>
    dialog &&
    row && (
      <>
        {dialog.refusal && <p className="m-0 text-down">{refusalText(dialog.refusal)}</p>}
        {dialog.stale && (
          <p className="m-0 text-down">
            This request changed since you opened it, or the review took too long. Check it, then review it again.
          </p>
        )}
        {state.failed && (
          <div role="alert" className="flex flex-wrap items-center gap-3">
            <p className="m-0 text-down">{unread}</p>
            <Button size="sm" variant="outline" onClick={() => void requests.read()}>
              Retry
            </Button>
          </div>
        )}
        <div className="dashboard-modal-actions">
          <Dialog.Close asChild>
            <button type="button">Cancel</button>
          </Dialog.Close>
          {dialog.stale ? (
            <button type="button" onClick={requests.review}>
              Review Again
            </button>
          ) : (
            <DecideButton
              key={JSON.stringify([dialog.nonce, dialog.policyRevision, dialog.choice?.id, dialog.choice?.revision])}
              blocked={choosing || !confirmable(state, Date.now(), characters)}
              onPress={() => void requests.decide(dialog)}
            >
              {labelOf(row, dialog.action)}
            </DecideButton>
          )}
        </div>
      </>
    )
  return (
    <Dialog.Root open={Boolean(dialog && row)} onOpenChange={(open) => !open && requests.dispatch({ type: 'close' })}>
      <Dialog.Portal>
        <Dialog.Overlay className="dashboard-modal-scrim" />
        {dialog && row && (
          <Dialog.Content
            ref={content}
            className="dashboard-modal"
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              document.getElementById(DIALOG)?.focus()
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              requests.restoreFocus()
            }}
            // The second click of a double click on the row's button would close the dialog again.
            onInteractOutside={(event) => event.preventDefault()}
            // An open character list that has the focus takes Escape for itself.
            onEscapeKeyDown={(event) => {
              const list = content.current?.querySelector('[aria-expanded="true"]')?.parentElement
              if (list?.contains(document.activeElement)) event.preventDefault()
            }}
          >
            {/* The title keeps the id that names the dialog, so the focus goes inside it. */}
            <Dialog.Title>
              <span id={DIALOG} tabIndex={-1}>
                {questionOf(dialog, group)}
              </span>
            </Dialog.Title>
            {/* The chat is part of the description, so that a screen reader names it with the question. */}
            <Dialog.Description asChild>
              <div className="flex flex-col gap-3">
                <div>
                  <p className="request-name">{headingText(row, state.list!.requests)}</p>
                  <Identity row={row} rows={state.list!.requests} />
                </div>
                <p className="m-0 [overflow-wrap:anywhere]">{effectOf(dialog, group)}</p>
              </div>
            </Dialog.Description>
            {dialog.action === 'approve' ? (
              <CharacterChoice requests={requests} dialog={dialog}>
                {actions}
              </CharacterChoice>
            ) : (
              actions()
            )}
          </Dialog.Content>
        )}
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function offered(row: AccessRow, now: number): AccessAction[] {
  if (expired(row, now)) return []
  if (row.state === 'requested') return row.unavailable ? ['decline', 'block'] : ['approve', 'decline', 'block']
  if (row.state === 'active') return ['revoke']
  return row.state === 'blocked' ? ['unblock'] : []
}

/** The tone only repeats what the word says. */
const tones: Record<string, 'good' | 'waiting' | undefined> = {
  Active: 'good',
  'Waiting for Your Decision': 'waiting',
  Activating: 'waiting'
}

function Row({ requests, row }: { requests: Requests; row: AccessRow }) {
  const id = row.requestId
  const card = requests.state.cards[id]
  const rows = requests.state.list!.requests
  const now = Date.now()
  const can = allowed(requests.state, row, now)
  const actions = offered(row, now)
  const group = row.kind === 'group'
  const facts: [string, string][] = [
    [group ? 'First Seen' : 'First Message', row.firstSeen],
    [group ? 'Last Seen' : 'Last Message', row.lastSeen],
    ...(row.expiresAt ? [['Expires', row.expiresAt] as [string, string]] : [])
  ]
  const state = stateText(row, now, card)
  return (
    <li>
      <article data-request={id} aria-labelledby={titleId(id)} className="request">
        <div className="request-who">
          <h3 id={titleId(id)} tabIndex={-1} className="request-name">
            {headingText(row, rows)}
          </h3>
          <Identity row={row} rows={rows} />
        </div>
        <dl className="request-facts">
          {facts.map(([term, iso]) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>
                <Time iso={iso} past={term !== 'Expires'} />
              </dd>
            </div>
          ))}
          <div>
            <dt>State</dt>
            <dd>
              <span className="state-label" data-tone={tones[state]}>
                {state}
              </span>
            </dd>
          </div>
        </dl>
        <div className="request-notes">
          {row.unavailable && <p className="m-0">The WhatsApp runtime does not support groups now.</p>}
          {row.reason === 'membership_unverified' && (
            <p className="m-0">
              AIRA could not confirm that it is still in this group, so this approval ended. A new mention of AIRA makes
              a new request.
            </p>
          )}
          {row.state === 'activating' && <p className="m-0">Nothing can be decided until the activation ends.</p>}
          {actions.includes('approve') && !group && !row.identity.verified && (
            <p className="m-0">
              Approve DM is unavailable: WhatsApp has not confirmed which number this chat belongs to.
            </p>
          )}
          {card?.refusal && <p className="m-0 text-down">{rowRefusal(card, row)}</p>}
          {card?.refusal && card.choice && !can.has('approve') && (
            <p className="m-0 [overflow-wrap:anywhere]">Character you chose: {card.choice.displayName}</p>
          )}
          {card?.waiting === 'done' && <p className="m-0">{unreadText(card)}</p>}
          {card?.sending !== undefined && <p className="m-0">Sending your decision…</p>}
          {card?.waiting === 'unknown' && (
            <p className="m-0 text-down">The result is not confirmed. Nothing can be decided until the list is read.</p>
          )}
          {card?.approved && row.state === 'active' && !row.unavailable && (
            <p className="m-0">
              {group ? 'Ask a member to mention AIRA in a new message.' : 'Ask the contact to send a new message.'}{' '}
              Earlier messages stay unanswered.
            </p>
          )}
        </div>
        {actions.length > 0 && (
          <div className="request-actions">
            {actions.map((action) => (
              <Button
                key={action}
                id={buttonId(id, action)}
                size="sm"
                variant={action === 'approve' ? 'primary' : action === 'revoke' ? 'danger' : 'outline'}
                aria-haspopup="dialog"
                aria-describedby={titleId(id)}
                disabled={!can.has(action)}
                onClick={() => requests.open(id, action)}
              >
                {labelOf(row, action)}
              </Button>
            ))}
          </div>
        )}
      </article>
    </li>
  )
}

function Managed() {
  const requests = useRequests()
  const { state } = requests
  return (
    <div id={TOP} tabIndex={-1} className="flex min-w-0 flex-col gap-4">
      <WorkspaceTools>
        <a className="workspace-tool" href={dashboardHref('chats')}>
          Chat Directory
        </a>
      </WorkspaceTools>
      <DecisionDialog requests={requests} />
      {/* One node for each result, so that equal ones and ones that arrive together are all announced. `aria-live` keeps
          the region readable behind an open dialog. */}
      <p role="status" aria-live="polite" aria-atomic="false" className="sr-only">
        {state.said.map(({ n, text }) => (
          <span key={n}>{text}</span>
        ))}
      </p>
      {/* An open dialog says a failed read itself. */}
      {(state.denied || (state.failed && !state.dialog)) && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-down">
            {state.denied
              ? state.address
                ? 'The core refused the address of this page. Open the dashboard with aira dashboard, then retry.'
                : 'The owner credential was refused. Sign in to see the requests.'
              : unread}
          </p>
          <Button size="sm" variant="outline" onClick={() => void requests.read()}>
            Retry
          </Button>
        </div>
      )}
      {!state.list && !state.failed && !state.denied && <Loading>Loading requests…</Loading>}
      {state.list && (
        <div className="request-sections">
          {sections(state.list.requests).map((section) => (
            <section key={section.title} className="dashboard-pane" data-empty={!section.rows.length || undefined}>
              <h2 className="dashboard-pane-title">{section.title}</h2>
              {section.rows.length ? (
                <ul>
                  {section.rows.map((row) => (
                    <Row key={row.requestId} requests={requests} row={row} />
                  ))}
                </ul>
              ) : (
                !state.failed && <p className="m-0 text-muted">{section.empty}</p>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  )
}

function Unavailable() {
  return (
    <Section title="Requests">
      <Empty>Requests Is Not Available on This Installation (capability_unavailable).</Empty>
      <p className="m-0">
        <a href={dashboardHref('chats')}>Back to Chat Directory</a>
      </p>
    </Section>
  )
}

/** Only health says whether the runtime is the managed one. A later failed read changes nothing on screen. */
function Standalone() {
  const [tick, reload] = useRecheck()
  const health = useCoreRead(core.checkedHealth, tick)
  const [managed, setManaged] = useState<boolean>()
  const answer = health.data && managedRuntime(health.data)
  if (answer !== undefined && answer !== managed) setManaged(answer)
  if (managed === true) return <Managed />
  if (managed === false) return <Unavailable />
  if (health.error === undefined) return <Loading>Loading requests…</Loading>
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3">
      <p className="m-0 text-down">The Requests Could Not Be Read.</p>
      <Button size="sm" variant="outline" onClick={reload}>
        Retry
      </Button>
    </div>
  )
}

export default function AccessRequests() {
  return useContext(InstallationContext) === 'standalone' ? <Standalone /> : <Unavailable />
}

/** The number of chats that wait, or null where there is no Requests page. An unread list has no number. */
async function requestSummary(): Promise<{ count?: number } | null> {
  if (!managedRuntime(await core.checkedHealth())) return null
  try {
    const { requests } = await core.access()
    return { count: requests.filter((row) => row.state === 'requested').length }
  } catch (error) {
    if (isDenied(error)) throw error
    return {}
  }
}

function SummaryLink() {
  const [tick] = useRecheck()
  const summary = useCoreRead(requestSummary, tick).data
  if (!summary) return null
  return (
    <p className="m-0 mb-3 flex">
      <a className="workspace-tool gap-2" href={dashboardHref('chats/requests')}>
        Requests
        {summary.count !== undefined && <span>{countText(summary.count)}</span>}
      </a>
    </p>
  )
}

/** The Chat Directory's way to the Requests page. */
export function RequestsLink() {
  return useContext(InstallationContext) === 'standalone' ? <SummaryLink /> : null
}
