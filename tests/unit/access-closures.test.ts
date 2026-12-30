import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { ToGate } from '../../src/access/gate-protocol.js'
import type { AccessAnswer } from '../../src/access/wire.js'
import { createAccessRelay } from '../../src/whatsapp-runtime/access.js'
import { createClosures } from '../../src/whatsapp-runtime/closures.js'

// What the runtime closes by itself, takes over and no longer sends
// (docs/trd/access-requests.md#closures and #turns-and-delivery). Invented values only.

const PHONE = '1234567@s.whatsapp.net'
const OTHER = '123456@s.whatsapp.net'
const LID = '12345678@lid'

const grant = (epoch = 1, address = PHONE) => ({
  kind: 'dm' as const,
  address,
  lid: null as string | null,
  epoch,
  cutoff: 1
})
const list = (grants = [grant()], commands: AccessAnswer['commands'] = []): AccessAnswer => ({
  generation: 1,
  grants,
  commands
})
const message = (mid: string, epoch = 1, chat = PHONE) => ({
  type: 'message',
  kind: 'dm',
  chat,
  sender: chat,
  mid,
  sentAt: 2,
  epoch,
  text: 'words'
})
const evidence = (twin = LID, epoch = 1, address = PHONE) => ({
  type: 'report',
  kind: 'dm',
  address,
  twin,
  mid: 'pair',
  sentAt: 2,
  closes: [{ address, epoch }]
})

const settle = () => new Promise((done) => setTimeout(done, 5))

function relay(options: { closures?: ReturnType<typeof createClosures> } = {}) {
  let time = 0
  const asked: { action: string; body: Record<string, unknown> }[] = []
  const posted: ToGate[] = []
  const sent: string[] = []
  const answers = {
    report: true,
    /** Runs while the answer to a turn is on its way. */
    turn: async () => {},
    /** Runs while the claim is on its way back. */
    claim: async () => {}
  }
  const made = createAccessRelay({
    runtimeId: randomUUID(),
    request: async (action, body) => {
      asked.push({ action, body: body as Record<string, unknown> })
      if (action === 'report') return answers.report ? { accepted: true } : undefined
      if (action === 'turn') {
        await answers.turn()
        return { deliveries: [{ id: randomUUID() }] }
      }
      if (action === 'claim') {
        await answers.claim()
        return { delivery: { epoch: 1, chat: PHONE, text: 'reply' } }
      }
      return { accepted: true }
    },
    post: (next) => posted.push(next),
    send: async (_chat, text) => {
      sent.push(text)
      return 'confirmed'
    },
    fresh: () => true,
    monotonic: () => time,
    ...(options.closures ? { closures: options.closures as never } : {})
  })
  const of = (action: string) => asked.filter((each) => each.action === action)
  const listed = () => {
    const last = posted.filter((each) => each.type === 'grants').at(-1)
    return last?.type === 'grants' ? last.grants.map((g) => [g.address, g.epoch]) : []
  }
  return { relay: made, asked, of, listed, sent, answers, advance: (ms: number) => (time += ms) }
}

