import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Button, ConfirmAction } from '@/components/ui'
import { core, CoreError, reasonText, type WhatsAppCode, type WhatsAppView } from '@/lib/core'
import { toast } from '@/lib/hooks'
import { isDenied } from './card-state'
import { useCoreRead, useRecheck } from './core-read'
import { credentialFeed } from './credential'
import { Loading } from './loading'
import { dashboardHref } from './navigation'
import {
  codeExpired,
  codePath,
  remainingText,
  secondsLeft,
  stateLine,
  stateViews,
  supersedes,
  timeCue,
  type PairingAction
} from './whatsapp-pairing-state'

// The owner pairs the managed WhatsApp runtime here (docs/trd/site.md#whatsapp-connection). The code lives in
// this component's memory and in its drawing, nowhere else.

const commands = ['aira whatsapp prepare --dry-run', 'aira whatsapp prepare --apply']
const changedElsewhere = 'This changed elsewhere. The current state is shown.'
const labels = {
  check: 'Check Again',
  show: 'Show Code',
  cancel: 'Cancel',
  confirm: 'Confirm',
  new: 'New Code',
  unlink: 'Unlink'
}

interface Outcome {
  lines: string[]
  /** Reads started before this were sent before the action settled. */
  since: number
  /** An unknown result holds every action until a later read succeeds. */
  unknown?: boolean
  /** The state and attempt the notice was first shown with. */
  key?: string
}

const isDamage = (error: unknown): boolean => error instanceof CoreError && error.code === 'whatsapp_unavailable'

