import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { fromGateSchema, type ToGate, toGateSchema } from '../../src/access/gate-protocol.js'
import { parseIdentity } from '../../src/whatsapp/protocol.js'
import { tmpDir } from '../support/tmp.js'

const GATE = resolve('src/whatsapp-runtime/gate/aira-gate.mjs')
const PHONE = '1234567@s.whatsapp.net'
const LID = '12345678@lid'
const OTHER = '123456@s.whatsapp.net'
const OTHER_LID = '123456789@lid'
const ACCOUNT = { id: '12345678901:3@s.whatsapp.net', lid: '123456789012:3@lid' }

interface Gate {
  inbound(type: string, msg: unknown, account: unknown): void
  receive(message: unknown): void
  close(): void
}
const module = (await import(pathToFileURL(GATE).href)) as {
  createGate(deps: { send(message: unknown): void; monotonic(): number; wall(): number }): Gate
  plainText(message: unknown): string | null
  parseRuntimeMessage(message: unknown): unknown
  serverSeconds(value: unknown): number | null
  parseIdentity(id: unknown): { number: string; server: string } | undefined
}

const NOW = 1_800_000_000
const grant = { kind: 'dm', address: PHONE, lid: LID, epoch: 3, cutoff: NOW - 100 } as const

function harness(options: { send?: (message: unknown) => void } = {}) {
  let time = 0
  let seq = 0
  const sent: Record<string, unknown>[] = []
  const gate = module.createGate({
    send: options.send ?? ((message) => sent.push(message as Record<string, unknown>)),
    monotonic: () => time,
    wall: () => NOW * 1000 + time
  })
  let mids = 0
  return {
    gate,
    sent,
    advance: (ms: number) => (time += ms),
    list: (grants: unknown[] = [], next = ++seq) => gate.receive({ type: 'grants', seq: next, grants }),
    emit: (change: Record<string, unknown> = {}, key: Record<string, unknown> = {}, type = 'notify') =>
      gate.inbound(
        type,
        {
          key: { remoteJid: PHONE, fromMe: false, id: `m${++mids}`, ...key },
          messageTimestamp: NOW,
          message: { conversation: 'hello' },
          ...change
        },
        ACCOUNT
      ),
    of: (type: string) => sent.filter((message) => message['type'] === type)
  }
}

