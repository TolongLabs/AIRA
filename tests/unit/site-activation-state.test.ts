import { describe, expect, it } from 'vitest'
import {
  type Activation,
  type ActivationEvent,
  type Answer,
  acceptsChoice,
  type ChatFacts,
  canActivate,
  gated,
  initialActivation,
  isRefusal,
  notice,
  type Preview,
  reduce,
  replies,
  type SourceName
} from '../../site/src/dashboard/activation-state.js'
import type { CoreCharacter } from '../../site/src/lib/core.js'

const DEPTH = 7

/** The walks start here and after each of these, so the states that take many steps are walked from as well. */
const STARTS: Record<string, string[]> = {
  'a fresh pending chat': [],
  'a refusal': ['preselect', 'activate', 'other tab activates b', 'core handles', 'answer'],
  'a lost answer': ['preselect', 'activate', 'core handles', 'answer lost'],
  'a finished activation, then replies off': [
    'preselect',
    'activate',
    'core handles',
    'answer',
    'chats 0 succeeds',
    'other tab turns off'
  ]
}

const pack = (id: string, revision: string): CoreCharacter => ({
  id,
  displayName: id,
  revision,
  source: 'data',
  languages: ['en']
})

/** The core: one chat, the newest status change, its settings and one pack that can change on disk. */
interface Server {
  status: 'pending' | 'active'
  character: 'a' | 'b'
  settings: number
  history: number
  packA: number
}

const facts = (server: Server): ChatFacts => ({
  status: server.status,
  activationRevision: `${server.settings}.${server.history}`,
  character: server.character
})
const packs = (server: Server) => [pack('a', `a${server.packA}`), pack('b', 'b0')]

interface Read {
  n: number
  server: Server
}

interface World {
  server: Server
  page: Activation
  reads: Record<SourceName, { started: number; open: Read[] }>
  /** The write on its way: what was sent, and the core's answer once it has handled it. */
  write?: { sent: Preview; answer?: Answer }
  /** The characters reads that had started when an unknown result arrived, and what was sent. */
  unknown?: { sent: Preview; packs: number }
  /** A character action still rereading the status: the number it took and the pack it picked. */
  held?: { action: number; id: 'a' | 'b' }
  /** The chats reads that had started when the last answer arrived, while it is not read back. */
  unreadSince?: number
  /** A refusal the owner has not been through: what to show, and the reads Reload asked for. */
  refusal?: { sent: Preview; chosen: boolean; after?: Record<SourceName, number> }
}

const SOURCES = ['chats', 'characters'] as const

function start(): World {
  const server: Server = { status: 'pending', character: 'a', settings: 0, history: 0, packA: 0 }
  const events: ActivationEvent[] = [
    { type: 'started', source: 'chats', n: 1 },
    { type: 'started', source: 'characters', n: 1 },
    { type: 'succeeded', source: 'chats', n: 1, chat: facts(server) },
    { type: 'succeeded', source: 'characters', n: 1, packs: packs(server) },
    { type: 'out', source: 'chats', out: false },
    { type: 'out', source: 'characters', out: false }
  ]
  return {
    server,
    page: events.reduce(reduce, initialActivation(facts(server))),
    reads: { chats: { started: 1, open: [] }, characters: { started: 1, open: [] } }
  }
}

const send = (world: World, event: ActivationEvent): World => ({ ...world, page: reduce(world.page, event) })

/** A read captures the core when it starts: the oldest thing its answer can say. */
function startRead(world: World, source: SourceName): World {
  const reads = world.reads[source]
  const n = reads.started + 1
  const open = [...reads.open, { n, server: world.server }]
  return send({ ...world, reads: { ...world.reads, [source]: { started: n, open } } }, { type: 'started', source, n })
}

