import { describe, expect, it } from 'vitest'
import {
  type Activation,
  type Answer,
  type ChatFacts,
  canActivate,
  initialActivation,
  observe,
  reduce
} from '../../site/src/dashboard/activation-state.js'
import type { CoreCharacter } from '../../site/src/lib/core.js'
import { pageReads, type ReadsState, unreadState } from '../../site/src/lib/page-reads.js'

/* The seam between the page's read ordering and the activation state, which the reducer walk does not cover: three
   reads settled in every order, each succeeding or failing, with one activation answer anywhere among them. */

const pack: CoreCharacter = { id: 'a', displayName: 'a', revision: 'r', source: 'data', languages: ['en'] }
const characters = { started: () => 1, read: 1, settled: 1, packs: [pack] }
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
    if (failed) expect(canActivate(state), 'activation locked ' + trail).toBe(false)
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
