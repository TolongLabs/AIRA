import { describe, expect, it } from 'vitest'
import { CoreError } from '../../site/src/lib/core.js'
import { type Draft, draftBook, draftHeading, packRefusal } from '../../site/src/lib/drafts.js'

/* The drafts of one Chat Settings page over every order of two writes of one key, one of another key, a discard, an
   apply and leaving the page. What should be on screen and what the owner was told are counted from what this test
   delivered, never from what the module says it accepted. */

/** One write the test has sent: its key, the value and its place in the order of sending. */
interface Sent {
  key: string
  value: string
  n: number
  /** The first write of the draft this one applies, or its own number. */
  origin: number
}

/** `ok`: the core took the write; otherwise it refused it as stale. */
type Step =
  | { type: 'send'; name: 'a' | 'b' | 'other' }
  | { type: 'deliver'; write: Sent; ok: boolean }
  | { type: 'discard' }
  | { type: 'apply' }
  | { type: 'leave' }

interface Model {
  sent: Sent[]
  out: Sent[]
  delivered: { write: Sent; ok: boolean }[]
  /** The drafts of `language` that were discarded. */
  discarded: Sent[]
  used: Set<string>
  left: boolean
}

const KEYS = { a: 'language', b: 'language', other: 'replyLength' } as const

/** The draft that should be on screen: the newest refused write that nothing newer has settled. */
function expected({ delivered, discarded }: Model, key: string): Sent | undefined {
  const settled = [
    0,
    ...delivered.filter((item) => item.ok && item.write.key === key).map((item) => item.write.n),
    ...(key === 'language' ? discarded.map((write) => write.n) : [])
  ]
  const gone = new Set(key === 'language' ? discarded.map((write) => write.origin) : [])
  const refused = delivered
    .filter((item) => !item.ok && item.write.key === key && !gone.has(item.write.origin))
    .map((item) => item.write)
  return refused.filter((write) => write.n > Math.max(...settled)).sort((x, y) => y.n - x.n)[0]
}

function step(model: Model, next: Step): Model {
  const send = (key: string, value: string, origin?: number) => {
    const n = model.sent.length + 1
    const write = { key, value, n, origin: origin ?? n }
    return { ...model, sent: [...model.sent, write], out: [...model.out, write] }
  }
  const used = (name: string) => new Set([...model.used, name])
  if (next.type === 'send') return { ...send(KEYS[next.name], next.name), used: used(next.name) }
  if (next.type === 'apply') {
    const draft = expected(model, 'language')!
    return { ...send('language', draft.value, draft.origin), used: used('apply') }
  }
  if (next.type === 'discard')
    return { ...model, discarded: [...model.discarded, expected(model, 'language')!], used: used('discard') }
  if (next.type === 'leave') return { ...model, left: true, used: used('leave') }
  return {
    ...model,
    out: model.out.filter((write) => write !== next.write),
    delivered: [...model.delivered, { write: next.write, ok: next.ok }]
  }
}

function* orders(model: Model): Generator<Step[]> {
  const next: Step[] = []
  if (!model.used.has('a')) next.push({ type: 'send', name: 'a' })
  else if (!model.used.has('b')) next.push({ type: 'send', name: 'b' })
  if (!model.used.has('other')) next.push({ type: 'send', name: 'other' })
  for (const write of model.out) for (const ok of [true, false]) next.push({ type: 'deliver', write, ok })
  const draft = !model.left && expected(model, 'language')
  if (draft && !model.used.has('discard')) next.push({ type: 'discard' })
  if (draft && !model.used.has('apply')) next.push({ type: 'apply' })
  // Leaving matters only while something can still answer.
  if (!model.left && model.out.length) next.push({ type: 'leave' })
  if (!next.length) yield []
  for (const item of next) for (const rest of orders(step(model, item))) yield [item, ...rest]
}

const start = (): Model => ({ sent: [], out: [], delivered: [], discarded: [], used: new Set(), left: false })
const stale = new CoreError(409, 'stale_revision', undefined, undefined, true)

/** The module under test with a core whose answers the test delivers. */
function page(standalone: boolean) {
  let drafts: Draft[] = []
  const book = draftBook(standalone, (next) => {
    drafts = next
  })
  const told: string[] = []
  const waiting = new Map<number, { answer: (ok: boolean) => Promise<unknown> }>()
  let n = 0
  const send = (key: string, value: unknown, origin?: number) => {
    const number = ++n
    let settle: (ok: boolean) => void = () => undefined
    const core = new Promise<void>((resolve, reject) => {
      settle = (ok) => (ok ? resolve() : reject(stale))
    })
    const done = book.deliver(() => book.write(key, value, 'r', () => core, { origin }), {
      done: () => told.push('saved ' + number),
      failed: () => told.push('refused ' + number)
    })
    waiting.set(number, {
      answer(ok) {
        settle(ok)
        return done
      }
    })
  }
  return { book, send, told, waiting, drafts: () => drafts }
}

