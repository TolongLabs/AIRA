import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Button, ConfirmAction } from '@/components/ui'
import { core, CoreError, reasonText, type WhatsAppCode, type WhatsAppView } from '@/lib/core'
import { toast } from '@/lib/hooks'
import { isDenied } from './card-state'
import { Loading } from './loading'
import { dashboardHref } from './navigation'
import {
  codeExpired,
  codePath,
  remainingText,
  secondsLeft,
  type Shown,
  stateLine,
  stateViews,
  supersedes,
  timeCue,
  type PairingAction
} from './whatsapp-pairing-state'

// The owner pairs the managed WhatsApp runtime here (docs/trd/site.md#whatsapp-connection). The code lives in
// this component's memory and in its drawing, nowhere else.

const commands = ['aira whatsapp prepare --dry-run', 'aira whatsapp prepare --apply']
const refusals = ['stale_generation', 'pairing_in_progress', 'not_linked']
const labels = { check: 'Check Again', show: 'Show Code', cancel: 'Cancel', confirm: 'Confirm', new: 'New Code' }

function usePairing(onChange: () => void) {
  const [view, setView] = useState<WhatsAppView>()
  const [failure, setFailure] = useState<unknown>()
  const [notice, setNotice] = useState<{ text: string; state: WhatsAppView['state'] }>()
  const [code, setCode] = useState<WhatsAppCode>()
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden')
  const [now, setNow] = useState(() => Date.now())
  const pane = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const keepFocus = useRef(false)
  const issued = useRef(0)
  const shown = useRef<Shown>(undefined)
  const current = useRef<WhatsAppView>(undefined)
  const epoch = useRef(0)
  const asking = useRef(false)
  const acting = useRef(false)
  const changed = useRef(onChange)
  changed.current = onChange

  /** Drops the code, and any answer for it that is still on the way. */
  const forget = useCallback(() => {
    epoch.current++
    setCode(undefined)
  }, [])

  const hadFocus = () => Boolean(pane.current?.contains(document.activeElement))

  const apply = useCallback(
    (next: WhatsAppView, seq: number) => {
      if (!supersedes(shown.current, { seq, generation: next.generation })) return
      shown.current = { seq, generation: next.generation }
      const before = current.current
      current.current = next
      if (next.state !== 'awaiting_scan' || next.attemptId !== before?.attemptId) forget()
      if (before && before.state !== next.state) {
        keepFocus.current ||= hadFocus()
        changed.current()
      }
      setNow(Date.now())
      setView(next)
      setFailure(undefined)
    },
    [forget]
  )

  const fail = useCallback(
    (error: unknown, seq: number) => {
      if (shown.current && seq < shown.current.seq) return
      // An error shows no generation, so the next answer is not held to the old one.
      shown.current = { seq, generation: 0 }
      keepFocus.current ||= hadFocus()
      forget()
      setFailure(() => error)
    },
    [forget]
  )

  const read = useCallback(async () => {
    const seq = ++issued.current
    try {
      apply(await core.whatsapp(), seq)
    } catch (error) {
      fail(error, seq)
    }
  }, [apply, fail])

  /** One owner action. A refusal shows the current state and is never repeated. */
  async function act(run: (seen: WhatsAppView) => Promise<WhatsAppView>) {
    const seen = current.current
    if (!seen || acting.current) return
    acting.current = true
    setNotice(undefined)
    keepFocus.current = true
    const seq = ++issued.current
    try {
      const next = await run(seen)
      if (next.state === seen.state) keepFocus.current = false
      apply(next, seq)
    } catch (error) {
      if (!(error instanceof CoreError) || error.code === 'whatsapp_unavailable') fail(error, seq)
      else {
        await read()
        const text = refusals.includes(error.code)
          ? 'This changed elsewhere. The current state is shown.'
          : reasonText(error)
        if (current.current) setNotice({ text, state: current.current.state })
      }
    } finally {
      acting.current = false
    }
  }

  useEffect(() => {
    const onVisibility = () => {
      const seen = document.visibilityState !== 'hidden'
      setVisible(seen)
      if (seen) void read()
      else forget()
    }
    const onFocus = () => void read()
    void read()
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      epoch.current++
    }
  }, [read, forget])

  const scanning = view?.state === 'awaiting_scan' && visible && !failure

  useEffect(() => {
    if (!scanning) return
    let live = true
    let timer = window.setTimeout(poll, 1000)
    async function poll() {
      await read()
      if (live) timer = window.setTimeout(poll, 1000)
    }
    const clock = window.setInterval(() => setNow(Date.now()), 1000)
    return () => {
      live = false
      window.clearTimeout(timer)
      window.clearInterval(clock)
    }
  }, [scanning, read])

  // Asked for the open attempt, and again after its own expiry. Each read gives a pending code another chance.
  useEffect(() => {
    if (!scanning || !view.attemptId || asking.current) return
    if (code && !codeExpired(code.expiresAt, Date.now())) return
    asking.current = true
    const at = epoch.current
    core
      .whatsAppCode(view.attemptId)
      .then(
        (answer) => {
          if (at === epoch.current) setCode(answer)
        },
        () => {
          // Pending, expired or ended. The error is never worded; the next read settles the state.
          if (at === epoch.current) setCode(undefined)
        }
      )
      .finally(() => {
        asking.current = false
      })
  }, [scanning, view, code])

  useLayoutEffect(() => {
    if (!keepFocus.current) return
    keepFocus.current = false
    const active = document.activeElement
    if (!active || active === document.body || active.closest('.dashboard-modal')) heading.current?.focus()
  }, [view?.state, failure])

  const seconds = view?.state === 'awaiting_scan' ? secondsLeft(view.expiresAt, now) : undefined
  const before = useRef<number>(undefined)
  const [cue, setCue] = useState('')
  useEffect(() => {
    const last = before.current
    before.current = seconds
    if (seconds === undefined) {
      if (view?.state !== 'expired') setCue('')
      else if (last !== undefined) setCue('The time to scan has ended.')
      return
    }
    const next = timeCue(last, seconds)
    if (next) setCue(next)
  }, [seconds, view?.state])

  const retry = () => void read()
  return { view, failure, notice, code, seconds, cue, pane, heading, act, retry }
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

