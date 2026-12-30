import { describe, expect, it } from 'vitest'
import { credentialFeed } from '../../site/src/dashboard/credential.js'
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

const incomplete = new CoreError(409, 'setup_incomplete')
const damaged = new CoreError(503, 'setup_unavailable', undefined, true)

describe('the setup store', () => {
  it('shows a stored confirmation at once, with the milestones of the newer read', async () => {
    const { store, reads, confirms } = fixture()
    store.subscribe(() => undefined)
    void store.confirm()
    void store.read()
    reads[0]!.resolve(disconnected)
    await settle()
    confirms[0]!.resolve(complete)
    await settle()
    // The read that follows never answers.
    expect(reads).toHaveLength(2)
    expect(setupProgress(store.get())).toEqual({ ...disconnected, state: 'complete', completedBy: 'owner', next: null })
    expect(store.get().confirming).toBeUndefined()
  })

  it('takes a completion from an overtaken read, without its milestones', async () => {
    const { store, reads } = fixture()
    void store.read()
    void store.read()
    reads[1]!.resolve(disconnected)
    await settle()
    reads[0]!.resolve(complete)
    await settle()
    expect(setupProgress(store.get())).toMatchObject({ state: 'complete', milestones: disconnected.milestones })
  })

  it('takes a confirmation that was stored after a new sign-in', async () => {
    const { store, reads, confirms } = fixture()
    store.subscribe(() => undefined)
    void store.confirm()
    credentialFeed.refused()
    credentialFeed.renewed()
    reads[0]!.resolve(open)
    await settle()
    expect(setupProgress(store.get())?.state).toBe('open')
    // The transport has sent the confirmation again under the new credential. No later read answers.
    confirms[0]!.resolve(complete)
    await settle()
    expect(setupProgress(store.get())?.state).toBe('complete')
  })

  it('takes the completion that a failed confirmation reports, and shows no failure', async () => {
    const { store, reads, confirms } = fixture()
    void store.read()
    reads[0]!.resolve(open)
    await settle()
    void store.confirm()
    confirms[0]!.reject(damaged)
    await settle()
    expect(setupProgress(store.get())?.state).toBe('complete')
    expect(store.get().failed).toBeUndefined()
  })

  it('drops a failure with a new confirmation and with its credential', async () => {
    const drops = [(store: ReturnType<typeof fixture>['store']) => void store.confirm(), credentialFeed.refused]
    for (const drop of [...drops, credentialFeed.replaced]) {
      const { store, confirms } = fixture()
      void store.confirm()
      confirms[0]!.reject(incomplete)
      await settle()
      expect(store.get().failed).toBe(incomplete)
      drop(store)
      expect(store.get().failed).toBeUndefined()
    }
    const { store, confirms } = fixture()
    void store.confirm()
    credentialFeed.replaced()
    confirms[0]!.reject(incomplete)
    await settle()
    expect(store.get().failed).toBeUndefined()
  })

  it('sends one confirmation at a time', () => {
    const { store, confirms } = fixture()
    void store.confirm()
    void store.confirm()
    expect(confirms).toHaveLength(1)
  })

  it('reads again only while a view shows it', async () => {
    const { store, reads, confirms } = fixture()
    void store.confirm()
    confirms[0]!.resolve(complete)
    await settle()
    expect(reads).toHaveLength(0)
  })

  /* One confirmation beside two reads and another tab's confirmation, in every order. The core answers a read with
     what is stored when it serves it, which may be long before the answer arrives. What was delivered is counted here
     and not taken from the store. With a damaged record a completion arrives as a failure that names it. */
  it('never misses, takes back or contradicts a completion, in any order', async () => {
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
    async function run(order: string[], refused: boolean, broken: boolean) {
      const { store, reads, confirms } = fixture()
      store.subscribe(() => undefined)
      let stored = open
      const calls: Record<string, Call> = {}
      const served: Record<string, SetupProgress> = {}
      const deliver = async (call: Call, progress: SetupProgress) => {
        if (broken && progress === complete) call.reject(damaged)
        else call.resolve(progress)
        await settle()
      }
      let evidence = false
      let failure = false
      const check = () => {
        const label = `${order.join(' ')}${refused ? ' refused' : ''}${broken ? ' damaged' : ''}`
        const state = store.get()
        expect(state.completedBy !== undefined, label).toBe(evidence)
        expect(state.failed !== undefined, label).toBe(failure && !evidence)
        const shown = setupProgress(state)
        if (shown) expect(shown.state, label).toBe(evidence ? 'complete' : 'open')
      }
      for (const name of order) {
        const n = name.slice(-1)
        if (name.startsWith('send')) {
          void store.read()
          calls[n] = reads.at(-1)!
        } else if (name.startsWith('serve')) served[n] = stored
        else if (name.startsWith('answer')) {
          evidence ||= served[n] === complete
          await deliver(calls[n]!, served[n]!)
        } else if (name === 'press') void store.confirm()
        else if (name === 'store') stored = refused ? stored : complete
        else if (name === 'other') stored = complete
        else {
          evidence ||= !refused
          failure = refused
          if (refused) confirms[0]!.reject(incomplete)
          const before = reads.length
          if (refused) await settle()
          else await deliver(confirms[0]!, complete)
          expect(reads).toHaveLength(before + 1)
          calls.automatic = reads.at(-1)!
        }
        check()
      }
      evidence ||= stored === complete
      await deliver(calls.automatic!, stored)
      check()
      orders++
    }
    async function walk(order: string[]) {
      if (order.length === steps.length) {
        for (const refused of [false, true]) for (const broken of [false, true]) await run(order, refused, broken)
        return
      }
      for (const name of steps)
        if (!order.includes(name) && (!after[name] || order.includes(after[name]))) await walk([...order, name])
    }
    await walk([])
    expect(orders).toBeGreaterThan(20_000)
  }, 60_000)
})
