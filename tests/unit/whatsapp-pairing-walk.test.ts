import { describe, expect, it } from 'vitest'
import {
  changedElsewhere,
  countdown,
  initialPairing,
  isLocked,
  lookEvery,
  noticeLines,
  type PairingEvent,
  type PairingState,
  reducePairing,
  wantsCode
} from '../../site/src/dashboard/whatsapp-pairing-reducer.js'
import { CoreError, type WhatsAppView } from '../../site/src/lib/core.js'

// Every order of events up to a length, from a few starting points, against the pane's rules. Invented values only.
// The rules keep their own record of what was taken, so that they do not depend on what the pane happens to show.

const LENGTH = 5

interface Request {
  id: number
  credential: number
  /** For a code request: the attempt it asked about, and whether anything has made its answer moot. */
  attempt?: string
  dead?: boolean
}

/** The reducer's state, the requests the world still owes an answer, and what the rules remember on their own. */
interface Node {
  state: PairingState
  reads: Request[]
  actions: Request[]
  codes: Request[]
  /** The request number at which damage was last learned, until a later read is answered. */
  damageAt?: number
  /** The number of the latest-started request whose answer was taken: a view, a failure or damage. */
  newest: number
  /** A read numbered up to this one was shut out by damage, a closed pane or another credential. */
  barrier: number
  /** The last state that was taken, whatever is shown now: its generation and the latest request then started. */
  accepted?: { generation: number; at: number; byAction: boolean }
  /** The open attempt and its earliest deadline, whatever is shown now. */
  live?: { attempt: string; until: number }
  /** Whether the latest change of the credential was a refusal, and whether the owner has signed in since. */
  refusedLast?: boolean
  signedIn?: boolean
  /** A refusal or an unknown result that no later read has settled. */
  open?: { since: number; refused: boolean }
  /** A Cancel that answered for another attempt, until the next read that is shown has said so. */
  owed?: { since: number }
  /** What the last step broke, noticed while it was applied. */
  broke?: string
}

type Event = Omit<PairingEvent, 'now'> & Record<string, unknown>

function view(name: WhatsAppView['state'], attemptId: string, generation: number, now: number): WhatsAppView {
  const scanning = name === 'awaiting_scan'
  const linked = name === 'linked_unapproved' || name === 'ready'
  return {
    schemaVersion: 1,
    state: name,
    reason: name === 'cancelled' ? 'owner_cancelled' : null,
    generation,
    attemptId,
    expiresAt: scanning ? '2030-01-01T00:00:00.000Z' : null,
    online: false,
    account: linked ? '1234567890' : null,
    deadline: scanning ? now + 100 : null,
    sentAt: 0
  }
}

const damage = new CoreError(503, 'whatsapp_unavailable')
const forbiddenDamage = new CoreError(403, 'whatsapp_unavailable')
const forbiddenPending = new CoreError(403, 'code_pending')
const refusal = new CoreError(409, 'not_linked')
const lost = new TypeError('failed')

