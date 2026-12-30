import { describe, expect, it } from 'vitest'
import { createSetupStore, setupProgress } from '../../site/src/dashboard/setup-store.js'
import { CoreError, type SetupProgress } from '../../site/src/lib/core.js'

const open: SetupProgress = {
  schemaVersion: 1,
  state: 'open',
  completedBy: null,
  milestones: { model: true, whatsapp: true, chat: true, reply: 'sent' },
  next: 'confirm'
}
const complete: SetupProgress = { ...open, state: 'complete', completedBy: 'owner', next: null }
const disconnected: SetupProgress = {
  ...open,
  milestones: { ...open.milestones, whatsapp: false },
  next: 'whatsapp'
}

type Call = { resolve: (value: SetupProgress) => void; reject: (error: unknown) => void }

function fixture() {
  const reads: Call[] = []
  const confirms: Call[] = []
  const ask = (calls: Call[]) => () => new Promise<SetupProgress>((resolve, reject) => calls.push({ resolve, reject }))
  const store = createSetupStore({ read: ask(reads), confirm: ask(confirms) })
  return { store, reads, confirms }
}
const settle = async () => {
  for (let turn = 0; turn < 6; turn++) await Promise.resolve()
}

describe('the setup store', () => {
  it('gives a failed confirmation its reason only while nothing newer was read, in any view', async () => {
    for (const newer of [false, true]) {
      const { store, reads, confirms } = fixture()
      const leave = store.subscribe(() => undefined)
      const said = store.confirm()
      // The owner moves to another view, which reads for itself.
      leave()
      store.subscribe(() => undefined)
      void store.read()
      if (newer) reads[0]!.resolve(disconnected)
      await settle()
      const failure = new CoreError(409, 'setup_incomplete')
      confirms[0]!.reject(failure)
      expect(await said).toEqual({ failure, latest: !newer })
    }
  })

  it('shows a stored confirmation at once, with the milestones of the newer read', async () => {
    const { store, reads, confirms } = fixture()
    store.subscribe(() => undefined)
    const said = store.confirm()
    void store.read()
    reads[0]!.resolve(disconnected)
    await settle()
    confirms[0]!.resolve(complete)
    expect(await said).toBeUndefined()
    // The read that follows never answers.
    expect(reads).toHaveLength(2)
    expect(setupProgress(store.get())).toEqual({
      ...disconnected,
      state: 'complete',
      completedBy: 'owner',
      next: null
    })
    expect(store.get().confirming).toBeUndefined()
  })

  it('takes the completion that a failed confirmation reports, and says nothing', async () => {
    const { store, reads, confirms } = fixture()
    store.subscribe(() => undefined)
    void store.read()
    reads[0]!.resolve(open)
    await settle()
    const said = store.confirm()
    confirms[0]!.reject(new CoreError(503, 'setup_unavailable', undefined, true))
    expect(await said).toBeUndefined()
    expect(setupProgress(store.get())?.state).toBe('complete')
  })

  it('sends one confirmation at a time', async () => {
    const { store, confirms } = fixture()
    void store.confirm()
    expect(await store.confirm()).toBeUndefined()
    expect(confirms).toHaveLength(1)
  })

  it('reads again only while a view shows it', async () => {
    const { store, reads, confirms } = fixture()
    const said = store.confirm()
    confirms[0]!.resolve(complete)
    await said
    expect(reads).toHaveLength(0)
  })

  /* One confirmation beside two reads and another tab's confirmation, in every order. The core answers a read with
     what is stored when it serves it, which may be long before the answer arrives. */
  it('never takes a completion back and never contradicts what it shows, in any order', async () => {
    const steps = ['send1', 'serve1', 'answer1', 'send2', 'serve2', 'answer2', 'press', 'store', 'reply', 'other']
    const after: Record<string, string> = {
      serve1: 'send1',
      answer1: 'serve1',
      send2: 'send1',
      serve2: 'send2',
      answer2: 'serve2',
      store: 'press',
      reply: 'store'
    }
    let orders = 0
    async function run(order: string[], refused: boolean) {
      const { store, reads, confirms } = fixture()
      store.subscribe(() => undefined)
      let stored: SetupProgress = open
      const served: Record<string, SetupProgress> = {}
      let said: ReturnType<typeof store.confirm> | undefined
      let evidence = false
      let applied = 0
      let pressedAt = 0
      const label = () => order.join(' ') + (refused ? ' refused' : '')
      for (const name of order) {
        const n = Number(name.at(-1))
        if (name.startsWith('send')) void store.read()
        else if (name.startsWith('serve')) served[n] = stored
        else if (name.startsWith('answer')) {
          const { version } = store.get()
          reads[n - 1]!.resolve(served[n]!)
          await settle()
          if (store.get().version > version) {
            applied++
            evidence ||= served[n]!.state === 'complete'
          }
        } else if (name === 'press') {
          pressedAt = applied
          said = store.confirm()
        } else if (name === 'store') {
          if (!refused) stored = complete
        } else if (name === 'other') stored = complete
        else {
          if (refused) confirms[0]!.reject(new CoreError(409, 'setup_incomplete'))
          else confirms[0]!.resolve(complete)
          const failed = await said
          evidence ||= !refused
          if (failed) expect(evidence, label()).toBe(false)
          if (failed?.latest) expect(applied, label()).toBe(pressedAt)
          expect(Boolean(failed), label()).toBe(refused && !evidence)
        }
        const shown = setupProgress(store.get())
        if (evidence && shown) expect(shown.state, label()).toBe('complete')
      }
      // The read that follows the confirmation brings the page to what is stored.
      reads.at(-1)!.resolve(stored)
      await settle()
      expect(setupProgress(store.get())?.state, label()).toBe(stored.state)
      orders++
    }
    async function walk(order: string[]) {
      if (order.length === steps.length) {
        await run(order, false)
        await run(order, true)
        return
      }
      for (const name of steps)
        if (!order.includes(name) && (!after[name] || order.includes(after[name]))) await walk([...order, name])
    }
    await walk([])
    expect(orders).toBeGreaterThan(10_000)
  }, 60_000)
})
