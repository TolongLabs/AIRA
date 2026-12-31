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

/** What stands for the readings of the cards. */
const evidence = [() => undefined, () => undefined]

type Call = { resolve: (value: SetupProgress) => void; reject: (error: unknown) => void }

function fixture() {
  const reads: Call[] = []
  const confirms: Call[] = []
  const ask = (calls: Call[]) => () => new Promise<SetupProgress>((resolve, reject) => calls.push({ resolve, reject }))
  const store = createSetupStore({ read: ask(reads), confirm: ask(confirms), evidence })
  return { store, reads, confirms }
}
const settle = async () => {
  for (let turn = 0; turn < 6; turn++) await Promise.resolve()
}

const incomplete = new CoreError(409, 'setup_incomplete')
const damaged = new CoreError(503, 'setup_unavailable', undefined, true)

/** `expect` with a message only where it fails, because the walk below compares half a million times. */
const same = (actual: unknown, expected: unknown, label: () => string) => {
  if (!Object.is(actual, expected)) expect(actual, label()).toBe(expected)
}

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

  it('keeps a failure until completion or a new confirmation, whatever the credential', async () => {
    const { store, reads, confirms } = fixture()
    store.subscribe(() => undefined)
    void store.confirm()
    credentialFeed.refused()
    credentialFeed.renewed()
    // The transport has sent it again under the new credential, and the core could not store it.
    const failure = new CoreError(503, 'setup_unavailable')
    confirms[0]!.reject(failure)
    await settle()
    credentialFeed.replaced()
    for (const call of reads) call.resolve(open)
    await settle()
    expect(store.get()).toMatchObject({ failed: failure, progress: open })
    void store.confirm()
    expect(store.get().failed).toBeUndefined()
  })

  it('shows the failure of the last confirmation, not of an earlier one that answers later', async () => {
    const { store, confirms } = fixture()
    void store.confirm()
    credentialFeed.replaced()
    void store.confirm()
    const lost = new Error('network failure')
    confirms[1]!.reject(lost)
    await settle()
    confirms[0]!.reject(incomplete)
    await settle()
    expect(store.get().failed).toBe(lost)
    // The earlier one can still prove completion.
    void store.confirm()
    credentialFeed.replaced()
    void store.confirm()
    confirms[3]!.reject(lost)
    confirms[2]!.resolve(complete)
    await settle()
    expect(store.get()).toMatchObject({ completedBy: 'owner', failed: undefined })
  })

  it('withdraws what a refused or replaced credential asked for', async () => {
    const { store, reads } = fixture()
    void store.read()
    credentialFeed.refused()
    reads[0]!.resolve(open)
    await settle()
    expect(store.get()).toMatchObject({ progress: undefined, error: { status: 401 } })
    void store.read()
    credentialFeed.replaced()
    reads[1]!.resolve(open)
    await settle()
    expect(store.get().progress).toBeUndefined()
  })

  it('tells a view that opens later that an answer was asked for before it', async () => {
    const { store, reads } = fixture()
    void store.read()
    const opened = store.asked()
    void store.read()
    reads[0]!.resolve(open)
    await settle()
    expect(store.get().from > opened).toBe(false)
    reads[1]!.resolve(disconnected)
    await settle()
    expect(store.get().from > opened).toBe(true)
  })

  it('sends one confirmation at a time', () => {
    const { store, confirms } = fixture()
    void store.confirm()
    void store.confirm()
    expect(confirms).toHaveLength(1)
  })

  it('has every reading that the milestones come from read again when a confirmation settles', async () => {
    for (const answer of [complete, incomplete]) {
      const { store, confirms } = fixture()
      const written: unknown[] = []
      const nothing = () => undefined
      const stop = credentialFeed.subscribe({
        refused: nothing,
        renewed: nothing,
        replaced: nothing,
        written: (read) => void written.push(read)
      })
      void store.confirm()
      expect(written).toEqual([])
      if (answer instanceof CoreError) confirms[0]!.reject(answer)
      else confirms[0]!.resolve(answer)
      await settle()
      expect(written).toEqual(expect.arrayContaining(evidence))
      stop()
    }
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
     and not taken from the store: the page shows the answer that was asked for last of all that were delivered. With a
     damaged record a completion arrives as a failure that names it. */
  it('never misses, takes back or contradicts a completion, and shows the newest answer, in any order', async () => {
    const steps = [
      'send1',
      'serve1',
      'answer1',
      'send2',
      'serve2',
      'answer2',
      'press',
      'store',
      'reply',
      'auto',
      'other'
    ]
    const after: Record<string, string> = {
      serve1: 'send1',
      answer1: 'serve1',
      send2: 'send1',
      serve2: 'send2',
      answer2: 'serve2',
      store: 'press',
      reply: 'store',
      auto: 'reply'
    }
    let orders = 0
    async function run(order: string[], refused: boolean, broken: boolean) {
      const { store, reads, confirms } = fixture()
      store.subscribe(() => undefined)
      let stored = open
      const calls: Record<string, Call> = {}
      const served: Record<string, SetupProgress> = {}
      const asked = new Map<Call, number>()
      let newest: { at: number; answer: unknown } | undefined
      // A refused confirmation retires the reads asked for before it. Their completion still counts.
      let retired = -1
      const deliver = async (call: Call, progress: SetupProgress) => {
        // Each answer is its own object, so that the one shown can be told apart.
        const answer = broken && progress === complete ? new CoreError(503, 'x', undefined, true) : { ...progress }
        const at = asked.get(call)!
        // A failed confirmation is no reading of the setup.
        const reading = at > retired && (call !== confirms[0] || !(answer instanceof CoreError))
        if (reading && (!newest || at > newest.at)) newest = { at, answer }
        if (answer instanceof CoreError) call.reject(answer)
        else call.resolve(answer)
        await settle()
      }
      let evidence = false
      let failure = false
      const check = () => {
        const label = () => `${order.join(' ')}${refused ? ' refused' : ''}${broken ? ' damaged' : ''}`
        const state = store.get()
        same(state.completedBy !== undefined, evidence, label)
        same(state.failed !== undefined, failure && !evidence, label)
        same(state.error ?? state.progress, newest?.answer, label)
        const shown = setupProgress(state)
        if (shown) same(shown.state, evidence ? 'complete' : 'open', label)
      }
      for (const name of order) {
        const n = name.slice(-1)
        if (name.startsWith('send')) {
          void store.read()
          calls[n] = reads.at(-1)!
          asked.set(calls[n], asked.size)
        } else if (name.startsWith('serve')) served[n] = stored
        else if (name.startsWith('answer')) {
          evidence ||= served[n] === complete
          await deliver(calls[n]!, served[n]!)
        } else if (name === 'press') {
          void store.confirm()
          asked.set(confirms[0]!, asked.size)
        } else if (name === 'store') stored = refused ? stored : complete
        else if (name === 'other') stored = complete
        else if (name === 'auto') {
          evidence ||= stored === complete
          await deliver(calls.automatic!, stored)
        } else {
          evidence ||= !refused
          failure = refused
          if (refused) {
            confirms[0]!.reject(incomplete)
            retired = asked.get(confirms[0]!)!
          }
          const before = reads.length
          if (refused) await settle()
          else await deliver(confirms[0]!, complete)
          expect(reads).toHaveLength(before + 1)
          calls.automatic = reads.at(-1)!
          asked.set(calls.automatic, asked.size)
        }
        check()
      }
      store.close()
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

describe('the small points of the setup store', () => {
  const unavailable = new CoreError(503, 'setup_unavailable')

  it('lets a refused confirmation retire the answers asked for before it', async () => {
    const { store, reads, confirms } = fixture()
    void store.read()
    void store.confirm()
    confirms[0]!.reject(incomplete)
    await settle()
    reads[0]!.resolve(open)
    await settle()
    expect(store.get().progress).toBeUndefined()
  })

  it('stays busy while its confirmation is sent again after a sign-in', async () => {
    const { store, confirms } = fixture()
    void store.confirm()
    credentialFeed.refused()
    credentialFeed.renewed()
    // Nothing says that it goes again, as for one that hangs: its button is free under the new credential.
    expect(store.get().confirming).not.toBe(credentialFeed.epoch())
    credentialFeed.resent('/api/setup/confirm')
    expect(store.get().confirming).toBe(credentialFeed.epoch())
    confirms[0]!.resolve(complete)
    await settle()
    expect(store.get().confirming).toBeUndefined()
  })

  it('keeps the failure of a confirmation across a page load, until completion', async () => {
    const kept = new Map<string, string>()
    const memory = {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key)
    }
    const reads: Call[] = []
    const load = () =>
      createSetupStore({
        read: () => new Promise<SetupProgress>((resolve, reject) => reads.push({ resolve, reject })),
        confirm: () => Promise.reject(unavailable),
        evidence,
        memory
      })
    await load().confirm()
    const next = load()
    expect(next.get().failed).toMatchObject({ status: 503, code: 'setup_unavailable' })
    void next.read()
    reads.at(-1)!.resolve(complete)
    await settle()
    expect(next.get().failed).toBeUndefined()
    expect(load().get().failed).toBeUndefined()
  })

  it('keeps the read that a first sign-in sends again, and asks no second one', async () => {
    const { store, reads } = fixture()
    store.subscribe(() => undefined)
    void store.read()
    credentialFeed.refused(true)
    expect(store.get().error).toMatchObject({ code: 'sign_in_required' })
    credentialFeed.renewed()
    expect(reads).toHaveLength(1)
    reads[0]!.resolve(open)
    await settle()
    expect(store.get()).toMatchObject({ progress: open, error: undefined })
    store.close()
  })
})