describe('a closed epoch', () => {
  it('leaves the gate list and takes no message or claim, whatever an older list says', async () => {
    const f = relay()
    f.answers.report = false
    f.relay.apply(list())
    f.relay.receive(evidence())
    expect(f.listed()).toEqual([])
    f.relay.apply(list())
    expect(f.listed()).toEqual([])
    f.relay.receive(message('after'))
    await settle()
    expect(f.of('turn')).toEqual([])
    // The core takes the report without the runtime's own field.
    expect(f.of('report')[0]!.body['reports']).toEqual([
      { kind: 'dm', address: PHONE, twin: LID, mid: 'pair', sentAt: 2 }
    ])
  })

  it('is told until the core has taken it, past the bound of fifty and a replaced bridge', async () => {
    const closures = createClosures()
    const first = relay({ closures })
    first.answers.report = false
    first.relay.apply(list())
    first.relay.receive(evidence())
    for (let n = 0; n < 60; n++)
      first.relay.receive({ type: 'report', kind: 'dm', address: OTHER, mid: `m${n}`, sentAt: 2 })
    first.relay.close()
    const second = relay({ closures })
    second.answers.report = false
    second.relay.apply(list())
    await settle()
    second.relay.apply(list())
    await settle()
    expect(second.listed()).toEqual([])
    expect(second.of('report')).toHaveLength(2)
    for (const each of second.of('report')) expect(JSON.stringify(each.body['reports'])).toContain('"mid":"pair"')
  })

  it('opens only for a later epoch, also one listed before the answer to the report arrived', async () => {
    const f = relay()
    f.answers.report = false
    f.relay.apply(list())
    f.relay.receive(evidence())
    await settle()
    // The core has joined the pair and lists the new epoch; its answer to the report is still to come.
    f.answers.report = true
    f.relay.apply(list([grant(2)]))
    await settle()
    f.relay.apply(list([grant(2)]))
    expect(f.listed()).toEqual([[PHONE, 2]])
    f.relay.apply(list([grant(1)]))
    expect(f.listed()).toEqual([])
  })

  it('keeps an earlier report of the same chat beside a later one', async () => {
    const f = relay()
    f.answers.report = false
    f.relay.apply(list())
    f.relay.receive(evidence(LID))
    f.relay.receive(evidence('123456789@lid'))
    await settle()
    f.answers.report = true
    f.relay.apply(list())
    await settle()
    const told = JSON.stringify(f.of('report').at(-1)!.body['reports'])
    expect(told).toContain(LID)
    expect(told).toContain('123456789@lid')
  })

  it('closes no newer epoch for evidence about an earlier one, and still tells the core', async () => {
    const f = relay()
    f.answers.report = false
    f.relay.apply(list([grant(2)]))
    f.relay.receive(evidence(LID, 1))
    await settle()
    f.relay.apply(list([grant(2)]))
    await settle()
    expect(f.listed()).toEqual([[PHONE, 2]])
    expect(f.of('report')).toHaveLength(2)
  })
})

describe('after the gate opened', () => {
  const load = { type: 'load' as const, requestId: 'r', epoch: 1, kind: 'dm' as const, address: PHONE, lid: null }
  const open = { type: 'open' as const, requestId: 'r', epoch: 1, cutoff: 5 }

  it('takes the first message before the next list, and the next list decides again', async () => {
    const f = relay()
    f.relay.apply(list([], [load]))
    f.relay.receive({ type: 'loaded', requestId: 'r', epoch: 1, clock: 1, seen: null })
    f.relay.apply(list([], [open]))
    f.relay.receive({ type: 'opened', requestId: 'r', epoch: 1 })
    f.relay.receive(message('first'))
    await settle()
    expect(f.of('turn').map((each) => each.body['mid'])).toEqual(['first'])
    f.relay.apply(list([]))
    f.relay.receive(message('second'))
    await settle()
    expect(f.of('turn')).toHaveLength(1)
  })
})

describe('a claimed reply', () => {
  it('is not sent when its claim is older than two seconds', async () => {
    const f = relay()
    f.relay.apply(list())
    f.answers.claim = async () => void f.advance(2001)
    f.relay.receive(message('first'))
    await settle()
    expect(f.sent).toEqual([])
    expect(f.of('ack').map((each) => each.body['outcome'])).toEqual(['failed'])
  })

  it('can still go out once when the owner revoked after the claim and no list has arrived', async () => {
    const f = relay()
    f.relay.apply(list())
    // The core revoked while its answer travels: no newer list, and every later claim is refused there.
    f.answers.claim = async () => void f.advance(2000)
    f.relay.receive(message('first'))
    await settle()
    expect(f.sent).toEqual(['reply'])
  })
})

