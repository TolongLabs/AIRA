import { describe, expect, it } from 'vitest'
import {
  boundKeys,
  type EditorInput,
  type EditorState,
  editable,
  editorView,
  initialEditor,
  polls,
  reduce,
  submittable,
  unknownText
} from '../../site/src/dashboard/model-editor-state.js'
import { conflicts, isComplete, saveBody } from '../../site/src/dashboard/standalone-model-adapter.js'
import type { StandaloneConfigState, StandaloneModelPair } from '../../site/src/lib/core.js'
import { isConfigAnswer } from '../../site/src/lib/model-answers.js'

// The order walk of the standalone editor (docs/trd/dashboard-state.md#shared-model-editor).

// The page shows the first twelve characters, so the revisions differ there.
const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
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
  write: {
    id: number
    step: number
    kind: 'save' | 'apply'
    replaced: boolean
    /** The saved revision that the request names. */
    expected: string | null
    /** What the store answered, from when it took the write until that answer arrives. */
    landed: StandaloneConfigState | null
  } | null
  /** When the shown state last became doubtful, and when the request behind the shown readback started. */
  doubtAt: number
  shownFrom: number
  /** What the key input holds. The walk never empties it, as a missed path would not. */
  dom: string
  /** The saved revision that the page last rendered on its button. */
  button: string | null
  /** An operation timed out, and nothing has shown since that no activation is on its way. */
  expired: boolean
}

const commit = (server: Server, kind: 'save' | 'apply'): Server => {
  if (kind === 'apply') return { ...server, activation: server.saved === server.applied ? 'idle' : 'requested' }
  const saved = server.saved + 1
  return { ...server, saved, ends: { ...server.ends, [saved]: server.ends[server.saved]! } }
}

function send(world: World, input: EditorInput & { now?: number }, shownFrom?: number): World {
  const before = world.state
  const now = input.now ?? world.now
  const state = reduce(before, { ...input, now })
  const next = { ...world, state }
  // An operation that its deadline ended leaves the state doubtful from this step.
  if (before.operation && now >= before.operation.deadline && state.operation?.id !== before.operation.id)
    // Before the event itself: a read that this very step starts is already a later one.
    next.doubtAt = world.step - 0.5
  if (state.doubt === 'timeout') next.expired = true
  if (state.snapshot && state.snapshot !== before.snapshot && shownFrom !== undefined) {
    next.shownFrom = shownFrom
    if (shownFrom > next.doubtAt && state.snapshot.activation === 'idle') next.expired = false
  }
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
    const sent = { id: world.ids + 1, step: world.step, kind, replaced: false, landed: null }
    // A press names the revision that its button was drawn with, which may no longer be the newest one.
    const revision = world.button ?? world.state.snapshot?.savedRevision ?? null
    const next = send({ ...world, ids: sent.id }, { type: kind, id: sent.id, now: world.now, revision })
    if (next.state.operation?.id !== sent.id) return next
    if (kind === 'apply') {
      const { draft, snapshot, typed } = world.state
      expect(next.state.operation.revision).toBe(revision)
      if (draft && isComplete(snapshot!) && draft.revision !== snapshot!.savedRevision)
        expect(conflicts(draft, snapshot!, { main: Boolean(typed.main) })).toEqual([])
    }
    if (kind === 'save') {
      const { draft, snapshot } = next.state
      const body = saveBody(draft!, snapshot!, boundKeys(next.state, { main: next.dom }))
      // No typed key leaves for another target than the one it was typed for.
      const key = body.main && 'apiKey' in body.main ? body.main.apiKey : undefined
      if (key) expect(key).toBe('key for ' + body.main!.baseUrl)
    }
    const expected = kind === 'apply' ? next.state.operation.revision : next.state.draft!.revision
    return { ...next, write: { ...sent, expected } }
  }
// The store refuses every write while an activation is pending, and one that names another saved revision.
const takes = (world: World): boolean =>
  world.server.activation === 'idle' && world.write?.expected === id(world.server.saved)
