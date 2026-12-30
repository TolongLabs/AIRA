import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, ConfirmAction } from '@/components/ui'
import { CoreError, reasonText, type WhatsAppCode, type WhatsAppView } from '@/lib/core'
import { toast } from '@/lib/hooks'
import { isAddressRefused, refusalText } from './card-state'
import { Loading } from './loading'
import { dashboardHref } from './navigation'
import { isDamage, isLocked, noticeLines } from './whatsapp-pairing-reducer'
import {
  codePath,
  remainingText,
  secondsLeft,
  stateLine,
  stateViews,
  timeCue,
  type PairingAction
} from './whatsapp-pairing-state'
import { pairingStore } from './whatsapp-pairing-store'

// The owner pairs the managed WhatsApp runtime here (docs/trd/site.md#whatsapp-connection). This component feeds
// events to the pairing store and draws what it holds. The code lives in that memory and in its drawing only.

const commands = ['aira whatsapp prepare --dry-run', 'aira whatsapp prepare --apply']
const labels = {
  check: 'Check Again',
  show: 'Show Code',
  cancel: 'Cancel',
  confirm: 'Confirm',
  new: 'New Code',
  unlink: 'Unlink'
}

function usePairing() {
  const state = useSyncExternalStore(pairingStore.subscribe, pairingStore.get)
  const pane = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const keepFocus = useRef(false)

  useEffect(() => {
    const leave = pairingStore.mount(document.visibilityState === 'hidden')
    const onVisibility = () => pairingStore.visibility(document.visibilityState === 'hidden')
    const onFocus = () => pairingStore.read()
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      leave()
    }
  }, [])

  const failure = state.damage?.error ?? state.failure
  const view = failure ? undefined : state.view
  // Held until a read succeeds: an action is out, or its result is not yet known.
  const busy = Boolean(state.action)
  const held = isLocked(state) && !busy
  const scanning = view?.state === 'awaiting_scan'
  const polling = state.mounted && !state.hidden && (scanning || held)
  useEffect(() => {
    if (!polling) return
    const timer = window.setInterval(() => {
      pairingStore.tick()
      pairingStore.read()
    }, 1000)
    return () => window.clearInterval(timer)
  }, [polling])

  // Confirmed and not yet online: look again until it is, without waiting for the window.
  const waiting = state.mounted && !state.hidden && view?.state === 'ready' && !view.online
  useEffect(() => {
    if (!waiting) return
    const timer = window.setInterval(() => pairingStore.read(), 5000)
    return () => window.clearInterval(timer)
  }, [waiting])

  // The code leaves the state at the earlier of its own end and the attempt's.
  const expiry = state.end && Math.min(state.end.at, state.code?.deadline ?? state.end.at)
  useEffect(() => {
    if (expiry === undefined) return
    const timer = window.setTimeout(() => pairingStore.tick(), Math.max(0, expiry - performance.now()))
    return () => window.clearTimeout(timer)
  }, [expiry])

  // Controls belong to one state of one attempt: a change replaces them, also under the owner's focus.
  const key = failure
    ? isDamage(failure)
      ? 'damaged'
      : 'failed'
    : view
      ? `${view.state}:${view.attemptId}`
      : 'loading'
  const lastKey = useRef(key)
  if (lastKey.current !== key) {
    lastKey.current = key
    // The Unlink question is portalled out of the pane and closes with the link it asked about.
    const active = document.activeElement
    keepFocus.current ||= Boolean(pane.current?.contains(active) || active?.closest('.dashboard-modal'))
  }
  useLayoutEffect(() => {
    if (!keepFocus.current) return
    keepFocus.current = false
    const active = document.activeElement
    if (!active || active === document.body || active.closest('.dashboard-modal')) heading.current?.focus()
  }, [key, held, state.codeError])

  const seconds = scanning && state.end ? secondsLeft(state.end.at, performance.now()) : undefined
  const scanned = scanning ? view.attemptId : null
  const before = useRef<{ attemptId: string | null; seconds?: number }>({ attemptId: null })
  const [cue, setCue] = useState<{ attemptId: string | null; text: string }>({ attemptId: null, text: '' })
  useEffect(() => {
    const last = before.current
    before.current = { attemptId: scanned, seconds }
    if (seconds === undefined) {
      if (view?.state !== 'expired') setCue({ attemptId: null, text: '' })
      // The countdown may have said it already, on reaching zero.
      else if (last.seconds) setCue({ attemptId: null, text: 'The time to scan has ended.' })
      return
    }
    // Another attempt is announced from its own start.
    const next = timeCue(last.attemptId === scanned ? last.seconds : undefined, seconds)
    if (next) setCue({ attemptId: scanned, text: next })
  }, [seconds, view?.state, scanned])

  function act(kind: Parameters<typeof pairingStore.act>[0], seen: WhatsAppView) {
    keepFocus.current = true
    return pairingStore.act(kind, seen)
  }

  function retryCode() {
    keepFocus.current = true
    pairingStore.retryCode()
  }

  const notice = noticeLines(state)
  const { code, codeError } = state
  const retry = pairingStore.read
  return { view, failure, notice, busy, held, code, codeError, retryCode, seconds, cue, pane, heading, act, retry }
}