/** One step of the world: the event, which owed answer it used up, and what the rules make of it. */
function apply(node: Node, event: Event, now: number): Node {
  const state = reducePairing(node.state, { ...event, now } as PairingEvent)
  const next: Node = { ...node, state, broke: undefined }
  const { type } = event
  const broke = (rule: string) => (next.broke ??= rule)
  const current = event.credential === node.state.credential
  const owed = (list: Request[]) => list.filter((request) => request.id !== (event.seq ?? event.id))
  if (type === 'readStarted') next.reads = [...node.reads, { id: state.issued, credential: state.credential }]
  if (type === 'readAnswered' || type === 'readFailed') next.reads = owed(node.reads)
  if (type === 'actionAnswered' || type === 'actionFailed' || type === 'actionUnsent') next.actions = owed(node.actions)
  if (type === 'codeAnswered' || type === 'codeFailed') next.codes = owed(node.codes)
  if (type === 'actionStarted' && state.action !== node.state.action) {
    next.actions = [...node.actions, { id: state.action!.id, credential: state.credential }]
    if (node.owed) broke('no action while a notice is owed')
  }
  if (type === 'codeStarted' && state.asking !== node.state.asking && state.asking)
    next.codes = [...node.codes, { id: state.asking.id, credential: state.credential, attempt: state.asking.attemptId }]

  const error = 'error' in event ? event.error : undefined
  const damaging = current && error === damage
  if (error instanceof CoreError && error.status === 403 && state.damage !== node.state.damage)
    broke('a 403 is the address, never damage')
  if (damaging) next.damageAt = state.issued
  else if (current && type === 'readAnswered' && (event.seq as number) > (node.damageAt ?? Infinity))
    next.damageAt = undefined
  if (damaging || type === 'unmount' || type === 'credential') next.barrier = state.issued
  if (damaging || type === 'unmount' || type === 'mount' || type === 'credential') {
    next.accepted = undefined
    next.live = undefined
  }
  if (type === 'credential') {
    next.refusedLast = event.refused as boolean
    next.signedIn = false
    next.open = undefined
    next.owed = undefined
  }
  if (type === 'renewed') next.signedIn = true

  // An action counts from when it was asked for; damage is as new as everything started before it was learned.
  const asked = (type === 'readAnswered' || type === 'readFailed' ? event.seq : event.id) as number
  const answer = event.view as WhatsAppView | undefined
  const given = answer !== undefined && state.view === answer && node.state.view !== answer
  const failed = type === 'readFailed' && !damaging && state.failure === error && state !== node.state
  if ((given || (failed && state.floor !== node.state.floor)) && asked < node.newest)
    broke('an answer is never applied over the answer to a later request')
  if (given) {
    const { accepted } = node
    if (accepted && asked <= accepted.at) {
      if (answer.generation < accepted.generation) broke('an older generation that was out is dropped')
      if (accepted.byAction && type === 'readAnswered' && answer.generation === accepted.generation)
        broke('a read out with an action’s answer does not replace it at the same generation')
    }
    next.accepted = { generation: answer.generation, at: state.issued, byAction: type === 'actionAnswered' }
    const open = answer.state === 'awaiting_scan' ? answer.attemptId! : undefined
    const until = next.live && next.live.attempt === open ? next.live.until : Infinity
    next.live = open ? { attempt: open, until: Math.min(until, answer.deadline!) } : undefined
  }
  if (type === 'readAnswered' && current) {
    const newer = !node.accepted || answer!.generation > node.accepted.generation
    if (asked > node.barrier && asked > node.newest && newer && state.view !== answer)
      broke('a read that is newer by number and generation is shown')
  }
  if (given || failed) next.newest = Math.max(node.newest, asked)
  if (damaging) next.newest = state.issued
  // A refusal or a loss is the answer to the action's own request, though it shows no state.
  const action = node.state.action
  const settles = current && action !== undefined && action.id === event.id
  if (settles && type === 'actionFailed' && !damaging) {
    next.newest = Math.max(node.newest, asked)
    next.open = { since: node.state.issued, refused: error === refusal }
  }
  const applied = type === 'readAnswered' && state.view === answer
  if (applied && node.open && asked > node.open.since) next.open = undefined

  // A Cancel that met another attempt says so: with its answer, or with the next read that is shown.
  if (settles && type === 'actionAnswered' && action.kind === 'cancel') {
    const own = answer!.state === 'cancelled' && answer!.attemptId === action.seen.attemptId
    if (!own && state.view === answer && !noticeLines(state).includes(changedElsewhere))
      broke('an overtaken Cancel says that this changed elsewhere')
    if (!own && state.view !== answer) next.owed = { since: node.state.issued }
  }
  if (applied && next.owed && asked > next.owed.since) {
    if (!noticeLines(state).includes(changedElsewhere)) broke('an owed notice is shown with the next read')
    next.owed = undefined
  }

  // A code request counts while its attempt is the open one of this pane, before its deadline.
  const { live } = next
  next.codes = next.codes.map((request) =>
    request.dead || (live && live.attempt === request.attempt && now < live.until && state.mounted)
      ? request
      : { ...request, dead: true }
  )
  const code = node.codes.find((request) => request.id === event.id)
  const still = code && !code.dead && live && live.attempt === code.attempt && now < live.until
  if (type === 'codeFailed' && current && still && error !== damage && !state.codeError)
    broke('a code request’s failure is shown, also after a failed read')
  if (type === 'actionUnsent' && state.unsent && !node.state.unsent) {
    const since = state.credential - (event.sent as number)
    if (since > 1 || (since === 1 && (!node.refusedLast || node.signedIn)))
      broke('a not-sent notice belongs to its own refusal, before the owner signs in again')
  }
  return next
}