describe('decision order', () => {
  for (const [name, change, key, type] of [
    ['an append', {}, {}, 'append'],
    ['a history event', {}, {}, 'history'],
    ['an own message', {}, { fromMe: true }],
    ['the own phone', {}, { remoteJid: '12345678901@s.whatsapp.net' }],
    ['the own LID', {}, { remoteJid: '123456789012@lid' }],
    ['a group', {}, { remoteJid: '123456789012@g.us', participant: PHONE }],
    ['a status', {}, { remoteJid: 'status@broadcast', participant: PHONE }],
    ['a broadcast list', { broadcast: true }, {}],
    ['a channel', {}, { remoteJid: '123456789012@newsletter' }],
    ['an unknown address kind', {}, { remoteJid: '123456789012@c.us' }],
    ['another participant', {}, { participant: OTHER }],
    ['no message id', {}, { id: '' }],
    ['no timestamp', { messageTimestamp: undefined }, {}],
    ['a fractional timestamp', { messageTimestamp: NOW + 0.5 }, {}],
    ['no message', { message: undefined }, {}]
  ] as const) {
    it(`drops ${name} with and without a grant`, () => {
      for (const grants of [[], [grant]]) {
        const h = harness()
        h.list(grants)
        h.emit(change, key, type)
        expect(h.of('message')).toEqual([])
        expect(h.of('report')).toEqual([])
      }
    })
  }

  it('reports an unknown chat with metadata only', () => {
    const h = harness()
    h.list()
    h.emit(
      { pushName: 'n'.repeat(100), message: { conversation: 'secret' } },
      { remoteJid: '1234567:7@s.whatsapp.net', remoteJidAlt: LID, id: 'abc' }
    )
    expect(h.of('report')).toEqual([
      { type: 'report', kind: 'dm', address: PHONE, twin: LID, mid: 'abc', sentAt: NOW, name: 'n'.repeat(80) }
    ])
  })

  it('hands over exactly the listed fields, only after the cutoff second', () => {
    const h = harness()
    h.list([{ ...grant, cutoff: NOW }])
    h.emit()
    expect(h.of('message')).toEqual([])
    h.emit({ messageTimestamp: { low: NOW + 1, high: 0, unsigned: true }, pushName: 'name' }, { id: 'abc' })
    expect(h.of('message')).toEqual([
      { type: 'message', kind: 'dm', chat: PHONE, sender: PHONE, mid: 'abc', sentAt: NOW + 1, epoch: 3, text: 'hello' }
    ])
    expect(h.of('report')).toEqual([])
  })

  it('names a chat by the form that the message came by', () => {
    const h = harness()
    h.list([grant])
    h.emit({}, { remoteJid: LID, remoteJidAlt: PHONE })
    expect(h.of('message')[0]).toMatchObject({ chat: LID, sender: LID })
    h.emit({}, { remoteJid: OTHER_LID })
    expect(h.of('report')[0]).toMatchObject({ address: OTHER_LID })
  })

  it('hands over nothing on contradicting evidence and reports it', () => {
    for (const key of [
      { remoteJid: PHONE, remoteJidAlt: OTHER_LID },
      { remoteJid: OTHER, remoteJidAlt: LID }
    ]) {
      const h = harness()
      h.list([grant])
      h.emit({}, key)
      expect(h.of('message')).toEqual([])
      expect(h.of('report')).toHaveLength(1)
    }
  })

  it('hands over nothing for a form that the grant does not hold, until a later epoch', () => {
    const h = harness()
    h.list([{ ...grant, lid: null }])
    h.emit({}, { remoteJidAlt: LID })
    expect(h.of('message')).toEqual([])
    expect(h.of('report')[0]).toMatchObject({ address: PHONE, twin: LID, closes: [{ address: PHONE, epoch: 3 }] })
    h.emit()
    h.list([{ ...grant, lid: null }])
    h.emit()
    expect(h.of('message')).toEqual([])
    h.list([{ ...grant, epoch: 4 }])
    h.emit({}, { remoteJidAlt: LID })
    expect(h.of('message')).toHaveLength(1)
  })

  it('suspends every grant that contradicting evidence names, past the ten second limit', () => {
    const h = harness()
    const second = { ...grant, address: OTHER, lid: OTHER_LID }
    h.list()
    // This chat was reported a moment ago.
    h.emit()
    h.list([grant, second])
    h.emit({}, { remoteJid: PHONE, remoteJidAlt: OTHER_LID })
    expect(h.of('report')).toHaveLength(2)
    expect(h.of('report')[1]!['closes']).toEqual([
      { address: PHONE, epoch: 3 },
      { address: OTHER, epoch: 3 }
    ])
    // A later event of the same batch shows one form only.
    h.emit({}, { remoteJid: LID })
    h.emit({}, { remoteJid: OTHER })
    expect(h.of('message')).toEqual([])
    for (const message of h.of('report')) expect(fromGateSchema.parse(message)).toEqual(message)
  })

  it('suspends a grant that is still loading', () => {
    const h = harness()
    h.list()
    h.gate.receive({ type: 'load', requestId: 'r', epoch: 3, kind: 'dm', address: PHONE, lid: LID })
    h.emit({}, { remoteJid: OTHER, remoteJidAlt: LID })
    expect(h.of('report')[0]!['closes']).toEqual([{ address: PHONE, epoch: 3 }])
    h.gate.receive({ type: 'open', requestId: 'r', epoch: 3, cutoff: NOW - 1 })
    h.emit()
    expect(h.of('message')).toEqual([])
  })
})

