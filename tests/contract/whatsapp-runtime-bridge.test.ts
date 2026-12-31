import { type ChildProcess, spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { activationRevision } from '../../src/character/revision.js'
import { loadBundleRegistry } from '../../src/whatsapp/protocol.js'
import { bridgeEnv } from '../../src/whatsapp-runtime/bridge.js'
import { markSession, sessionAttempt, treeId } from '../../src/whatsapp-runtime/files.js'
import { startCore } from '../fixtures/whatsapp-runtime/core.js'
import { queueModel } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'

// The real pinned bridge.js over a fake Baileys, started by the real entry point. It needs a prepared bundle
// directory with its packages: AIRA_BRIDGE_FIXTURE=<dir>. The upstream files are never part of this repository.
const fixture = process.env['AIRA_BRIDGE_FIXTURE']
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const closed = new Promise((resolve) => child.once('close', resolve))
    child.kill('SIGTERM')
    await closed
  }
})

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 30_000, interval: 50 })

function prepare(fake = 'fake-baileys.mjs') {
  const dir = tmpDir('aira-wa-real-')
  cpSync(fixture!, dir, { recursive: true })
  const baileys = join(dir, 'node_modules', '@whiskeysockets', 'baileys')
  rmSync(baileys, { recursive: true, force: true })
  mkdirSync(baileys)
  cpSync(join('tests/fixtures/whatsapp-runtime', fake), join(baileys, 'index.js'))
  cpSync('tests/fixtures/whatsapp-runtime/creds.mjs', join(baileys, 'creds.mjs'))
  cpSync('tests/fixtures/whatsapp-runtime/number-records.mjs', join(baileys, 'number-records.mjs'))
  writeFileSync(join(baileys, 'package.json'), '{"name":"@whiskeysockets/baileys","type":"module","main":"index.js"}\n')
  const home = tmpDir('aira-wa-home-')
  const session = join(home, 'session')
  const control = join(home, 'control')
  mkdirSync(session, { mode: 0o700 })
  mkdirSync(control)
  const read = (name: string) => (existsSync(join(control, name)) ? readFileSync(join(control, name), 'utf8') : '')
  const started = () => JSON.parse(read('started.json')) as { args: string[]; env: Record<string, string> }
  return { dir, home, session, control, read, started }
}

async function queue(started: { args: string[]; env: Record<string, string> }) {
  const port = started.args[started.args.indexOf('--port') + 1]
  const headers = { authorization: 'Bearer ' + started.env['HERMES_WHATSAPP_BRIDGE_TOKEN'] }
  const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers })).json()
  return { health: await get('/health'), messages: await get('/messages') }
}

/** The real entry point, as the container starts it. */
function startEntry(core: Awaited<ReturnType<typeof startCore>>, bundle: ReturnType<typeof prepare>) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/whatsapp-runtime/main.ts'], {
    env: {
      AIRA_LINK_URL: core.gatewayUrl,
      AIRA_LINK_TOKEN_FILE: core.linkTokenPath,
      AIRA_BRIDGE_DIR: bundle.dir,
      AIRA_SESSION_DIR: bundle.session,
      AIRA_TREE_ID: treeId(bundle.dir),
      TMPDIR: bundle.home,
      AIRA_BUNDLE_ID: loadBundleRegistry().id,
      AIRA_BUILD_SHA: 'unknown'
    }
  })
  children.push(child)
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk))
  return () => output
}