/** Everything that can happen next, in every order of the answers that are still owed. */
function events(node: Node, now: number): [string, Event, number?][] {
  const { state } = node
  const list: [string, Event, number?][] = [
    ['read starts', { type: 'readStarted' }],
    [state.hidden ? 'shown' : 'hidden', { type: 'visibility', hidden: !state.hidden }],
    [state.mounted ? 'leaves' : 'comes back', state.mounted ? { type: 'unmount' } : { type: 'mount', hidden: false }],
    ['credential refused', { type: 'credential', refused: true }],
    ['credential replaced', { type: 'credential', refused: false }],
    ['code requested', { type: 'codeStarted' }]
  ]
  if (node.refusedLast && !node.signedIn) list.push(['signed in', { type: 'renewed' }])
  for (const { id: seq, credential } of node.reads) {
    const answered = (name: WhatsAppView['state'], attempt: string, generation: number) =>
      list.push([
        `read ${seq} says ${name} ${attempt}`,
        { type: 'readAnswered', seq, credential, view: view(name, attempt, generation, now) }
      ])
    answered('awaiting_scan', 'a', 1)
    answered('linked_unapproved', 'a', 1)
    answered('linked_unapproved', 'b', 2)
    // After a restored or replaced record the generation can be lower than the one shown before.
    answered('prepared', 'a', 0)
    for (const [name, error] of [
      ['lost', lost],
      ['damaged', damage],
      ['forbidden', forbiddenDamage]
    ] as const)
      list.push([`read ${seq} ${name}`, { type: 'readFailed', seq, credential, error }])
  }
  // The click carries what was on screen, and once what was on screen before another tab moved on.
  if (state.view) {
    const { state: name, attemptId, generation, account } = state.view
    for (const kind of ['confirm', 'cancel'] as const) {
      list.push([kind, { type: 'actionStarted', kind, seen: { state: name, attemptId, generation, account } }])
      list.push([
        `stale ${kind}`,
        { type: 'actionStarted', kind, seen: { state: name, attemptId: 'gone', generation, account } }
      ])
    }
  }
  for (const { id, credential } of node.actions) {
    for (const [name, attempt, generation] of [
      ['ready', 'a', 1],
      ['linked_unapproved', 'b', 2],
      ['cancelled', 'a', 1]
    ] as const)
      list.push([
        `action ${id} answers ${name} ${attempt}`,
        { type: 'actionAnswered', id, credential, view: view(name, attempt, generation, now) }
      ])
    for (const [name, error] of [
      ['refused', refusal],
      ['lost', lost],
      ['damaged', damage]
    ] as const)
      list.push([`action ${id} ${name}`, { type: 'actionFailed', id, credential, error }])
    list.push([`action ${id} not sent`, { type: 'actionUnsent', id, sent: credential }])
  }
  for (const { id, credential } of node.codes) {
    const code = { size: 21, modules: '1'.repeat(441), expiresAt: '2030-01-01T00:00:00.000Z', deadline: now + 50 }
    list.push([`code ${id} answered`, { type: 'codeAnswered', id, credential, code }])
    for (const [name, error] of [
      ['damaged', damage],
      ['lost', lost],
      ['forbidden', forbiddenPending]
    ] as const)
      list.push([`code ${id} ${name}`, { type: 'codeFailed', id, credential, error }])
  }
  if (state.codeError) list.push(['code retried', { type: 'codeRetry' }])
  if (state.code) list.push(['code expires', { type: 'tick' }, state.code.deadline])
  if (state.end) list.push(['attempt expires', { type: 'tick' }, state.end.at])
  return list
}

