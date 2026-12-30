import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LINK_LOSS_MS, loadBundleRegistry } from '../../src/whatsapp/protocol.js'
import { bridgeEnv, lineReader } from '../../src/whatsapp-runtime/bridge.js'
import { createLinkClient, type LinkClient } from '../../src/whatsapp-runtime/client.js'
import { createRuntime } from '../../src/whatsapp-runtime/runtime.js'
import { startCore } from '../fixtures/whatsapp-runtime/core.js'
import { tmpDir } from '../support/tmp.js'

const FIXTURES = 'tests/fixtures/whatsapp-runtime'
const ENV_KEYS = [
  'HERMES_WHATSAPP_BRIDGE_TOKEN',
  'HOME',
  'WHATSAPP_ALLOWED_USERS',
  'WHATSAPP_DEBUG',
  'WHATSAPP_DM_POLICY',
  'WHATSAPP_FORWARD_OWNER_MESSAGES',
  'WHATSAPP_GROUP_ALLOWED_USERS',
  'WHATSAPP_GROUP_POLICY',
  'WHATSAPP_MODE',
  'WHATSAPP_SEND_READ_RECEIPTS'
]

const runtimes: ReturnType<typeof createRuntime>[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.stop()
  vi.unstubAllEnvs()
})

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 8000, interval: 20 })

function fakeBundle() {
  const dir = tmpDir('aira-wa-bundle-')
  cpSync(join(FIXTURES, 'fake-bridge.mjs'), join(dir, 'bridge.js'))
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n')
  const qrcode = join(dir, 'node_modules', 'qrcode-terminal', 'vendor', 'QRCode')
  mkdirSync(qrcode, { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'qrcode-terminal', 'package.json'), '{}\n')
  cpSync(join(FIXTURES, 'fake-qrcode.cjs'), join(qrcode, 'index.js'))
  writeFileSync(join(qrcode, 'QRErrorCorrectLevel.js'), 'module.exports = { L: 1 }\n')
  const hash = (name: string) =>
    createHash('sha256')
      .update(readFileSync(join(dir, name)))
      .digest('hex')
  const registry = {
    id: loadBundleRegistry().id,
    files: { 'bridge.js': hash('bridge.js'), 'package.json': hash('package.json') }
  }
  return { dir, registry }
}

async function setup() {
  const core = await startCore()
  const bundle = fakeBundle()
  const session = join(tmpDir('aira-wa-session-'), 'session')
  mkdirSync(session, { mode: 0o700 })
  const events: string[] = []
  const real = createLinkClient(core.gatewayUrl, core.linkToken)
  const net = { down: false }
  const client: LinkClient = {
    sync: (body) => (net.down ? Promise.resolve(undefined) : real.sync(body)),
    event: (body) => (net.down ? Promise.resolve(false) : real.event(body))
  }
  const start = () => {
    const runtime = createRuntime({
      client,
      bridgeDir: bundle.dir,
      sessionDir: session,
      bundleId: bundle.registry.id,
      buildSha: 'unknown',
      registry: bundle.registry,
      log: (event, reason) => events.push(reason ? `${event} ${reason}` : event),
      syncMs: 20,
      lossMs: 500,
      killMs: 300
    })
    runtimes.push(runtime)
    runtime.start()
    return runtime
  }
  const bridge = () =>
    JSON.parse(readFileSync(join(bundle.dir, 'started.json'), 'utf8')) as {
      pid: number
      args: string[]
      env: Record<string, string>
      pairOnly: boolean
    }
  const trigger = (name: string) => writeFileSync(join(bundle.dir, 'trigger'), name)
  const state = (expected: string, reason: string | null = null) =>
    until(async () => expect(await core.view()).toMatchObject({ state: expected, reason }))
  const pair = async () => {
    await until(async () => expect((await core.view()).state).not.toBe('absent'))
    rmSync(join(bundle.dir, 'started.json'), { force: true })
    let attempt = { status: 0, body: {} as Awaited<ReturnType<typeof core.view>> }
    await until(async () => {
      attempt = await core.owner('/pair', { expectedGeneration: (await core.view()).generation })
      expect(attempt.status).toBe(202)
    })
    await until(() => expect(bridge().pairOnly).toBe(true))
    return attempt.body
  }
  /** Pair, scan and confirm, then wait for the closed bridge to report itself. */
  const ready = async () => {
    const attempt = await pair()
    await until(async () => expect((await core.owner('/code', { attemptId: attempt.attemptId })).status).toBe(200))
    trigger('scan')
    await state('linked_unapproved')
    await core.owner('/confirm', { attemptId: attempt.attemptId })
    await until(async () => expect(await core.view()).toMatchObject({ state: 'ready', online: true }))
    return attempt
  }
  return { core, bundle, session, events, net, start, bridge, trigger, state, pair, ready }
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

function filesUnder(dir: string): string {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => readFileSync(path, 'latin1'))
    .join('\n')
}