describe('the linked account', () => {
  // The grammar of the link protocol, which the gate repeats because it imports nothing.
  const IDENTITIES = [
    '12345678901@s.whatsapp.net',
    '12345678901:3@s.whatsapp.net',
    '12345678901_1@s.whatsapp.net',
    '12345678901_1:7@s.whatsapp.net',
    '12345678901:7@lid',
    '12345678901_1@hosted',
    '12345678901@hosted.lid',
    '12345678901@g.us',
    '1234@s.whatsapp.net',
    '12345678901:@s.whatsapp.net',
    ':3@s.whatsapp.net',
    ''
  ]

  it('is read as the link protocol reads it', () => {
    for (const id of IDENTITIES) expect(module.parseIdentity(id), id).toEqual(parseIdentity(id))
  })

  it('takes a message for an account with an agent suffix', () => {
    const h = harness()
    h.list([grant])
    h.gate.inbound(
      'notify',
      { key: { remoteJid: PHONE, fromMe: false, id: 'a' }, messageTimestamp: NOW, message: { conversation: 'x' } },
      { id: '12345678901_1:7@s.whatsapp.net' }
    )
    expect(h.of('message')).toHaveLength(1)
  })
})

describe('plain text', () => {
  const trap = (object: object, ...names: string[]) => {
    for (const name of names)
      Object.defineProperty(object, name, {
        enumerable: true,
        get: () => {
          throw new Error('read ' + name)
        }
      })
    return object
  }

  it('reads the text of a plain or linked text, also a disappearing one', () => {
    expect(module.plainText({ conversation: 'a' })).toBe('a')
    expect(module.plainText({ ephemeralMessage: { message: { conversation: 'b' } } })).toBe('b')
    const extended = trap({ text: 'c' }, 'contextInfo', 'matchedText', 'title', 'description', 'jpegThumbnail')
    expect(module.plainText(trap({ extendedTextMessage: extended }, 'messageContextInfo'))).toBe('c')
  })

  it('drops every other kind without reading it', () => {
    for (const name of [
      'imageMessage',
      'videoMessage',
      'audioMessage',
      'documentMessage',
      'stickerMessage',
      'viewOnceMessage',
      'viewOnceMessageV2',
      'editedMessage',
      'protocolMessage',
      'reactionMessage',
      'pollCreationMessage',
      'pollUpdateMessage',
      'contactMessage'
    ]) {
      expect(module.plainText(trap({}, name)), name).toBeNull()
      expect(module.plainText(trap({ conversation: 'x' }, name)), name).toBeNull()
      expect(module.plainText({ ephemeralMessage: { message: trap({}, name) } }), name).toBeNull()
    }
    expect(module.plainText({ extendedTextMessage: { text: 'x', viewOnce: true } })).toBeNull()
    expect(module.plainText({ conversation: '  ' })).toBeNull()
  })

  it('takes at most the length the gateway accepts', () => {
    expect(module.plainText({ conversation: 'x'.repeat(32_768) })).toHaveLength(32_768)
    expect(module.plainText({ conversation: 'x'.repeat(32_769) })).toBeNull()
  })
})

