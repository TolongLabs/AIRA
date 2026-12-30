import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { ToGate } from '../../src/access/gate-protocol.js'
import { type Closing, createAccessRelay } from '../../src/whatsapp-runtime/access.js'
import { createClosures } from '../../src/whatsapp-runtime/closures.js'

// The runtime's membership checks (docs/trd/access-requests.md#runtime-connection). Invented values only.

const GROUP = '123456789012@g.us'
const MEMBER = '1234567@s.whatsapp.net'
const MEMBER_LID = '12345678@lid'
const OTHER = '123456@s.whatsapp.net'
const OWN = '12345678901@s.whatsapp.net'
const OWN_LID = '123456789012@lid'

const settle = () => new Promise((done) => setTimeout(done, 5))

function relay(shared: { closures?: ReturnType<typeof createClosures<Closing>>; unbound?: boolean } = {}) {
  const asked: { action: string; body: Record<string, unknown> }[] = []
  const posted: ToGate[] = []
  const sent: string[] = []
  const lookups: string[] = []
  const state = {
    time: 0,
    group: { name: 'Sample Group', members: [OWN, MEMBER] } as { name: string; members: string[] } | undefined,
    self: [OWN, OWN_LID],
    answer: undefined as ((action: string) => unknown) | undefined,
    /** While set, a lookup of the group waits for it and then reads `group`. */
    hold: undefined as Promise<void> | undefined
  }
  const made = createAccessRelay({
    runtimeId: randomUUID(),
    request: async (action, body) => {
      asked.push({ action, body: body as Record<string, unknown> })
      return state.answer ? state.answer(action) : {}
    },
    post: (message) => posted.push(message),
    send: async (_chat, text) => {
      sent.push(text)
      return 'confirmed'
    },
    fresh: () => true,
    group: async (address) => {
      lookups.push(address)
      await state.hold
      return state.group
    },
    self: () => state.self,
    monotonic: () => state.time,
    ...(shared.closures ? { closures: shared.closures } : {})
  })
  const grants = [{ kind: 'group' as const, address: GROUP, lid: null, epoch: 2, cutoff: 1 }]
  const apply = (commands: NonNullable<Parameters<typeof made.apply>[0]>['commands'] = []) =>
    made.apply({ generation: 1, grants, commands })
  if (!shared.unbound) apply()
  let mids = 0
  const say = async (over: Record<string, unknown> = {}) => {
    made.receive({
      type: 'message',
      kind: 'group',
      chat: GROUP,
      sender: MEMBER,
      mid: `m${++mids}`,
      sentAt: 2,
      epoch: 2,
      text: 'words',
      ...over
    })
    await settle()
  }
  const notice = async (event: string) => {
    made.receive({ type: 'report', kind: 'group', address: GROUP, event, mid: `n${++mids}`, sentAt: 2 })
    await settle()
    apply()
    await settle()
  }
  const turns = () => asked.filter((a) => a.action === 'turn')
  const reports = () => asked.filter((a) => a.action === 'report').flatMap((a) => a.body['reports'] as object[])
  /** A lookup that waits until the returned release. */
  const holdLookups = () => {
    let release = () => {}
    state.hold = new Promise<void>((done) => (release = done))
    return () => {
      state.hold = undefined
      release()
    }
  }
  const heard = (event: string) =>
    made.receive({ type: 'report', kind: 'group', address: GROUP, event, mid: `n${++mids}`, sentAt: 2 })
  const granted = () => posted.findLast((message) => message.type === 'grants')!.grants
  return {
    relay: made,
    state,
    asked,
    posted,
    sent,
    lookups,
    apply,
    say,
    notice,
    turns,
    reports,
    holdLookups,
    heard,
    granted
  }
}