/** `onChange` runs when the state moves, so that the setup progress above follows it. */
export function WhatsAppPairing({ onChange }: { onChange: () => void }) {
  const { view, failure, notice, code, seconds, cue, pane, heading, act, retry } = usePairing(onChange)
  const title = useId()

  function control(action: PairingAction, seen: WhatsAppView) {
    if (action === 'unlink')
      return (
        // A new generation is a different link, so an open question about the old one closes.
        <ConfirmAction
          key={seen.generation}
          label="Unlink"
          question="Unlink This WhatsApp Account?"
          warning="AIRA stops using this account at once. Remove the device under Linked devices on the phone."
          onConfirm={() => act(() => core.unlinkWhatsApp(seen.generation))}
        />
      )
    const run = {
      check: retry,
      show: () => void act((now) => core.pairWhatsApp(now.generation)),
      new: () => void act((now) => core.pairWhatsApp(now.generation)),
      cancel: () => void act((now) => core.cancelWhatsApp(now.attemptId!)),
      confirm: () => void act((now) => core.confirmWhatsApp(now.attemptId!))
    }[action]
    const primary = action === 'show' || action === 'new' || action === 'confirm'
    return (
      <Button key={action} size="sm" variant={primary ? 'primary' : 'outline'} onClick={run}>
        {labels[action]}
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
            {code ? <PairingCode {...code} /> : <p className="m-0">Waiting for the code…</p>}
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
    <section ref={pane} className="dashboard-pane" aria-labelledby={title}>
      <h2 ref={heading} id={title} tabIndex={-1} className="dashboard-pane-title">
        WhatsApp Connection
      </h2>
      {failure ? (
        <div className="flex flex-col items-start gap-2">
          <div role="alert">
            <strong>
              {isDenied(failure)
                ? 'The Core Refused the Owner Token'
                : failure instanceof CoreError
                  ? 'WhatsApp Status Unavailable'
                  : 'The Core Did Not Answer'}
            </strong>
            {failure instanceof CoreError && !isDenied(failure) && <p className="m-0">{reasonText(failure)}</p>}
          </div>
          <Button size="sm" variant="outline" onClick={retry}>
            Retry
          </Button>
        </div>
      ) : !view ? (
        <Loading>Loading WhatsApp status…</Loading>
      ) : (
        // Keyed by state, so a control is never reused for a different action under the owner's focus.
        <div key={view.state} className="flex flex-col gap-3">
          <h3 className="m-0 text-[0.95rem] font-semibold">{stateViews[view.state].heading}</h3>
          {body(view)}
          <div className="flex flex-wrap items-center gap-2">
            {stateViews[view.state].actions.map((action) => control(action, view))}
          </div>
        </div>
      )}
      <p role="status" className="m-0 mt-2 empty:mt-0">
        {!failure && notice && notice.state === view?.state ? notice.text : ''}
      </p>
      <p role="status" className="sr-only">
        {cue}
      </p>
    </section>
  )
}
