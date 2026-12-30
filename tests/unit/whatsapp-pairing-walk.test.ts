import { describe, expect, it } from 'vitest'
import {
  changedElsewhere,
  initialPairing,
  isLocked,
  noticeLines,
  type PairingEvent,
  type PairingState,
  reducePairing,
  wantsCode
} from '../../site/src/dashboard/whatsapp-pairing-reducer.js'
import { CoreError, type WhatsAppView } from '../../site/src/lib/core.js'

// Every order of events up to a length, from a few starting points, against the pane's rules. Invented values only.

const LENGTH = 5

interface Request {
  id: number
  credential: number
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
  /** A refusal or an unknown result that no later read has settled. */
  open?: { since: number; refused: boolean }
  /** The last step applied an answer over the answer to a later request. */
  overtaken?: boolean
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
const refusal = new CoreError(409, 'not_linked')
const lost = new TypeError('failed')

/** One step of the world: the event, and which owed answer it used up. */
function apply(node: Node, event: Event, now: number): Node {
  const state = reducePairing(node.state, { ...event, now } as PairingEvent)
  const next: Node = { ...node, state }
  const { type } = event
  const current = event.credential === node.state.credential
  const owed = (list: Request[]) => list.filter((request) => request.id !== (event.seq ?? event.id))
  if (type === 'readStarted') next.reads = [...node.reads, { id: state.issued, credential: state.credential }]
  if (type === 'readAnswered' || type === 'readFailed') next.reads = owed(node.reads)
  if (type === 'actionAnswered' || type === 'actionFailed' || type === 'actionUnsent') next.actions = owed(node.actions)
  if (type === 'codeAnswered' || type === 'codeFailed') next.codes = owed(node.codes)
  if (type === 'actionStarted' && state.action !== node.state.action)
    next.actions = [...node.actions, { id: state.action!.id, credential: state.credential }]
  if (type === 'codeStarted' && state.asking !== node.state.asking && state.asking)
    next.codes = [...node.codes, { id: state.asking.id, credential: state.credential }]

  const damaging = current && 'error' in event && event.error === damage
  if (damaging) next.damageAt = state.issued
  else if (current && type === 'readAnswered' && (event.seq as number) > (node.damageAt ?? Infinity))
    next.damageAt = undefined

  if (type === 'credential') next.open = undefined
  if (current && type === 'actionFailed' && node.state.action?.id === event.id && !damaging)
    next.open = { since: node.state.issued, refused: event.error === refusal }
  // An action counts from when it was asked for; damage is as new as everything started before it was learned.
  const asked = (type === 'readAnswered' || type === 'readFailed' ? event.seq : event.id) as number
  const given = state.view !== node.state.view && state.view !== undefined && state.view === event.view
  const failed = type === 'readFailed' && !damaging && state.failure === event.error && state !== node.state
  next.overtaken = (given || (failed && state.floor !== node.state.floor)) && asked < node.newest
  if (given || failed) next.newest = Math.max(node.newest, asked)
  if (damaging) next.newest = state.issued
  const applied = type === 'readAnswered' && state.view === event.view
  if (applied && node.open && (event.seq as number) > node.open.since) next.open = undefined
  return next
}

/** Everything that can happen next. */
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
  // The oldest and the newest owed answer stand for every order between them.
  const ends = (owed: Request[]) => [...new Set([owed[0], owed.at(-1)])].filter((request) => request !== undefined)
  for (const { id: seq, credential } of ends(node.reads)) {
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
    list.push([`read ${seq} lost`, { type: 'readFailed', seq, credential, error: lost }])
    list.push([`read ${seq} damaged`, { type: 'readFailed', seq, credential, error: damage }])
  }
  // The click carries what was on screen, and once what was on screen before another tab moved on.
  if (state.view) {
    const { state: name, attemptId, generation } = state.view
    for (const kind of ['confirm', 'cancel'] as const) {
      list.push([kind, { type: 'actionStarted', kind, seen: { state: name, attemptId, generation } }])
      list.push([
        `stale ${kind}`,
        { type: 'actionStarted', kind, seen: { state: name, attemptId: 'gone', generation } }
      ])
    }
  }
  for (const { id, credential } of ends(node.actions)) {
    list.push([`action ${id} answered`, { type: 'actionAnswered', id, credential, view: view('ready', 'a', 1, now) }])
    for (const [name, error] of [
      ['refused', refusal],
      ['lost', lost],
      ['damaged', damage]
    ] as const)
      list.push([`action ${id} ${name}`, { type: 'actionFailed', id, credential, error }])
    list.push([`action ${id} not sent`, { type: 'actionUnsent', id }])
  }
  for (const { id, credential } of ends(node.codes)) {
    const code = { size: 21, modules: '1'.repeat(441), expiresAt: '2030-01-01T00:00:00.000Z', deadline: now + 50 }
    list.push([`code ${id} answered`, { type: 'codeAnswered', id, credential, code }])
    list.push([`code ${id} damaged`, { type: 'codeFailed', id, credential, error: damage }])
    list.push([`code ${id} lost`, { type: 'codeFailed', id, credential, error: lost }])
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
  if (after.overtaken) fail('an answer is never applied over the answer to a later request')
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
  if (asking && !(open && asking.attemptId === shown.attemptId))
    fail('a code is asked for only while the attempt is open')
  if (wantsCode(state) && !open) fail('no code request after the attempt ended')

  const failedAsk = event.type === 'codeFailed' && before.state.asking?.id === event.id && event.error === lost
  if (failedAsk && event.credential === before.state.credential && !state.codeError)
    fail('a code request that failed for another reason is shown')
  if (state.codeError && (asking || wantsCode(state))) fail('nothing is asked again until the owner retries')

  const told = notice.length && !state.unsent
  if (event.type === 'credential' && (shown || code || asking || state.outcome || state.action || told))
    fail('a refused or replaced credential clears number, code, outcome and lock')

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
  { state: initialPairing, reads: [], actions: [], codes: [], newest: 0 },
  () => ({ type: 'mount', hidden: false }),
  () => ({ type: 'readStarted' })
)
const answered = (name: WhatsAppView['state']) => (node: Node) => ({
  type: 'readAnswered' as const,
  seq: node.reads[0]!.id,
  credential: 0,
  view: view(name, 'a', 1, node.state.now)
})
const linked = after(fresh, answered('linked_unapproved'), () => ({ type: 'readStarted' }))
const scanning = after(fresh, answered('awaiting_scan'), () => ({ type: 'codeStarted' }))
const acting = after(linked, (node) => ({
  type: 'actionStarted',
  kind: 'confirm',
  seen: node.state.view!
}))

describe('pairing pane state in every order of events', () => {
  it.each([
    ['a first read', fresh],
    ['a number to confirm', linked],
    ['a code requested', scanning],
    ['an action out', acting]
  ])(
    'keeps its rules from %s',
    (_name, start) => {
      expect(walk(start, LENGTH)).toBeGreaterThan(5_000)
    },
    120_000
  )

  it('starts each walk where its name says', () => {
    expect(linked.state.view?.state).toBe('linked_unapproved')
    expect(scanning.state.asking).toBeDefined()
    expect(acting.state.action?.kind).toBe('confirm')
  })
})