/** The rules, after each step. */
function check(before: Node, after: Node, event: Event, fail: (rule: string) => never) {
  const { state } = after
  const notice = noticeLines(state)
  if (after.broke) fail(after.broke)
  if (after.damageAt !== undefined && (!state.damage || state.view || state.code || state.asking))
    fail('known damage withdraws number, code and controls until a later read')

  if (state.action && state.action !== before.state.action) {
    if (isLocked(before.state)) fail('one action at a time')
    const seen = before.state.view
    if (seen?.attemptId !== state.action.seen.attemptId || seen.generation !== state.action.seen.generation)
      fail('an action carries the attempt on screen')
  }
  if (after.actions.filter((action) => action.credential === state.credential).length > 1)
    fail('one request out per installation')

  if (after.open) {
    if (!isLocked(state)) fail('no action until a later read succeeds')
    if (!notice.length) fail('an unresolved result is still shown')
    if (after.open.refused && notice.includes(changedElsewhere)) fail('the current state is claimed only after a read')
  }
  if (notice.includes(changedElsewhere) && !state.view) fail('the current state is claimed only with a state shown')

  const { code, asking, view: shown, end, now } = state
  const open = state.mounted && !state.hidden && shown?.state === 'awaiting_scan' && end && now < end.at
  if (code && !(open && code.attemptId === shown.attemptId && now < code.deadline))
    fail('a code exists only for the open attempt, before both ends')
  const { live } = after
  const running = state.mounted && live !== undefined && now < live.until
  if (asking && !(running && asking.attemptId === live.attempt))
    fail('a code request is kept only while its attempt is open')
  if (wantsCode(state) && !open) fail('no code request after the attempt ended')
  if (state.codeError && (asking || wantsCode(state))) fail('nothing is asked again until the owner retries')

  const left = countdown(state, now)
  if (state.mounted && live && left?.attemptId !== live.attempt) fail('the kept attempt is counted down')
  if (!live && left) fail('nothing is counted down after damage, a withdrawn credential or another state')

  const every = lookEvery(state, now)
  if (state.damage && every) fail('damage ends every look')
  const held = isLocked(state) && !state.action
  if (every === 1000 && !held && !running) fail('the once-a-second look ends at the attempt’s expiry')
  if (after.owed && state.mounted && !state.hidden && !state.damage && !state.action && every !== 1000)
    fail('an owed notice is looked for')

  if (event.type === 'credential' && (shown || code || asking || state.outcome || state.action))
    fail('a refused or replaced credential clears number, code, outcome and lock')
  if (event.type === 'credential' && notice.length) fail('every notice goes with a later credential change')

  // No lock is for ever: the action settles, the owner looks, and a read is answered.
  let fair = after.state
  const then = (next: Record<string, unknown>) => {
    fair = reducePairing(fair, { now: fair.now + 1, ...next } as PairingEvent)
  }
  const { credential } = fair
  if (fair.action) then({ type: 'actionFailed', id: fair.action.id, credential, error: lost })
  if (!fair.mounted) then({ type: 'mount', hidden: false })
  then({ type: 'visibility', hidden: false })
  then({ type: 'readStarted' })
  const latest = view('prepared', 'z', 0, fair.now)
  then({ type: 'readAnswered', seq: fair.issued, credential, view: latest })
  if (isLocked(fair) || fair.damage) fail('a later read unlocks the pane and lifts damage')
  if (fair.view !== latest) fail('a read that started after everything is shown, whatever its generation')
}

function walk(start: Node, length: number): number {
  let sequences = 0
  const path: string[] = []
  const visit = (node: Node, left: number) => {
    for (const [name, event, at] of events(node, node.state.now + 1)) {
      const next = apply(node, event, at ?? node.state.now + 1)
      path.push(name)
      sequences++
      check(node, next, event, (rule) => {
        throw new Error(`${rule}: ${path.join(' > ')}`)
      })
      if (left > 1 && (next.state !== node.state || next.reads !== node.reads)) visit(next, left - 1)
      path.pop()
    }
  }
  visit(start, length)
  return sequences
}

const after = (node: Node, ...steps: ((node: Node) => Event)[]) =>
  steps.reduce((at, step) => apply(at, step(at), at.state.now + 1), node)

const fresh = after(
  { state: initialPairing, reads: [], actions: [], codes: [], newest: 0, barrier: 0 },
  () => ({ type: 'mount', hidden: false }),
  () => ({ type: 'readStarted' })
)
const read = () => ({ type: 'readStarted' as const })
const answered = (name: WhatsAppView['state']) => (node: Node) => ({
  type: 'readAnswered' as const,
  seq: node.reads[0]!.id,
  credential: 0,
  view: view(name, 'a', 1, node.state.now)
})
const act = (kind: 'confirm' | 'cancel') => (node: Node) => ({
  type: 'actionStarted' as const,
  kind,
  seen: node.state.view!
})
const linked = after(fresh, answered('linked_unapproved'), read)
const scanning = after(fresh, answered('awaiting_scan'), () => ({ type: 'codeStarted' }))
const acting = after(linked, act('confirm'))
const cancelling = after(linked, act('cancel'))
// Three answers owed around a confirmation, so that one of them is in the middle.
const crowded = after(acting, read, read)

describe('pairing pane state in every order of events', () => {
  it.each([
    ['a first read', fresh, LENGTH],
    ['a number to confirm', linked, LENGTH],
    ['a code requested', scanning, LENGTH],
    ['an action out', acting, LENGTH],
    ['a Cancel out', cancelling, LENGTH],
    // Every owed answer is a branch of its own, so this one stops a step earlier.
    ['three reads out around an action', crowded, LENGTH - 1]
  ])(
    'keeps its rules from %s',
    (_name, start, length) => {
      const walked = walk(start, length)
      process.stdout.write(`walked ${walked}\n`)
      expect(walked).toBeGreaterThan(5_000)
    },
    60_000
  )

  it('starts each walk where its name says', () => {
    expect(linked.state.view?.state).toBe('linked_unapproved')
    expect(scanning.state.asking).toBeDefined()
    expect(acting.state.action?.kind).toBe('confirm')
    expect(cancelling.state.action?.kind).toBe('cancel')
    expect(crowded.reads).toHaveLength(3)
  })
})