describe('closed by default', () => {
  it('does nothing before the first list, then only sends the server time it saw', () => {
    const h = harness()
    h.emit()
    expect(h.sent).toEqual([])
    h.list()
    expect(h.sent).toEqual([{ type: 'seen', serverTime: NOW, localAt: NOW * 1000 }])
  })

  it('closes after ten seconds without a list', () => {
    const h = harness()
    h.list([grant])
    h.advance(10_000)
    h.emit()
    expect(h.of('message')).toHaveLength(1)
    h.advance(1)
    h.emit()
    h.emit({}, { remoteJid: OTHER })
    expect(h.of('message')).toHaveLength(1)
    expect(h.of('report')).toEqual([])
  })

  for (const [name, message] of [
    ['an unknown type', { type: 'nonsense' }],
    ['an extra field', { type: 'grants', seq: 9, grants: [], extra: 1 }],
    ['a bad grant', { type: 'grants', seq: 9, grants: [{ ...grant, cutoff: 1.5 }] }],
    ['a LID as the grant address', { type: 'grants', seq: 9, grants: [{ ...grant, address: LID }] }],
    ['no object', null]
  ] as const) {
    it(`closes after ${name}`, () => {
      const h = harness()
      h.list([grant])
      h.gate.receive(message)
      h.emit()
      h.emit({}, { remoteJid: OTHER })
      expect(h.of('message')).toEqual([])
      expect(h.of('report')).toEqual([])
      expect(toGateSchema.safeParse(message).success).toBe(false)
    })
  }

  it('does not let an older list reopen or refresh', () => {
    const h = harness()
    h.list([grant], 5)
    h.list([], 6)
    h.list([grant], 5)
    h.emit()
    expect(h.of('message')).toEqual([])
  })

  it('stays closed after the channel closed', () => {
    const h = harness()
    h.list([grant])
    h.gate.close()
    h.list([grant])
    h.emit()
    expect(h.of('message')).toEqual([])
  })

  it('survives a send that throws', () => {
    const h = harness({
      send: () => {
        throw new Error('gone')
      }
    })
    h.list([grant])
    expect(() => h.emit()).not.toThrow()
    expect(() => h.gate.inbound('notify', null, null)).not.toThrow()
    expect(() => h.gate.inbound('notify', { key: null }, ACCOUNT)).not.toThrow()
  })
})

describe('report limits and server time', () => {
  it('reports one scope once every ten seconds', () => {
    const h = harness()
    h.list()
    h.emit()
    h.advance(9999)
    h.list()
    h.emit()
    expect(h.of('report')).toHaveLength(1)
    h.advance(1)
    h.emit()
    expect(h.of('report')).toHaveLength(2)
  })

  it('reports the first event with both forms although a single form was just reported, and limits it as well', () => {
    const h = harness()
    h.list()
    h.emit({}, { remoteJid: LID })
    h.emit()
    expect(h.of('report')).toHaveLength(2)
    h.advance(9999)
    h.list()
    for (let i = 0; i < 3; i++) h.emit({}, { remoteJidAlt: LID })
    expect(h.of('report')).toHaveLength(3)
    expect(h.of('report')[2]).toMatchObject({ address: PHONE, twin: LID })
  })

  it('holds a bounded table of scopes', () => {
    const h = harness()
    h.list()
    for (let i = 0; i < 5000; i++) h.emit({}, { remoteJid: `${30000000000 + i}@s.whatsapp.net` })
    expect(h.of('report')).toHaveLength(1000)
    h.advance(10_000)
    h.list()
    h.emit({}, { remoteJid: OTHER })
    expect(h.of('report')).toHaveLength(1001)
  })

  it('sends the newest server time at most once a second', () => {
    const h = harness()
    h.list()
    h.emit()
    h.emit({ messageTimestamp: NOW + 5 })
    h.emit({ messageTimestamp: NOW - 50 })
    expect(h.of('seen')).toHaveLength(1)
    h.advance(1000)
    h.list()
    expect(h.of('seen')[1]).toEqual({ type: 'seen', serverTime: NOW + 5, localAt: NOW * 1000 })
  })
})