describe('managed WhatsApp runtime', () => {
  it('pairs, waits for the owner, then runs a closed bridge in a clean environment', async () => {
    vi.stubEnv('WHATSAPP_ALLOWED_USERS', '*')
    vi.stubEnv('WHATSAPP_DM_POLICY', 'pairing')
    vi.stubEnv('WHATSAPP_GROUP_POLICY', 'open')
    vi.stubEnv('WHATSAPP_DEBUG', '1')
    vi.stubEnv('WHATSAPP_FORWARD_OWNER_MESSAGES', 'true')
    vi.stubEnv('NODE_OPTIONS', '--no-warnings')
    vi.stubEnv('AIRA_INHERITED_SECRET', 'sentinel-inherited')
    const f = await setup()
    f.start()
    const attempt = await f.pair()
    let drawn: Record<string, unknown> = {}
    await until(async () => {
      const response = await f.core.owner('/code', { attemptId: attempt.attemptId })
      expect(response.status).toBe(200)
      drawn = response.body
    })
    expect(drawn).toMatchObject({ size: 21, modules: expect.stringMatching(/^[01]{441}$/) })
    expect(f.bridge().args).toEqual(['--session', f.session, '--mode', 'bot', '--pair-json', '--pair-only'])

    f.trigger('scan')
    await f.state('linked_unapproved')
    expect((await f.core.view()).account).toBe('1234567890')
    const pairPid = f.bridge().pid
    expect(gone(pairPid)).toBe(true)
    await f.core.owner('/confirm', { attemptId: attempt.attemptId })
    await until(async () => expect(await f.core.view()).toMatchObject({ state: 'ready', online: true }))

    const run = f.bridge()
    expect(run.pairOnly).toBe(false)
    expect(run.args).toContain('--port')
    expect(Object.keys(run.env).sort()).toEqual(ENV_KEYS)
    expect(run.env).toMatchObject({
      WHATSAPP_MODE: 'bot',
      WHATSAPP_DM_POLICY: 'allowlist',
      WHATSAPP_ALLOWED_USERS: '',
      WHATSAPP_GROUP_POLICY: 'disabled',
      WHATSAPP_FORWARD_OWNER_MESSAGES: 'false',
      WHATSAPP_SEND_READ_RECEIPTS: 'false',
      WHATSAPP_DEBUG: 'false'
    })
    expect(run.args.join(' ')).not.toContain(run.env['HERMES_WHATSAPP_BRIDGE_TOKEN'])

    const written = f.core.logs.join('\n') + f.events.join('\n') + filesUnder(f.core.root)
    expect(written).not.toContain('sentinel')
    expect(written).not.toContain('1234567@')
    expect(written).not.toContain('placeholder-pairing-payload')
    expect(written).not.toContain(drawn['modules'])
    expect(f.events).toEqual(['bridge.started', 'bridge.linked', 'bridge.started'])

    await runtimes[0]!.stop()
    expect(gone(run.pid)).toBe(true)
  })

  it('starts the bridge again after its own restart only while the core says ready', async () => {
    const f = await setup()
    const first = f.start()
    await f.ready()
    await first.stop()
    const pid = f.bridge().pid
    f.core.advance(10_000)
    f.start()
    await until(() => expect(f.bridge().pid).not.toBe(pid))
    await until(async () => expect((await f.core.view()).online).toBe(true))
    expect(f.bridge().pairOnly).toBe(false)
  })

  it('stops the bridge and deletes the session when the attempt expires', async () => {
    const f = await setup()
    f.start()
    await f.pair()
    const { pid } = f.bridge()
    writeFileSync(join(f.session, 'partial.json'), '{}')
    f.core.advance(181_000)
    await f.state('expired', 'timeout')
    await until(() => expect(gone(pid)).toBe(true))
    await until(() => expect(readdirSync(f.session)).toEqual([]))
    await until(() => expect(f.events).toContain('session.deleted'))
  })

  it('stops a bridge that ignores SIGTERM when the owner cancels', async () => {
    const f = await setup()
    f.start()
    const attempt = await f.pair()
    const { pid } = f.bridge()
    f.trigger('stubborn')
    await until(() => expect(existsSync(join(f.bundle.dir, 'trigger'))).toBe(false))
    await f.core.owner('/cancel', { attemptId: attempt.attemptId })
    await until(() => expect(gone(pid)).toBe(true))
    await f.state('cancelled', 'owner_cancelled')
  })

  it('reports a crash, a passkey demand and a logout, and does not restart', async () => {
    for (const [trigger, reason] of [
      ['crash', 'bridge_exited'],
      ['passkey', 'passkey_required'],
      ['logout', 'logged_out']
    ] as const) {
      const f = await setup()
      const runtime = f.start()
      if (trigger === 'passkey') await f.ready()
      else await f.pair()
      const { pid } = f.bridge()
      f.trigger(trigger)
      await f.state('failed', reason)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(f.bridge().pid).toBe(pid)
      await runtime.stop()
    }
  })

  it('stops a bridge that is linked to another account', async () => {
    const f = await setup()
    f.start()
    await f.ready()
    const { pid } = f.bridge()
    writeFileSync(join(f.bundle.dir, 'account'), '123456789')
    f.trigger('reconnect')
    await f.state('failed', 'wrong_account')
    await until(() => expect(gone(pid)).toBe(true))
  })

  it('stops the bridge when the core is silent and starts it again on an answer', async () => {
    expect(LINK_LOSS_MS).toBe(10_000)
    const f = await setup()
    f.start()
    await f.ready()
    const { pid } = f.bridge()
    f.net.down = true
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(gone(pid)).toBe(false)
    await until(() => expect(gone(pid)).toBe(true))
    expect(f.events).toContain('link.lost')
    f.net.down = false
    await until(() => expect(f.bridge().pid).not.toBe(pid))
    await until(async () => expect((await f.core.view()).online).toBe(true))
  })

  it('keeps a bridge with a modified bundle file stopped', async () => {
    const f = await setup()
    appendFileSync(join(f.bundle.dir, 'bridge.js'), '// changed\n')
    f.start()
    await until(async () => expect((await f.core.view()).state).toBe('prepared'))
    await f.core.owner('/pair', { expectedGeneration: 0 })
    await f.state('failed', 'bundle_mismatch')
    expect(existsSync(join(f.bundle.dir, 'started.json'))).toBe(false)
  })

  it('keeps the bridge stopped when the session directory holds anything else', async () => {
    const f = await setup()
    const runtime = f.start()
    await f.ready()
    await runtime.stop()
    rmSync(join(f.bundle.dir, 'started.json'))
    mkdirSync(join(f.session, 'extra'))
    f.core.advance(10_000)
    f.start()
    await f.state('failed', 'bridge_exited')
    expect(f.events).toContain('session.refused')
    expect(existsSync(join(f.bundle.dir, 'started.json'))).toBe(false)
  })

  it('reports a missing session, and deletes the session on unlink', async () => {
    const f = await setup()
    const first = f.start()
    await f.ready()
    await first.stop()
    rmSync(join(f.session, 'creds.json'))
    f.core.advance(10_000)
    f.start()
    await f.state('unlinked', 'session_missing')

    await f.ready()
    const { pid } = f.bridge()
    await f.core.owner('/unlink', { expectedGeneration: (await f.core.view()).generation })
    await until(() => expect(gone(pid)).toBe(true))
    await until(() => expect(readdirSync(f.session)).toEqual([]))
    await f.state('unlinked', 'owner_cancelled')
  })
})

describe('bridge process boundary', () => {
  it('stops at start-up on a missing setting and names no value', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/whatsapp-runtime/main.ts'], {
      env: { AIRA_LINK_TOKEN_FILE: '/nonexistent/sentinel-path' },
      encoding: 'utf8'
    })
    expect(run.status).toBe(1)
    expect(run.stdout).toContain('runtime.configuration_invalid')
    expect(run.stdout + run.stderr).not.toContain('sentinel-path')
  })

  it('drops an over-long line whole and reads the next one', () => {
    const lines: string[] = []
    const read = lineReader((line) => lines.push(line), 8)
    for (const chunk of ['one\ntw', 'o\n0123456789', 'abc', 'def\nok\n', 'tail']) read(chunk)
    expect(lines).toEqual(['one', 'two', 'ok'])
  })

  it('builds the child environment from nothing, with a new token each start', () => {
    expect(Object.keys(bridgeEnv()).sort()).toEqual(ENV_KEYS)
    expect(bridgeEnv()['HERMES_WHATSAPP_BRIDGE_TOKEN']).not.toBe(bridgeEnv()['HERMES_WHATSAPP_BRIDGE_TOKEN'])
  })
})