describe('an outstanding open', () => {
  const load = { type: 'load' as const, requestId: 'r', epoch: 1, kind: 'dm' as const, address: PHONE, lid: null }
  const open = { type: 'open' as const, requestId: 'r', epoch: 1, cutoff: 5 }
  const opened = () => {
    const f = relay()
    f.relay.apply(list([], [load]))
    f.relay.receive({ type: 'loaded', requestId: 'r', epoch: 1, clock: 1, seen: null })
    f.relay.apply(list([], [open]))
    f.relay.receive({ type: 'opened', requestId: 'r', epoch: 1 })
    return f
  }

  it('keeps the opened grant while the core repeats it, at the gate too', async () => {
    const f = opened()
    // The core never had the answer: no grant yet, and the same command again.
    f.relay.apply(list([], [open]))
    expect(f.listed()).toEqual([[PHONE, 1]])
    f.relay.receive(message('first'))
    await settle()
    expect(f.of('turn')).toHaveLength(1)
    expect(f.of('answer').map((each) => (each.body['answer'] as { type: string }).type)).toEqual([
      'loaded',
      'opened',
      'opened'
    ])
  })

  it('does not bring back a grant that was closed meanwhile', () => {
    const f = opened()
    f.answers.report = false
    f.relay.receive(evidence())
    f.relay.apply(list([], [open]))
    expect(f.listed()).toEqual([])
  })
})

describe('a closure while a turn is under way', () => {
  it('claims nothing for the closed epoch, and its waiting messages leave the queue', async () => {
    const f = relay()
    f.answers.report = false
    let answer = () => {}
    f.answers.turn = () => new Promise<void>((done) => (answer = done))
    f.relay.apply(list())
    f.relay.receive(message('running'))
    for (let n = 0; n < 20; n++) f.relay.receive(message(`waiting${n}`))
    f.relay.receive(evidence())
    answer()
    await settle()
    expect(f.of('claim')).toEqual([])
    // A later epoch finds an empty queue.
    f.answers.turn = async () => {}
    let held = () => {}
    f.answers.report = true
    f.relay.apply(list([grant(1)]))
    await settle()
    f.answers.turn = () => new Promise<void>((done) => (held = done))
    f.relay.apply(list([grant(2)]))
    f.relay.receive(message('next', 2))
    await settle()
    expect(f.of('turn').map((each) => each.body['mid'])).toEqual(['running', 'next'])
    held()
  })

  it('leaves the queue when the core lists another epoch', async () => {
    const f = relay()
    let answer = () => {}
    f.answers.turn = () => new Promise<void>((done) => (answer = done))
    f.relay.apply(list())
    f.relay.receive(message('running'))
    for (let n = 0; n < 20; n++) f.relay.receive(message(`waiting${n}`))
    f.relay.apply(list([grant(2)]))
    f.answers.turn = async () => {}
    f.relay.receive(message('next', 2))
    answer()
    await settle()
    expect(f.of('turn').map((each) => each.body['mid'])).toEqual(['running', 'next'])
  })
})

describe('many closing reports', () => {
  const twin = (n: number) => `${100_000 + n}@lid`
  const sent = (f: ReturnType<typeof relay>) =>
    f.of('report').map((each) => (each.body['reports'] as { twin: string }[]).map((report) => report.twin))

  it('keeps every pair and sends them in batches of fifty', async () => {
    const f = relay()
    f.answers.report = false
    f.relay.apply(list())
    for (let n = 0; n < 60; n++) f.relay.receive(evidence(twin(n)))
    await settle()
    f.answers.report = true
    const from = f.of('report').length
    for (let i = 0; i < 3; i++) {
      f.relay.apply(list())
      await settle()
    }
    const told = sent(f).slice(from)
    expect(told.map((batch) => batch.length)).toEqual([50, 10])
    expect(new Set(told.flat()).size).toBe(60)
  })

  it('tells one event once when it closes two chats', async () => {
    const f = relay()
    f.relay.apply(list([grant(1), grant(1, OTHER)]))
    f.relay.receive({
      ...evidence(),
      closes: [
        { address: PHONE, epoch: 1 },
        { address: OTHER, epoch: 1 }
      ]
    })
    await settle()
    f.relay.apply(list([]))
    await settle()
    expect(sent(f)).toEqual([[LID]])
  })
})