describe('two-phase activation', () => {
  const load: ToGate = { type: 'load', requestId: 'r', epoch: 3, kind: 'dm', address: PHONE, lid: LID }
  const open: ToGate = { type: 'open', requestId: 'r', epoch: 3, cutoff: NOW - 1 }

  it('loads closed and opens only the loaded epoch', () => {
    const h = harness()
    h.list()
    h.gate.receive(load)
    expect(h.of('loaded')).toEqual([{ type: 'loaded', requestId: 'r', epoch: 3, clock: NOW * 1000, seen: null }])
    h.emit()
    expect(h.of('message')).toEqual([])
    h.gate.receive({ ...open, epoch: 4 })
    expect(h.of('opened')).toEqual([])
    h.gate.receive(open)
    expect(h.of('opened')).toEqual([{ type: 'opened', requestId: 'r', epoch: 3 }])
    h.emit()
    expect(h.of('message')).toHaveLength(1)
    h.list()
    h.emit()
    expect(h.of('message')).toHaveLength(1)
  })

  it('opens nothing without a load or after silence', () => {
    const h = harness()
    h.list()
    h.gate.receive(open)
    h.gate.receive(load)
    h.advance(10_001)
    h.gate.receive(open)
    expect(h.of('opened')).toEqual([])
  })

  it('sends only shapes the runtime accepts', () => {
    const h = harness()
    h.list()
    h.emit({ pushName: 'n' }, { remoteJidAlt: LID })
    h.gate.receive(load)
    h.gate.receive(open)
    h.emit()
    expect(new Set(h.sent.map((m) => m['type']))).toEqual(new Set(['report', 'seen', 'loaded', 'opened', 'message']))
    for (const message of h.sent) expect(fromGateSchema.parse(message)).toEqual(message)
  })
})

describe('as a preload', () => {
  it('does not keep a bridge that has nothing left to do alive', async () => {
    // A copy of the gate whose registry reviews this stand-in entry.
    const dir = tmpDir()
    const script = join(dir, 'bridge.js')
    const anchor = '      if (!msg.message) continue;\n'
    const source = `for (const msg of []) {\n${anchor}}\nprocess.stdout.write(typeof globalThis.airaGate)\n`
    const sha = (value: string) => createHash('sha256').update(value).digest('hex')
    const patched = source.replace(
      anchor,
      '      globalThis.airaGate(type, msg, sock.user, sock.authState);\n' + anchor
    )
    writeFileSync(script, source)
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n')
    writeFileSync(join(dir, 'registry.json'), JSON.stringify({ source: sha(source), result: sha(patched) }))
    cpSync(GATE, join(dir, 'aira-gate.mjs'))
    const child = spawn(process.execPath, ['--import', pathToFileURL(join(dir, 'aira-gate.mjs')).href, script], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => (output += chunk))
    const code = await new Promise((done) => child.once('close', done))
    expect(code).toBe(0)
    expect(output).toBe('function')
  }, 15_000)
})

/** The session's number records, as the library's key store hands them out. */
function records(entries: Record<string, unknown> = {}) {
  const asked: string[][] = []
  return {
    asked,
    entries,
    keys: {
      get: async (type: string, ids: string[]) => {
        expect(type).toBe('lid-mapping')
        asked.push(ids)
        return Object.fromEntries(ids.map((id) => [id, entries[id] ?? null]))
      }
    }
  }
}
const number = (address: string) => address.split('@')[0]!
/** Both records of one pair. */
const pair = (phone: string, lid: string) => ({
  [number(phone)]: number(lid),
  [`${number(lid)}_reverse`]: number(phone)
})
const settle = () => new Promise((done) => setTimeout(done, 20))

