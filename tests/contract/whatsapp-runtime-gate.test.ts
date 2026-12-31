import { type ChildProcess, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fromGateSchema } from '../../src/access/gate-protocol.js'
import { bridgeEnv } from '../../src/whatsapp-runtime/bridge.js'
import { tmpDir } from '../support/tmp.js'

// The real pinned bridge.js, unchanged on disk and patched in memory by the gate, over a fake Baileys. It needs a prepared bundle
// directory with its packages: AIRA_BRIDGE_FIXTURE=<dir>. The upstream files are never part of this repository.
const fixture = process.env['AIRA_BRIDGE_FIXTURE']
const GATE = pathToFileURL(resolve('src/whatsapp-runtime/gate/aira-gate.mjs')).href
const MARKER = 'marker-7f3a91c2'
const PHONE = '1234567@s.whatsapp.net'
const LID = '12345678@lid'
const UNKNOWN = '123456@s.whatsapp.net'
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) await stop(child)
})

/** `exit`, not `close`: Node may never emit `close` for a child whose channel the parent disconnected. */
async function stop(child: ChildProcess) {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((done) => child.once('exit', done))
    child.kill('SIGKILL')
    await exited
  }
  await Promise.all([child.stdout, child.stderr].map((stream) => stream && finished(stream)))
}

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000, interval: 20 })

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => done(port))
    })
  })

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : []
  )
}

async function start() {
  const dir = tmpDir('aira-gate-')
  cpSync(fixture!, dir, { recursive: true })
  const bridge = join(dir, 'bridge.js')

  const baileys = join(dir, 'node_modules', '@whiskeysockets', 'baileys')
  rmSync(baileys, { recursive: true, force: true })
  mkdirSync(join(baileys, 'inbox'), { recursive: true })
  cpSync('tests/fixtures/whatsapp-runtime/gate-baileys.mjs', join(baileys, 'index.js'))
  cpSync('tests/fixtures/whatsapp-runtime/number-records.mjs', join(baileys, 'number-records.mjs'))
  writeFileSync(join(baileys, 'package.json'), '{"name":"@whiskeysockets/baileys","type":"module","main":"index.js"}\n')

  const session = tmpDir('aira-gate-session-')
  const home = tmpDir('aira-gate-home-')
  const port = await freePort()
  const env: Record<string, string> = { ...bridgeEnv(), HOME: home, TMPDIR: home }
  const child = spawn(
    process.execPath,
    ['--import', GATE, bridge, '--session', session, '--mode', 'bot', '--pair-json', '--port', String(port)],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }
  )
  children.push(child)
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => (output += chunk))
  const received: Record<string, unknown>[] = []
  child.on('message', (message) => received.push(message as Record<string, unknown>))
  await until(() => expect(existsSync(join(baileys, 'ready'))).toBe(true))

  const headers = { authorization: 'Bearer ' + env['HERMES_WHATSAPP_BRIDGE_TOKEN'] }
  const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers })).json()

  let seq = 0
  let barriers = 0
  /** A full list, then a load for an unused scope: its answer proves the gate has handled everything before. */
  async function barrier() {
    const requestId = `barrier-${++barriers}`
    child.send({
      type: 'load',
      requestId,
      epoch: 1,
      kind: 'dm',
      address: '1234567890123@s.whatsapp.net',
      lid: null
    })
    await until(() => expect(received.some((m) => m['requestId'] === requestId)).toBe(true))
  }
  const list = (grants: unknown[] = []) => child.send({ type: 'grants', seq: ++seq, grants })

  let batches = 0
  async function emit(messages: unknown[], type = 'notify', event = 'messages.upsert') {
    const name = `${++batches}.json`
    const path = join(baileys, 'inbox', name)
    writeFileSync(path + '.tmp', JSON.stringify({ event, type, messages }))
    renameSync(path + '.tmp', path)
    await until(() => expect(existsSync(join(baileys, name + '.done'))).toBe(true))
  }

  return {
    child,
    session,
    received,
    list,
    barrier,
    emit,
    of: (type: string) => received.filter((m) => m['type'] === type),
    /** Nothing was queued, sent, marked read or downloaded, and the bridge is alive. */
    async closed() {
      expect(await get('/health')).toMatchObject({ queueLength: 0 })
      expect(await get('/messages')).toEqual([])
      expect(existsSync(join(baileys, 'calls.log'))).toBe(false)
    },
    async noMarker() {
      await stop(child)
      expect(output).not.toContain(MARKER)
      for (const file of [...files(session), ...files(home), ...files(dir)])
        expect(readFileSync(file).includes(MARKER), file).toBe(false)
    }
  }
}

