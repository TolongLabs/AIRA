import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createCommandChannel } from '../../src/access/commands.js'
import type { AccessReport } from '../../src/access/store.js'
import { createAccessRelay } from '../../src/whatsapp-runtime/access.js'
import { harness, PHONE, START } from '../support/access.js'

// The runtime's queues and the core's command channel. Invented values only.

const phone = (n: number) => `${'1234567890'.slice(0, 5 + n)}@s.whatsapp.net`
const message = (chat: string, mid: string) => ({
  type: 'message',
  kind: 'dm',
  chat,
  sender: chat,
  mid,
  sentAt: 2,
  epoch: 1,
  text: 'words'
})

const LID = '12345678901234@lid'

function relay() {
  const asked: { action: string; mid: string; chat: string }[] = []
  const releases: (() => void)[] = []
  const made = createAccessRelay({
    runtimeId: randomUUID(),
    request: async (action, body) => {
      const { mid, chat } = body as { mid: string; chat: string }
      asked.push({ action, mid, chat })
      await new Promise<void>((done) => releases.push(done))
      return undefined
    },
    post: () => {},
    send: async () => 'confirmed',
    fresh: () => true
  })
  const grants = Array.from({ length: 6 }, (_, n) => ({
    kind: 'dm' as const,
    address: phone(n),
    lid: n === 0 ? LID : null,
    epoch: 1,
    cutoff: 1
  }))
  made.apply({ generation: 1, grants, commands: [] })
  const release = async () => {
    for (const done of releases.splice(0)) done()
    await new Promise((done) => setTimeout(done, 5))
  }
  return { relay: made, asked, release }
}

describe('runtime turn queue', () => {
  it('runs one turn a chat, four chats at once, in order of arrival', async () => {
    const f = relay()
    for (let n = 0; n < 6; n++) f.relay.receive(message(phone(n), `a${n}`))
    f.relay.receive(message(phone(0), 'b0'))
    expect(f.asked.map((a) => a.mid)).toEqual(['a0', 'a1', 'a2', 'a3'])
    await f.release()
    expect(f.asked.map((a) => a.mid).slice(4)).toEqual(['a4', 'a5', 'b0'])
  })

  it('runs one turn a chat when the same chat comes by phone and by LID', async () => {
    const f = relay()
    f.relay.receive(message(phone(0), 'by-phone'))
    f.relay.receive(message(LID, 'by-lid'))
    expect(f.asked.map((a) => a.mid)).toEqual(['by-phone'])
    await f.release()
    expect(f.asked.map((a) => a.mid)).toEqual(['by-phone', 'by-lid'])
  })

  it('keeps twenty messages waiting and drops the rest, and all of them on close', async () => {
    const f = relay()
    for (let i = 0; i < 30; i++) f.relay.receive(message(phone(0), `m${i}`))
    for (let i = 0; i < 25; i++) await f.release()
    expect(f.asked.map((a) => a.mid)).toEqual(Array.from({ length: 21 }, (_, i) => `m${i}`))
    for (let i = 0; i < 5; i++) f.relay.receive(message(phone(1), `n${i}`))
    f.relay.close()
    await f.release()
    await f.release()
    expect(f.asked.filter((a) => a.chat === phone(1))).toHaveLength(1)
  })
})

