import { describe, expect, it } from 'vitest'
import {
  boundKeys,
  type EditorEvent,
  type EditorState,
  editable,
  editorView,
  initialEditor,
  reduce,
  submittable
} from '../../site/src/dashboard/model-editor-state.js'
import { saveBody } from '../../site/src/dashboard/standalone-model-adapter.js'
import type { StandaloneConfigState, StandaloneModelPair } from '../../site/src/lib/core.js'
import { isConfigAnswer } from '../../site/src/lib/model-answers.js'

// The order walk of the standalone editor (docs/trd/dashboard-state.md#shared-model-editor).

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const target = (baseUrl: string) => ({
  provider: 'openai-compatible',
  model: 'fixture-model',
  baseUrl,
  effort: '',
  deepEffort: '',
  usdPerMTokIn: 0,
  usdPerMTokOut: 0,
  usdPerMTokCached: 0,
  credentialConfigured: true
})
const endpoint = (n: number) => `http://127.0.0.1:12345/v${n}`

interface Server {
  saved: number
  applied: number
  activation: 'idle' | 'requested'
  /** The endpoint of each revision, by revision number. */
  ends: Record<number, number>
}
function answerOf(server: Server): StandaloneConfigState {
  const pair = (revision: number): StandaloneModelPair => ({
    main: target(endpoint(server.ends[revision]!)),
    fallback: null,
    media: null
  })
  return {
    schemaVersion: 1,
    optionalRoles: ['media'],
    supportsImageInput: true,
    cachedStatus: true,
    configuration: server.saved === server.applied ? 'configured' : 'pending_activation',
    savedRevision: id(server.saved),
    appliedRevision: id(server.applied),
    activation: server.activation,
    lastFailure: null,
    saved: pair(server.saved),
    applied: pair(server.applied)
  }
}

interface World {
  state: EditorState
  server: Server
  step: number
  now: number
  ids: number
  /** Reads that are out, with what the server said when they started. */
  reads: { id: number; step: number; answer: StandaloneConfigState }[]
  write: { id: number; step: number; kind: 'save' | 'apply'; replaced: boolean } | null
  /** When the shown state last became doubtful, and when the request behind the shown readback started. */
  doubtAt: number
  shownFrom: number
  /** What the key input holds. The walk never empties it, as a missed path would not. */
  dom: string
}

const commit = (server: Server, kind: 'save' | 'apply'): Server => {
  if (kind === 'apply') return { ...server, activation: server.saved === server.applied ? 'idle' : 'requested' }
  const saved = server.saved + 1
  return { ...server, saved, ends: { ...server.ends, [saved]: server.ends[server.saved]! } }
}

function send(world: World, event: EditorEvent, shownFrom?: number): World {
  const before = world.state
  const state = reduce(before, event)
  const next = { ...world, state }
  const now = 'now' in event ? event.now : world.now
  // An operation that its deadline ended leaves the state doubtful from this step.
  if (before.operation && now >= before.operation.deadline && state.operation?.id !== before.operation.id)
    // Before the event itself: a read that this very step starts is already a later one.
    next.doubtAt = world.step - 0.5
  if (state.snapshot && state.snapshot !== before.snapshot && shownFrom !== undefined) next.shownFrom = shownFrom
  return next
}

type Step = (world: World) => World | null

const read: Step = (world) => {
  if (world.reads.length === 2) return null
  const request = { id: world.ids + 1, step: world.step, answer: answerOf(world.server) }
  return send(
    { ...world, ids: request.id, reads: [...world.reads, request] },
    { type: 'read', id: request.id, now: world.now }
  )
}
const deliver =
  (pick: 'oldest' | 'newest', fails = false): Step =>
  (world) => {
    const index = pick === 'oldest' ? 0 : world.reads.length - 1
    const request = world.reads[index]
    if (!request || (pick === 'newest' && index === 0)) return null
    const rest = { ...world, reads: world.reads.filter((_, at) => at !== index) }
    return fails
      ? send(rest, { type: 'failed', id: request.id, error: 'lost', now: world.now })
      : send(rest, { type: 'answered', id: request.id, answer: request.answer, now: world.now }, request.step)
  }