describe('the other form from the session', () => {
  /** One event through a gate that can read the session. */
  function session(store: unknown) {
    const h = harness()
    let mids = 0
    return {
      ...h,
      emit: (key: Record<string, unknown> = {}, change: Record<string, unknown> = {}) =>
        (h.gate.inbound as (...args: unknown[]) => void)(
          'notify',
          {
            key: { remoteJid: LID, fromMe: false, id: `s${++mids}`, ...key },
            messageTimestamp: NOW,
            message: { conversation: 'hello' },
            ...change
          },
          ACCOUNT,
          store
        )
    }
  }

  it.each([
    ['a LID', { remoteJid: LID }, LID, PHONE],
    ['a phone', { remoteJid: PHONE }, PHONE, LID]
  ])('reports %s with the form that both records name', async (_name, key, address, twin) => {
    const store = records(pair(PHONE, LID))
    const h = session(store)
    h.list()
    h.emit(key)
    await settle()
    expect(h.of('report')).toEqual([expect.objectContaining({ address, twin })])
    expect(h.of('report')[0]).not.toHaveProperty('conflict')
  })

  it.each([
    ['no record', {}],
    ['only the record of the LID', { [`${number(LID)}_reverse`]: number(PHONE) }],
    ['only the record of the phone', { [number(PHONE)]: number(LID) }],
    ['records that disagree', { ...pair(PHONE, LID), [number(PHONE)]: number(OTHER_LID) }],
    ['a damaged record', { ...pair(PHONE, LID), [`${number(LID)}_reverse`]: { number: number(PHONE) } }]
  ])('keeps the one form with %s', async (_name, entries) => {
    const h = session(records(entries))
    h.list()
    h.emit()
    await settle()
    expect(h.of('report')).toEqual([expect.objectContaining({ address: LID })])
    expect(h.of('report')[0]).not.toHaveProperty('twin')
  })

  it('takes the records as they are at each message', async () => {
    const store = records()
    const h = session(store)
    h.list()
    h.emit()
    await settle()
    Object.assign(store.entries, pair(PHONE, LID))
    // Inside the ten seconds of the first report: this one shows the phone.
    h.emit()
    await settle()
    expect(h.of('report').map((r) => r['twin'])).toEqual([undefined, PHONE])
  })

  it.each([
    ['the LID', { [`${number(LID)}_reverse`]: number(OTHER) }],
    ['the phone', { [number(PHONE)]: number(OTHER_LID) }]
  ])('reports a conflict when the record of %s contradicts the event', async (_name, entries) => {
    const h = session(records(entries))
    h.list()
    h.emit({ remoteJidAlt: PHONE })
    await settle()
    expect(h.of('report')).toEqual([expect.objectContaining({ address: LID, twin: PHONE, conflict: true })])
    expect(fromGateSchema.safeParse(h.of('report')[0]).success).toBe(true)

    const granted = session(records(entries))
    granted.list([grant])
    granted.emit({ remoteJidAlt: PHONE })
    granted.emit({ remoteJidAlt: PHONE })
    await settle()
    expect(granted.of('message')).toEqual([])
    expect(granted.of('report')[0]).toMatchObject({ conflict: true, closes: [{ address: PHONE, epoch: 3 }] })
  })

  it('needs no record for an event that names both', async () => {
    const h = session(records())
    h.list()
    h.emit({ remoteJidAlt: PHONE })
    await settle()
    expect(h.of('report')).toEqual([expect.objectContaining({ address: LID, twin: PHONE })])
    expect(h.of('report')[0]).not.toHaveProperty('conflict')
  })

  it('looks again when the grant learns its other form during the lookup', async () => {
    const h = session(records({ [number(PHONE)]: number(OTHER_LID) }))
    h.list([{ ...grant, lid: null }])
    h.emit({ remoteJid: PHONE })
    h.list([grant])
    await settle()
    expect(h.of('message')).toEqual([])
    expect(h.of('report')[0]).toMatchObject({ twin: LID, conflict: true, closes: [{ address: PHONE, epoch: 3 }] })
  })

  it('hands over the text of a grant whose records agree', async () => {
    const same = session(records(pair(PHONE, LID)))
    same.list([grant])
    same.emit()
    await settle()
    expect(same.of('message')).toEqual([expect.objectContaining({ chat: LID, text: 'hello' })])
  })

  it.each([
    ['the phone has another LID now', { remoteJid: LID }, { ...pair(PHONE, LID), [number(PHONE)]: number(OTHER_LID) }],
    [
      'the LID has another phone now',
      { remoteJid: PHONE },
      { ...pair(PHONE, LID), [`${number(LID)}_reverse`]: number(OTHER) }
    ],
    [
      'the one record of the LID names another phone',
      { remoteJid: LID },
      { [`${number(LID)}_reverse`]: number(OTHER) }
    ],
    ['the one record of the phone names another LID', { remoteJid: PHONE }, { [number(PHONE)]: number(OTHER_LID) }],
    ['the LID has no record, the phone another LID', { remoteJid: LID }, { [number(PHONE)]: number(OTHER_LID) }],
    [
      'the phone has no record, the LID another phone',
      { remoteJid: PHONE },
      { [`${number(LID)}_reverse`]: number(OTHER) }
    ],
    ['both records name another person', { remoteJid: LID }, pair(OTHER, LID)]
  ])('ends a grant that the records have overtaken: %s', async (_name, key, entries) => {
    const h = session(records(entries))
    h.list([grant])
    h.emit(key)
    h.emit(key)
    await settle()
    expect(h.of('message')).toEqual([])
    // The pair of the grant, so that the core knows which approval it is about.
    const twin = key.remoteJid === LID ? PHONE : LID
    expect(h.of('report')[0]).toMatchObject({
      address: key.remoteJid,
      twin,
      conflict: true,
      closes: [{ address: PHONE, epoch: 3 }]
    })
  })

  it.each([
    ['only one record is there', { [`${number(LID)}_reverse`]: number(PHONE) }],
    ['the grant holds no LID', { [number(PHONE)]: number(OTHER_LID) }]
  ])('keeps a grant when %s', async (name, entries) => {
    const h = session(records(entries))
    const bare = name === 'the grant holds no LID'
    h.list([bare ? { ...grant, lid: null } : grant])
    h.emit({ remoteJid: bare ? PHONE : LID })
    await settle()
    expect(h.of('message')).toHaveLength(1)
  })

  it.each([
    ['of the LID hangs', `${number(LID)}_reverse`, { [number(PHONE)]: number(OTHER_LID) }],
    ['of the phone hangs', number(PHONE), { [`${number(LID)}_reverse`]: number(OTHER) }]
  ])('keeps a conflict that one record proves while the record %s', async (_name, hanging, entries) => {
    vi.useFakeTimers()
    try {
      const store = records(entries)
      const get = (type: string, ids: string[]) =>
        ids.includes(hanging) ? new Promise(() => {}) : store.keys.get(type, ids)
      const h = session({ keys: { get } })
      h.list([grant])
      h.emit({ remoteJidAlt: PHONE })
      h.emit()
      // At once: the hanging record cannot take the conflict back.
      await vi.advanceTimersByTimeAsync(1)
      expect(h.of('message')).toEqual([])
      expect(h.of('report')[0]).toMatchObject({ conflict: true, closes: [{ address: PHONE, epoch: 3 }] })
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a person whom the records name as the account itself', async () => {
    const own = '12345678901@s.whatsapp.net'
    const h = session(records(pair(own, LID)))
    h.list()
    h.emit()
    await settle()
    expect(h.of('report')).toEqual([])
  })

  it.each([
    [
      'throws',
      () => {
        throw new Error('fixture')
      }
    ],
    ['rejects', () => Promise.reject(new Error('fixture'))],
    ['answers nothing', () => Promise.resolve(undefined)]
  ])('keeps the one form when the lookup %s', async (_name, get) => {
    const h = session({ keys: { get } })
    h.list()
    expect(() => h.emit()).not.toThrow()
    await settle()
    expect(h.of('report')).toEqual([expect.objectContaining({ address: LID })])
    expect(h.of('report')[0]).not.toHaveProperty('twin')
  })

  it('waits one second for lookups that hang, all together, and keeps the order', async () => {
    vi.useFakeTimers()
    try {
      const h = session({ keys: { get: () => new Promise(() => {}) } })
      h.list([grant])
      for (const id of ['one', 'two', 'three']) h.emit({ id })
      await vi.advanceTimersByTimeAsync(999)
      expect(h.of('message')).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(h.of('message').map((m) => m['mid'])).toEqual(['one', 'two', 'three'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the order when a later lookup is faster', async () => {
    let first = true
    const get = async (_type: string, ids: string[]) => {
      if (first) {
        first = false
        await new Promise((done) => setTimeout(done, 10))
      }
      return Object.fromEntries(ids.map((id) => [id, pair(PHONE, LID)[id] ?? null]))
    }
    const h = session({ keys: { get } })
    h.list([grant])
    for (const id of ['one', 'two']) h.emit({ id })
    await settle()
    expect(h.of('message').map((m) => m['mid'])).toEqual(['one', 'two'])
  })

  it.each([
    ['revoked', (h: ReturnType<typeof session>) => h.list([])],
    ['closed', (h: ReturnType<typeof session>) => h.gate.close()],
    ['without a fresh list', (h: ReturnType<typeof session>) => h.advance(10_001)]
  ])('hands over nothing when the gate is %s during the lookup', async (_name, change) => {
    const h = session(records(pair(PHONE, LID)))
    h.list([grant])
    h.emit()
    change(h)
    await settle()
    expect(h.of('message')).toEqual([])
  })
})

describe('the pair of an activation that did not finish', () => {
  it('stays on a report by one form while both records name it', async () => {
    const h = harness()
    h.list()
    h.gate.receive({ type: 'load', requestId: 'r', epoch: 3, kind: 'dm', address: PHONE, lid: LID })
    ;(h.gate.inbound as (...args: unknown[]) => void)(
      'notify',
      { key: { remoteJid: LID, fromMe: false, id: 'one' }, messageTimestamp: NOW, message: { conversation: 'hi' } },
      ACCOUNT,
      records(pair(PHONE, LID))
    )
    await settle()
    expect(h.of('report')).toEqual([expect.objectContaining({ address: LID, twin: PHONE })])
    expect(h.of('report')[0]).not.toHaveProperty('conflict')
    expect(h.of('message')).toEqual([])
  })
})

describe('a lookup that has to be repeated', () => {
  it('keeps its place before a later message of the same person', async () => {
    const answers: (() => void)[] = []
    const entries: Record<string, unknown> = pair(PHONE, LID)
    const keys = {
      get: (_type: string, ids: string[]) =>
        new Promise((done) => answers.push(() => done(Object.fromEntries(ids.map((id) => [id, entries[id] ?? null])))))
    }
    const h = harness()
    const emit = (id: string) =>
      (h.gate.inbound as (...args: unknown[]) => void)(
        'notify',
        { key: { remoteJid: PHONE, fromMe: false, id }, messageTimestamp: NOW, message: { conversation: id } },
        ACCOUNT,
        { keys }
      )
    const answer = async () => {
      for (const each of answers.splice(0)) each()
      await settle()
    }
    h.list([{ ...grant, lid: null }])
    emit('one')
    // The grant learns its LID while the first lookup runs.
    h.list([grant])
    emit('two')
    for (let i = 0; i < 4; i++) await answer()
    expect(h.of('message').map((each) => each['mid'])).toEqual(['one', 'two'])
  })
})

describe('contradicting evidence about a waiting request', () => {
  it('passes the ten second limit of the same pair', async () => {
    const store = records()
    const h = harness()
    h.list()
    const emit = (id: string) =>
      (h.gate.inbound as (...args: unknown[]) => void)(
        'notify',
        {
          key: { remoteJid: LID, remoteJidAlt: PHONE, fromMe: false, id },
          messageTimestamp: NOW,
          message: { conversation: 'hi' }
        },
        ACCOUNT,
        store
      )
    emit('one')
    await settle()
    Object.assign(store.entries, { [number(PHONE)]: number(OTHER_LID) })
    emit('two')
    await settle()
    expect(h.of('report').map((each) => each['conflict'])).toEqual([undefined, true])
  })
})
