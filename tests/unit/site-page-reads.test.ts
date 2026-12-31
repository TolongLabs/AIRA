import { describe, expect, it } from 'vitest'
import {
  type Activation,
  type Answer,
  type ChatFacts,
  canActivate,
  canChoose,
  gated,
  initialActivation,
  observe,
  reduce
} from '../../site/src/dashboard/activation-state.js'
import { type CharacterPage, characterAction } from '../../site/src/dashboard/character-action.js'
import type { CoreCharacter } from '../../site/src/lib/core.js'
import { pageReads, type ReadsState, unreadState } from '../../site/src/lib/page-reads.js'

/* The seam between the page's read ordering and the activation state, which the reducer walk does not cover: three
   reads settled in every order, each succeeding or failing, with one activation answer anywhere among them. */

const pack: CoreCharacter = { id: 'a', displayName: 'a', revision: 'r', source: 'data', languages: ['en'] }
const characters = { started: () => 1, read: 1, settled: 1, loading: false, packs: [pack] }
/** What read `n` found: every read sees a different chat. */
const found = (n: number): ChatFacts => ({ status: 'pending', activationRevision: 'v' + n, character: 'a' })

const ANSWERS: Record<string, Answer> = {
  accepted: { kind: 'accepted' },
  unknown: { kind: 'unknown' },
  refused: { kind: 'refused', text: 'refused' }
}

type Step = { type: 'start' } | { type: 'settle'; n: number; ok: boolean } | { type: 'answer' }

function* orders(started: number, open: number[], answered: boolean): Generator<Step[]> {
  if (started === 3 && !open.length && answered) yield []
  if (started < 3)
    for (const rest of orders(started + 1, [...open, started + 2], answered)) yield [{ type: 'start' }, ...rest]
  for (const n of open)
    for (const ok of [true, false])
      for (const rest of orders(
        started,
        open.filter((item) => item !== n),
        answered
      ))
        yield [{ type: 'settle', n, ok }, ...rest]
  if (!answered) for (const rest of orders(started, open, true)) yield [{ type: 'answer' }, ...rest]
}

async function run(steps: Step[], answer: Answer) {
  const waiting: { resolve: (value: ChatFacts) => void; reject: (error: Error) => void }[] = []
  let page: ReadsState<ChatFacts> = unreadState
  const reads = pageReads(
    () => new Promise<ChatFacts>((resolve, reject) => waiting.push({ resolve, reject })),
    (next) => {
      page = next
    },
    () => 'down'
  )
  let state: Activation = initialActivation(found(1))
  const render = () => {
    state = observe(state, page.data ?? found(1), { ...page, started: reads.started }, characters)
  }
  const settled: Promise<unknown>[] = []
  const read = () => settled.push(reads.reread().catch(() => undefined))
  const settle = async (n: number, ok: boolean) => {
    if (ok) waiting[n - 1]!.resolve(found(n))
    else waiting[n - 1]!.reject(new Error('down'))
    await settled[n - 1]
  }
  // The page as it opens, then one click.
  read()
  await settle(1, true)
  render()
  state = reduce(reduce(state, { type: 'preselect' }), { type: 'activate' })
  expect(state.phase.name).toBe('sending')

  const out = new Set<number>()
  let newestSuccess = 1
  let newestSettled = 1
  let after: number | undefined
  for (const [index, step] of steps.entries()) {
    const trail = JSON.stringify(steps.slice(0, index + 1))
    if (step.type === 'start') {
      read()
      out.add(reads.started())
    } else if (step.type === 'settle') {
      await settle(step.n, step.ok)
      out.delete(step.n)
      if (step.ok) newestSuccess = Math.max(newestSuccess, step.n)
      newestSettled = Math.max(newestSettled, step.n)
    } else {
      after = reads.started()
      state = reduce(state, { type: 'started', source: 'chats', n: after })
      state = reduce(state, { type: 'answered', answer })
    }
    render()
    const failed = newestSettled > newestSuccess
    expect(page.data, 'the newest success, never an older one ' + trail).toEqual(found(newestSuccess))
    expect(state.chat, 'the state has what the page has ' + trail).toEqual(found(newestSuccess))
    expect(page.error !== undefined, 'the newer failure stays ' + trail).toBe(failed)
    expect(state.chats.error !== undefined, 'the state keeps the failure ' + trail).toBe(failed)
    expect(page.loading, 'loading while a read is out ' + trail).toBe(out.size > 0)
    if (failed || out.size) expect(canActivate(state), 'activation locked ' + trail).toBe(false)
    if (after !== undefined && answer.kind !== 'refused')
      expect(state.phase.name === 'unread', 'unread until a later success ' + trail).toBe(newestSuccess <= after)
  }
}

