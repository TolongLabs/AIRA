import { type ChildProcess, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadBundleRegistry } from '../../src/whatsapp/protocol.js'
import { bridgeEnv } from '../../src/whatsapp-runtime/bridge.js'
import { markSession, sessionAttempt, treeId } from '../../src/whatsapp-runtime/files.js'
import { startCore } from '../fixtures/whatsapp-runtime/core.js'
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

function prepare() {
  const dir = tmpDir('aira-wa-real-')
  cpSync(fixture!, dir, { recursive: true })
  const baileys = join(dir, 'node_modules', '@whiskeysockets', 'baileys')
  rmSync(baileys, { recursive: true, force: true })
  mkdirSync(baileys)
  cpSync('tests/fixtures/whatsapp-runtime/fake-baileys.mjs', join(baileys, 'index.js'))
  cpSync('tests/fixtures/whatsapp-runtime/creds.mjs', join(baileys, 'creds.mjs'))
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

describe.skipIf(!fixture)('pinned bridge behind the runtime (set AIRA_BRIDGE_FIXTURE to run)', () => {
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
