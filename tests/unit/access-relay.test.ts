import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createCommandChannel } from '../../src/access/commands.js'
import { createAccessRelay } from '../../src/whatsapp-runtime/access.js'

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