function usePairing() {
  const [tick, reload] = useRecheck()
  // The client's own function is the shared identity: a settled write reaches every view of it, mounted or not.
  const { data, error, write } = useCoreRead(core.whatsapp, tick)
  // Damage found by a code request or an action withdraws the view before any read can say so.
  const [broken, setBroken] = useState<{ error: unknown; since: number }>()
  const failure = error ?? (broken && !(data && data.sentAt >= broken.since) ? broken.error : undefined)
  // The read guard orders requests. A generation older than the one shown is dropped here.
  const latest = useRef<WhatsAppView>(undefined)
  const held = latest.current
  if (failure) latest.current = undefined
  else if (
    data &&
    supersedes(held && { seq: held.sentAt, generation: held.generation }, {
      seq: data.sentAt,
      generation: data.generation
    })
  )
    latest.current = data
  const view = latest.current

  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden')
  const [beat, setBeat] = useState(0)
  const [outcome, setOutcome] = useState<Outcome>()
  const [busy, setBusy] = useState(false)
  const [drawing, setDrawing] = useState<WhatsAppCode & { attemptId: string }>()
  const pane = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const keepFocus = useRef(false)
  const acting = useRef(false)
  const asking = useRef(false)
  const epoch = useRef(0)

  const fresh = Boolean(outcome && view && view.sentAt >= outcome.since)
  const blocked = Boolean(outcome?.unknown && !fresh)
  // Controls belong to one state of one attempt: a change replaces them, also under the owner's focus.
  const key = failure ? 'failed' : view ? `${view.state}:${view.attemptId}` : 'loading'
  const lastKey = useRef(key)
  if (lastKey.current !== key) {
    lastKey.current = key
    // The Unlink question is portalled out of the pane and closes with the link it asked about.
    const active = document.activeElement
    keepFocus.current ||= Boolean(pane.current?.contains(active) || active?.closest('.dashboard-modal'))
  }

  // Each estimate of the attempt's end is at most as early as the truth allows, so the earliest one stands.
  const end = useRef<{ attemptId: string; at: number }>(undefined)
  if (view?.state === 'awaiting_scan') {
    const { attemptId, deadline } = view
    end.current = {
      attemptId: attemptId!,
      at: end.current?.attemptId === attemptId ? Math.min(end.current!.at, deadline!) : deadline!
    }
  }
  const seconds = view?.state === 'awaiting_scan' ? secondsLeft(end.current!.at, performance.now()) : undefined
  const attempt = view?.state === 'awaiting_scan' && visible ? view.attemptId : null
  const code =
    drawing && drawing.attemptId === attempt && seconds && !codeExpired(drawing.deadline, performance.now())
      ? drawing
      : undefined

  /** Drops the code, and any answer for it that is still on the way. */
  const forget = useCallback(() => {
    epoch.current++
    setDrawing(undefined)
  }, [])
  // The attempt ended, the state moved, the page was hidden or the pane closed.
  useEffect(() => forget, [attempt, forget])
  useEffect(
    () =>
      credentialFeed.subscribe({
        refused() {
          forget()
          setOutcome(undefined)
          setBroken(undefined)
        },
        renewed() {},
        replaced: forget,
        written() {}
      }),
    [forget]
  )

  useEffect(() => {
    const onVisibility = () => {
      const seen = document.visibilityState !== 'hidden'
      setVisible(seen)
      if (seen) reload()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [reload])

  useEffect(() => {
    if (!attempt) return
    const timer = window.setInterval(() => {
      setBeat((n) => n + 1)
      reload()
    }, 1000)
    return () => window.clearInterval(timer)
  }, [attempt, reload])

  // An expired code leaves the state, not only the screen.
  useEffect(() => {
    if (!drawing) return
    const timer = window.setTimeout(() => setDrawing(undefined), Math.max(0, drawing.deadline - performance.now()))
    return () => window.clearTimeout(timer)
  }, [drawing])

  // Asked for the open attempt, and again after its own expiry. Each read gives a pending code another chance.
  useEffect(() => {
    if (!attempt || asking.current) return
    if (drawing?.attemptId === attempt && !codeExpired(drawing.deadline, performance.now())) return
    asking.current = true
    const at = epoch.current
    const sent = credentialFeed.epoch()
    const current = () => at === epoch.current && sent === credentialFeed.epoch()
    core
      .whatsAppCode(attempt)
      .then(
        (next) => {
          if (current() && !codeExpired(next.deadline, performance.now())) setDrawing({ ...next, attemptId: attempt })
        },
        (refusal) => {
          // Pending, expired, ended or unreadable. The error is never worded; the next read settles the state.
          if (!current()) return
          setDrawing(undefined)
          if (isDamage(refusal)) setBroken({ error: refusal, since: performance.now() })
        }
      )
      .finally(() => {
        asking.current = false
      })
    // The drawing is left out: a code that arrives already spent must not be asked for again at once.
  }, [attempt, view, beat])

  // A notice stays with the state it was shown with.
  useEffect(() => {
    if (!outcome || !fresh) return
    if (outcome.key === undefined) setOutcome({ ...outcome, key })
    else if (outcome.key !== key) setOutcome(undefined)
  }, [outcome, fresh, key])

  const state = view?.state
  const known = useRef(state)
  useEffect(() => {
    if (!state) return
    if (known.current && known.current !== state) credentialFeed.written(core.setup)
    known.current = state
  }, [state])

  const damaged = isDamage(failure)
  useEffect(() => {
    if (damaged) credentialFeed.written(core.setup)
  }, [damaged])

  useLayoutEffect(() => {
    if (!keepFocus.current) return
    keepFocus.current = false
    const active = document.activeElement
    if (!active || active === document.body || active.closest('.dashboard-modal')) heading.current?.focus()
  }, [key, blocked])

  const scanned = view?.state === 'awaiting_scan' ? view.attemptId : undefined
  const before = useRef<{ attemptId?: string | null; seconds?: number }>({})
  const [cue, setCue] = useState('')
  useEffect(() => {
    const last = before.current
    before.current = { attemptId: scanned, seconds }
    if (seconds === undefined) {
      if (state !== 'expired') setCue('')
      else if (last.seconds !== undefined) setCue('The time to scan has ended.')
      return
    }
    // Another attempt is announced from its own start.
    const next = timeCue(last.attemptId === scanned ? last.seconds : undefined, seconds)
    if (next) setCue(next)
  }, [seconds, state, scanned])

  /** One owner action on the state that was shown. Nothing is repeated after it. */
  async function act(seen: WhatsAppView, run: () => Promise<WhatsAppView>, settles?: WhatsAppView['state']) {
    if (acting.current || blocked) return
    acting.current = true
    setBusy(true)
    setOutcome(undefined)
    keepFocus.current = true
    const written = write()
    // Also after the pane has gone: every view of the pairing and of setup progress reads again.
    const settle = (answer?: WhatsAppView) => {
      const counts = written(answer)
      credentialFeed.written(core.setup)
      return counts
    }
    try {
      const next = await run()
      const since = performance.now()
      if (next.state === seen.state && next.attemptId === seen.attemptId) keepFocus.current = false
      // A refused or replaced credential in between withdraws whatever this answer says.
      if (!settle({ ...next, sentAt: since })) return
      // A cancel that another attempt overtook is answered, not refused.
      if (settles && (next.state !== settles || next.attemptId !== seen.attemptId))
        setOutcome({ lines: [changedElsewhere], since })
    } catch (refusal) {
      const since = performance.now()
      if (!settle()) return
      if (isDamage(refusal)) setBroken({ error: refusal, since })
      else if (refusal instanceof CoreError && refusal.status < 500)
        setOutcome({ lines: [reasonText(refusal), changedElsewhere], since })
      else setOutcome({ lines: ['The result of that action is unknown.'], since, unknown: true })
    } finally {
      acting.current = false
      setBusy(false)
    }
  }

  let notice: string[] = []
  if (outcome?.unknown)
    notice = [`${outcome.lines[0]} ${blocked ? 'Actions wait until the state is read.' : 'This is the state now.'}`]
  else if (outcome && !failure && fresh) notice = outcome.lines

  return { view, failure, notice, busy, blocked, code, seconds, cue, pane, heading, act, retry: reload }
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

/** A read that failed. Damaged private state offers no action: it is repaired on the host. */
function Unavailable({ failure, retry }: { failure: unknown; retry: () => void }) {
  const damaged = failure instanceof CoreError && failure.code === 'whatsapp_unavailable'
  return (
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
  const { view, failure, notice, busy, blocked, code, seconds, cue, pane, heading, act, retry } = usePairing()
  const title = useId()

  function control(action: PairingAction, seen: WhatsAppView) {
    // Held after an unknown result, Unlink is a plain button: its question closes and focus stays in the pane.
    if (action === 'unlink' && !blocked)
      return (
        // A new generation is a different link, so an open question about the old one closes.
        <ConfirmAction
          key={seen.generation}
          label="Unlink"
          question="Unlink This WhatsApp Account?"
          warning="AIRA stops using this account at once. Remove the device under Linked devices on the phone."
          disabled={busy}
          onConfirm={() => act(seen, () => core.unlinkWhatsApp(seen.generation))}
        />
      )
    const pair = () => void act(seen, () => core.pairWhatsApp(seen.generation))
    const run = {
      check: retry,
      unlink: undefined,
      show: pair,
      new: pair,
      cancel: () => void act(seen, () => core.cancelWhatsApp(seen.attemptId!), 'cancelled'),
      confirm: () => void act(seen, () => core.confirmWhatsApp(seen.attemptId!))
    }[action]
    const primary = action === 'show' || action === 'new' || action === 'confirm'
    return (
      <Button
        key={action}
        size="sm"
        variant={primary ? 'primary' : 'outline'}
        className="aria-disabled:opacity-50"
        aria-disabled={((blocked || busy) && action !== 'check') || undefined}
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
      <p role="status" className="sr-only">
        {cue}
      </p>
    </section>
  )
}