const start =
  (kind: 'save' | 'apply'): Step =>
  (world) => {
    if (world.write) return null
    const request = { id: world.ids + 1, step: world.step, kind, replaced: false }
    const next = send({ ...world, ids: request.id }, { type: kind, id: request.id, now: world.now })
    if (next.state.operation?.id !== request.id) return next
    if (kind === 'save') {
      const { draft, snapshot } = next.state
      const body = saveBody(draft!, snapshot!, boundKeys(next.state, { main: next.dom }))
      // No typed key leaves for another target than the one it was typed for.
      const key = body.main && 'apiKey' in body.main ? body.main.apiKey : undefined
      if (key) expect(key).toBe('key for ' + body.main!.baseUrl)
    }
    return { ...next, write: request }
  }
const answer: Step = (world) => {
  const request = world.write
  if (!request) return null
  const server = commit(world.server, request.kind)
  const live = world.state.operation?.id === request.id && world.now < world.state.operation.deadline
  const next = send(
    { ...world, server, write: null },
    { type: 'answered', id: request.id, answer: answerOf(server), replaced: request.replaced, now: world.now },
    request.step
  )
  return live && request.replaced ? { ...next, doubtAt: world.step } : next
}
const fail =
  (error: 'lost' | 'unsent', committed: boolean): Step =>
  (world) => {
    const request = world.write
    if (!request) return null
    const server = committed ? commit(world.server, request.kind) : world.server
    const live = world.state.operation?.id === request.id && world.now < world.state.operation.deadline
    const next = send({ ...world, server, write: null }, { type: 'failed', id: request.id, error, now: world.now })
    return live ? { ...next, doubtAt: world.step } : next
  }

const steps: Record<string, Step> = {
  read,
  deliverOldest: deliver('oldest'),
  deliverNewest: deliver('newest'),
  failRead: deliver('oldest', true),
  save: start('save'),
  apply: start('apply'),
  answer,
  loseCommitted: fail('lost', true),
  loseUncommitted: fail('lost', false),
  refuseWrite: fail('unsent', false),
  activated: (world) =>
    world.server.activation === 'idle'
      ? null
      : { ...world, server: { ...world.server, applied: world.server.saved, activation: 'idle' } },
  // Time passes and no timer has run yet.
  lateTimer: (world) => ({ ...world, now: world.now + 61_000 }),
  tick: (world) => send(world, { type: 'tick', now: world.now }),
  refused: (world) => {
    const next = send(world, { type: 'refused' })
    return world.state.operation ? { ...next, doubtAt: world.step } : next
  },
  renewed: (world) => (world.state.refused ? send(world, { type: 'renewed' }) : null),
  replaced: (world) => ({
    ...send(world, { type: 'replaced' }),
    write: world.write && { ...world.write, replaced: true },
    doubtAt: world.step
  }),
  otherMoves: (world) => {
    const server = commit(world.server, 'save')
    return { ...world, server: { ...server, ends: { ...server.ends, [server.saved]: 9 } } }
  },
  typeKey: (world) => {
    if (!world.state.draft || !editable(world.state)) return null
    const next = send(world, { type: 'key', role: 'main', entered: true })
    const to = next.state.typed.main!.baseUrl
    return { ...next, dom: 'key for ' + to }
  },
  editEndpoint: (world) =>
    world.state.draft && editable(world.state)
      ? send(world, { type: 'edit', role: 'main', patch: { baseUrl: endpoint(5), keepKey: true } })
      : null,
  editEffort: (world) =>
    world.state.draft && editable(world.state)
      ? send(world, { type: 'edit', role: 'main', patch: { effort: 'low' } })
      : null,
  discard: (world) => (world.state.snapshot ? send(world, { type: 'discard' }) : null),
  rebase: (world) => (world.state.snapshot && world.state.draft ? send(world, { type: 'rebase' }) : null)
}