describe('group membership at the runtime', () => {
  it('sends a turn only for a current member of a group the account is in', async () => {
    const f = relay()
    await f.say()
    expect(f.turns()).toHaveLength(1)
    await f.say({ sender: OTHER })
    expect(f.turns()).toHaveLength(1)
    // A sender listed under the other form is a member.
    await f.say({ sender: MEMBER_LID, twin: MEMBER })
    expect(f.turns()).toHaveLength(2)
    f.state.time += 10_000
    f.state.group = { name: '', members: [MEMBER] }
    await f.say()
    f.state.time += 10_000
    f.state.group = { name: '', members: [] }
    await f.say()
    f.state.time += 10_000
    f.state.group = undefined
    await f.say()
    expect(f.turns()).toHaveLength(2)
  })

  it('finds the account by either form', async () => {
    const f = relay()
    f.state.group = { name: '', members: [OWN_LID, MEMBER] }
    await f.say()
    expect(f.turns()).toHaveLength(1)
  })

  it('reuses one answer for five seconds, so a busy group cannot flood the bridge', async () => {
    const f = relay()
    for (let i = 0; i < 6; i++) await f.say()
    expect(f.lookups).toHaveLength(1)
    f.state.time += 5001
    await f.say()
    expect(f.lookups).toHaveLength(2)
  })

  it('reports a join or a mention only after a fresh check, with the group name cut to 80', async () => {
    const f = relay()
    await f.say()
    f.state.group = { name: 'n'.repeat(200), members: [OWN] }
    await f.notice('join')
    expect(f.lookups).toHaveLength(2)
    expect(f.reports()).toEqual([
      expect.objectContaining({ kind: 'group', address: GROUP, event: 'join', name: 'n'.repeat(80) })
    ])
    f.state.group = { name: 'x', members: [] }
    await f.notice('join')
    f.state.time += 10_000
    await f.notice('mention')
    // The join that could not be verified only closes; the mention says nothing.
    expect(f.reports().slice(1)).toEqual([expect.objectContaining({ event: 'removed' })])
  })

  it('passes a removal on without a check and sends nothing more for that epoch', async () => {
    const f = relay()
    f.state.group = undefined
    await f.notice('removed')
    expect(f.reports()).toEqual([expect.objectContaining({ event: 'removed' })])
    f.state.group = { name: '', members: [OWN, MEMBER] }
    await f.say()
    expect(f.turns()).toEqual([])
  })

  it('tells the core that the gate has closed when a join cannot be verified', async () => {
    const f = relay()
    f.state.group = undefined
    await f.notice('join')
    expect(f.reports()).toMatchObject([{ event: 'removed', address: GROUP }])
  })

  it('keeps an undelivered removal until the core has taken it', async () => {
    const f = relay()
    f.state.answer = () => undefined
    await f.notice('removed')
    const tries = f.reports().length
    expect(tries).toBeGreaterThan(0)
    f.state.answer = () => ({ ok: true })
    f.apply()
    await settle()
    expect(f.reports().length).toBe(tries + 1)
    f.apply()
    await settle()
    expect(f.reports().length).toBe(tries + 1)
  })

  it('claims and sends nothing when the account is removed while the model runs', async () => {
    for (const at of ['turn', 'claim']) {
      const f = relay()
      f.state.answer = (action) => {
        if (action === at)
          f.relay.receive({ type: 'report', kind: 'group', address: GROUP, event: 'removed', mid: 'r', sentAt: 3 })
        if (action === 'turn') return { deliveries: [{ id: randomUUID() }] }
        if (action === 'claim') return { delivery: { epoch: 2, chat: GROUP, text: 'late' } }
        return undefined
      }
      await f.say()
      expect(f.sent).toEqual([])
      expect(f.asked.filter((a) => a.action === 'claim')).toHaveLength(at === 'turn' ? 0 : 1)
    }
  })

  it('checks the account before the gate loads a group, and answers unverified without it', async () => {
    const f = relay()
    const load = { type: 'load' as const, requestId: 'r', epoch: 3, kind: 'group' as const, address: GROUP, lid: null }
    f.apply([load])
    await settle()
    expect(f.posted.filter((m) => m.type === 'load')).toEqual([load])
    f.state.group = { name: '', members: [MEMBER] }
    f.apply([{ ...load, requestId: 's' }])
    await settle()
    f.apply([{ ...load, requestId: 's' }])
    await settle()
    expect(f.posted.filter((m) => m.type === 'load')).toHaveLength(1)
    expect(f.asked.filter((a) => a.action === 'answer')[0]!.body['answer']).toEqual({
      type: 'unverified',
      requestId: 's',
      epoch: 3
    })
  })
})

