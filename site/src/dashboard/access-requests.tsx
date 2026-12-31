import {
  type ComponentProps,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { Button, Empty, Picker, Section } from '@/components/ui'
import type { AccessAction, AccessRow } from '@/lib/access-answers'
import { personaChoices, personaLabel } from '@/lib/chat-view-model'
import { core, CoreError } from '@/lib/core'
import {
  allowed,
  type Card,
  confirmable,
  countText,
  displayName,
  expired,
  headingText,
  initial,
  loaded,
  managedRuntime,
  overtaken,
  readIsOut,
  reduce,
  refusalText,
  type RequestsEvent,
  type RequestsState,
  sections,
  stateText
} from './access-requests-state'
import { isAddressRefused, isDenied } from './card-state'
import { InstallationContext } from './context'
import { createClickGuard } from './click-guard'
import { useCoreRead, useRecheck } from './core-read'
import { credentialFeed } from './credential'
import { Loading } from './loading'
import { dashboardHref } from './navigation'
import { WorkspaceTools } from './workspace-tools'

/* Silent chat requests of the managed WhatsApp runtime (docs/trd/access-requests.md#requests-page). Numbers and
   names stay in this page's memory and on screen: no URL, title, storage, toast or log holds one. */

const REFRESH_MS = 30_000
const TOP = 'access-requests'
const titleId = (id: string) => `access-${id}-title`
const buttonId = (id: string, action: AccessAction) => `access-${id}-${action}`
const panelFocusId = (id: string) => `access-${id}-panel`

const labels: Record<AccessAction, string> = {
  approve: 'Approve DM',
  decline: 'Decline',
  block: 'Block',
  unblock: 'Unblock',
  revoke: 'Revoke'
}

/** Every button of a row, where it stands in the window. */
const placed = () =>
  [...document.querySelectorAll(`#${TOP} [data-row-button]`)].map((button) => {
    const { x, y } = button.getBoundingClientRect()
    return { button, x, y }
  })

/** How far the page and everything around it is scrolled. */
function scrollOffset(): string {
  const offsets: number[] = []
  for (let element = document.getElementById(TOP); element; element = element.parentElement)
    if (element.scrollTop || element.scrollLeft) offsets.push(element.scrollLeft, element.scrollTop)
  return offsets.join()
}

function useRequests() {
  const current = useRef(initial)
  const [state, setState] = useState<RequestsState>(initial)
  const sequence = useRef(0)
  const [guard] = useState(() => createClickGuard())
  /** The element the next render focuses. */
  const focusNext = useRef<string>(undefined)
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

  const offset = useRef('')
  const measure = useCallback(() => {
    offset.current = scrollOffset()
    guard.measure(placed(), current.current.list !== undefined)
  }, [guard])
  const scrolled = useCallback(() => {
    offset.current = scrollOffset()
    guard.scrolled(placed())
  }, [guard])

  useLayoutEffect(() => {
    const wanted = focusNext.current
    const row = focusedRow.current
    focusNext.current = undefined
    focusedRow.current = undefined
    if (wanted) {
      document.getElementById(wanted)?.focus()
      // Focus can scroll the page under a pointer that stands still.
      return measure()
    }
    const active = document.activeElement
    if (!row || (active && active !== document.body && !active.matches(':disabled'))) return
    const target = document.getElementById(titleId(row)) ?? document.getElementById(TOP)
    target?.focus({ preventScroll: true })
  }, [measure, state])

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

  // After every render, and when only a part of the page changed its size.
  useLayoutEffect(measure)
  useEffect(() => {
    const observer = new ResizeObserver(measure)
    observer.observe(document.getElementById(TOP)!)
    // The browser reports a scroll after the layout that caused it, which was measured by then.
    document.addEventListener('scroll', scrolled, { capture: true, passive: true })
    return () => {
      observer.disconnect()
      document.removeEventListener('scroll', scrolled, { capture: true })
    }
  }, [measure, scrolled])

  /**
   * Whether a click may act. What moved without a render, such as a banner above the page, counts here too. A click can
   * come before the event of the scroll that led to it.
   */
  function aimed(click: { currentTarget: object; detail: number }): boolean {
    if (scrollOffset() === offset.current) measure()
    else scrolled()
    return guard.allows(click.currentTarget, click.detail)
  }

  /** One owner decision, on the row as this render shows it. It is never sent again by this page. */
  async function decide(row: AccessRow, action: AccessAction) {
    const id = row.requestId
    const seq = ++sequence.current
    const shown = { nonce: row.nonce, policyRevision: state.list!.policyRevision }
    const card = dispatch({ type: 'send', id, action, seq, shown, now: Date.now() }).cards[id]
    if (card?.sending !== seq) return
    focusNext.current = titleId(id)
    const body =
      action === 'approve' ? { ...shown, character: card.choice!.id, characterRevision: card.choice!.revision! } : shown
    let result: 'ok' | 'unknown' | { refused: string } = 'ok'
    try {
      await core.decideAccess(id, action, body)
    } catch (error) {
      // A 401 withdraws the page through the credential feed, unless another sign-in has replaced that credential.
      if (isAddressRefused(error)) dispatch({ type: 'refused', address: true })
      // Only a 4xx says that nothing was decided.
      result = error instanceof CoreError && error.status < 500 ? { refused: error.code } : 'unknown'
    }
    // Without a credential the next read is the one after the sign-in. Another sign-in may have sent that one already.
    const again = readIsOut(current.current)
    dispatch({ type: 'answered', id, seq, result })
    if (again || !current.current.denied) void read()
  }

  function open(id: string, action: 'approve' | 'block' | 'revoke') {
    if (dispatch({ type: 'open', id, action }).cards[id]?.open) focusNext.current = panelFocusId(id)
  }

  function review(id: string) {
    focusNext.current = panelFocusId(id)
    dispatch({ type: 'review', id })
  }

  function close(id: string, action: AccessAction) {
    focusNext.current = buttonId(id, action)
    dispatch({ type: 'close', id })
  }

  return { state, dispatch, read, decide, open, review, close, aimed }
}

type Requests = ReturnType<typeof useRequests>

function time(iso: string) {
  return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

const labelOf = (row: AccessRow, action: AccessAction) =>
  action === 'approve' && row.kind === 'group' ? 'Approve Mentions' : labels[action]

/** A button that sends a decision is another one for each version of its row, so that a held key never crosses over. */
const versionKey = ({ state }: Requests, row: AccessRow) => `${row.nonce} ${state.list?.policyRevision}`

/** A button of a row: a pointer has to find it where it has been for a moment. */
function RowButton({
  requests,
  onPress,
  ...props
}: Omit<ComponentProps<typeof Button>, 'onClick'> & { requests: Requests; onPress: () => void }) {
  return <Button {...props} data-row-button="" onClick={(click) => requests.aimed(click) && onPress()} />
}

/** The characters and preview of one review, with its one approval button. */
function CharacterChoice({ requests, row, card }: { requests: Requests; row: AccessRow; card: Card }) {
  const [tick, reload] = useRecheck()
  const read = useCoreRead(core.checkedCharacters, tick)
  const characters = read.data?.characters
  const chosen = card.choice
  const previewId = useId()
  const staleId = useId()
  const busy = card.sending !== undefined
  const stale = overtaken(requests.state, row)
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
            disabled={busy || card.waiting !== undefined}
            onChange={(id) => {
              const choice = characters.find((pack) => pack.id === id)
              if (choice) requests.dispatch({ type: 'choose', id: row.requestId, choice })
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
            <dd className="m-0 break-all">{chosen.id}</dd>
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
      {stale && (
        <p id={staleId} className="m-0 text-down">
          This request changed since you opened this review, or the review took too long. Check the row, then review it
          again.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {/* Another button for each version, so that a key held on the one never presses the next. */}
        {stale ? (
          <RowButton
            key="review"
            requests={requests}
            size="sm"
            variant="primary"
            aria-describedby={`${titleId(row.requestId)} ${staleId}`}
            onPress={() => requests.review(row.requestId)}
          >
            Review Again
          </RowButton>
        ) : (
          <RowButton
            key={`${card.nonce} ${card.policyRevision}`}
            requests={requests}
            size="sm"
            variant="primary"
            aria-describedby={titleId(row.requestId)}
            disabled={!confirmable(requests.state, row, Date.now(), characters)}
            onPress={() => void requests.decide(row, 'approve')}
          >
            {labelOf(row, 'approve')}
          </RowButton>
        )}
        <RowButton
          requests={requests}
          size="sm"
          variant="outline"
          disabled={busy}
          onPress={() => requests.close(row.requestId, 'approve')}
        >
          Cancel
        </RowButton>
      </div>
    </>
  )
}

/** The review or the confirmation inside a row. */
function Panel({ requests, row, card }: { requests: Requests; row: AccessRow; card: Card }) {
  const heading = useId()
  const id = row.requestId
  if (card.action === 'approve') {
    const group = row.kind === 'group'
    const speaker = card.choice ? card.choice.displayName : 'The character you choose'
    return (
      <div role="group" aria-labelledby={heading} className="flex flex-col gap-3 border-t border-line pt-3">
        <h4 id={heading} className="m-0 text-[1rem] font-semibold">
          <span id={panelFocusId(id)} tabIndex={-1}>
            {group ? 'Approve Mentions in This Group' : 'Approve This Private Chat'}
          </span>
        </h4>
        <p className="m-0 font-mono break-all">{headingText(row)}</p>
        <p className="m-0 [overflow-wrap:anywhere]">
          {group
            ? `${speaker} will answer in this group. Every current and future member can ask by mentioning AIRA. ` +
              'Everyone in the group can read the replies. No private chat is approved. Nothing is sent now, and ' +
              'earlier messages stay unanswered.'
            : 'Only this private chat is approved. Nothing is sent, and earlier messages stay unanswered.'}
        </p>
        <CharacterChoice key={card.refusal ?? ''} requests={requests} row={row} card={card} />
      </div>
    )
  }
  const block = card.action === 'block'
  return (
    <div role="group" aria-labelledby={heading} className="flex flex-col gap-3 border-t border-line pt-3">
      <h4 id={heading} className="m-0 text-[1rem] font-semibold">
        {block ? (row.kind === 'group' ? 'Block This Group?' : 'Block This Number?') : 'Revoke This Approval?'}
      </h4>
      <p className="m-0">
        {block
          ? 'The block lasts until you lift it, also after a new link.'
          : 'New replies stop. One reply that was already on its way can still arrive.'}
      </p>
      <div className="flex flex-wrap gap-2">
        <RowButton
          key={versionKey(requests, row)}
          requests={requests}
          size="sm"
          variant="danger"
          aria-describedby={titleId(id)}
          disabled={!confirmable(requests.state, row, Date.now())}
          onPress={() => void requests.decide(row, card.action)}
        >
          {labels[card.action]}
        </RowButton>
        <RowButton
          requests={requests}
          id={panelFocusId(id)}
          size="sm"
          variant="outline"
          disabled={card.sending !== undefined}
          onPress={() => requests.close(id, card.action)}
        >
          Cancel
        </RowButton>
      </div>
    </div>
  )
}

function offered(row: AccessRow, now: number): AccessAction[] {
  if (expired(row, now)) return []
  if (row.state === 'requested') return row.unavailable ? ['decline', 'block'] : ['approve', 'decline', 'block']
  if (row.state === 'active') return ['revoke']
  return row.state === 'blocked' ? ['unblock'] : []
}

function Row({ requests, row }: { requests: Requests; row: AccessRow }) {
  const id = row.requestId
  const card = requests.state.cards[id]
  const now = Date.now()
  const can = allowed(requests.state, row, now)
  const actions = offered(row, now)
  const name = displayName(row.identity.name)
  const group = row.kind === 'group'
  const facts = [
    [group ? 'First Seen' : 'First Message', time(row.firstSeen)],
    [group ? 'Last Seen' : 'Last Message', time(row.lastSeen)],
    ...(row.expiresAt ? [['Expires', time(row.expiresAt)]] : []),
    ['State', stateText(row, now)]
  ]
  return (
    <li>
      <article
        data-request={id}
        aria-labelledby={titleId(id)}
        className="flex min-w-0 flex-col gap-2 rounded-card border border-line bg-card p-4"
      >
        <h3 id={titleId(id)} tabIndex={-1} className="m-0 font-mono text-[1.05rem] break-all">
          {headingText(row)}
        </h3>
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
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[0.92rem]">
          {facts.map(([term, value]) => (
            <div key={term} className="contents">
              <dt className="text-muted">{term}</dt>
              <dd className="m-0">{value}</dd>
            </div>
          ))}
        </dl>
        {row.unavailable && <p className="m-0">The WhatsApp runtime does not support groups now.</p>}
        {row.reason === 'membership_unverified' && (
          <p className="m-0">
            AIRA could not confirm that it is still in this group, so this approval ended. A new mention of AIRA makes a
            new request.
          </p>
        )}
        {row.state === 'activating' && <p className="m-0">Nothing can be decided until the activation ends.</p>}
        {actions.includes('approve') && !group && !row.identity.verified && (
          <p className="m-0">
            Approve DM is unavailable: WhatsApp has not confirmed which number this chat belongs to.
          </p>
        )}
        {card?.refusal && <p className="m-0 text-down">{refusalText(card.refusal)}</p>}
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
        {card?.open ? (
          <Panel requests={requests} row={row} card={card} />
        ) : (
          actions.length > 0 && (
            <>
              <div className="flex flex-wrap gap-2">
                {actions.map((action) => (
                  <RowButton
                    key={action === 'decline' || action === 'unblock' ? action + versionKey(requests, row) : action}
                    requests={requests}
                    id={buttonId(id, action)}
                    size="sm"
                    variant={action === 'approve' ? 'primary' : action === 'revoke' ? 'danger' : 'outline'}
                    aria-describedby={titleId(id)}
                    disabled={!can.has(action)}
                    onPress={() =>
                      action === 'decline' || action === 'unblock'
                        ? void requests.decide(row, action)
                        : requests.open(id, action)
                    }
                  >
                    {labelOf(row, action)}
                  </RowButton>
                ))}
              </div>
              {actions.includes('decline') && (
                <p className="m-0 text-[0.85rem] text-muted">
                  {group
                    ? 'Decline keeps AIRA silent in this group for 24 hours and does not leave it.'
                    : 'Decline pauses requests from this chat for 24 hours.'}
                </p>
              )}
              {actions.includes('unblock') && (
                <p className="m-0 text-[0.85rem] text-muted">
                  Unblock approves nothing. {group ? 'A new mention of AIRA' : 'A new message'} makes a new request.
                </p>
              )}
            </>
          )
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
      {/* One node for each result, so that equal ones and ones that arrive together are all announced. */}
      <p role="status" aria-atomic="false" className="sr-only">
        {state.said.map(({ n, text }) => (
          <span key={n}>{text}</span>
        ))}
      </p>
      {(state.failed || state.denied) && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-down">
            {state.denied
              ? state.address
                ? 'The core refused the address of this page. Open the dashboard with aira dashboard, then retry.'
                : 'The owner credential was refused. Sign in to see the requests.'
              : 'The requests could not be read. Nothing can be decided until they are.'}
          </p>
          <Button size="sm" variant="outline" onClick={() => void requests.read()}>
            Retry
          </Button>
        </div>
      )}
      {!state.list && !state.failed && !state.denied && <Loading>Loading requests…</Loading>}
      {state.list &&
        sections(state.list.requests).map((section) => (
          <Section key={section.title} title={section.title}>
            {section.rows.length ? (
              <ul className="m-0 flex list-none flex-col gap-3 p-0">
                {section.rows.map((row) => (
                  <Row key={row.requestId} requests={requests} row={row} />
                ))}
              </ul>
            ) : (
              !state.failed && <p className="m-0 text-muted">{section.empty}</p>
            )}
          </Section>
        ))}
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