function invariants(world: World, path: string[]): void {
  const { state } = world
  const view = editorView(state)
  const trail = path.join(' ')
  // Unknown until a read that started after the doubt is shown.
  if (world.shownFrom <= world.doubtAt && view && view.word !== 'Unknown') expect.fail(`${view.word} after: ${trail}`)
  if (view?.word === 'Active') {
    const shown = state.snapshot!
    if (shown.activation !== 'idle' || shown.savedRevision !== shown.appliedRevision)
      expect.fail(`Active without a proven readback: ${trail}`)
  }
  if (view?.word === 'Applying' && state.snapshot!.activation === 'idle' && !state.operation?.accepted)
    expect.fail(`Applying without an accepted activation: ${trail}`)
  if (state.typed.main && state.draft) {
    const to = state.draft.main.baseUrl ?? state.draft.saved?.main?.baseUrl
    if (to !== state.typed.main.baseUrl) expect.fail(`a key stays for another target: ${trail}`)
  }
}

/** Past every deadline, with the credential accepted and one more read, the page can be used again. */
function neverLocked(world: World, path: string[]): void {
  let now = world.now + 100_000
  let state = reduce(world.state, { type: 'tick', now })
  if (state.refused) state = reduce(state, { type: 'renewed' })
  const read = world.ids + 1
  state = reduce(state, { type: 'read', id: read, now })
  state = reduce(state, { type: 'answered', id: read, answer: answerOf(world.server), now })
  now += 100_000
  state = reduce(state, { type: 'tick', now })
  const pending = world.server.activation !== 'idle'
  if (state.operation || !editable(state) || (!pending && !submittable(state) && state.draft && !state.offline))
    expect.fail(`locked after: ${path.join(' ')}`)
}

function loaded(): World {
  const server: Server = { saved: 2, applied: 1, activation: 'idle', ends: { 1: 1, 2: 1 } }
  const world: World = {
    state: initialEditor,
    server,
    step: 1,
    now: 1_000,
    ids: 1,
    reads: [],
    write: null,
    doubtAt: 0,
    shownFrom: 1,
    dom: ''
  }
  const first = send(world, { type: 'read', id: 1, now: 1_000 })
  return send(first, { type: 'answered', id: 1, answer: answerOf(server), now: 1_000 }, 1)
}

function walk(from: World, depth: number): number {
  let visited = 0
  const names = Object.keys(steps)
  const path: string[] = []
  const visit = (world: World, left: number) => {
    for (const name of names) {
      const next = steps[name]!({ ...world, step: world.step + 1 })
      if (!next) continue
      visited++
      path.push(name)
      invariants(next, path)
      neverLocked(next, path)
      if (left > 1) visit(next, left - 1)
      path.pop()
    }
  }
  visit(from, depth)
  return visited
}

describe('editor operation state', () => {
  it('starts from answers that the page validator accepts', () => {
    expect(isConfigAnswer(answerOf(loaded().server))).toBe(true)
    expect(editorView(loaded().state)?.word).toBe('Saved')
  })

  it('holds its rules in every order of six events', () => {
    expect(walk(loaded(), 6)).toBeGreaterThan(1_000_000)
  }, 240_000)

  // The orders that need more events than the walk takes: a write is out and its operation already under way.
  it.each([
    ['save'],
    ['apply'],
    ['save', 'loseCommitted'],
    ['apply', 'answer'],
    ['typeKey', 'otherMoves', 'read'],
    ['save', 'lateTimer', 'tick']
  ])(
    'holds its rules for five more events after %s',
    (...prefix) => {
      let world = loaded()
      for (const name of prefix) {
        world = steps[name]!({ ...world, step: world.step + 1 })!
        invariants(world, prefix)
      }
      expect(walk(world, 5)).toBeGreaterThan(10_000)
    },
    240_000
  )
})