describe('drafts of one page', () => {
  it('shows the newest unsettled refusal and tells nothing after the page is left, in every order', async () => {
    let count = 0
    for (const steps of orders(start())) {
      const at = page(true)
      let model = start()
      const told: string[] = []
      for (const [index, item] of steps.entries()) {
        if (item.type === 'send') at.send(KEYS[item.name], item.name)
        else if (item.type === 'apply') {
          const draft = at.drafts().find((entry) => entry.key === 'language')!
          at.send('language', draft.value, draft.origin)
        } else if (item.type === 'discard') at.book.discard('language')
        else if (item.type === 'leave') at.book.leave()
        else {
          await at.waiting.get(item.write.n)!.answer(item.ok)
          if (!model.left) told.push((item.ok ? 'saved ' : 'refused ') + item.write.n)
        }
        model = step(model, item)
        // A page that was left has no screen; only what it says can still reach the owner.
        const shown = () => at.drafts().map((entry) => `${entry.key}=${String(entry.value)}`)
        const wanted = () =>
          ['language', 'replyLength'].flatMap((key) => {
            const write = expected(model, key)
            return write ? [`${key}=${write.value}`] : []
          })
        const trail = () => JSON.stringify(steps.slice(0, index + 1))
        if (!model.left && shown().sort().join() !== wanted().sort().join())
          expect(shown().sort(), trail()).toEqual(wanted().sort())
        if (at.told.join() !== told.join()) expect(at.told, trail()).toEqual(told)
      }
      count++
    }
    console.log('drafts: ' + count + ' orders')
    expect(count).toBeGreaterThan(10_000)
  }, 60_000)

  it('keeps a clear that wrote nothing until it is applied, discarded or settled', () => {
    const at = page(true)
    at.book.keep('character')
    expect(at.drafts()).toMatchObject([{ key: 'character', value: null }])
    expect(at.drafts()[0]!.revision).toBeUndefined()
    at.book.discard('character')
    expect(at.drafts()).toEqual([])
    at.book.keep('character')
    at.book.resolve('character')
    expect(at.drafts()).toEqual([])
  })

  it('lets no application of a discarded draft bring it back, also one applied twice', async () => {
    const at = page(true)
    at.send('language', 'ms')
    await at.waiting.get(1)!.answer(false)
    const first = at.drafts()[0]!
    at.send('language', 'ms', first.origin)
    at.send('language', 'ms', first.origin)
    await at.waiting.get(2)!.answer(false)
    at.book.discard('language')
    await at.waiting.get(3)!.answer(false)
    expect(at.drafts()).toEqual([])
  })

  it('brings no draft back after a choice settled the key', async () => {
    const at = page(true)
    at.send('character', 'a')
    at.book.resolve('character')
    await at.waiting.get(1)!.answer(false)
    expect(at.drafts()).toEqual([])
  })

  it('keeps one draft on a host page, cleared by any saved write, and speaks after it is left', async () => {
    const at = page(false)
    at.send('language', 'en')
    at.send('replyLength', 'short')
    at.send('language', 'ms')
    await at.waiting.get(3)!.answer(false)
    await at.waiting.get(1)!.answer(false)
    expect(at.drafts()).toMatchObject([{ key: 'language', value: 'en' }])
    at.book.leave()
    await at.waiting.get(2)!.answer(true)
    expect(at.drafts()).toEqual([])
    expect(at.told).toEqual(['refused 3', 'refused 1', 'saved 2'])
  })
})

describe('what a standalone draft says and rereads', () => {
  it('rereads the characters for every refusal that says the shown pack is wrong', () => {
    for (const code of ['stale_character', 'unverifiable_character', 'unknown_character'])
      expect(packRefusal(new CoreError(409, code)), code).toBe(true)
    expect(packRefusal(new CoreError(409, 'stale_revision'))).toBe(false)
  })

  it('claims no other session for a draft that no refused write made', () => {
    const draft = { key: 'character', value: null, sent: 1, origin: 1 }
    expect(draftHeading(draft)).toBe('Unsaved Draft')
    expect(draftHeading({ ...draft, revision: 'r' })).toBe('Settings Changed in Another Session')
  })
})
