import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { fromGateSchema, toGateSchema } from '../../src/access/gate-protocol.js'

// The gate's decisions about group traffic (docs/trd/access-requests.md#group-requests). Invented values only.

const GROUP = '123456789012@g.us'
const MEMBER = '1234567@s.whatsapp.net'
const MEMBER_LID = '12345678@lid'
const OTHER = '123456@s.whatsapp.net'
const ACCOUNT = { id: '12345678901:3@s.whatsapp.net', lid: '123456789012:3@lid' }
const OWN = '12345678901@s.whatsapp.net'
const OWN_LID = '123456789012@lid'
const MARKER = 'marker-group-5c0d'
const NOW = 1_800_000_000
const STUB = { create: 20, add: 27, remove: 28, leave: 32, subject: 21, invite: 45 }

interface Gate {
  inbound(type: string, msg: unknown, account: unknown, session?: unknown): void
  receive(message: unknown): void
}
const module = (await import(pathToFileURL(resolve('src/whatsapp-runtime/gate/aira-gate.mjs')).href)) as {
  createGate(deps: { send(message: unknown): void; monotonic(): number; wall(): number }): Gate
}

const open = (cutoff = NOW - 100) => ({ kind: 'group', address: GROUP, lid: null, epoch: 3, cutoff })

function harness() {
  let time = 0
  let seq = 0
  let mids = 0
  const sent: Record<string, unknown>[] = []
  const gate = module.createGate({
    send: (message) => sent.push(message as Record<string, unknown>),
    monotonic: () => time,
    wall: () => NOW * 1000 + time
  })
  const list = (grants: unknown[] = []) => gate.receive({ type: 'grants', seq: ++seq, grants })
  list()
  const emit = (message: unknown, over: Record<string, unknown> = {}, type = 'notify') =>
    gate.inbound(
      type,
      {
        key: { remoteJid: GROUP, participant: MEMBER, fromMe: false, id: `g${++mids}`, ...(over['key'] as object) },
        messageTimestamp: (over['at'] as number) ?? NOW,
        pushName: 'Fixture',
        ...(message === undefined ? {} : { message })
      },
      ACCOUNT
    )
  const notice = (stub: number, participants: unknown[], at = NOW, type = 'append') =>
    gate.inbound(
      type,
      {
        key: { remoteJid: GROUP, participant: OTHER, fromMe: false, id: `n${++mids}` },
        messageTimestamp: at,
        messageStubType: stub,
        messageStubParameters: participants.map((one) => (typeof one === 'string' ? one : JSON.stringify(one)))
      },
      ACCOUNT
    )
  return {
    gate,
    sent,
    list,
    emit,
    notice,
    advance: (ms: number) => (time += ms),
    of: (type: string) => sent.filter((message) => message['type'] === type)
  }
}

const mention = (text: string, mentionedJid: string[] = [OWN], extra: object = {}) => ({
  extendedTextMessage: { text, contextInfo: { mentionedJid, ...extra } }
})

describe('group notices', () => {
  const report = (event: string) => ({
    type: 'report',
    kind: 'group',
    address: GROUP,
    event,
    mid: 'n1',
    sentAt: NOW
  })

  for (const [name, participants] of [
    ['by phone', [{ id: OWN }]],
    ['by LID', [{ id: OWN_LID }]],
    ['by the phone beside a LID', [{ id: '1234567890123@lid', phoneNumber: OWN }]],
    ['among others', [{ id: OTHER }, { id: OWN }]]
  ] as const) {
    it(`reports a live add that names the account ${name}, with nothing of who added it`, () => {
      const h = harness()
      h.notice(STUB.add, [...participants])
      expect(h.sent).toEqual([report('join')])
      fromGateSchema.parse(h.sent[0])
    })
  }

  it('takes a create as a join and never reads the subject it carries', () => {
    const h = harness()
    h.notice(STUB.create, [MARKER])
    expect(h.sent).toEqual([report('join')])
  })

  it('reports removal and leaving', () => {
    for (const stub of [STUB.remove, STUB.leave]) {
      const h = harness()
      h.notice(stub, [{ id: OWN }])
      expect(h.sent).toEqual([report('removed')])
    }
  })

  it('lets a join notice older than a minute close and never open', () => {
    const h = harness()
    h.notice(STUB.add, [{ id: OWN }], NOW - 61)
    h.notice(STUB.create, [MARKER], NOW - 3600)
    expect(h.sent.map((message) => message['event'])).toEqual(['removed', 'removed'])
  })

  it('makes nothing of a rename, an invitation, another person or a broken notice', () => {
    const h = harness()
    h.notice(STUB.subject, [MARKER])
    h.notice(STUB.invite, [MARKER])
    for (const stub of [STUB.add, STUB.remove, STUB.leave]) h.notice(stub, [{ id: OTHER }])
    h.notice(STUB.add, ['not json'])
    h.notice(STUB.add, [{ id: OWN }], NOW, 'history')
    expect(h.sent).toEqual([])
  })

  it('takes an identity with an agent and device part for the account', () => {
    const h = harness()
    h.list([open()])
    h.gate.inbound(
      'append',
      {
        key: { remoteJid: GROUP, participant: OTHER, fromMe: false, id: 'suffixed' },
        messageTimestamp: NOW,
        messageStubType: STUB.remove,
        messageStubParameters: [JSON.stringify({ id: OWN })]
      },
      { id: '12345678901_1:7@s.whatsapp.net' }
    )
    expect(h.of('report')).toMatchObject([{ event: 'removed' }])
  })

  it('reports a notice before the first list too', () => {
    const sent: Record<string, unknown>[] = []
    const gate = module.createGate({
      send: (message) => sent.push(message as Record<string, unknown>),
      monotonic: () => 0,
      wall: () => NOW * 1000
    })
    gate.inbound(
      'append',
      {
        key: { remoteJid: GROUP, participant: OTHER, fromMe: false, id: 'early' },
        messageTimestamp: NOW,
        messageStubType: STUB.remove,
        messageStubParameters: [JSON.stringify({ id: OWN })]
      },
      ACCOUNT
    )
    expect(sent).toMatchObject([{ type: 'report', event: 'removed' }])
  })

  it('takes no server time from a notice', () => {
    const h = harness()
    h.notice(STUB.add, [{ id: OWN }], NOW, 'notify')
    expect(h.of('seen')).toEqual([])
  })

  it('closes the grant at once on removal, also when an older list still holds it', () => {
    const h = harness()
    h.list([open()])
    h.notice(STUB.remove, [{ id: OWN }])
    h.list([open()])
    h.emit(mention(MARKER))
    expect(h.of('message')).toEqual([])
    h.list([{ ...open(), epoch: 5 }])
    h.emit(mention('hello'))
    expect(h.of('message')).toHaveLength(1)
  })
})