describe.skipIf(!fixture)('pinned bridge behind the runtime (set AIRA_BRIDGE_FIXTURE to run)', () => {
  it('asks, waits for approval, replies once to a new message and is silent after a revoke', async () => {
    const model = queueModel([{ text: 'fixture reply' }])
    const core = await startCore({ model })
    const bundle = prepare('access-baileys.mjs')
    const output = startEntry(core, bundle)
    const chat = '1234567@s.whatsapp.net'
    const marker = 'marker-9a1f22c4'
    const seconds = () => Math.floor(Date.now() / 1000)
    const message = (text: string, id: string, at = seconds()) => ({
      key: { remoteJid: chat, fromMe: false, id },
      message: { conversation: text },
      messageTimestamp: at,
      pushName: 'Fixture'
    })
    const emit = async (...messages: unknown[]) => {
      const path = join(bundle.control, 'inbox.json')
      writeFileSync(path + '.tmp', JSON.stringify({ type: 'notify', messages }))
      renameSync(path + '.tmp', path)
      await until(() => expect(existsSync(path)).toBe(false))
    }
    const sent = () => bundle.read('sent.log').split('\n').filter(Boolean)
    const pause = () => new Promise((done) => setTimeout(done, 1000))

    await until(async () => expect((await core.view()).state).toBe('prepared'))
    const attempt = (await core.owner('/pair', { expectedGeneration: 0 })).body
    await until(async () => expect((await core.view()).state).toBe('linked_unapproved'))
    await core.owner('/confirm', { attemptId: attempt.attemptId })
    await until(async () => expect(await core.view()).toMatchObject({ state: 'ready', online: true }))

    const early = message(marker, 'fixture-early')
    await emit(early)
    await until(async () => expect((await core.access()).body.requests).toHaveLength(1))
    expect(core.app.storage.read((db) => db.prepare('SELECT * FROM chat').all())).toEqual([])
    const listed = (await core.access()).body
    const request = listed.requests[0]!
    const pack = [...core.app.packs().packs.values()][0]!
    const approved = await core.access(`/${request.requestId}/approve`, {
      nonce: request.nonce,
      policyRevision: listed.policyRevision,
      character: pack.id,
      characterRevision: activationRevision(pack)
    })
    expect(approved).toMatchObject({ status: 200, body: { state: 'active' } })
    const cutoff = core.app.storage.read((db) => db.prepare('SELECT cutoff FROM access_scope').pluck().get()) as number
    await until(() => expect(seconds()).toBeGreaterThan(cutoff))

    await emit(early)
    await pause()
    expect(model.requests).toEqual([])
    expect(sent()).toEqual([])

    await emit(message('a new question', 'fixture-new'))
    await until(() => expect(sent()).toHaveLength(1))
    expect(JSON.parse(sent()[0]!)).toEqual({ chatId: chat, message: 'Fixture reply' })
    await emit(message('a new question', 'fixture-new'))
    await pause()
    expect(sent()).toHaveLength(1)
    expect(model.requests).toHaveLength(1)

    const now = (await core.access()).body
    const revoke = await core.access(`/${request.requestId}/revoke`, {
      nonce: now.requests[0]!.nonce,
      policyRevision: now.policyRevision
    })
    expect(revoke.status).toBe(200)
    await emit(message(marker, 'fixture-after'))
    await pause()
    expect(sent()).toHaveLength(1)
    expect(model.requests).toHaveLength(1)

    // The pinned bridge stayed closed: no download, receipt, read mark or typing sign.
    expect(bundle.read('calls.log')).toBe('')
    for (const secret of [marker, chat, 'fixture-new', 'a new question', 'Fixture reply'])
      expect(output() + core.logs.join('\n')).not.toContain(secret)
    for (const dir of [core.root, bundle.home, bundle.session, bundle.dir])
      for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
        const path = join(dir, name)
        if (statSync(path).isFile()) expect(readFileSync(path).includes(marker), path).toBe(false)
      }
  }, 90_000)

  it('answers one mention in an approved group, and nothing after the account is removed', async () => {
    const model = queueModel([{ text: 'fixture reply' }])
    const core = await startCore({ model })
    const bundle = prepare('access-baileys.mjs')
    const output = startEntry(core, bundle)
    const group = '123456789012@g.us'
    const member = '1234567@s.whatsapp.net'
    const own = '1234567890@s.whatsapp.net'
    const marker = 'marker-2b7e0d55'
    const seconds = () => Math.floor(Date.now() / 1000)
    writeFileSync(
      join(bundle.control, 'group.json'),
      JSON.stringify({ subject: 'Sample Group', members: [own, member] })
    )
    let ids = 0
    const emit = async (type: string, ...messages: unknown[]) => {
      const path = join(bundle.control, 'inbox.json')
      writeFileSync(path + '.tmp', JSON.stringify({ type, messages }))
      renameSync(path + '.tmp', path)
      await until(() => expect(existsSync(path)).toBe(false))
    }
    const key = () => ({ remoteJid: group, participant: member, fromMe: false, id: `group-${++ids}` })
    const message = (content: unknown) => ({ key: key(), message: content, messageTimestamp: seconds() })
    const mention = (text: string) => message({ extendedTextMessage: { text, contextInfo: { mentionedJid: [own] } } })
    /** As the pinned library hands a group notice over. */
    const notice = (stub: number) =>
      emit('append', {
        key: key(),
        messageTimestamp: seconds(),
        messageStubType: stub,
        messageStubParameters: [JSON.stringify({ id: own })]
      })
    const sent = () => bundle.read('sent.log').split('\n').filter(Boolean)
    const pause = () => new Promise((done) => setTimeout(done, 1000))

    await until(async () => expect((await core.view()).state).toBe('prepared'))
    const attempt = (await core.owner('/pair', { expectedGeneration: 0 })).body
    await until(async () => expect((await core.view()).state).toBe('linked_unapproved'))
    await core.owner('/confirm', { attemptId: attempt.attemptId })
    await until(async () => expect(await core.view()).toMatchObject({ state: 'ready', online: true }))

    await notice(27)
    await emit('notify', message({ conversation: marker }))
    await until(async () => expect((await core.access()).body.requests).toHaveLength(1))
    const listed = (await core.access()).body
    const request = listed.requests[0]!
    expect(request).toMatchObject({ kind: 'group', identity: { name: 'Sample Group', address: group } })
    const pack = [...core.app.packs().packs.values()][0]!
    const approved = await core.access(`/${request.requestId}/approve`, {
      nonce: request.nonce,
      policyRevision: listed.policyRevision,
      character: pack.id,
      characterRevision: activationRevision(pack)
    })
    expect(approved).toMatchObject({ status: 200, body: { state: 'active' } })
    const cutoff = core.app.storage.read((db) => db.prepare('SELECT cutoff FROM access_scope').pluck().get()) as number
    await until(() => expect(seconds()).toBeGreaterThan(cutoff))

    await emit('notify', message({ conversation: marker }))
    await pause()
    expect(model.requests).toEqual([])
    expect(sent()).toEqual([])

    await emit('notify', mention('a new question'))
    await until(() => expect(sent()).toHaveLength(1))
    expect(JSON.parse(sent()[0]!)).toEqual({ chatId: group, message: 'Fixture reply' })

    await notice(28)
    await until(async () => expect((await core.access()).body.requests[0]!.state).toBe('revoked'))
    await emit('notify', mention(marker))
    await pause()
    expect(sent()).toHaveLength(1)
    expect(model.requests).toHaveLength(1)

    // The membership was asked of the bridge's own route, and the bridge stayed closed otherwise.
    expect(bundle.read('lookups.log')).toContain('group')
    expect(bundle.read('calls.log')).toBe('')
    for (const secret of [marker, group, 'Sample Group', 'a new question', 'Fixture reply'])
      expect(output() + core.logs.join('\n')).not.toContain(secret)
    for (const dir of [core.root, bundle.home, bundle.session, bundle.dir])
      for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
        const path = join(dir, name)
        if (statSync(path).isFile()) expect(readFileSync(path).includes(marker), path).toBe(false)
      }
  }, 90_000)

  it('pairs, then rejects unknown, group, status and self messages without a download or a send', async () => {
    const core = await startCore()
    const bundle = prepare()
    let output = ''
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/whatsapp-runtime/main.ts'], {
      env: {
        AIRA_LINK_URL: core.gatewayUrl,
        AIRA_LINK_TOKEN_FILE: core.linkTokenPath,
        AIRA_BRIDGE_DIR: bundle.dir,
        AIRA_SESSION_DIR: bundle.session,
        AIRA_TREE_ID: treeId(bundle.dir),
        TMPDIR: bundle.home,
        AIRA_BUNDLE_ID: loadBundleRegistry().id,
        AIRA_BUILD_SHA: 'unknown',
        WHATSAPP_ALLOWED_USERS: '*',
        WHATSAPP_DM_POLICY: 'pairing',
        WHATSAPP_GROUP_POLICY: 'open',
        WHATSAPP_DEBUG: '1'
      }
    })
    children.push(child)
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk))

    await until(async () => expect((await core.view()).state).toBe('prepared'))
    const attempt = (await core.owner('/pair', { expectedGeneration: 0 })).body
    let code: Record<string, unknown> = {}
    await until(async () => {
      const response = await core.owner('/code', { attemptId: attempt.attemptId })
      expect(response.status).toBe(200)
      code = response.body
    })
    const size = code['size'] as number
    expect((size - 17) % 4).toBe(0)
    expect(code['modules']).toMatch(new RegExp(`^[01]{${size * size}}$`))
    writeFileSync(join(bundle.control, 'scan'), '')
    await until(async () => expect((await core.view()).state).toBe('linked_unapproved'))
    // The same messages were offered while pairing.
    expect(existsSync(join(bundle.control, 'offered-pair'))).toBe(true)
    expect(bundle.read('calls.log')).toBe('')
    expect(readdirSync(bundle.session).sort()).toEqual(['aira-attempt.json', 'creds.json'])
    await core.owner('/confirm', { attemptId: attempt.attemptId })
    await until(async () => expect(await core.view()).toMatchObject({ state: 'ready', online: true }))
    await until(() => expect(existsSync(join(bundle.control, 'offered-run'))).toBe(true))

    expect(await queue(bundle.started())).toMatchObject({ health: { queueLength: 0 }, messages: [] })
    expect(bundle.read('calls.log')).toBe('')
    expect(readdirSync(bundle.session).sort()).toEqual(['aira-attempt.json', 'creds.json'])
    // The bridge's media caches live under its home: nothing was stored there.
    expect(existsSync(join(bundle.home, '.hermes'))).toBe(false)
    for (const secret of ['sentinel', '12345678', core.linkToken, 'placeholder', code['modules'] as string])
      expect(output + core.logs.join('\n')).not.toContain(secret)
    expect(output).toContain('bridge.linked')
  }, 60_000)

  it('accepts as usable what the pinned library itself writes', async () => {
    const lib = join(fixture!, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Utils')
    const { initAuthCreds } = await import(join(lib, 'auth-utils.js'))
    const { BufferJSON } = await import(join(lib, 'generics.js'))
    const session = join(tmpDir('aira-wa-creds-'), 'session')
    mkdirSync(session, { mode: 0o700 })
    // Generated here, never printed, and removed with the directory: these are not an account's keys.
    const creds = { ...initAuthCreds(), me: { id: '1234567890:1@s.whatsapp.net' } }
    writeFileSync(join(session, 'creds.json'), JSON.stringify(creds, BufferJSON.replacer))
    const attemptId = '00000000-0000-4000-8000-000000000000'
    markSession(session, attemptId)
    expect(sessionAttempt(session, false)).toBe(attemptId)
  })

  it.each(['pair', 'run'])(
    'is a real check: the same messages reach an open bridge in the %s phase',
    async (phase) => {
      const bundle = prepare()
      if (phase === 'pair') writeFileSync(join(bundle.control, 'scan'), '')
      const mode = phase === 'pair' ? ['--pair-only', '--pair-json'] : ['--port', '0']
      const args = [join(bundle.dir, 'bridge.js'), '--session', bundle.session, '--mode', 'bot', ...mode]
      const child = spawn(process.execPath, args, {
        cwd: bundle.dir,
        stdio: 'ignore',
        env: { ...bridgeEnv(), HOME: bundle.home, WHATSAPP_ALLOWED_USERS: '*', WHATSAPP_DM_POLICY: 'open' }
      })
      children.push(child)
      await until(() => expect(bundle.read('calls.log')).toContain('download'))
    },
    60_000
  )
})