function settleRead(world: World, source: SourceName, at: number, ok: boolean): World {
  const reads = world.reads[source]
  const read = reads.open[at]!
  const open = reads.open.filter((_, index) => index !== at)
  const next = { ...world, reads: { ...world.reads, [source]: { ...reads, open } } }
  const counted = (after: World) => send(after, { type: 'out', source, out: open.length > 0 })
  if (!ok) return counted(send(next, { type: 'failed', source, n: read.n, error: 'down' }))
  const applied = send(
    next,
    source === 'chats'
      ? { type: 'succeeded', source, n: read.n, chat: facts(read.server) }
      : { type: 'succeeded', source, n: read.n, packs: packs(read.server) }
  )
  // A success is never lost behind a newer failure, and an older one never replaces a newer one.
  const newer = read.n > world.page[source].read
  expect(applied.page[source].read, 'a success was lost or went back').toBe(Math.max(read.n, world.page[source].read))
  if (source === 'chats')
    expect(applied.page.chat, 'the wrong success is shown').toEqual(newer ? facts(read.server) : world.page.chat)
  else expect(applied.page.packs, 'the wrong success is shown').toEqual(newer ? packs(read.server) : world.page.packs)
  return counted(applied)
}

/** A character action takes its number, as a click or a draft applied does. */
const begin = (world: World) => send(world, { type: 'action' })
const pick = (world: World, id: 'a' | 'b', action: number) => send(world, { type: 'choose', id, action })
const accepted = (next: World) => (next.refusal ? { ...next, refusal: { ...next.refusal, chosen: true } } : next)

/** The core's activation rules (src/api/chat-activation.ts), in its order. */
function handle(world: World): World {
  const { sent } = world.write!
  const { server } = world
  const refuse = (code: string): World => ({
    ...world,
    write: { sent, answer: { kind: 'refused', text: 'refused: ' + code } }
  })
  if (sent.pack.id === 'a' && sent.pack.revision !== `a${server.packA}`) return refuse('stale_character')
  if (server.status !== 'pending') return refuse('chat_not_pending')
  if (sent.revision !== facts(server).activationRevision) return refuse('stale_revision')
  const character = sent.pack.id as 'a' | 'b'
  return {
    ...world,
    server: { ...server, status: 'active', character, history: server.history + 1 },
    write: { sent, answer: { kind: 'accepted' } }
  }
}

/** What the hook does with an answer, or with none. */
function arrive(world: World, answer: Answer): World {
  const { sent } = world.write!
  let next: World = { ...world, write: undefined }
  next = send(next, { type: 'answered', answer })
  if (answer.kind === 'refused') return { ...next, refusal: { sent, chosen: false } }
  next = { ...next, unreadSince: next.reads.chats.started }
  if (answer.kind !== 'unknown') return startRead(next, 'chats')
  next = { ...next, unknown: { sent, packs: next.reads.characters.started } }
  return startRead(startRead(next, 'characters'), 'chats')
}

interface Step {
  name: string
  run: (world: World) => World | undefined
}