async function copyCommand(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast('Copied.')
  } catch {
    toast('Copy failed. Select the command text instead.', false)
  }
}

function HostCommands() {
  return (
    <>
      <p className="m-0 text-[0.8rem] text-faint">Run these on the host. The dashboard never runs host commands.</p>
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
    </>
  )
}

function PhoneSteps() {
  return (
    <ol className="m-0 list-decimal pl-5">
      <li>Open WhatsApp on the bot phone.</li>
      <li>
        Open <strong>Settings</strong>, then <strong>Linked devices</strong>.
      </li>
      <li>
        Tap <strong>Link a device</strong>.
      </li>
      <li>Scan the code.</li>
    </ol>
  )
}

/** Black on white with a four-module border, whatever the theme or forced colors say. A narrow phone gives it some
 *  of the pane's padding, so it stays large enough to scan. */
function PairingCode({ size, modules }: WhatsAppCode) {
  const side = size + 8
  return (
    <svg
      role="img"
      aria-label="WhatsApp Pairing Code"
      viewBox={`-4 -4 ${side} ${side}`}
      shapeRendering="crispEdges"
      className="block aspect-square w-[min(288px,calc(100%+16px))] shrink-0 self-center"
      style={{ forcedColorAdjust: 'none' }}
    >
      <rect x={-4} y={-4} width={side} height={side} fill="#fff" />
      <path d={codePath(size, modules)} fill="#000" />
    </svg>
  )
}

/** The open attempt has no code to draw, and the reason is one the owner has to act on. */
function CodeUnavailable({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2">
      <div role="alert">
        <strong>Code Unavailable</strong>
        <p className="m-0">{reasonText(error)}</p>
      </div>
      <Button size="sm" variant="outline" onClick={retry}>
        Retry
      </Button>
    </div>
  )
}

/** A read that failed. Damaged private state offers no action: it is repaired on the host. */
function Unavailable({ failure, retry }: { failure: unknown; retry: () => void }) {
  const damaged = isDamage(failure)
  const refused = failure instanceof CoreError && failure.status === 401
  const address = isAddressRefused(failure)
  return (
    <div className="flex flex-col items-start gap-2">
      <div role="alert">
        <strong>
          {address || refused
            ? refusalText(address)
            : failure instanceof CoreError
              ? 'WhatsApp Status Unavailable'
              : 'The Core Did Not Answer'}
        </strong>
        {failure instanceof CoreError && !refused && <p className="m-0">{reasonText(failure)}</p>}
        {damaged && (
          <p className="m-0">
            In the data folder, restore standalone/whatsapp.json and standalone/whatsapp-link.token from one backup, or
            move both aside to link again. Then restart AIRA and run aira whatsapp prepare --apply.
          </p>
        )}
      </div>
      {!damaged && (
        <Button size="sm" variant="outline" onClick={retry}>
          Retry
        </Button>
      )}
    </div>
  )
}

