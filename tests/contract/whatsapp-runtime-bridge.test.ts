import { type ChildProcess, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadBundleRegistry } from '../../src/whatsapp/protocol.js'
import { bridgeEnv } from '../../src/whatsapp-runtime/bridge.js'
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
  writeFileSync(join(baileys, 'package.json'), '{"name":"@whiskeysockets/baileys","type":"module","main":"index.js"}\n')
  const read = (name: string) => (existsSync(join(baileys, name)) ? readFileSync(join(baileys, name), 'utf8') : '')
  const started = () => JSON.parse(read('started.json')) as { args: string[]; env: Record<string, string> }
  return { dir, baileys, read, started }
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
    const session = join(tmpDir('aira-wa-session-'), 'session')
    let output = ''
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/whatsapp-runtime/main.ts'], {
      env: {
        AIRA_LINK_URL: core.gatewayUrl,
        AIRA_LINK_TOKEN_FILE: core.linkTokenPath,
        AIRA_BRIDGE_DIR: bundle.dir,
        AIRA_SESSION_DIR: session,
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
    writeFileSync(join(bundle.baileys, 'scan'), '')
    await until(async () => expect((await core.view()).state).toBe('linked_unapproved'))
    await core.owner('/confirm', { attemptId: attempt.attemptId })
    await until(async () => expect(await core.view()).toMatchObject({ state: 'ready', online: true }))
    await until(() => expect(existsSync(join(bundle.baileys, 'offered'))).toBe(true))

    expect(await queue(bundle.started())).toMatchObject({ health: { queueLength: 0 }, messages: [] })
    expect(bundle.read('calls.log')).toBe('')
    for (const secret of ['sentinel', '12345678', core.linkToken, 'placeholder', code['modules'] as string])
      expect(output + core.logs.join('\n')).not.toContain(secret)
    expect(output).toContain('bridge.linked')
  }, 60_000)

  it('is a real check: the same messages reach an open bridge', async () => {
    const bundle = prepare()
    const session = tmpDir('aira-wa-open-')
    const child = spawn(
      process.execPath,
      [join(bundle.dir, 'bridge.js'), '--session', session, '--mode', 'bot', '--port', '0'],
      {
        cwd: bundle.dir,
        stdio: 'ignore',
        env: { ...bridgeEnv(), WHATSAPP_ALLOWED_USERS: '*', WHATSAPP_DM_POLICY: 'open' }
      }
    )
    children.push(child)
    await until(() => expect(bundle.read('calls.log')).toContain('download'))
  }, 60_000)
})