const steps: Step[] = [
  ...(['a', 'b'] as const).map((id) => ({
    name: 'choose ' + id,
    run: (world: World) => {
      const begun = begin(world)
      const next = pick(begun, id, begun.page.actions)
      return next.page === begun.page ? undefined : accepted(next)
    }
  })),
  ...(['a', 'b'] as const).map((id) => ({
    name: `start choosing ${id}`,
    run: (world: World) => {
      if (world.held) return undefined
      const begun = begin(world)
      return { ...begun, held: { action: begun.page.actions, id } }
    }
  })),
  {
    name: 'the started choice lands',
    run: (world) => {
      if (!world.held) return undefined
      const { action, id } = world.held
      const next = pick({ ...world, held: undefined }, id, action)
      if (action !== world.page.actions) expect(next.page, 'an overtaken choice counted').toBe(world.page)
      return next.page === world.page ? next : accepted(next)
    }
  },
  { name: 'acknowledge', run: (world) => changed(world, send(world, { type: 'acknowledge' })) },
  { name: 'preselect', run: (world) => changed(world, send(world, { type: 'preselect' })) },
  {
    name: 'activate',
    run: (world) => {
      const next = send(world, { type: 'activate' })
      if (next.page === world.page) return undefined
      // One click, one write: nothing is on its way, and a second click in the same frame changes nothing.
      expect(world.write, 'a second write').toBeUndefined()
      expect(next.page.preview, 'sent what was not shown').toBe(world.page.preview)
      expect(reduce(next.page, { type: 'activate' }), 'a second click').toBe(next.page)
      return { ...next, write: { sent: next.page.preview! } }
    }
  },
  { name: 'core handles', run: (world) => (world.write && !world.write.answer ? handle(world) : undefined) },
  { name: 'answer', run: (world) => (world.write?.answer ? arrive(world, world.write.answer) : undefined) },
  // A 5xx, a truncated body or a dropped connection, whether or not the core wrote.
  { name: 'answer lost', run: (world) => (world.write ? arrive(world, { kind: 'unknown' }) : undefined) },
  {
    name: 'reload',
    run: (world) => {
      if (world.page.phase.name !== 'refused' || SOURCES.some((source) => world.reads[source].open.length > 1))
        return undefined
      let next = send(world, { type: 'reload' })
      expect(next.page.actions, 'a Reload overtakes no choice').toBeGreaterThan(world.page.actions)
      const after = { chats: next.reads.chats.started, characters: next.reads.characters.started }
      next = { ...next, refusal: { ...next.refusal!, after } }
      return startRead(startRead(next, 'characters'), 'chats')
    }
  },
  ...SOURCES.flatMap((source): Step[] => [
    {
      name: 'read ' + source,
      run: (world) => (world.reads[source].open.length < 2 ? startRead(world, source) : undefined)
    },
    ...[0, 1].flatMap((at) =>
      [true, false].map((ok) => ({
        name: `${source} ${at} ${ok ? 'succeeds' : 'fails'}`,
        run: (world: World) => (world.reads[source].open[at] ? settleRead(world, source, at, ok) : undefined)
      }))
    )
  ]),
  { name: 'other tab turns off', run: (world) => other(world, 'active', { status: 'pending' }) },
  { name: 'other tab activates b', run: (world) => other(world, 'pending', { status: 'active', character: 'b' }) },
  { name: 'other tab activates a', run: (world) => other(world, 'pending', { status: 'active', character: 'a' }) },
  {
    name: 'settings change',
    run: (world) => (world.server.settings < 1 ? { ...world, server: { ...world.server, settings: 1 } } : undefined)
  },
  {
    name: 'pack changes',
    run: (world) => (world.server.packA < 1 ? { ...world, server: { ...world.server, packA: 1 } } : undefined)
  }
]

const changed = (before: World, after: World) => (after.page === before.page ? undefined : after)

function other(world: World, from: Server['status'], patch: Partial<Server>): World | undefined {
  const { server } = world
  if (server.status !== from || server.history > 2) return undefined
  return { ...world, server: { ...server, ...patch, history: server.history + 1 } }
}

