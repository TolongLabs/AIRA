import { afterEach, describe, expect, it } from 'vitest'
import { createCapabilityStore } from '../../site/src/dashboard/capability-store.js'
import { credentialFeed } from '../../site/src/dashboard/credential.js'
import type { CoreHealth } from '../../site/src/lib/core.js'

type Answer = 'on' | 'missing' | 'off' | 'failed'
const health = (answer: Exclude<Answer, 'failed'>) =>
  ({
    capabilities: { scheduler: true, agents: answer === 'on' },
    ...(answer === 'missing' ? { agentsReason: 'agents_transport_missing' } : {})
  }) as unknown as CoreHealth

const open: { close(): void }[] = []
afterEach(() => {
  for (const store of open.splice(0)) store.close()
})
function world() {
  const waiting: ((answer: Answer) => void)[] = []
  const store = createCapabilityStore(
    () =>
      new Promise((resolve, reject) => {
        waiting.push((answer) => (answer === 'failed' ? reject(new Error('fixture')) : resolve(health(answer))))
      })
  )
  open.push(store)
  store.subscribe(() => {})
  const answer = async (index: number, value: Answer) => {
    waiting[index]!(value)
    await new Promise((done) => setImmediate(done))
  }
  return { store, waiting, answer }
}
const orders = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0]
]

describe('the standalone capability store', () => {
  it('shows the newest success about Agents in every order of three looks', async () => {
    const kinds: Answer[] = ['on', 'missing', 'off', 'failed']
    for (const answers of kinds.flatMap((a) => kinds.flatMap((b) => kinds.map((c) => [a, b, c] as const))))
      for (const order of orders) {
        const { store, answer } = world()
        for (let i = 0; i < 3; i++) void store.read()
        const seen = new Set<number>()
        for (const index of order) {
          await answer(index, answers[index]!)
          seen.add(index)
          const come = [...seen].sort((a, b) => b - a)
          const success = come.find((i) => answers[i] !== 'failed')
          const label = `${answers} in ${order} after ${[...seen]}`
          expect(store.get().agents, label).toBe(success === undefined ? 'unread' : answers[success])
          expect(store.get().controls.agents, label).toBe(success !== undefined && answers[success] === 'on')
          // Another control stays hidden after a newer failure, as before.
          expect(store.get().controls.scheduler, label).toBe(answers[come[0]!] !== 'failed')
        }
        store.close()
      }
  })

  it('drops what a refused credential had read, and reads again after the sign-in', async () => {
    const { store, waiting, answer } = world()
    void store.read()
    await answer(0, 'on')
    void store.read()
    credentialFeed.refused()
    expect(store.get()).toMatchObject({ agents: 'checking', controls: { agents: false, scheduler: false } })
    // An answer to the old credential restores nothing.
    await answer(1, 'on')
    expect(store.get().agents).toBe('checking')
    credentialFeed.renewed()
    expect(waiting).toHaveLength(3)
    await answer(2, 'missing')
    expect(store.get().agents).toBe('missing')
  })

  it('reads again at once under a credential that another tab stored', async () => {
    const { store, waiting, answer } = world()
    void store.read()
    await answer(0, 'on')
    credentialFeed.replaced()
    expect(store.get().agents).toBe('checking')
    expect(waiting).toHaveLength(2)
    await answer(1, 'on')
    expect(store.get().agents).toBe('on')
  })
})