describe('runtime reports', () => {
  const report = (mid: string) => ({ type: 'report', kind: 'dm', address: phone(1), mid, sentAt: 2 })
  const list = { generation: 1, grants: [], commands: [] }

  /** A relay whose first `failures` reports get no answer. */
  function reporting(failures: number) {
    const sent: string[][] = []
    const made = createAccessRelay({
      runtimeId: randomUUID(),
      request: async (_action, body) => {
        sent.push((body as { reports: { mid: string }[] }).reports.map((each) => each.mid))
        return sent.length <= failures ? undefined : { schemaVersion: 3, accepted: true }
      },
      post: () => {},
      send: async () => 'confirmed',
      fresh: () => true
    })
    const sync = async () => {
      made.apply(list)
      await new Promise((done) => setTimeout(done, 2))
    }
    return { relay: made, sent, sync }
  }

  it('sends a report again that the core did not take, before newer ones', async () => {
    const f = reporting(1)
    await f.sync()
    f.relay.receive(report('first'))
    await f.sync()
    f.relay.receive(report('second'))
    for (let i = 0; i < 3; i++) await f.sync()
    expect(f.sent).toEqual([['first'], ['first', 'second']])
  })

  it('gives a report up that the core never takes', async () => {
    const f = reporting(1000)
    await f.sync()
    f.relay.receive(report('first'))
    for (let i = 0; i < 20; i++) await f.sync()
    expect(f.sent).toHaveLength(10)
  })

  it('spends its tries on synchronizations only, not on closures in between', async () => {
    const f = reporting(1000)
    await f.sync()
    f.relay.receive(report('first'))
    await f.sync()
    for (let i = 0; i < 20; i++) {
      f.relay.receive({ ...report(`closing-${i}`), address: phone(2), closes: [{ address: phone(2), epoch: 1 }] })
      await new Promise((done) => setTimeout(done, 1))
    }
    expect(f.sent.filter((mids) => mids.includes('first'))).toHaveLength(1)
  })

  it('does not repeat a report about a chat that is approved by now', async () => {
    const f = reporting(1)
    await f.sync()
    f.relay.receive(report('first'))
    await f.sync()
    f.relay.apply({ ...list, grants: [{ kind: 'dm', address: phone(1), lid: null, epoch: 1, cutoff: 1 }] })
    await f.sync()
    expect(f.sent).toEqual([['first']])
  })

  const grant = { kind: 'dm' as const, address: phone(1), lid: null, epoch: 1, cutoff: 1 }

  it('still repeats a report with a form that the approval does not hold', async () => {
    const f = reporting(1)
    await f.sync()
    f.relay.receive({ ...report('first'), twin: '12345678@lid' })
    await f.sync()
    f.relay.apply({ ...list, grants: [grant] })
    await f.sync()
    expect(f.sent).toEqual([['first'], ['first']])
  })

  it('sends no first report about a chat that is approved by now', async () => {
    const f = reporting(0)
    await f.sync()
    f.relay.receive(report('first'))
    f.relay.apply({ ...list, grants: [grant] })
    for (let i = 0; i < 3; i++) await f.sync()
    expect(f.sent).toEqual([])
  })

  it('counts the reports under way among the fifty that it keeps', async () => {
    const sent: string[][] = []
    let fail = () => {}
    const made = createAccessRelay({
      runtimeId: randomUUID(),
      request: (_action, body) => {
        sent.push((body as { reports: { mid: string }[] }).reports.map((each) => each.mid))
        return new Promise((done) => (fail = () => done(undefined)))
      },
      post: () => {},
      send: async () => 'confirmed',
      fresh: () => true
    })
    made.apply(list)
    made.receive(report('oldest'))
    made.apply(list)
    for (let i = 0; i < 49; i++) made.receive(report(`newer-${i}`))
    made.receive({ ...report('approved'), address: phone(3) })
    // One of the fifty newer ones leaves the queue, which makes no room for the oldest again.
    made.apply({ ...list, grants: [{ ...grant, address: phone(3) }] })
    fail()
    await new Promise((done) => setTimeout(done, 2))
    made.apply(list)
    expect(sent[1]).toHaveLength(49)
    expect(sent[1]).not.toContain('oldest')
  })

  it('does not repeat a report whose chat was approved and revoked while it was out', async () => {
    let sent = 0
    let fail = () => {}
    const made = createAccessRelay({
      runtimeId: randomUUID(),
      request: () => {
        sent++
        return new Promise((done) => (fail = () => done(undefined)))
      },
      post: () => {},
      send: async () => 'confirmed',
      fresh: () => true
    })
    made.apply(list)
    made.receive(report('first'))
    made.apply(list)
    made.apply({ ...list, grants: [grant] })
    made.apply(list)
    fail()
    await new Promise((done) => setTimeout(done, 2))
    made.apply(list)
    expect(sent).toBe(1)
  })
})