/** Checks one step and returns the world with its ledgers brought up to date. */
function check(before: World, after: World, step: string): World {
  let world = after
  const { page } = world
  const enabled = canActivate(page)

  // A preview that was never sent stays, with its notice, when another session turns replies on.
  const open = (name: string) => name === 'choosing' || name === 'done'
  const was = before.page
  if (was.preview && open(was.phase.name) && open(page.phase.name) && page.chat.status === 'active') {
    if (was.chat.status === 'pending' && step !== 'acknowledge') {
      expect(page.preview, 'an unsent preview was dropped').toBe(was.preview)
      expect(notice(page)?.action, 'no notice of the other activation').toBe('Dismiss')
    }
  }

  if (world.unreadSince !== undefined && page.chats.read > world.unreadSince)
    world = { ...world, unreadSince: undefined }
  // An unknown result on an active chat also waits for a characters read that started after the answer.
  const waiting = world.unknown && page.chat.status === 'active' && page.characters.read <= world.unknown.packs
  if (world.unknown && world.unreadSince === undefined) {
    const { sent } = world.unknown
    if (page.phase.name === 'unread') expect(waiting, 'read back, still unread').toBe(true)
    else {
      if (before.page.phase.name === 'unread' && page.chat.status === 'active') {
        expect(waiting, 'settled on characters read before the answer').toBe(false)
        const same =
          page.chat.character === sent.pack.id &&
          page.packs.some((item) => item.id === sent.pack.id && item.revision === sent.pack.revision)
        expect(page.preview, 'success is the previewed pack at the previewed revision').toBe(same ? null : sent)
      }
      world = { ...world, unknown: undefined }
    }
  } else if (before.unreadSince !== undefined && world.unreadSince === undefined)
    expect(page.phase.name, 'read back, still unread').not.toBe('unread')

  if (world.write || world.unreadSince !== undefined) {
    expect(enabled, 'enabled while unknown or unread').toBe(false)
    expect(replies(page), 'a header claim while unknown or unread').toBe('unconfirmed')
  }
  if (page.phase.name === 'unread') expect(gated(page), 'block gone while unread').toBe(true)

  // "Replies are on" is the done state: only a later read that shows the chat active reaches it.
  if (page.phase.name === 'done' && before.page.phase.name !== 'done') {
    expect(before.unreadSince, 'done without an answer').toBeDefined()
    expect(page.chats.read, 'done without a later read').toBeGreaterThan(before.unreadSince!)
    expect(page.chat.status, 'done on a chat read as pending').toBe('active')
    expect(page.preview, 'a finished activation kept its preview').toBeNull()
  }
  expect(notice(page)?.text ?? '').not.toContain('Replies are on')

  const { refusal } = world
  if (refusal) {
    const read =
      refusal.after !== undefined &&
      page.chats.read > refusal.after.chats &&
      page.characters.read > refusal.after.characters
    const left = read && (page.chat.status === 'active' || (refusal.chosen && page.phase.name !== 'refused'))
    if (left) world = { ...world, refusal: undefined }
    else {
      expect(page.phase.name, 'a refusal was lost').toBe('refused')
      expect(notice(page)?.text, 'a refusal is not shown').toContain('refused: ')
      expect(gated(page), 'the block of a refusal is gone').toBe(true)
      expect(enabled, 'enabled over a refusal').toBe(false)
      expect(page.preview, 'the refused preview changed').toBe(refusal.sent)
      if (!read) expect(replies(page), 'a header claim over a refusal').toBe('unconfirmed')
    }
  }

  if (enabled) {
    for (const source of SOURCES) expect(world.reads[source].open, 'enabled with a read out').toEqual([])
    expect(page.chat.status).toBe('pending')
    expect(page.preview!.revision, 'enabled with an outdated preview').toBe(page.chat.activationRevision)
    expect(page.chats.settled, 'enabled while reading').toBe(page.chats.started)
    expect(page.chats.error ?? page.characters.error, 'enabled after a failed read').toBeUndefined()
  }
  return world
}

/** One named step and its checks; nothing when it cannot happen there. */
function take(world: World, step: Step) {
  const result = step.run(world)
  return result && check(world, result, step.name)
}

function after(names: string[]): World {
  return names.reduce((world, name) => {
    const result = take(
      world,
      steps.find((step) => step.name === name)!
    )
    expect(result, 'the start cannot take ' + name).toBeDefined()
    return result!
  }, start())
}

/** The page once the reads that follow a lost answer have succeeded. */
/** `after` by a name that the linter does not take for a test hook. */
const reach = (names: string[]) => after(names)
const readBack = (names: string[]) => settleRead(settleRead(after(names), 'chats', 0, true), 'characters', 0, true).page

/** Every order of every enabled step up to `depth`. Worlds that are alike are walked once and counted as many. */
function explore(from: string[], depth: number, reached: Set<string>) {
  let layer = new Map<string, { world: World; paths: number; trail: string[] }>([
    ['', { world: after(from), paths: 1, trail: from }]
  ])
  let sequences = 0
  let worlds = 0
  for (let level = 0; level < depth; level++) {
    const next: typeof layer = new Map()
    for (const { world, paths, trail } of layer.values()) {
      for (const step of steps) {
        let result: World | undefined
        try {
          result = take(world, step)
        } catch (error) {
          throw new Error(`${(error as Error).message}\nafter: ${[...trail, step.name].join(' > ')}`)
        }
        if (!result) continue
        sequences += paths
        reached.add(result.page.phase.name + ':' + result.page.chat.status)
        // Only whether a held choice is overtaken matters, not the numbers themselves.
        const held = result.held && { id: result.held.id, late: result.held.action !== result.page.actions }
        const key = JSON.stringify({ ...result, page: { ...result.page, actions: 0 }, held })
        const known = next.get(key)
        if (known) known.paths += paths
        else next.set(key, { world: result, paths, trail: [...trail, step.name] })
      }
    }
    worlds += next.size
    layer = next
  }
  return { sequences, worlds }
}