describe('page reads and activation', () => {
  it('keeps the newest success and the newest failure in every order of three reads', async () => {
    let count = 0
    for (const steps of orders(0, [], false))
      for (const answer of Object.values(ANSWERS)) {
        await run(steps, answer)
        count++
      }
    console.log('page reads: ' + count + ' orders')
    expect(count).toBeGreaterThan(1000)
  }, 60_000)
})

describe('a clear whose status read fails', () => {
  const surface: CharacterPage = {
    gated: () => false,
    begin: () => 1,
    overtaken: () => false,
    reread: () => Promise.reject(new Error('down')),
    seen: () => undefined,
    write: () => Promise.reject(new Error('written')),
    choose: () => false
  }

  it('is reported as never sent, so that the page keeps it', async () => {
    await expect(characterAction(surface, null)).resolves.toMatchObject({ name: 'failed', unsent: true })
    await expect(characterAction(surface, 'a')).resolves.not.toHaveProperty('unsent', true)
  })
})

describe('a draft applied over another session’s activation', () => {
  it('writes nothing once its own status read shows the takeover', async () => {
    let taken = false
    const written: (string | null)[] = []
    const surface: CharacterPage & { blocked: () => boolean } = {
      gated: () => false,
      begin: () => 1,
      overtaken: () => false,
      reread: async () => ({ n: 1, chat: found(1) }),
      seen: () => {
        taken = true
      },
      blocked: () => taken,
      write: async (id) => written.push(id) > 0,
      choose: () => false,
      verify: async () => true
    }
    await expect(characterAction(surface, 'a')).resolves.toEqual({ name: 'taken' })
    expect(written).toEqual([])
  })
})

describe('a chat that a successful read no longer lists', () => {
  it('ends the action, with nothing written or staged', async () => {
    const acted: (string | null)[] = []
    const surface: CharacterPage = {
      gated: () => false,
      begin: () => 1,
      overtaken: () => false,
      reread: async () => ({ n: 1 }),
      seen: () => undefined,
      write: async (id) => acted.push(id) > 0,
      choose: (id) => acted.push(id) > 0
    }
    await expect(characterAction(surface, 'a')).resolves.toEqual({ name: 'gone' })
    await expect(characterAction(surface, null)).resolves.toEqual({ name: 'gone' })
    expect(acted).toEqual([])
  })
})

/* Two character actions that overlap each other, a language save and a Reload. The chat was turned off elsewhere
   while the page still showed it active: the first status reread may predate that, every later read sees it. */

type Event = 'a' | 'b' | 'save' | 'reload' | { n: number; ok: boolean }
/** `early`: the first read the server answered before the chat was turned off. */
type Trail = { events: Event[]; early: boolean }

const packs = ['a', 'b'].map((id) => ({ ...pack, id, displayName: id }))