describe('what a notice has closed', () => {
  it('claims and sends nothing when the account is added again while the model runs', async () => {
    for (const at of ['turn', 'claim']) {
      const f = relay()
      f.state.answer = (action) => {
        if (action === at) {
          // The join's own lookup never ends here, so nothing has been told to the core yet.
          f.holdLookups()
          f.heard('join')
        }
        if (action === 'turn') return { deliveries: [{ id: randomUUID() }] }
        if (action === 'claim') return { delivery: { epoch: 2, chat: GROUP, text: 'late' } }
        return undefined
      }
      await f.say()
      expect(f.sent).toEqual([])
      expect(f.asked.filter((a) => a.action === 'claim')).toHaveLength(at === 'turn' ? 0 : 1)
    }
  })

  it('discards a lookup that a later removal has overtaken', async () => {
    for (const before of ['join', 'mention']) {
      const f = relay()
      const release = f.holdLookups()
      f.heard(before)
      f.heard('removed')
      release()
      await settle()
      f.apply()
      await settle()
      expect(f.reports(), before).toEqual([expect.objectContaining({ event: 'removed' })])
    }
  })

  it('gives the gate no grant and keeps a verified join until the core has taken it', async () => {
    const f = relay()
    f.state.answer = () => undefined
    await f.notice('join')
    expect(f.granted()).toEqual([])
    const tries = f.reports().length
    f.state.answer = () => ({ accepted: true })
    f.apply()
    await settle()
    expect(f.reports()).toHaveLength(tries + 1)
    expect(f.reports().at(-1)).toMatchObject({ event: 'join', name: 'Sample Group' })
    // Taken: the older list is still refused, and a later epoch opens.
    f.apply()
    await settle()
    expect(f.reports()).toHaveLength(tries + 1)
    expect(f.granted()).toEqual([])
    f.relay.apply({
      generation: 1,
      grants: [{ kind: 'group', address: GROUP, lid: null, epoch: 4, cutoff: 1 }],
      commands: []
    })
    expect(f.granted()).toHaveLength(1)
  })

  it('closes the group when a lookup lists others and not the account', async () => {
    const f = relay()
    f.state.group = { name: '', members: [MEMBER] }
    await f.say()
    expect(f.turns()).toEqual([])
    expect(f.reports()).toEqual([expect.objectContaining({ kind: 'group', address: GROUP, event: 'unverified' })])
    f.apply()
    expect(f.granted()).toEqual([])
    // Back in the list, the old approval does not return.
    f.state.group = { name: '', members: [OWN, MEMBER] }
    f.state.time += 10_000
    await f.say()
    expect(f.turns()).toEqual([])
  })

  it('closes nothing for an absent sender, an empty list, a failed lookup or unknown own addresses', async () => {
    for (const [group, self, sender] of [
      [{ name: '', members: [OWN, MEMBER] }, [OWN], OTHER],
      [{ name: '', members: [] }, [OWN], MEMBER],
      [undefined, [OWN], MEMBER],
      [{ name: '', members: [OWN, MEMBER] }, [], MEMBER]
    ] as const) {
      const f = relay()
      f.state.group = group && { name: group.name, members: [...group.members] }
      f.state.self = [...self]
      await f.say({ sender })
      expect(f.turns()).toEqual([])
      expect(f.reports()).toEqual([])
      f.apply()
      expect(f.granted()).toHaveLength(1)
    }
  })

  it('reads a participant with an agent and device part as the account', async () => {
    const f = relay()
    f.state.group = { name: '', members: ['12345678901_1:7@s.whatsapp.net', MEMBER] }
    await f.say()
    expect(f.turns()).toHaveLength(1)
  })
})

describe('one lookup, one verdict', () => {
  /** The first lookup answers that the account is out, after `slow` ms; every later one fails. */
  function outOnce(f: ReturnType<typeof relay>, slow: number) {
    let answered = false
    Object.defineProperty(f.state, 'group', {
      get() {
        if (answered) return undefined
        answered = true
        f.state.time += slow
        return { name: '', members: [MEMBER] }
      }
    })
  }

  it('closes on a lookup that answered after its answer had aged out', async () => {
    const f = relay()
    outOnce(f, 5500)
    await f.say()
    expect(f.lookups).toHaveLength(1)
    expect(f.reports()).toEqual([expect.objectContaining({ address: GROUP, event: 'unverified' })])
    f.apply()
    expect(f.granted()).toEqual([])
  })

  it('tells the core when a mention without a grant finds the account out', async () => {
    const f = relay()
    f.state.group = { name: '', members: [MEMBER] }
    f.heard('mention')
    await settle()
    expect(f.reports()).toEqual([expect.objectContaining({ address: GROUP, event: 'unverified' })])
    expect(f.granted()).toEqual([])
  })
})

describe('a notice before the binding is known', () => {
  const answer = (generation: number) => ({ generation, grants: [], commands: [] })

  it('is kept when the same bridge is then told a new generation', async () => {
    for (const event of ['join', 'removed']) {
      const closures = createClosures<Closing>()
      const old = relay({ closures })
      old.relay.close()
      const next = relay({ closures, unbound: true })
      next.heard(event)
      await settle()
      expect(next.reports()).toEqual([])
      next.relay.apply(answer(2))
      await settle()
      expect(next.reports(), event).toEqual([expect.objectContaining({ address: GROUP, event })])
    }
  })

  it('of another bridge ends with the old generation', async () => {
    for (const bound of [true, false]) {
      const closures = createClosures<Closing>()
      relay({ closures }).relay.close()
      const old = relay({ closures, unbound: !bound })
      old.state.answer = () => undefined
      old.heard('removed')
      await settle()
      old.relay.close()
      const next = relay({ closures, unbound: true })
      next.relay.apply(answer(2))
      await settle()
      expect(next.reports(), String(bound)).toEqual([])
    }
  })
})