describe('group messages', () => {
  it('closes a grant on removal also while its list is too old to serve anything', () => {
    const h = harness()
    h.list([open()])
    h.advance(20_000)
    h.notice(STUB.remove, [{ id: OWN }], NOW + 20)
    expect(h.of('report')).toMatchObject([{ event: 'removed' }])
    h.list([open()])
    h.emit(mention('hello'), { at: NOW + 20 })
    expect(h.of('message')).toEqual([])
  })

  it('hands over exactly one mention with the sender, after the cutoff only', () => {
    const h = harness()
    h.list([open()])
    h.emit(mention('too early'), { at: NOW - 100 })
    h.emit(mention('@12345678901 words'), { key: { id: 'abc' } })
    expect(h.of('message')).toEqual([
      {
        type: 'message',
        kind: 'group',
        chat: GROUP,
        sender: MEMBER,
        mid: 'abc',
        sentAt: NOW,
        epoch: 3,
        text: '@12345678901 words'
      }
    ])
    fromGateSchema.parse(h.of('message')[0])
  })

  it('names both forms of a sender, and takes the account mentioned by LID or in a disappearing text', () => {
    const h = harness()
    h.list([open()])
    h.emit(mention('one', [OTHER, OWN_LID]), { key: { participant: MEMBER_LID, participantAlt: MEMBER } })
    h.emit({ ephemeralMessage: { message: mention('two') }, messageContextInfo: {} })
    expect(h.of('message')).toEqual([
      expect.objectContaining({ sender: MEMBER_LID, twin: MEMBER, text: 'one' }),
      expect.objectContaining({ sender: MEMBER, text: 'two' })
    ])
  })

  // The pinned library merges the sender's group key into the message of a member's first text.
  it('takes a mention that arrives together with the group key of its sender', () => {
    const h = harness()
    h.list([open()])
    let read = 0
    const key = {
      get groupId() {
        return ++read
      }
    }
    const extendedTextMessage = { text: `${MARKER} @1`, contextInfo: { mentionedJid: [OWN] } }
    h.emit({ senderKeyDistributionMessage: key, extendedTextMessage, messageContextInfo: {} })
    expect(h.sent.at(-1)).toMatchObject({ type: 'message', kind: 'group', text: `${MARKER} @1` })
    expect(read).toBe(0)
    const before = h.sent.length
    // The key alone, or with a second kind, is no text.
    h.emit({ senderKeyDistributionMessage: key })
    h.emit({ senderKeyDistributionMessage: key, extendedTextMessage, imageMessage: {} })
    expect(h.sent.filter((each) => each['type'] === 'message')).toHaveLength(1)
    expect(h.sent.length).toBe(before)
  })

  it('drops everything that is no real mention, with and without a grant', () => {
    const cases: [string, unknown, Record<string, unknown>?, string?][] = [
      ['plain text', { conversation: `@12345678901 ${MARKER}` }],
      ['look-alike text', mention(`@12345678901 ${MARKER}`, [])],
      ['another mention', mention(MARKER, [OTHER])],
      ['a quoted mention', mention(MARKER, [], { quotedMessage: mention(MARKER), participant: OWN, stanzaId: 'q' })],
      ['a media caption', { imageMessage: { caption: MARKER, contextInfo: { mentionedJid: [OWN] } } }],
      [
        'a view-once text',
        { extendedTextMessage: { text: MARKER, viewOnce: true, contextInfo: { mentionedJid: [OWN] } } }
      ],
      ['an own message', mention(MARKER), { key: { fromMe: true } }],
      ['the account as sender', mention(MARKER), { key: { participant: OWN_LID } }],
      ['no sender', mention(MARKER), { key: { participant: undefined } }],
      ['a replay', mention(MARKER), {}, 'append']
    ]
    for (const grants of [[], [open()]]) {
      const h = harness()
      h.list(grants)
      for (const [, message, over, type] of cases) h.emit(message, over, type)
      expect(h.sent.filter((message) => message['type'] !== 'seen')).toEqual([])
    }
  })

  it('reports no mention without one kind of message and a text field', () => {
    const contextInfo = { mentionedJid: [OWN] }
    for (const message of [
      { extendedTextMessage: { contextInfo } },
      { ...mention(MARKER), imageMessage: {} },
      { ephemeralMessage: { message: { extendedTextMessage: { contextInfo } } } }
    ]) {
      const h = harness()
      h.emit(message)
      expect(h.of('report'), JSON.stringify(Object.keys(message))).toEqual([])
    }
  })

  it('reads no text before the mention list names the account', () => {
    const h = harness()
    h.list([open()])
    let reads = 0
    const message = {
      extendedTextMessage: {
        get text() {
          reads++
          return MARKER
        },
        contextInfo: { mentionedJid: [OTHER] }
      }
    }
    h.emit(message)
    expect(reads).toBe(0)
  })

  it('reports a mention without a grant with no sender and no text, once in ten seconds', () => {
    const h = harness()
    h.emit(mention(MARKER), { key: { id: 'first' } })
    h.emit(mention(MARKER))
    expect(h.sent.filter((message) => message['type'] !== 'seen')).toEqual([
      { type: 'report', kind: 'group', address: GROUP, event: 'mention', mid: 'first', sentAt: NOW }
    ])
    // A join does not wait for that.
    h.notice(STUB.add, [{ id: OWN }])
    expect(h.of('report')).toHaveLength(2)
    expect(JSON.stringify(h.sent)).not.toContain(MARKER)
  })

  it('loads and opens a group grant, and takes no other shape for one', () => {
    const h = harness()
    const load = { type: 'load', requestId: 'r', epoch: 3, kind: 'group', address: GROUP, lid: null }
    toGateSchema.parse(load)
    h.gate.receive(load)
    h.gate.receive({ type: 'open', requestId: 'r', epoch: 3, cutoff: NOW - 1 })
    h.emit(mention('after open'))
    expect(h.of('message')).toHaveLength(1)
    for (const bad of [
      { ...open(), address: MEMBER },
      { ...open(), lid: MEMBER_LID },
      { ...open(), kind: 'dm' }
    ]) {
      h.list([bad])
      h.emit(mention('no'))
    }
    expect(h.of('message')).toHaveLength(1)
  })
})