let ids = 0
const seconds = () => Math.floor(Date.now() / 1000)
const message = (remoteJid: string, content: unknown, extra: Record<string, unknown> = {}) => ({
  key: { remoteJid, fromMe: false, id: `fixture-${++ids}`, ...(extra['key'] as object) },
  message: content,
  messageTimestamp: (extra['at'] as number) ?? seconds(),
  pushName: 'Fixture',
  ...(extra['explode'] ? { explode: extra['explode'] } : {})
})
const text = { conversation: MARKER }
const image = { imageMessage: { caption: MARKER, mimetype: 'image/jpeg' } }

describe.skipIf(!fixture)('pinned bridge with the gate (set AIRA_BRIDGE_FIXTURE to run)', () => {
  it('hands over only approved plain text and reports only metadata', async () => {
    const bridge = await start()
    // Before the first list.
    await bridge.emit([message(UNKNOWN, text)])
    bridge.list()
    await bridge.barrier()
    expect(bridge.of('report')).toEqual([])

    const refused = [
      message('123456789012@g.us', image, { key: { participant: PHONE } }),
      message('status@broadcast', image, { key: { participant: PHONE } }),
      message('123456789012@broadcast', image, { key: { participant: PHONE } }),
      message(PHONE, image, { key: { fromMe: true } }),
      message('12345678901@s.whatsapp.net', text)
    ]
    await bridge.emit(refused)
    await bridge.emit([message(PHONE, text), message(PHONE, image)], 'append')
    await bridge.emit([message(PHONE, text)], 'history')
    await bridge.emit([message(PHONE, text)], 'notify', 'messaging-history.set')
    await bridge.barrier()
    expect(bridge.of('report')).toEqual([])

    await bridge.emit([message(UNKNOWN, image), message(UNKNOWN, text), message(UNKNOWN, text)])
    await bridge.barrier()
    expect(bridge.of('report')).toEqual([expect.objectContaining({ kind: 'dm', address: UNKNOWN })])
    expect(JSON.stringify(bridge.received)).not.toContain(MARKER)
    expect(bridge.of('message')).toEqual([])
    await bridge.closed()

    const cutoff = seconds() - 5
    bridge.list([{ kind: 'dm', address: PHONE, lid: LID, epoch: 4, cutoff }])
    await bridge.barrier()
    await bridge.emit([message(PHONE, text, { at: cutoff })])
    const quoted = {
      extendedTextMessage: {
        text: 'approved words',
        matchedText: 'https://example.invalid/' + MARKER,
        title: MARKER,
        description: MARKER,
        jpegThumbnail: MARKER,
        contextInfo: { stanzaId: 'q', participant: PHONE, quotedMessage: { conversation: MARKER } }
      }
    }
    const next = message(PHONE, quoted, { at: cutoff + 1 })
    await bridge.emit([next, message(PHONE, image), message(PHONE, { viewOnceMessage: { message: image } })])
    await bridge.barrier()
    expect(bridge.of('message')).toEqual([
      {
        type: 'message',
        kind: 'dm',
        chat: PHONE,
        sender: PHONE,
        mid: next.key.id,
        sentAt: cutoff + 1,
        epoch: 4,
        text: 'approved words'
      }
    ])
    expect(JSON.stringify(bridge.received)).not.toContain(MARKER)
    for (const sent of bridge.received) fromGateSchema.parse(sent)
    await bridge.closed()
    await bridge.noMarker()
  }, 60_000)

  it('stays closed and alive when the gate faults inside', async () => {
    const bridge = await start()
    bridge.list([{ kind: 'dm', address: PHONE, lid: null, epoch: 1, cutoff: 1 }])
    await bridge.barrier()
    // The gate reads these; the closed bridge never does.
    await bridge.emit([message(PHONE, text, { explode: 'messageTimestamp' })])
    await bridge.emit([message(UNKNOWN, text, { explode: 'pushName' })])
    await bridge.barrier()
    expect(bridge.of('message')).toEqual([])
    expect(bridge.of('report')).toEqual([])
    await bridge.closed()
    await bridge.emit([message(PHONE, { conversation: 'after' })])
    await bridge.barrier()
    expect(bridge.of('message')).toHaveLength(1)
    await bridge.noMarker()
  }, 60_000)

  it('names a person by both forms once the session knows them', async () => {
    const bridge = await start()
    bridge.list()
    await bridge.barrier()
    await bridge.emit([message(LID, text)])
    writeFileSync(join(bridge.session, 'lid-mapping-1234567.json'), '"12345678"')
    writeFileSync(join(bridge.session, 'lid-mapping-12345678_reverse.json'), '"1234567"')
    await bridge.emit([message(LID, text)])
    await until(() => expect(bridge.of('report')).toHaveLength(2))
    expect(bridge.of('report')[0]).not.toHaveProperty('twin')
    expect(bridge.of('report')[1]).toMatchObject({ address: LID, twin: PHONE })
    await bridge.closed()
    await bridge.noMarker()
  }, 60_000)

  it('reads what the pinned library itself stored, from the socket that it returns', async () => {
    // The real library, which only tries a closed local port.
    const session = tmpDir('aira-gate-session-')
    const script = `
      import { makeWASocket, useMultiFileAuthState } from '@whiskeysockets/baileys'
      import pino from 'pino'
      import { createGate } from ${JSON.stringify(GATE)}
      const { state } = await useMultiFileAuthState(process.argv[1])
      const logger = pino({ level: 'silent' })
      const sock = makeWASocket({ auth: state, logger, version: [2, 0, 0], waWebSocketUrl: 'ws://127.0.0.1:9' })
      sock.ev.on('connection.update', () => {})
      const sent = []
      const gate = createGate({ send: (m) => sent.push(m), monotonic: () => performance.now(), wall: () => Date.now() })
      gate.receive({ type: 'grants', seq: 1, grants: [] })
      const account = { id: '12345678901:3@s.whatsapp.net' }
      const say = async (id, remoteJid) => {
        gate.inbound('notify', { key: { remoteJid, fromMe: false, id }, messageTimestamp: 1800000000,
          message: { conversation: 'x' } }, account, sock.authState)
        await new Promise((done) => setTimeout(done, 100))
      }
      const store = sock.signalRepository.lidMapping
      await say('before', '${LID}')
      await store.storeLIDPNMappings([{ lid: '${LID}', pn: '${PHONE}' }])
      await say('after', '${LID}')
      // The phone moved to another LID. The library still answers with it for the first one.
      await store.storeLIDPNMappings([{ lid: '123456789@lid', pn: '${PHONE}' }])
      gate.receive({ type: 'grants', seq: 2, grants: [{ kind: 'dm', address: '${PHONE}', lid: '${LID}', epoch: 1, cutoff: 1 }] })
      await say('moved', '${PHONE}')
      console.log(JSON.stringify({ sent, stillNamed: await store.getPNForLID('${LID}') }))
      process.exit(0)
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, session], {
      cwd: fixture!,
      env: { ...bridgeEnv(), HOME: session, TMPDIR: session },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    children.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => (stdout += chunk))
    child.stderr?.on('data', (chunk) => (stderr += chunk))
    expect(await new Promise((done) => child.once('close', done)), stderr).toBe(0)
    const { sent, stillNamed } = JSON.parse(stdout.trim().split('\n').at(-1)!)
    const reports = sent.filter((m: { type: string }) => m.type === 'report')
    expect(reports[0]).toMatchObject({ mid: 'before', address: LID })
    expect(reports[0]).not.toHaveProperty('twin')
    expect(reports[1]).toMatchObject({ mid: 'after', address: LID, twin: PHONE })
    expect(stillNamed).toContain('1234567')
    // The pair of the grant, which its record contradicts.
    const closes = [{ address: PHONE, epoch: 1 }]
    expect(reports[2]).toMatchObject({ mid: 'moved', address: PHONE, twin: LID, conflict: true, closes })
  }, 60_000)

  it('ends before a bridge of other bytes runs', async () => {
    const dir = tmpDir('aira-gate-')
    cpSync(fixture!, dir, { recursive: true })
    const bridge = join(dir, 'bridge.js')
    writeFileSync(bridge, readFileSync(bridge, 'utf8') + '\n')
    const home = tmpDir('aira-gate-home-')
    const child = spawn(process.execPath, ['--import', GATE, bridge, '--session', home, '--port', '1'], {
      cwd: dir,
      env: { ...bridgeEnv(), HOME: home, TMPDIR: home },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    children.push(child)
    let stdout = ''
    child.stdout?.on('data', (chunk) => (stdout += chunk))
    expect(await new Promise((done) => child.once('exit', done))).toBe(1)
    expect(stdout).toBe('')
  }, 60_000)

  it('closes when the runtime is silent for ten seconds', async () => {
    const bridge = await start()
    bridge.list([{ kind: 'dm', address: PHONE, lid: null, epoch: 1, cutoff: 1 }])
    await new Promise((done) => setTimeout(done, 10_500))
    await bridge.emit([message(PHONE, text), message(UNKNOWN, text)])
    await new Promise((done) => setTimeout(done, 200))
    expect(bridge.of('message')).toEqual([])
    expect(bridge.of('report')).toEqual([])
    await bridge.closed()
    await bridge.noMarker()
  }, 60_000)

  it('keeps running, closed, after the channel closes', async () => {
    const bridge = await start()
    bridge.list([{ kind: 'dm', address: PHONE, lid: null, epoch: 1, cutoff: 1 }])
    await bridge.barrier()
    bridge.child.disconnect()
    await bridge.emit([message(PHONE, text), message(UNKNOWN, text)])
    await bridge.closed()
    expect(bridge.child.exitCode).toBeNull()
    expect(bridge.of('message')).toEqual([])
    await bridge.noMarker()
  }, 60_000)
})