const land: Step = (world) => {
  if (!world.write || world.write.landed || !takes(world)) return null
  const server = commit(world.server, world.write.kind)
  return { ...world, server, write: { ...world.write, landed: answerOf(server) } }
}
const answer: Step = (world) => {
  const taken = world.write?.landed ? world : land(world)
  if (!taken) return null
  const request = taken.write!
  const live = world.state.operation?.id === request.id && world.now < world.state.operation.deadline
  const next = send(
    { ...taken, write: null },
    { type: 'answered', id: request.id, answer: request.landed!, replaced: request.replaced, now: world.now },
    request.step
  )
  if (!live) return next
  // The core accepts a write only while no activation is pending, so its answer settles an earlier timeout.
  return request.replaced ? { ...next, doubtAt: world.step } : { ...next, expired: false }
}
const fail =
  (error: 'lost' | 'unsent' | 'stale', committed: boolean): Step =>
  (world) => {
    const taken = committed && !world.write?.landed ? land(world) : world
    const request = taken?.write
    if (!taken || !request || committed !== Boolean(request.landed)) return null
    if (error === 'stale' && request.expected === id(world.server.saved)) return null
    const live = world.state.operation?.id === request.id && world.now < world.state.operation.deadline
    const next = send({ ...taken, write: null }, { type: 'failed', id: request.id, error, now: world.now })
    return live ? { ...next, doubtAt: world.step } : next
  }