export function WhatsAppPairing() {
  const { view, failure, notice, busy, held, code, codeError, retryCode, seconds, cue, pane, heading, act, retry } =
    usePairing()
  const title = useId()

  function control(action: PairingAction, seen: WhatsAppView) {
    // Held after an unknown result, Unlink is a plain button: its question closes and focus stays in the pane.
    if (action === 'unlink' && !held)
      return (
        // A new generation is a different link, so an open question about the old one closes.
        <ConfirmAction
          key={seen.generation}
          label="Unlink"
          question="Unlink This WhatsApp Account?"
          warning="AIRA stops using this account at once. Remove the device under Linked devices on the phone."
          disabled={busy}
          onConfirm={() => act('unlink', seen)}
        />
      )
    const pair = () => void act('pair', seen)
    const run = {
      check: retry,
      unlink: undefined,
      show: pair,
      new: pair,
      cancel: () => void act('cancel', seen),
      confirm: () => void act('confirm', seen)
    }[action]
    const primary = action === 'show' || action === 'new' || action === 'confirm'
    return (
      <Button
        key={action}
        size="sm"
        variant={primary ? 'primary' : 'outline'}
        className="aria-disabled:opacity-50"
        aria-disabled={((held || busy) && action !== 'check') || undefined}
        onClick={run}
      >
        {action === 'confirm' ? `${labels.confirm} +${seen.account}` : labels[action]}
      </Button>
    )
  }

  function body(seen: WhatsAppView) {
    switch (seen.state) {
      case 'absent':
        return <HostCommands />
      case 'prepared':
        return (
          <>
            <p className="m-0">WhatsApp can restrict automated accounts. Use a dedicated number for AIRA.</p>
            <PhoneSteps />
          </>
        )
      case 'awaiting_scan':
        return (
          <>
            {codeError ? (
              <CodeUnavailable error={codeError.error} retry={retryCode} />
            ) : code ? (
              <PairingCode {...code} />
            ) : (
              <p className="m-0">Waiting for the code…</p>
            )}
            <p className="m-0">Time left: {remainingText(seconds ?? 0)}</p>
            <PhoneSteps />
          </>
        )
      case 'linked_unapproved':
        return <p className="m-0 font-mono text-[1.2rem] break-all">+{seen.account}</p>
      case 'ready':
        return (
          <>
            <dl className="system-facts">
              <dt>Linked Number</dt>
              <dd>+{seen.account}</dd>
              <dt>Connection</dt>
              <dd>{seen.online ? 'Online' : 'Offline'}</dd>
            </dl>
            <p className="m-0">
              AIRA stays silent until you allow a chat in{' '}
              <a className="underline" href={dashboardHref('chats')}>
                Chats
              </a>
              .
            </p>
          </>
        )
      default:
        return <p className="m-0">{stateLine(seen)}</p>
    }
  }

  return (
    <section ref={pane} className="dashboard-pane health-pairing" aria-labelledby={title}>
      <h2 ref={heading} id={title} tabIndex={-1} className="dashboard-pane-title">
        WhatsApp Connection
      </h2>
      {failure ? (
        <Unavailable failure={failure} retry={retry} />
      ) : !view ? (
        <Loading>Loading WhatsApp status…</Loading>
      ) : (
        // Keyed by attempt and state, so a control is never reused for another one under the owner's focus.
        <div key={`${view.state}:${view.attemptId}`} className="flex flex-col gap-3">
          <h3 className="m-0 text-[0.95rem] font-semibold">{stateViews[view.state].heading}</h3>
          {body(view)}
          <div className="flex flex-wrap items-center gap-2">
            {stateViews[view.state].actions.map((action) => control(action, view))}
          </div>
        </div>
      )}
      <p role="status" className="m-0 mt-2 empty:mt-0">
        {notice.map((line) => (
          <span key={line} className="block">
            {line}
          </span>
        ))}
      </p>
      {/* Keyed by attempt, so that the same words for another one are still a change. */}
      <p role="status" className="sr-only">
        <span key={cue.attemptId}>{cue.text}</span>
      </p>
    </section>
  )
}