describe('activation state', () => {
  it('counts only 400 to 499 as a refusal', () => {
    const statuses = [200, 300, 399, 400, 409, 499, 500, 502, undefined]
    expect(statuses.filter((status) => isRefusal({ status, coded: true }))).toEqual([400, 409, 499])
    expect(statuses.filter((status) => isRefusal({ status, coded: false }))).toEqual([])
  })

  it('ignores a choice that a newer one has overtaken', () => {
    let { page } = start()
    page = reduce(page, { type: 'action' })
    const older = page.actions
    page = reduce(page, { type: 'action' })
    page = reduce(page, { type: 'choose', id: 'b', action: page.actions })
    expect(reduce(page, { type: 'choose', id: 'a', action: older })).toBe(page)
    expect(page.preview?.pack.id).toBe('b')
  })

  it('keeps the preview when an unknown result reads back another character, and names the winner', () => {
    const page = readBack(['preselect', 'activate', 'other tab activates b', 'core handles', 'answer lost'])
    expect(page.preview?.pack.id).toBe('a')
    expect(notice(page)).toEqual({
      text: 'This chat turned replies on since your preview. It answers as b (b) now.',
      action: 'Dismiss'
    })
  })

  it('takes an unknown result that reads back the previewed character as a success', () => {
    const page = readBack(['preselect', 'activate', 'core handles', 'answer lost'])
    expect(page.preview).toBeNull()
    expect(notice(page)).toBeUndefined()
  })

  it('takes no unknown result for a success on a pack edited under the same id', () => {
    const lost = ['preselect', 'activate', 'pack changes', 'other tab activates a', 'core handles', 'answer lost']
    const chatsOnly = settleRead(after(lost), 'chats', 0, true).page
    expect(chatsOnly.phase.name).toBe('unread')
    const page = readBack(lost)
    expect(page.preview?.pack.revision).toBe('a0')
    expect(notice(page)?.action).toBe('Dismiss')
  })

  it('settles earlier character drafts once an unknown result is verified', () => {
    let world = reach(['preselect'])
    world = send(world, { type: 'activate', draft: 3 } as ActivationEvent)
    world = handle({ ...world, write: { sent: world.page.preview! } })
    world = arrive(world, { kind: 'unknown' })
    world = settleRead(settleRead(world, 'chats', 0, true), 'characters', 0, true)
    expect((world.page as Activation & { settles?: number }).settles).toBe(3)
  })

  it('accepts no character choice while another activation stands over the preview', () => {
    const world = reach(['preselect', 'other tab activates b', 'read chats', 'chats 0 succeeds'])
    expect(acceptsChoice(world.page)).toBe(false)
  })

  it('keeps activation disabled while an older read is still out', () => {
    let world = startRead(startRead(start(), 'chats'), 'chats')
    world = send(world, { type: 'preselect' })
    world = settleRead(world, 'chats', 1, true)
    expect(canActivate(world.page)).toBe(false)
    expect(canActivate(settleRead(world, 'chats', 0, true).page)).toBe(true)
  })

  const reached = new Set<string>()
  for (const [name, from] of Object.entries(STARTS))
    it(`holds its invariants after every step of every order, ${DEPTH} steps on from ${name}`, () => {
      const { sequences, worlds } = explore(from, DEPTH, reached)
      console.log(`activation state from ${name}: ${sequences} sequences of up to ${DEPTH}, ${worlds} worlds`)
    }, 240_000)

  // The walks are only worth their invariants if they get to the states these guard.
  it('reached every state the invariants guard', () => {
    for (const state of ['sending:active', 'refused:pending', 'refused:active', 'unread:active', 'done:active'])
      expect(reached).toContain(state)
  })
})