describe('the other form of a sender', () => {
  const NUMBERS = { '1234567': '12345678', '12345678_reverse': '1234567' }
  const session = (entries: Record<string, string>) => ({
    keys: {
      get: async (_type: string, ids: string[]) => Object.fromEntries(ids.map((id) => [id, entries[id] ?? null]))
    }
  })
  const say = (h: ReturnType<typeof harness>, store: unknown, key: object = {}) =>
    h.gate.inbound(
      'notify',
      {
        key: { remoteJid: GROUP, participant: MEMBER_LID, fromMe: false, id: 'one', ...key },
        messageTimestamp: NOW,
        message: mention('hello')
      },
      ACCOUNT,
      store
    )
  const settle = () => new Promise((done) => setTimeout(done, 20))

  it('comes from the session when the message names one', async () => {
    const h = harness()
    h.list([open()])
    say(h, session(NUMBERS))
    await settle()
    expect(h.of('message')).toEqual([expect.objectContaining({ sender: MEMBER_LID, twin: MEMBER })])
  })

  it('is left out when the records contradict the message', async () => {
    const h = harness()
    h.list([open()])
    say(h, session({ '12345678_reverse': '123456' }), { participantAlt: MEMBER })
    await settle()
    expect(h.of('message')).toHaveLength(1)
    expect(h.of('message')[0]).not.toHaveProperty('twin')
  })

  it.each([
    ['with a grant', [open()]],
    ['without a grant', []]
  ])('is not waited for once a notice came, %s', async (_name, grants) => {
    const h = harness()
    h.list(grants)
    say(h, session(NUMBERS))
    h.notice(STUB.remove, [{ id: OWN }])
    await settle()
    expect(h.of('message')).toEqual([])
    expect(h.of('report').map((r) => r['event'])).toEqual(['removed'])
  })
})