describe('contradicting evidence that waits', () => {
  const TWIN = '12345678@lid'
  const report = (mid: string) => ({ type: 'report', kind: 'dm', address: phone(1), mid, sentAt: 2 })
  const grant = { kind: 'dm' as const, address: PHONE, lid: TWIN, epoch: 1, cutoff: 1 }
  const gated = (mid: string, extra: Record<string, unknown> = {}) => ({
    type: 'report',
    kind: 'dm',
    address: PHONE,
    twin: TWIN,
    mid,
    sentAt: Math.floor(START / 1000),
    ...extra
  })
  /** A relay whose report requests wait until the test ends them: with the core's judgement, or lost. */
  function waiting(judge: (report: AccessReport) => void = () => {}) {
    const sent: string[][] = []
    let end: (lost: boolean) => void = () => {}
    const made = createAccessRelay({
      runtimeId: randomUUID(),
      request: (_action, body) => {
        const { reports } = body as { reports: AccessReport[] }
        sent.push(reports.map((each) => each.mid))
        return new Promise((done) => {
          end = (lost) => {
            if (!lost) for (const report of reports) judge(report)
            done(lost ? undefined : {})
          }
        })
      },
      post: () => {},
      send: async () => 'confirmed',
      fresh: () => true
    })
    const apply = (grants: unknown[] = []) => made.apply({ generation: 1, grants, commands: [] } as never)
    const answer = async (lost = false) => {
      end(lost)
      end = () => {}
      await new Promise((done) => setTimeout(done, 2))
    }
    return { relay: made, sent, apply, answer }
  }

  it('is sent after the approval when an earlier request was slow', async () => {
    const f = waiting()
    f.apply()
    f.relay.receive(gated('earlier'))
    f.apply()
    f.relay.receive(gated('evidence', { conflict: true }))
    f.apply([grant])
    await f.answer()
    f.apply([grant])
    expect(f.sent).toEqual([['earlier'], ['evidence']])
  })

  it('ends the grant in the core when its first send was lost', async () => {
    const h = harness()
    h.report({ twin: TWIN })
    const f = waiting((report) => h.access.report(report))
    f.apply()
    f.relay.receive(gated('evidence', { conflict: true }))
    f.apply()
    await h.approve()
    const listed = h.access
      .grants()
      .map(({ kind, address, lid, epoch, cutoff }) => ({ kind, address, lid, epoch, cutoff }))
    expect(listed).toHaveLength(1)
    f.apply(listed)
    await f.answer(true)
    h.advance(11_000)
    f.apply(listed)
    await f.answer()
    expect(h.access.grants()).toEqual([])
  })

  it('is kept before other reports when the fifty are full', async () => {
    const f = waiting()
    f.apply()
    f.relay.receive(gated('evidence', { conflict: true }))
    f.apply()
    for (let i = 0; i < 60; i++) f.relay.receive(report(`newer-${i}`))
    await f.answer(true)
    f.apply()
    expect(f.sent[1]).toHaveLength(50)
    expect(f.sent[1]).toContain('evidence')
  })

  it('is kept in the queue before newer reports when the fifty are full', async () => {
    const f = waiting()
    f.apply()
    f.relay.receive(gated('evidence', { conflict: true }))
    for (let i = 0; i < 60; i++) f.relay.receive(report(`newer-${i}`))
    f.apply()
    expect(f.sent[0]).toContain('evidence')
  })
})

describe('command channel', () => {
  const grant = (requestId: string) => ({
    requestId,
    kind: 'dm' as const,
    address: phone(1),
    lid: null,
    epoch: 1
  })

  it('gives one activation at a time its load and its open', async () => {
    const channel = createCommandChannel()
    const first = channel.runtime.load(grant('a')).then(() => channel.runtime.open({ ...grant('a'), cutoff: 5 }))
    void channel.runtime.load(grant('b'))
    expect(channel.pending()).toMatchObject([{ type: 'load', requestId: 'a' }])
    expect(channel.answer({ type: 'opened', requestId: 'a', epoch: 1 })).toBe(false)
    expect(channel.answer({ type: 'loaded', requestId: 'a', epoch: 2 })).toBe(false)
    expect(channel.answer({ type: 'loaded', requestId: 'a', epoch: 1 })).toBe(true)
    await vi.waitFor(() => expect(channel.pending()).toMatchObject([{ type: 'open', requestId: 'a', cutoff: 5 }]))
    channel.answer({ type: 'opened', requestId: 'a', epoch: 1 })
    await expect(first).resolves.toBe(true)
    expect(channel.pending()).toMatchObject([{ type: 'load', requestId: 'b' }])
  })

  it('drops a command that is not answered in time', async () => {
    const channel = createCommandChannel(10)
    await expect(channel.runtime.load(grant('a'))).rejects.toMatchObject({ code: 'activation_timeout' })
    expect(channel.pending()).toEqual([])
  })

  it('does not let the deadline of an earlier step drop a newer activation of the same request', async () => {
    vi.useFakeTimers()
    try {
      const channel = createCommandChannel(10)
      channel.runtime.load(grant('a')).catch(() => {})
      await vi.advanceTimersByTimeAsync(5)
      channel.runtime.load({ ...grant('a'), epoch: 3 }).catch(() => {})
      await vi.advanceTimersByTimeAsync(5)
      expect(channel.pending()).toMatchObject([{ type: 'load', requestId: 'a', epoch: 3 }])
    } finally {
      vi.useRealTimers()
    }
  })
})