const steps: Record<string, Step> = {
  read,
  deliverOldest: deliver('oldest'),
  deliverNewest: deliver('newest'),
  failRead: deliver('oldest', true),
  save: start('save'),
  apply: start('apply'),
  land,
  answer,
  loseCommitted: fail('lost', true),
  loseUncommitted: fail('lost', false),
  refuseWrite: fail('unsent', false),
  refuseStale: fail('stale', false),
  activated: (world) =>
    world.server.activation === 'idle'
      ? null
      : { ...world, server: { ...world.server, applied: world.server.saved, activation: 'idle' } },
  // Time passes and no timer has run yet.
  lateTimer: (world) => ({ ...world, now: world.now + 61_000 }),
  tick: (world) => send(world, { type: 'tick', now: world.now }),
  refused: (world) => {
    const next = send(world, { type: 'refused', now: world.now })
    return world.state.operation ? { ...next, doubtAt: world.step } : next
  },
  renewed: (world) => (world.state.refused ? send(world, { type: 'renewed', now: world.now }) : null),
  replaced: (world) => ({
    ...send(world, { type: 'replaced', now: world.now }),
    write: world.write && { ...world.write, replaced: true },
    doubtAt: world.step
  }),
  otherSaves: (world) =>
    world.server.activation === 'idle' ? { ...world, server: commit(world.server, 'save') } : null,
  otherApplies: (world) =>
    world.server.activation === 'idle' && world.server.saved !== world.server.applied
      ? { ...world, server: commit(world.server, 'apply') }
      : null,
  otherMoves: (world) => {
    if (world.server.activation !== 'idle') return null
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
  editImage: (world) =>
    world.state.draft && editable(world.state)
      ? send(world, { type: 'edit', role: 'main', patch: { imageInput: true } })
      : null,
  render: (world) => ({ ...world, button: world.state.snapshot?.savedRevision ?? null }),
  // The press may come after a newer readback than the one the button was drawn from.
  rebase: (world) => {
    const { draft, snapshot, typed } = world.state
    if (!snapshot || !draft) return null
    const next = send(world, { type: 'rebase', revision: world.button })
    const moved = next.state.draft!
    if (moved.revision !== draft.revision) {
      expect(moved.revision).toBe(world.button)
      // A role that the owner changed is the same on both sides: no key or image choice meets an unseen target.
      if (Object.keys(draft.main).length > 0 || typed.main) expect(moved.saved?.main).toEqual(draft.saved?.main)
    }
    return next
  }
}

function invariants(world: World, path: string[]): void {
  const { state } = world
  const view = editorView(state)
  const trail = path.join(' ')
  // Unknown until a read that started after the doubt is shown.
  if (world.shownFrom <= world.doubtAt && view && view.word !== 'Unknown') expect.fail(`${view.word} after: ${trail}`)
  if (world.expired && view && view.word !== 'Unknown') expect.fail(`${view.word} over a timeout: ${trail}`)
  if (view?.word === 'Active') {
    const shown = state.snapshot!
    if (shown.activation !== 'idle' || shown.savedRevision !== shown.appliedRevision)
      expect.fail(`Active without a proven readback: ${trail}`)
  }
  if (view?.word === 'Applying' && state.snapshot!.activation === 'idle' && !state.operation?.accepted)
    expect.fail(`Applying without an accepted activation: ${trail}`)
  // A claim lasts only as long as what supports it.
  if (view?.word === 'Applying' && !polls(state)) expect.fail(`Applying that nothing follows: ${trail}`)
  const operation = state.operation
  const shown = state.snapshot
  const trusted = !state.doubt && !state.offline
  if (operation && !operation.writing && trusted && shown?.activation === 'idle' && shown.savedRevision)
    if (shown.savedRevision !== operation.revision) expect.fail(`follows a replaced revision: ${trail}`)
  if (!trusted && view && /still runs|is running|No revision runs/.test(view.running))
    expect.fail(`a running claim in doubt: ${trail}`)
  if (state.typed.main && state.draft) {
    const to = state.draft.main.baseUrl ?? state.draft.saved?.main?.baseUrl
    if (to !== state.typed.main.baseUrl) expect.fail(`a key stays for another target: ${trail}`)
  }
}

/** Past every deadline, with the credential accepted and one more read, the page can be used again. */
function neverLocked(world: World, path: string[]): void {
  let now = world.now + 100_000
  let state = reduce(world.state, { type: 'tick', now })
  if (state.refused) state = reduce(state, { type: 'renewed', now: 0 })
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
    dom: '',
    button: null,
    expired: false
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
      // Each step takes a moment, so that a deadline that is started again shows.
      const next = steps[name]!({ ...world, step: world.step + 1, now: world.now + 1 })
      if (!next) continue
      const [before, after] = [world.state.operation, next.state.operation]
      if (before && after?.id === before.id && after.deadline !== before.deadline)
        expect.fail(`a deadline moved: ${path.join(' ')} ${name}`)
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

  it('holds its rules in every order of five events', () => {
    expect(walk(loaded(), 5)).toBeGreaterThan(500_000)
  }, 240_000)

  // The orders that need more events than the walk takes: a write is out and its operation already under way.
  it.each([
    ['save'],
    ['apply'],
    ['save', 'loseCommitted'],
    ['apply', 'answer'],
    ['typeKey', 'otherMoves', 'read'],
    ['save', 'lateTimer', 'tick'],
    ['apply', 'lateTimer', 'answer'],
    ['save', 'otherApplies'],
    ['apply', 'answer', 'activated'],
    ['editImage', 'otherSaves', 'read', 'deliverOldest', 'render']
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

/** A loaded page after these events, with `now` moved as the events need. */
const worldAfter = (...names: string[]): World =>
  names.reduce((world, name) => steps[name]!({ ...world, step: world.step + 1 })!, loaded())

describe('what an operation may claim', () => {
  it('follows an activation that a save recovery finds, under the deadline of the save', () => {
    const saving = worldAfter('save', 'otherApplies')
    const found = ['loseUncommitted', 'read', 'deliverOldest'].reduce(
      (world, name) => steps[name]!({ ...world, now: world.now + 10_000, step: world.step + 1 })!,
      saving
    )
    expect(editorView(found.state)?.word).toBe('Applying')
    expect(polls(found.state)).toBe(true)
    expect(found.state.operation?.deadline).toBe(saving.state.operation?.deadline)
    const late = send(found, { type: 'tick', now: found.state.operation!.deadline })
    expect(editorView(late.state)?.word).toBe('Unknown')
  })

  it('applies only the revision its button showed, and none that conflicts with the draft', () => {
    const drawn = worldAfter('editImage', 'render', 'otherMoves', 'read', 'deliverOldest')
    expect(drawn.button).not.toBe(drawn.state.snapshot?.savedRevision)
    expect(steps.apply!(drawn)!.state.operation).toBeNull()
    // Drawn again, the newest revision still conflicts with the draft.
    expect(steps.apply!(steps.render!(drawn)!)!.state.operation).toBeNull()
    expect(steps.apply!(worldAfter('render'))!.state.operation?.kind).toBe('apply')
  })

  it.each([
    ['a refused save', ['save', 'loseUncommitted']],
    ['a refused credential', ['refused', 'renewed']],
    ['a replaced credential', ['replaced']]
  ])('keeps the doubt of a timeout through %s until nothing is pending', (_, between) => {
    const go = (world: World, names: string[]) =>
      names.reduce((from, name) => steps[name]!({ ...from, step: from.step + 1 })!, world)
    const doubted = go(worldAfter('apply', 'lateTimer', 'answer'), [...between, 'read', 'deliverOldest'])
    expect(editorView(doubted.state)?.word).toBe('Unknown')
    expect(editorView(doubted.state)?.running).not.toMatch(/still runs/)
    const settled = go(doubted, ['activated', 'read', 'deliverOldest'])
    expect(editorView(settled.state)?.word).toBe('Active')
  })

  it.each([[['refused', 'renewed']], [['replaced']]])(
    'keeps the timeout of an activation when %s comes before the late timer',
    (between) => {
      const world = [...between, 'read', 'deliverOldest'].reduce(
        (from, name) => steps[name]!({ ...from, step: from.step + 1 })!,
        worldAfter('apply', 'answer', 'lateTimer')
      )
      // The activation is still pending, so nothing says which revision runs and no new minute starts.
      expect(editorView(world.state)?.word).toBe('Unknown')
      expect(polls(world.state)).toBe(false)
      expect(editorView(world.state)?.running).not.toMatch(/still runs/)
    }
  )

  it('claims nothing from an Apply answer alone, also when the revision was applied already', () => {
    const world = worldAfter('apply')
    const { state } = world
    const revision = state.operation!.revision
    const applied = { ...answerOf(world.server), appliedRevision: revision, activation: 'idle' as const }
    const answer = { ...applied, applied: applied.saved, configuration: 'configured' as const }
    const told = reduce(state, { type: 'answered', id: state.operation!.id, answer, now: 0 })
    expect(told.notice).toBeNull()
    expect(editorView(told)?.word).toBe('Applying')
    expect(polls(told)).toBe(true)
    // What the last readback confirmed stays shown, also when the next read fails.
    expect(told.snapshot).toBe(state.snapshot)
    expect(editorView(told)?.running).toBe('Revision 00000001-000 still runs.')
    const lost = reduce(reduce(told, { type: 'read', id: 98, now: 0 }), {
      type: 'failed',
      id: 98,
      error: 'lost',
      now: 0
    })
    expect(editorView(lost)?.running).toMatch(/^Last confirmed applied revision 00000001-000\./)
    // The read after it decides.
    const asked = reduce(told, { type: 'read', id: 99, now: 0 })
    const read = reduce(asked, { type: 'answered', id: 99, answer, now: 0 })
    expect([read.notice?.text, editorView(read)?.word]).toEqual(['Model revision applied.', 'Active'])
  })

  it('remembers a capability that an Apply answer is the first to offer', () => {
    const { optionalRoles: _roles, supportsImageInput: _images, ...plain } = answerOf(loaded().server)
    const from = reduce(reduce(initialEditor, { type: 'read', id: 1, now: 0 }), {
      type: 'answered',
      id: 1,
      answer: plain,
      now: 0
    })
    expect(from.offered).toEqual({ media: false, images: false })
    const revision = plain.savedRevision
    const sent = reduce(from, { type: 'apply', id: 2, revision, now: 0 })
    const done = { appliedRevision: revision, applied: plain.saved, configuration: 'configured' as const }
    const told = reduce(sent, { type: 'answered', id: 2, answer: { ...answerOf(loaded().server), ...done }, now: 0 })
    expect(told.offered).toEqual({ media: true, images: true })
    expect(told.snapshot).toBe(from.snapshot)
  })

  it.each([
    ['the running revision', 1, false],
    ['a new revision', 2, true]
  ])('leaves a failed activation of %s to the bar only when the bar is open', (_name, saved, inBar) => {
    const server: Server = { saved, applied: 1, activation: 'requested', ends: { 1: 1, 2: 2 } }
    const readOf = (from: EditorState, n: number, answer: StandaloneConfigState) =>
      reduce(reduce(from, { type: 'read', id: n, now: 0 }), { type: 'answered', id: n, answer, now: 0 })
    const followed = readOf(initialEditor, 1, answerOf(server))
    const failed = readOf(followed, 2, {
      ...answerOf({ ...server, activation: 'idle' }),
      lastFailure: 'activation_failed'
    })
    expect(failed.notice).toMatchObject({ failed: true, inBar })
  })

  it('credits no activation from a store that cannot be read', () => {
    const world = worldAfter('apply', 'answer')
    const revision = world.state.operation!.revision
    const broken: StandaloneConfigState = {
      ...answerOf(world.server),
      configuration: 'invalid',
      savedRevision: null,
      appliedRevision: revision,
      activation: 'idle',
      saved: null,
      applied: null
    }
    const asked = reduce(world.state, { type: 'read', id: 99, now: 0 })
    const read = reduce(asked, { type: 'answered', id: 99, answer: broken, now: 0 })
    expect([read.notice, read.operation, editorView(read)?.word]).toEqual([null, null, 'Failed'])
  })

  it('says why a refused Save counts for nothing after the credential changed', () => {
    const world = worldAfter('save', 'replaced')
    const id = world.state.operation!.id
    const told = reduce(world.state, { type: 'failed', id, error: 'invalid', now: world.now })
    expect(told.error).toMatch(/owner token changed/)
  })

  it.each(['editMain', 'typeKey', 'discard'])('ends an expired operation before %s is handled', (name) => {
    const late = worldAfter('apply', 'answer', 'lateTimer')
    const event: EditorInput =
      name === 'editMain'
        ? { type: 'edit', role: 'main', patch: {} }
        : name === 'typeKey'
          ? { type: 'key', role: 'main', entered: true }
          : { type: 'discard' }
    expect(editorView(send(late, event).state)?.word).toBe('Unknown')
  })

  it('ends an activation when the store turns out to be empty', () => {
    const world = worldAfter('apply', 'answer', 'read')
    const empty = { savedRevision: null, appliedRevision: null, saved: null, applied: null, lastFailure: null }
    const answer = {
      ...world.state.snapshot!,
      ...empty,
      configuration: 'setup_required' as const,
      activation: 'idle' as const
    }
    const next = reduce(world.state, { type: 'answered', id: world.state.issued, answer, now: world.now })
    expect(next.operation).toBeNull()
    expect(next.notice).toBeNull()
  })

  it('moves a draft only from the revision the button showed and only without a conflict', () => {
    const offered = worldAfter('editImage', 'otherSaves', 'read', 'deliverOldest', 'render')
    const newer = ['otherMoves', 'read', 'deliverOldest'].reduce((w, name) => steps[name]!(w)!, offered)
    // The button on screen still shows the older revision, and the newer one conflicts anyway.
    for (const revision of [offered.button, newer.state.snapshot!.savedRevision])
      expect(reduce(newer.state, { type: 'rebase', revision, now: 0 }).draft).toBe(newer.state.draft)
    const moved = reduce(offered.state, { type: 'rebase', revision: offered.button, now: 0 })
    expect(moved.draft?.revision).toBe(offered.button)
  })

  it.each([
    ['its target was applied and a newer one saved', ['activated', 'otherSaves']],
    ['a newer one was applied', ['activated', 'otherSaves', 'otherApplies', 'activated']]
  ])('ends an activation without credit or blame when %s', (_, others) => {
    const world = [...others, 'read', 'deliverOldest'].reduce(
      (w, name) => steps[name]!(w)!,
      worldAfter('apply', 'answer')
    )
    expect(world.state.operation).toBeNull()
    expect(world.state.notice).toBeNull()
    expect(editorView(world.state)?.word).not.toBe('Applying')
  })

  it('names the last confirmed revision and claims nothing about the current one while in doubt', () => {
    const late = worldAfter('apply', 'answer', 'lateTimer', 'tick')
    expect(editorView(late.state)?.running).toBe(
      `Last confirmed applied revision ${id(1).slice(0, 12)}. Which revision runs now is not known.`
    )
  })
})

describe('what the page says and allows while it waits', () => {
  const go = (...names: string[]) => worldAfter(...names).state

  it('calls a Save that timed out an unknown save, and an Apply that did an unknown activation', () => {
    const save = editorView(go('save', 'lateTimer', 'tick'))
    expect(save?.word).toBe('Unknown')
    expect(save?.message).toBe('Save status unknown after 60 seconds. Refresh before trying again.')
    const apply = editorView(go('apply', 'lateTimer', 'tick'))
    expect(apply?.message).toBe('Activation status unknown after 60 seconds. Refresh before trying again.')
    // A later Save that times out too does not take back the doubt about the activation.
    const timed = go('apply', 'lateTimer', 'tick')
    const saving = reduce(timed, { type: 'save', id: 99, now: 100_000 })
    expect(saving.operation?.kind).toBe('save')
    const both = reduce(saving, { type: 'tick', now: 200_000 })
    expect(editorView(both)?.message).toMatch(/^Activation status/)
  })

  it('lets the draft be edited while a poll fails during an accepted activation', () => {
    const failed = go('apply', 'answer', 'read', 'failRead')
    expect(failed.offline).toBe(true)
    expect(editable(failed)).toBe(true)
    expect(submittable(failed)).toBe(false)
    // Without an accepted activation a failed read still locks the form.
    expect(editable(go('read', 'failRead'))).toBe(false)
  })
})

describe('what is said to be unknown', () => {
  const go = (...names: string[]) => worldAfter(...names).state

  it('names the save, the activation or only the read', () => {
    const save = 'The last save is not confirmed.'
    const activation = 'The activation is not confirmed.'
    expect(unknownText(go('save', 'loseUncommitted'))).toBe(save)
    expect(unknownText(go('save', 'lateTimer', 'tick'))).toBe(save)
    expect(unknownText(go('apply', 'loseUncommitted'))).toBe(activation)
    expect(unknownText(go('apply', 'answer', 'lateTimer', 'tick'))).toBe(activation)
    expect(unknownText(go('read', 'failRead'))).toBe('The saved settings could not be read.')
  })

  it('stays Applying while a poll of an accepted activation fails, claiming no running revision', () => {
    const failed = go('apply', 'answer', 'read', 'failRead')
    expect(editorView(failed)?.word).toBe('Applying')
    expect(editorView(failed)?.running).not.toMatch(/still runs/)
    // An answer that never comes still ends as unknown.
    const late = reduce(failed, { type: 'tick', now: failed.operation!.deadline })
    expect(editorView(late)?.word).toBe('Unknown')
    expect(unknownText(late)).toBe('The activation is not confirmed.')
  })
})