/** Plays one order. Returns the reads still out and which actions have been asked for. */
async function play({ events, early }: Trail) {
  const waiting = new Map<number, { resolve: (value: ChatFacts) => void; reject: (error: Error) => void }>()
  let page: ReadsState<ChatFacts> = unreadState
  let next = 0
  const reads = pageReads(
    () => new Promise<ChatFacts>((resolve, reject) => waiting.set(++next, { resolve, reject })),
    (value) => {
      page = value
    },
    () => 'down'
  )
  const active: ChatFacts = { status: 'active', activationRevision: 'v0', character: 'a' }
  let state: Activation = initialActivation(active)
  const render = () => {
    state = observe(state, page.data ?? active, { ...page, started: reads.started }, { ...characters, packs })
  }
  const settled = new Map<number, Promise<unknown>>()
  const read = () => {
    const done = reads.reread()
    settled.set(
      reads.started(),
      done.catch(() => undefined)
    )
    return done
  }
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  /** `own`: the number of the action that wrote; `current`: the latest number at that write. */
  const writes: { id: string | null; chat: ChatFacts; own: number; current: number }[] = []
  const taken: { id: string; after: number }[] = []
  let decisions = 0
  const actions: Promise<unknown>[] = []
  const surface: CharacterPage = {
    gated: () => gated(state),
    begin() {
      state = reduce(state, { type: 'action' })
      return state.actions
    },
    overtaken: (action) => state.actions !== action,
    async reread() {
      const done = read()
      const n = reads.started()
      return { n, chat: (await done).data }
    },
    seen: (n, chat) => {
      state = reduce(state, { type: 'succeeded', source: 'chats', n, chat })
    },
    write: () => Promise.reject(new Error('a write outside an action')),
    choose(id, action) {
      const before = state
      state = reduce(state, { type: 'choose', id, action })
      if (state !== before) taken.push({ id, after: decisions })
      return state !== before
    }
  }
  /** The surface of one action, so that each write carries the number of the action that made it. */
  const actionSurface = (): CharacterPage => {
    let own = 0
    return {
      ...surface,
      begin: () => (own = surface.begin()),
      async write(id) {
        writes.push({ id, chat: state.chat, own, current: state.actions })
        return true
      }
    }
  }
  const first = read()
  waiting.get(1)!.resolve(active)
  await first
  render()

  const out = new Set<number>()
  let latest: { name: 'a' | 'b' | 'reload'; at: number } | undefined
  for (const [index, event] of events.entries()) {
    const trail = JSON.stringify({ early, events: events.slice(0, index + 1) })
    const before = next
    if (event === 'a' || event === 'b') {
      latest = { name: event, at: ++decisions }
      actions.push(characterAction(actionSurface(), event))
    } else if (event === 'save') void read().catch(() => undefined)
    else if (event === 'reload') {
      latest = { name: 'reload', at: ++decisions }
      state = reduce(state, { type: 'reload' })
      void read().catch(() => undefined)
    } else {
      const answer = waiting.get(event.n)!
      if (event.ok) {
        const old = early && event.n === 2
        answer.resolve(old ? active : { status: 'pending', activationRevision: 'v' + event.n, character: 'a' })
      } else answer.reject(new Error('down'))
      await settled.get(event.n)
      out.delete(event.n)
    }
    await tick()
    for (let n = before + 1; n <= next; n++) out.add(n)
    render()
    // Only the latest decision ever reaches the preview or the core.
    const stale = taken.filter((item) => item.after !== decisions && item.after < (latest?.at ?? 0))
    if (state.preview && latest && latest.name !== 'reload')
      expect([latest.name, ...stale.map((item) => item.id)], 'an older choice came back ' + trail).toContain(
        state.preview.pack.id
      )
    for (const write of writes) {
      expect(write.chat.status, 'written to a pending chat ' + trail).toBe('active')
      expect(write.own, 'written by an overtaken action ' + trail).toBe(write.current)
    }
    if (out.size) expect(canActivate(state), 'activation enabled with a read out ' + trail).toBe(false)
  }
  return { out, state }
}

describe('overlapping character actions', () => {
  it('lets no overtaken action stage or write, whatever order the reads settle in', async () => {
    let count = 0
    const walk = async (events: Event[], early: boolean) => {
      const { out, state } = await play({ events, early })
      const unused = (['a', 'b', 'save', 'reload'] as const).filter(
        (name) => !events.includes(name) && !(name === 'b' && !events.includes('a'))
      )
      const nexts: Event[] = [
        // The radios are disabled while the preview takes no choice.
        ...unused.filter((name) => (name !== 'a' && name !== 'b') || canChoose(state)),
        ...[...out].flatMap((n) => [true, false].map((ok) => ({ n, ok })))
      ]
      if (!nexts.length) count++
      for (const event of nexts) await walk([...events, event], early)
    }
    await walk([], false)
    await walk([], true)
    console.log('overlapping character actions: ' + count + ' orders')
    expect(count).toBeGreaterThan(1000)
  }, 60_000)
})

describe('page reads of a host-managed page', () => {
  it('drops a read that a newer one replaced, also when the newer one fails', async () => {
    for (const newerFirst of [true, false]) {
      const waiting: { resolve: (value: string) => void; reject: (error: Error) => void }[] = []
      let page: ReadsState<string> = unreadState
      const reads = pageReads(
        () => new Promise<string>((resolve, reject) => waiting.push({ resolve, reject })),
        (next) => {
          page = next
        },
        () => 'down',
        true
      )
      const older = reads.reread()
      const newer = reads.reread().catch(() => undefined)
      const late = async () => {
        waiting[0]!.resolve('older')
        await older
      }
      if (!newerFirst) await late()
      waiting[1]!.reject(new Error('down'))
      await newer
      if (newerFirst) await late()
      expect(page).toMatchObject({ error: 'down', loading: false })
      expect(page.data).toBeUndefined()
    }
  })
})
