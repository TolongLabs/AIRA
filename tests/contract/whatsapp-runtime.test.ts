import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LINK_LOSS_MS } from '../../src/whatsapp/protocol.js'
import { bridgeEnv, drawCode, lineReader, startBridge } from '../../src/whatsapp-runtime/bridge.js'
import { createLinkClient, type LinkClient } from '../../src/whatsapp-runtime/client.js'
import { deleteSession, sessionAttempt, treeId } from '../../src/whatsapp-runtime/files.js'
import { createRuntime, KILL_AFTER_MS, STOP_AFTER_MS } from '../../src/whatsapp-runtime/runtime.js'
import { fakeBundle, fakeGate } from '../fixtures/whatsapp-runtime/bundle.js'
import { startCore } from '../fixtures/whatsapp-runtime/core.js'
import { syntheticCreds } from '../fixtures/whatsapp-runtime/creds.mjs'
import { tmpDir } from '../support/tmp.js'

// A session directory that cannot be synced: the files are gone, their removal is not durable.
const disk = vi.hoisted(() => ({
  failSessionSync: false,
  onSessionSync: undefined as (() => void) | undefined,
  onMarkerOpen: undefined as (() => void) | undefined,
  onSessionList: undefined as (() => void) | undefined,
  /** How many removals of session files succeed before one fails. */
  removals: undefined as number | undefined,
  /** A file that cannot be read right now. */
  unreadable: undefined as string | undefined,
  /** A file that cannot be opened right now. */
  unopenable: undefined as string | undefined,
  /** Runs as a file is read or opened. A test makes that read slow with it. */
  onRead: undefined as ((path: string) => void) | undefined
}))
const failure = () => Object.assign(new Error('EIO'), { code: 'EIO' })
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  const sessions = new Set<number>()
  const openSync = ((path: string, ...rest: [number, number?]) => {
    if (disk.unopenable !== undefined && String(path).endsWith(disk.unopenable)) throw failure()
    if (String(path).endsWith('/aira-attempt.json') && typeof rest[0] === 'number' && rest[0] & fs.constants.O_CREAT)
      disk.onMarkerOpen?.()
    disk.onRead?.(String(path))
    const fd = fs.openSync(path, ...rest)
    if (String(path).endsWith('/session')) sessions.add(fd)
    else sessions.delete(fd)
    return fd
  }) as typeof fs.openSync
  const fsyncSync = (fd: number) => {
    if (disk.failSessionSync && sessions.has(fd)) throw failure()
    if (sessions.has(fd)) disk.onSessionSync?.()
    fs.fsyncSync(fd)
  }
  const readdirSync = ((path: string, options?: { withFileTypes?: boolean }) => {
    if (options?.withFileTypes && String(path).endsWith('/session')) disk.onSessionList?.()
    return fs.readdirSync(path, options as never)
  }) as typeof fs.readdirSync
  const rmSync: typeof fs.rmSync = (path, options) => {
    if (disk.removals !== undefined && String(path).includes('/session/') && disk.removals-- === 0) {
      disk.removals = undefined
      throw failure()
    }
    fs.rmSync(path, options)
  }
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    if (disk.unreadable !== undefined && String(args[0]).endsWith(disk.unreadable)) throw failure()
    disk.onRead?.(String(args[0]))
    return fs.readFileSync(...args)
  }) as typeof fs.readFileSync
  /** A marker published by renaming over its path counts like one opened in place. */
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (String(to).endsWith('/aira-attempt.json')) disk.onMarkerOpen?.()
    fs.renameSync(from, to)
  }
  return { ...fs, openSync, fsyncSync, readdirSync, renameSync, rmSync, readFileSync }
})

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
  disk.failSessionSync = false
  disk.onSessionSync = undefined
  disk.onMarkerOpen = undefined
  disk.onSessionList = undefined
  disk.removals = undefined
  disk.unreadable = undefined
  disk.unopenable = undefined
  disk.onRead = undefined
})

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 8000, interval: 20 })

async function setup() {
  const core = await startCore()
  const bundle = fakeBundle()
  const home = tmpDir('aira-wa-session-')
  const session = join(home, 'session')
  const control = join(home, 'control')
  mkdirSync(session, { mode: 0o700 })
  mkdirSync(control)
  const events: string[] = []
  const real = createLinkClient(core.gatewayUrl, core.linkToken)
  const net = {
    down: false,
    slowMs: 0,
    dropCodes: 0,
    hold: undefined as Promise<unknown> | undefined,
    pause: undefined as Promise<unknown> | undefined,
    /** The next answer says `idle`. */
    idleOnce: false
  }
  /** Everything sent, in the order it left. */
  const wire: { type: string; connected?: boolean; account?: string }[] = []
  let held = 0
  const bundleCheck = { slowMs: 0 }
  /** Refuses a start the way a full process table does: nothing ever runs. */
  const spawn = { refuse: () => false }
  /** The next codes cannot be drawn: the encoder cannot be read from the disk. */
  const draw = { failures: 0 }
  const sessionCheck = { slowMs: 0 }
  const sent: Record<string, unknown>[] = []
  let skew = 0
  const client: LinkClient = {
    async sync(body) {
      if (net.down) return undefined
      const { connected, account } = body as { connected: boolean; account: { id: string } | null }
      wire.push({ type: 'sync', connected, ...(account ? { account: account.id } : {}) })
      const answer = await real.sync(body)
      const pause = net.pause
      if (pause) {
        // This answer is slow. The ones after it are not.
        net.pause = undefined
        held++
        await pause
      }
      const hold = net.hold
      if (hold) {
        // This answer arrives late, and nothing is answered after it.
        net.hold = undefined
        net.down = true
        held++
        await hold
      }
      if (net.slowMs) {
        // One answer that took this long to arrive, and nothing after it.
        skew += net.slowMs
        net.slowMs = 0
        net.down = true
      }
      if (net.idleOnce && answer?.desired === 'pair') {
        net.idleOnce = false
        return { ...answer, desired: 'idle' }
      }
      return answer
    },
    async event(body) {
      if (net.down) return false
      wire.push({ type: (body as { type: string }).type })
      sent.push(body as Record<string, unknown>)
      if ((body as { type: string }).type === 'code' && net.dropCodes > 0) {
        net.dropCodes--
        return false
      }
      return real.event(body)
    }
  }
  const start = (lossMs = 500, syncMs = 20, killMs = 300, gate = bundle.gate) => {
    const runtime = createRuntime({
      client,
      bridgeDir: bundle.dir,
      sessionDir: session,
      bundleId: bundle.registry.id,
      buildSha: 'unknown',
      registry: bundle.registry,
      treeId: bundle.tree,
      startBridge: (options, handlers) => {
        if (spawn.refuse()) return Promise.reject(Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' }))
        return startBridge(options, handlers)
      },
      encode: (payload) => {
        if (draw.failures-- > 0) throw failure()
        return drawCode(bundle.dir, payload)
      },
      gate,
      afterBundleCheck: () => {
        skew += bundleCheck.slowMs
        bundleCheck.slowMs = 0
      },
      monotonic: () => performance.now() + skew,
      afterSessionCheck: () => {
        skew += sessionCheck.slowMs
        sessionCheck.slowMs = 0
      },
      log: (event, reason) => events.push(reason ? `${event} ${reason}` : event),
      syncMs,
      lossMs,
      killMs
    })
    runtimes.push(runtime)
    runtime.start()
    return runtime
  }
  const bridge = () =>
    JSON.parse(readFileSync(join(control, 'started.json'), 'utf8')) as {
      pid: number
      args: string[]
      env: Record<string, string>
      pairOnly: boolean
    }
  const trigger = (name: string) => writeFileSync(join(control, 'trigger'), name)
  const state = (expected: string, reason: string | null = null) =>
    until(async () => expect(await core.view()).toMatchObject({ state: expected, reason }))
  const pair = async () => {
    await until(async () => expect((await core.view()).state).not.toBe('absent'))
    rmSync(join(control, 'started.json'), { force: true })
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
  return {
    core,
    bundle,
    session,
    control,
    events,
    sent,
    wire,
    net,
    bundleCheck,
    spawn,
    draw,
    sessionCheck,
    held: () => held,
    elapse: (ms: number) => {
      skew += ms
    },
    start,
    bridge,
    trigger,
    state,
    pair,
    ready
  }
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
    const marker = join(f.session, 'aira-attempt.json')
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ attemptId: attempt.attemptId })
    expect(statSync(marker).mode & 0o777).toBe(0o600)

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
    await until(() => expect(existsSync(join(f.control, 'trigger'))).toBe(false))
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
  }, 15_000)

  it('stops a bridge that is linked to another account', async () => {
    const f = await setup()
    f.start()
    await f.ready()
    const { pid } = f.bridge()
    writeFileSync(join(f.control, 'account'), '123456789')
    f.trigger('reconnect')
    await f.state('failed', 'wrong_account')
    await until(() => expect(gone(pid)).toBe(true))
  })

  it('reports an account before the failure of the bridge that showed it', async () => {
    const f = await setup()
    f.start(5000)
    const attempt = await f.pair()
    f.trigger('scan')
    await f.state('linked_unapproved')
    writeFileSync(join(f.control, 'mute'), '')
    writeFileSync(join(f.control, 'account'), '123456789')
    rmSync(join(f.control, 'started.json'), { force: true })
    await f.core.owner('/confirm', { attemptId: attempt.attemptId })
    await until(() => expect(f.bridge().pairOnly).toBe(false))
    let release = () => {}
    f.net.pause = new Promise<void>((resolve) => {
      release = resolve
    })
    await until(() => expect(f.held()).toBe(1))
    // A synchronization is on its way while the bridge shows another account and dies.
    f.trigger('connect-and-die')
    await until(() => expect(f.events).toContain('bridge.failed bridge_exited'))
    release()
    await f.state('failed', 'wrong_account')
  })

  it('takes the code back as soon as it was scanned, while the pairing process still runs', async () => {
    const f = await setup()
    f.start(5000)
    const { attemptId } = await f.pair()
    await until(async () => expect((await f.core.owner('/code', { attemptId })).status).toBe(200))
    f.trigger('scanned')
    await until(async () => expect((await f.core.owner('/code', { attemptId })).status).toBe(409))
    expect(gone(f.bridge().pid)).toBe(false)
  })

  it('forces a bridge at once when its watchdog ran late', async () => {
    const f = await setup()
    f.start(500, 20, 5000)
    await f.ready()
    const { pid } = f.bridge()
    f.trigger('stubborn')
    await until(() => expect(existsSync(join(f.control, 'trigger'))).toBe(false))
    f.net.down = true
    // The runtime stood still: the moment to force the bridge passed before its watchdog ran.
    f.elapse(6000)
    await vi.waitFor(() => expect(gone(pid)).toBe(true), { timeout: 1500, interval: 20 })
  })

  it('gives a late watchdog only what is left until the bridge must be gone', async () => {
    const f = await setup()
    f.start(500, 20, 5000)
    await f.ready()
    const { pid } = f.bridge()
    f.trigger('stubborn')
    await until(() => expect(existsSync(join(f.control, 'trigger'))).toBe(false))
    f.net.down = true
    f.elapse(4500)
    await vi.waitFor(() => expect(gone(pid)).toBe(true), { timeout: 2000, interval: 20 })
  })

  it('keeps the attempt open while the bundle cannot be read, and fails it only on a difference', async () => {
    for (const file of ['bridge.js', 'node_modules/qrcode-terminal/vendor/QRCode/index.js']) {
      const f = await setup()
      disk.unreadable = join(f.bundle.dir, file)
      const runtime = f.start()
      await until(async () => expect((await f.core.view()).state).toBe('prepared'))
      await f.core.owner('/pair', { expectedGeneration: 0 })
      await until(() => expect(f.events).toContain('bundle.unreadable'))
      expect((await f.core.view()).state).toBe('awaiting_scan')
      expect(existsSync(join(f.control, 'started.json'))).toBe(false)
      disk.unreadable = undefined
      await until(() => expect(f.events).toContain('bridge.started'))
      await runtime.stop()
    }
  })

  it('says connected only of the bridge that saw the account it sends', async () => {
    const f = await setup()
    f.start(1500, 300)
    await f.ready()
    const { pid } = f.bridge()
    f.net.down = true
    await new Promise((resolve) => setTimeout(resolve, 800))
    let release = () => {}
    f.net.pause = new Promise<void>((resolve) => {
      release = resolve
    })
    f.net.down = false
    await until(() => expect(f.held()).toBe(1))
    // The bridge is back before the watchdog stops it, and the slow answer still allows a new one.
    f.trigger('reconnect')
    await until(() => expect(gone(pid)).toBe(true))
    writeFileSync(join(f.control, 'account'), '123456789')
    const from = f.wire.length
    release()
    await f.state('failed', 'wrong_account')
    const other = f.wire.slice(from).filter((call) => call.connected && call.account === '1234567890')
    expect(other).toEqual([])
  })

  it('remembers a scan although the connection is gone before it could report it', async () => {
    const f = await setup()
    f.start(5000)
    const { attemptId } = await f.pair()
    await until(async () => expect((await f.core.owner('/code', { attemptId })).status).toBe(200))
    f.trigger('scanned-and-gone')
    await until(async () => expect((await f.core.owner('/code', { attemptId })).status).toBe(409))
    expect(f.wire.filter((call) => call.type === 'sync').at(-1)?.connected).toBe(true)
  })

  it('repeats an interrupted deletion before a pairing and does not end the attempt', async () => {
    for (const interrupt of [() => (disk.removals = 1), () => (disk.failSessionSync = true)]) {
      const f = await setup()
      writeFileSync(join(f.session, 'a.json'), '{}')
      writeFileSync(join(f.session, 'b.json'), '{}')
      interrupt()
      const runtime = f.start()
      await until(async () => expect((await f.core.view()).state).toBe('prepared'))
      await f.core.owner('/pair', { expectedGeneration: 0 })
      await until(() => expect(f.events).toContain('session.busy'))
      disk.failSessionSync = false
      await until(() => expect(f.events).toContain('bridge.started'))
      expect(f.sent.map((event) => event['type'])).not.toContain('failed')
      await runtime.stop()
    }
  })

  it('ends the attempt of a pairing bridge that it stopped on an idle answer', async () => {
    const f = await setup()
    f.start()
    const { attemptId } = await f.pair()
    await until(async () => expect((await f.core.owner('/code', { attemptId })).status).toBe(200))
    f.net.idleOnce = true
    await f.state('failed', 'interrupted')
  })

  it('sends no unlink confirmation while an observation of that attempt is open', async () => {
    const f = await setup()
    f.start(5000)
    await f.ready()
    await f.core.owner('/unlink', { expectedGeneration: (await f.core.view()).generation })
    let release = () => {}
    f.net.pause = new Promise<void>((resolve) => {
      release = resolve
    })
    await until(() => expect(f.held()).toBe(1))
    writeFileSync(join(f.control, 'account'), '123456789')
    f.trigger('reconnect')
    await new Promise((resolve) => setTimeout(resolve, 200))
    release()
    await until(() => expect(f.wire.map((call) => call.type)).toContain('unlinked'))
    const types = f.wire.slice(
      0,
      f.wire.findIndex((call) => call.type === 'unlinked')
    )
    expect(types.some((call) => call.account === '123456789')).toBe(true)
  })

  it('stops deleting as soon as its answer is stale, and finishes on a fresh one', async () => {
    const f = await setup()
    f.start()
    await f.ready()
    disk.onSessionList = () => {
      // Listing the directory takes six seconds, and nothing is answered after it.
      disk.onSessionList = undefined
      f.elapse(6000)
      f.net.down = true
    }
    await f.core.owner('/unlink', { expectedGeneration: (await f.core.view()).generation })
    await until(() => expect(f.events).toContain('link.stale'))
    expect(readdirSync(f.session).sort()).toEqual(['aira-attempt.json', 'creds.json'])
    expect(f.sent.map((event) => event['type'])).not.toContain('unlinked')
    f.net.down = false
    await until(() => expect(readdirSync(f.session)).toEqual([]))
  })

  it('stops the bridge when the core is silent and starts it again on an answer', async () => {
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

  it.each([
    ['missing', () => join(tmpDir(), 'aira-gate.mjs')],
    ['reviewed for another bridge', () => fakeGate('another bridge')],
    [
      'present but not the reviewed module',
      () => {
        // An empty module installs no hash check, so the closed bridge would start unobserved.
        const gate = fakeGate(readFileSync('tests/fixtures/whatsapp-runtime/fake-bridge.mjs', 'utf8'))
        writeFileSync(gate, '')
        return gate
      }
    ]
  ])('keeps the run bridge stopped when the gate is %s', async (_name, gate) => {
    const f = await setup()
    f.start(500, 20, 300, gate())
    const attempt = await f.pair()
    await until(async () => expect((await f.core.owner('/code', { attemptId: attempt.attemptId })).status).toBe(200))
    f.trigger('scan')
    await f.state('linked_unapproved')
    rmSync(join(f.control, 'started.json'))
    await f.core.owner('/confirm', { attemptId: attempt.attemptId })
    await f.state('failed', 'bundle_mismatch')
    expect(existsSync(join(f.control, 'started.json'))).toBe(false)
  })

  it('ends a run bridge before it runs when the patched bytes are not the reviewed ones', async () => {
    const f = await setup()
    const gate = fakeGate(readFileSync(join(f.bundle.dir, 'bridge.js'), 'utf8'))
    const path = join(dirname(gate), 'registry.json')
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), result: 'a'.repeat(64) }))
    f.start(500, 20, 300, gate)
    const attempt = await f.pair()
    await until(async () => expect((await f.core.owner('/code', { attemptId: attempt.attemptId })).status).toBe(200))
    f.trigger('scan')
    await f.state('linked_unapproved')
    rmSync(join(f.control, 'started.json'))
    await f.core.owner('/confirm', { attemptId: attempt.attemptId })
    await f.state('failed', 'bridge_exited')
    expect(existsSync(join(f.control, 'started.json'))).toBe(false)
  })

  it('keeps a bridge stopped when a bundle file or a package differs', async () => {
    for (const change of [
      (dir: string) => appendFileSync(join(dir, 'bridge.js'), '// changed\n'),
      (dir: string) => appendFileSync(join(dir, 'node_modules/qrcode-terminal/vendor/QRCode/index.js'), '\n'),
      (dir: string) => writeFileSync(join(dir, 'node_modules/added.js'), ''),
      (dir: string) => symlinkSync('../bridge.js', join(dir, 'node_modules/added-link'))
    ]) {
      const f = await setup()
      change(f.bundle.dir)
      const runtime = f.start()
      await until(async () => expect((await f.core.view()).state).toBe('prepared'))
      await f.core.owner('/pair', { expectedGeneration: 0 })
      await f.state('failed', 'bundle_mismatch')
      expect(existsSync(join(f.control, 'started.json'))).toBe(false)
      await runtime.stop()
    }
  })

  it('refuses to pair over anything that is not a session file, and leaves it alone', async () => {
    const f = await setup()
    writeFileSync(join(f.session, 'notes.txt'), 'kept')
    writeFileSync(join(f.session, 'old.json'), '{}')
    mkdirSync(join(f.session, 'folder.json'))
    writeFileSync(join(f.session, 'folder.json', 'inner.json'), '{}')
    symlinkSync('notes.txt', join(f.session, 'link.json'))
    f.start()
    await until(async () => expect((await f.core.view()).state).toBe('prepared'))
    await f.core.owner('/pair', { expectedGeneration: 0 })
    await f.state('failed', 'bridge_exited')
    expect(readdirSync(f.session).sort()).toEqual(['folder.json', 'link.json', 'notes.txt'])
    expect(readdirSync(join(f.session, 'folder.json'))).toEqual(['inner.json'])
  })

  it('removes the credentials on unlink even when something else is beside them', async () => {
    const f = await setup()
    f.start()
    await f.ready()
    writeFileSync(join(f.session, 'notes.txt'), 'kept')
    await f.core.owner('/unlink', { expectedGeneration: (await f.core.view()).generation })
    await until(() => expect(readdirSync(f.session)).toEqual(['notes.txt']))
  })

  it('keeps an account it saw until the core has answered it, although the bridge disconnected', async () => {
    const f = await setup()
    f.start()
    const attempt = await f.pair()
    writeFileSync(join(f.control, 'flap'), '')
    f.trigger('scan')
    await f.state('linked_unapproved')
    writeFileSync(join(f.control, 'account'), '123456789')
    await f.core.owner('/confirm', { attemptId: attempt.attemptId })
    await f.state('failed', 'wrong_account')
  })

  it('stops by itself on a second account, without any answer from the core', async () => {
    const f = await setup()
    f.start(5000)
    await f.ready()
    const { pid } = f.bridge()
    f.net.down = true
    writeFileSync(join(f.control, 'account'), '123456789')
    f.trigger('reconnect')
    await vi.waitFor(() => expect(gone(pid)).toBe(true), { timeout: 2000, interval: 20 })
    f.net.down = false
    await f.state('failed', 'wrong_account')
  })

  it('touches no session and starts no bridge on an answer that went stale during the bundle check', async () => {
    const f = await setup()
    writeFileSync(join(f.session, 'earlier.json'), '{}')
    f.bundleCheck.slowMs = 11_000
    f.start()
    await until(async () => expect((await f.core.view()).state).toBe('prepared'))
    await f.core.owner('/pair', { expectedGeneration: 0 })
    await until(() => expect(f.events).toContain('link.stale'))
    expect(f.events).not.toContain('bridge.started')
    expect(readdirSync(f.session)).toEqual(['earlier.json'])
    // The next answer is fresh.
    await until(() => expect(f.events).toContain('bridge.started'))
  })

  it('refuses a session file with a second hard link, and deletes nothing', async () => {
    const f = await setup()
    writeFileSync(join(f.session, 'creds.json'), '{}')
    linkSync(join(f.session, 'creds.json'), join(f.control, 'elsewhere'))
    writeFileSync(join(f.session, 'other.json'), '{}')
    f.start()
    await until(async () => expect((await f.core.view()).state).toBe('prepared'))
    await f.core.owner('/pair', { expectedGeneration: 0 })
    await f.state('failed', 'bridge_exited')
    expect(readdirSync(f.session).sort()).toEqual(['creds.json', 'other.json'])
    expect(f.events).not.toContain('bridge.started')
  })

  it('does not run over a hard-linked session file', async () => {
    const f = await setup()
    const first = f.start()
    await f.ready()
    await first.stop()
    rmSync(join(f.control, 'started.json'))
    linkSync(join(f.session, 'creds.json'), join(f.control, 'elsewhere'))
    f.core.advance(10_000)
    f.start()
    await f.state('failed', 'bridge_exited')
    expect(existsSync(join(f.control, 'started.json'))).toBe(false)
  })

  it('is offline as soon as the bridge says it lost the connection', async () => {
    const f = await setup()
    // The real limit: with the short one of the other tests, a busy machine stops this bridge for lack of contact.
    f.start(STOP_AFTER_MS)
    await f.ready()
    const { pid } = f.bridge()
    f.trigger('disconnect')
    await until(async () => expect(await f.core.view()).toMatchObject({ state: 'ready', online: false }))
    expect(gone(pid)).toBe(false)
    f.trigger('reconnect')
    await until(async () => expect((await f.core.view()).online).toBe(true))
  })

  it('pairs over the staging file that a killed marker write left behind', async () => {
    const f = await setup()
    writeFileSync(join(f.session, '.' + randomUUID() + '.tmp'), '{', { mode: 0o600 })
    f.start()
    await f.ready()
    expect(readdirSync(f.session).sort()).toEqual(['aira-attempt.json', 'creds.json'])
  })

  it('ends the attempt of a pairing bridge that it stopped for lack of contact', async () => {
    const f = await setup()
    f.start()
    const attempt = await f.pair()
    await until(async () => expect((await f.core.owner('/code', { attemptId: attempt.attemptId })).status).toBe(200))
    const { pid } = f.bridge()
    f.net.down = true
    await until(() => expect(gone(pid)).toBe(true))
    f.net.down = false
    await f.state('failed', 'runtime_lost')
    expect((await f.core.owner('/code', { attemptId: attempt.attemptId })).status).toBe(410)
    expect(f.events.filter((event) => event === 'bridge.started')).toHaveLength(1)
  })

  it('never delivers a queued code of a bridge that it stopped', async () => {
    const f = await setup()
    f.net.dropCodes = 1_000_000
    f.start()
    await f.pair()
    await until(() => expect(f.sent.some((event) => event['type'] === 'code')).toBe(true))
    f.net.down = true
    await until(() => expect(f.events).toContain('link.lost'))
    const before = f.sent.length
    f.net.dropCodes = 0
    f.net.down = false
    await f.state('failed', 'runtime_lost')
    expect(f.sent.slice(before).map((event) => event['type'])).not.toContain('code')
  })

  it('starts nothing when the session check used up the rest of the answer', async () => {
    const f = await setup()
    f.sessionCheck.slowMs = 11_000
    f.start()
    await until(async () => expect((await f.core.view()).state).toBe('prepared'))
    await f.core.owner('/pair', { expectedGeneration: 0 })
    await until(() => expect(f.events).toContain('link.stale'))
    expect(f.events.filter((event) => event === 'bridge.started')).toHaveLength(0)
    await until(() => expect(f.events).toContain('bridge.started'))
  })

  it('deletes no session on an answer that went stale', async () => {
    const f = await setup()
    f.start(1500)
    await f.ready()
    let release = () => {}
    f.net.hold = new Promise<void>((resolve) => {
      release = resolve
    })
    await f.core.owner('/unlink', { expectedGeneration: (await f.core.view()).generation })
    await until(() => expect(f.held()).toBe(1))
    f.elapse(1500)
    release()
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(readdirSync(f.session).sort()).toEqual(['aira-attempt.json', 'creds.json'])
    f.net.down = false
    await until(() => expect(readdirSync(f.session)).toEqual([]))
  })

  it('reports unlinked only once the deletion is on the disk', async () => {
    const f = await setup()
    f.start()
    await f.ready()
    disk.failSessionSync = true
    await f.core.owner('/unlink', { expectedGeneration: (await f.core.view()).generation })
    await until(() => expect(f.events).toContain('session.delete_failed'))
    expect(f.sent.map((event) => event['type'])).not.toContain('unlinked')
    disk.failSessionSync = false
    await until(() => expect(f.sent.map((event) => event['type'])).toContain('unlinked'))
  })

  it('sends one expiry per code, however often the code is retried', async () => {
    const f = await setup()
    f.net.dropCodes = 2
    f.start()
    const attempt = await f.pair()
    await until(async () => expect((await f.core.owner('/code', { attemptId: attempt.attemptId })).status).toBe(200))
    const codes = f.sent.filter((event) => event['type'] === 'code')
    expect(codes.length).toBeGreaterThanOrEqual(3)
    // Each send carries what is left, which only shrinks.
    const left = codes.map((event) => event['expiresInMs'] as number)
    expect(left).toEqual([...left].sort((a, b) => b - a))
    expect(left[0]).toBeLessThanOrEqual(60_000)
    expect(left.at(-1)).toBeGreaterThan(50_000)
  })

  it('counts the rest of a code on its monotonic clock, through a retry and a wall clock moved back', async () => {
    const f = await setup()
    f.net.dropCodes = 1_000_000
    f.start(200_000)
    const attempt = await f.pair()
    const codes = () => f.sent.filter((event) => event['type'] === 'code')
    await until(() => expect(codes().length).toBeGreaterThan(0))
    f.elapse(15_000)
    const wall = Date.now
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => wall() - 3_600_000)
    try {
      f.net.dropCodes = 0
      await until(async () => expect((await f.core.owner('/code', { attemptId: attempt.attemptId })).status).toBe(200))
      expect(codes().at(-1)!['expiresInMs']).toBeLessThanOrEqual(45_000)
      expect(codes().at(-1)!['expiresInMs']).toBeGreaterThan(30_000)
    } finally {
      clock.mockRestore()
    }
  })

  it('does not send a code that has already expired', async () => {
    const f = await setup()
    f.net.dropCodes = 1_000_000
    f.start(200_000)
    await f.pair()
    const codes = () => f.sent.filter((event) => event['type'] === 'code').length
    await until(() => expect(codes()).toBeGreaterThan(0))
    f.elapse(61_000)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const sent = codes()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(codes()).toBe(sent)
  })

  it('starts once when a late answer follows the watchdog over truncated credentials', async () => {
    const f = await setup()
    f.start(1500)
    await f.ready()
    const { pid } = f.bridge()
    const started = () => f.events.filter((event) => event === 'bridge.started').length
    const before = started()
    writeFileSync(join(f.session, 'creds.json'), '{')
    // Silence for most of the limit, then one request whose answer comes after the watchdog.
    f.net.down = true
    await new Promise((resolve) => setTimeout(resolve, 1100))
    let release = () => {}
    f.net.hold = new Promise<void>((resolve) => {
      release = resolve
    })
    f.net.down = false
    await until(() => expect(f.held()).toBe(1))
    await until(() => expect(gone(pid)).toBe(true))
    release()
    await until(() => expect(f.events.includes('session.unusable') || started() > before).toBe(true))
    expect(started()).toBe(before)
    expect(f.events).toContain('session.unusable')
  })

  it('reports no session once a running bridge left it unreadable for five seconds', async () => {
    const f = await setup()
    f.start(200_000)
    await f.ready()
    const creds = join(f.session, 'creds.json')
    const good = readFileSync(creds, 'utf8')
    const settle = () => new Promise((resolve) => setTimeout(resolve, 150))
    // Readable in between: the tolerance starts again.
    for (const wait of [4_000, 4_000]) {
      writeFileSync(creds, '{')
      await settle()
      f.elapse(wait)
      await settle()
      expect((await f.core.view()).state).toBe('ready')
      writeFileSync(creds, good)
      await settle()
    }
    writeFileSync(creds, '{')
    await settle()
    f.elapse(5_000)
    await f.state('unlinked', 'session_missing')
  })

  it('counts the tolerance of an incomplete session from the start of the read', async () => {
    const f = await setup()
    f.start(200_000)
    await f.ready()
    const creds = join(f.session, 'creds.json')
    let slow = true
    disk.onRead = (path) => {
      if (slow && path === creds && readdirSync(f.session).length && statSync(creds).size === 1) {
        slow = false
        f.elapse(4_000)
      }
    }
    writeFileSync(creds, '{')
    await until(() => expect(slow).toBe(false))
    await new Promise((resolve) => setTimeout(resolve, 150))
    f.elapse(1_500)
    // Well before the 3.5 seconds that would be left if the tolerance had started after the read.
    await vi.waitFor(async () => expect(await f.core.view()).toMatchObject({ reason: 'session_missing' }), {
      timeout: 2_000,
      interval: 20
    })
  })

  it('repeats an unread session no longer than five seconds from the start of the last good read', async () => {
    const session = join(tmpDir('aira-wa-known-'), 'session')
    mkdirSync(session, { mode: 0o700 })
    const attemptId = randomUUID()
    writeFileSync(join(session, 'creds.json'), JSON.stringify(syntheticCreds()), { mode: 0o600 })
    writeFileSync(join(session, 'aira-attempt.json'), JSON.stringify({ attemptId }), { mode: 0o600 })
    const bundle = fakeBundle()
    const reported: unknown[] = []
    let time = 0
    let slow = true
    disk.onRead = (path) => {
      if (slow && path.endsWith('/aira-attempt.json')) {
        slow = false
        time += 4_000
      }
    }
    const runtime = createRuntime({
      client: {
        ...createLinkClient('http://core.invalid', 'a'.repeat(64)),
        sync: async (body) => {
          reported.push((body as { session: unknown }).session)
          if (reported.length === 1) {
            // The next read fails, 5.5 seconds after the good one began.
            disk.unopenable = '/aira-attempt.json'
            time += 1_500
          }
          return undefined
        }
      },
      bridgeDir: bundle.dir,
      sessionDir: session,
      bundleId: bundle.registry.id,
      buildSha: 'unknown',
      registry: bundle.registry,
      treeId: bundle.tree,
      monotonic: () => time,
      log: () => {},
      syncMs: 10
    })
    runtimes.push(runtime)
    runtime.start()
    await until(() => expect(reported.length).toBeGreaterThan(1))
    expect(reported.slice(0, 2)).toEqual([attemptId, 'unknown'])
  })

  it('takes only a phone-number identity for an account', async () => {
    for (const [id, account] of [
      ['1234567890:7@s.whatsapp.net', '1234567890'],
      ['123456789:7@lid', undefined],
      ['123456789:7@hosted', undefined],
      ['123456789:7@x', undefined],
      ['123456789', undefined],
      ['1234567890_1:7@s.whatsapp.net', '1234567890']
    ] as const) {
      const f = await setup()
      const runtime = f.start()
      await f.pair()
      writeFileSync(join(f.control, 'identity'), id)
      f.trigger('scan')
      if (account) {
        await f.state('linked_unapproved')
        expect(await f.core.view(), id).toMatchObject({ account })
      } else {
        await f.state('failed', 'bridge_exited')
        expect(
          f.sent.map((event) => event['type']),
          id
        ).not.toContain('linked')
      }
      await runtime.stop()
    }
  }, 30_000)

  it('counts the silence from when the last answered request was sent', async () => {
    const f = await setup()
    f.start(5000)
    await f.ready()
    const { pid } = f.bridge()
    f.net.slowMs = 4500
    // Half a second is left of the five: an answer's arrival must not restart them.
    await vi.waitFor(() => expect(gone(pid)).toBe(true), { timeout: 3000, interval: 20 })
  })

  it('keeps the bridge stopped when the session directory holds anything else', async () => {
    const f = await setup()
    const runtime = f.start()
    await f.ready()
    await runtime.stop()
    rmSync(join(f.control, 'started.json'))
    mkdirSync(join(f.session, 'extra'))
    f.core.advance(10_000)
    f.start()
    await f.state('failed', 'bridge_exited')
    expect(f.events).toContain('session.refused')
    expect(existsSync(join(f.control, 'started.json'))).toBe(false)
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

describe('session files', () => {
  const marked = () => {
    const session = join(tmpDir('aira-wa-creds-'), 'session')
    mkdirSync(session, { mode: 0o700 })
    const attemptId = randomUUID()
    writeFileSync(join(session, 'aira-attempt.json'), JSON.stringify({ attemptId }), { mode: 0o600 })
    const creds = (value: unknown) => writeFileSync(join(session, 'creds.json'), JSON.stringify(value))
    return { session, attemptId, creds }
  }

  it('counts credentials only with what the library needs to log in again', () => {
    const { session, attemptId, creds } = marked()
    const good = syntheticCreds()
    creds(good)
    expect(sessionAttempt(session, false)).toBe(attemptId)
    const short = { type: 'Buffer', data: Buffer.alloc(31).toString('base64') }
    for (const bad of [
      {},
      [],
      { ...good, me: undefined },
      { ...good, me: { id: 'nobody' } },
      { ...good, noiseKey: undefined },
      { ...good, noiseKey: { private: short, public: good.noiseKey.public } },
      { ...good, signedIdentityKey: { private: good.noiseKey.private } },
      { ...good, signedPreKey: { ...good.signedPreKey, signature: short } },
      { ...good, signedPreKey: { ...good.signedPreKey, keyId: undefined } },
      { ...good, registrationId: '1' },
      { ...good, me: { id: '1@.' } },
      { ...good, me: { id: '1234567890@lid.invalid' } },
      {
        ...good,
        noiseKey: { private: { type: 'Buffer', data: good.noiseKey.private.data + '!!' }, public: good.noiseKey.public }
      },
      {
        ...good,
        noiseKey: { private: { type: 'Buffer', data: ' ' + good.noiseKey.private.data }, public: good.noiseKey.public }
      }
    ]) {
      creds(bad)
      expect(sessionAttempt(session, false), JSON.stringify(bad)).toBeNull()
    }
    // While a bridge writes the file, its presence is enough.
    writeFileSync(join(session, 'creds.json'), '{')
    expect(sessionAttempt(session, true)).toBe(attemptId)
    expect(sessionAttempt(session, false)).toBeNull()
  })

  it('removes only the staging file pattern of its own marker writes', () => {
    const { session } = marked()
    const staged = '.' + randomUUID() + '.tmp'
    const foreign = ['.notes.tmp', randomUUID() + '.tmp', '.' + randomUUID() + '.tmp.keep', '.ABC.tmp']
    for (const name of [staged, ...foreign]) writeFileSync(join(session, name), '')
    mkdirSync(join(session, '.' + randomUUID() + '.tmp'))
    deleteSession(session)
    expect(readdirSync(session)).toHaveLength(foreign.length + 1)
    expect(existsSync(join(session, staged))).toBe(false)
    const linked = '.' + randomUUID() + '.tmp'
    writeFileSync(join(session, linked), '')
    linkSync(join(session, linked), join(session, '..', 'elsewhere'))
    expect(() => deleteSession(session)).toThrow()
    expect(existsSync(join(session, linked))).toBe(true)
  })
})

describe('bundle tree id', () => {
  it('hashes one line per file and link, sorted by the bytes of the relative path', () => {
    const dir = tmpDir('aira-wa-tree-')
    mkdirSync(join(dir, 'a'))
    mkdirSync(join(dir, 'empty'))
    for (const name of ['aB', 'a/c', 'a-b']) writeFileSync(join(dir, name), name)
    symlinkSync('../aB', join(dir, 'a/link'))
    const sha = (value: string) => createHash('sha256').update(value).digest('hex')
    const lines = [`f ${sha('a-b')} a-b\n`, `f ${sha('a/c')} a/c\n`, `l ../aB a/link\n`, `f ${sha('aB')} aB\n`]
    expect(treeId(dir)).toBe(sha(lines.join('')))
  })

  it('refuses any other entry type', () => {
    const dir = tmpDir('aira-wa-tree-')
    execFileSync('mkfifo', [join(dir, 'pipe')])
    expect(() => treeId(dir)).toThrow()
  })
})

describe('bridge process boundary', () => {
  it('starts to stop after five seconds of silence and forces three later', () => {
    expect([STOP_AFTER_MS, KILL_AFTER_MS, LINK_LOSS_MS]).toEqual([5000, 3000, 10_000])
  })

  it('accepts the link credential only as it is stored, newline included', () => {
    const file = join(tmpDir('aira-wa-cred-'), 'whatsapp-link.token')
    writeFileSync(file, 'a'.repeat(64), { mode: 0o600 })
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/whatsapp-runtime/main.ts'], {
      env: {
        AIRA_LINK_URL: 'http://127.0.0.1:9',
        AIRA_LINK_TOKEN_FILE: file,
        AIRA_BRIDGE_DIR: '/nonexistent/bridge',
        AIRA_SESSION_DIR: '/nonexistent/session',
        AIRA_BUNDLE_ID: 'b'.repeat(64),
        AIRA_TREE_ID: 'c'.repeat(64)
      },
      encoding: 'utf8',
      timeout: 4000
    })
    expect(run.status).toBe(1)
    expect(run.stdout).toContain('runtime.configuration_invalid')
  })

  it('asks before each removal whether it may still delete', () => {
    const session = join(tmpDir('aira-wa-delete-'), 'session')
    mkdirSync(session, { mode: 0o700 })
    for (const name of ['a.json', 'b.json', 'c.json']) writeFileSync(join(session, name), '{}')
    expect(deleteSession(session, () => false)).toBe(false)
    let allowed = 2
    expect(deleteSession(session, () => allowed-- > 0)).toBe(false)
    expect(readdirSync(session).length).toBeGreaterThan(0)
    expect(readdirSync(session).length).toBeLessThan(3)
    expect(deleteSession(session, () => true)).toBe(true)
    expect(readdirSync(session)).toEqual([])
  })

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

  it('writes no marker when its answer went stale while the session was deleted', async () => {
    // The directory sync takes so long that the successor has taken over and may be at work already.
    for (const successor of [undefined, '{"attemptId":"successor"}\n']) {
      const f = await setup()
      writeFileSync(join(f.session, 'earlier.json'), '{}')
      const marker = join(f.session, 'aira-attempt.json')
      disk.onSessionSync = () => {
        disk.onSessionSync = undefined
        f.elapse(12_000)
        f.net.down = true
        if (successor) writeFileSync(marker, successor, { mode: 0o600 })
      }
      const runtime = f.start()
      await until(async () => expect((await f.core.view()).state).toBe('prepared'))
      await f.core.owner('/pair', { expectedGeneration: 0 })
      await until(() => expect(f.events).toContain('link.stale'))
      expect(existsSync(marker) ? readFileSync(marker, 'utf8') : undefined).toBe(successor)
      expect(f.events).not.toContain('bridge.started')
      await runtime.stop()
    }
  })

  it('never replaces a marker that appeared after its own deletion', async () => {
    const f = await setup()
    const marker = join(f.session, 'aira-attempt.json')
    const successor = '{"attemptId":"successor"}\n'
    // The pause falls between the last freshness check and the write itself.
    let found: string | undefined
    disk.onMarkerOpen = () => {
      disk.onMarkerOpen = undefined
      f.net.down = true
      writeFileSync(marker, successor, { mode: 0o600 })
      found = successor
    }
    f.start()
    await until(async () => expect((await f.core.view()).state).not.toBe('absent'))
    await f.core.owner('/pair', { expectedGeneration: 0 })
    await until(() => expect(found).toBeDefined())
    await until(() =>
      expect(f.events.some((event) => event === 'session.busy' || event === 'bridge.started')).toBe(true)
    )
    expect(readFileSync(marker, 'utf8')).toBe(successor)
    expect(f.events).not.toContain('bridge.started')
  })

  it('tells a bridge that never existed from one that ended', async () => {
    const options = { sessionDir: '/nonexistent', mode: 'pair' as const, killMs: 100, mayStart: () => true }
    let exits = 0
    await expect(
      startBridge({ ...options, bridgeDir: '/nonexistent' }, { event: () => {}, exit: () => exits++ })
    ).rejects.toThrow()
    expect(exits).toBe(0)
  })

  it('tries again after a bridge that never started, and ends no attempt', async () => {
    const f = await setup()
    let refusals = 2
    f.spawn.refuse = () => refusals-- > 0
    f.start()
    await f.ready()
    expect(f.events.filter((event) => event === 'bridge.not_started')).toHaveLength(2)
    expect(f.sent.map((event) => event['type'])).not.toContain('failed')
  })

  it('keeps the binding over a disk that does not answer, and reports no missing session', async () => {
    for (const fault of ['creds.json', 'aira-attempt.json'] as const) {
      const f = await setup()
      const runtime = f.start(200_000)
      await f.ready()
      const settle = () => new Promise((resolve) => setTimeout(resolve, 150))
      const fail = (on: boolean) => {
        const name = on ? fault : undefined
        if (fault === 'creds.json') disk.unreadable = name
        else disk.unopenable = name
      }
      // For a moment: the last attempt that was read stands.
      fail(true)
      await settle()
      expect(await f.core.view(), fault).toMatchObject({ state: 'ready', online: true })
      // For longer: nothing is known, so nothing runs, and nothing ends.
      f.elapse(6_000)
      await until(async () => expect(await f.core.view()).toMatchObject({ state: 'ready', online: false }))
      fail(false)
      await until(async () => expect(await f.core.view()).toMatchObject({ state: 'ready', online: true }))
      await runtime.stop()
      // A new runtime has read nothing yet.
      fail(true)
      f.core.advance(10_000)
      const second = f.start(200_000)
      await settle()
      expect((await f.core.view()).state, fault).toBe('ready')
      fail(false)
      await until(async () => expect(await f.core.view()).toMatchObject({ state: 'ready', online: true }))
      await second.stop()
    }
  })

  it('keeps the attempt when a code cannot be drawn for a disk error', async () => {
    const f = await setup()
    f.draw.failures = 1
    f.start()
    await f.pair()
    await until(() => expect(f.events).toContain('bundle.unreadable'))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect((await f.core.view()).state).toBe('awaiting_scan')
    expect(f.sent.map((event) => event['type'])).not.toContain('failed')
  })

  it('tells a session that is absent from one that it cannot read', () => {
    const session = join(tmpDir('aira-wa-read-'), 'session')
    mkdirSync(session, { mode: 0o700 })
    const attemptId = randomUUID()
    const creds = join(session, 'creds.json')
    const marker = join(session, 'aira-attempt.json')
    expect(sessionAttempt(session, false)).toBeNull()
    writeFileSync(creds, JSON.stringify(syntheticCreds()), { mode: 0o600 })
    expect(sessionAttempt(session, false)).toBeNull()
    writeFileSync(marker, JSON.stringify({ attemptId }), { mode: 0o600 })
    expect(sessionAttempt(session, false)).toBe(attemptId)
    for (const fault of ['creds.json', 'aira-attempt.json']) {
      disk.unreadable = fault === 'creds.json' ? fault : undefined
      disk.unopenable = fault === 'creds.json' ? undefined : fault
      expect(sessionAttempt(session, false), fault).toBe('unknown')
    }
    disk.unreadable = undefined
    disk.unopenable = undefined
    // What was really read proves it.
    writeFileSync(creds, '{')
    expect(sessionAttempt(session, false)).toBeNull()
    writeFileSync(creds, JSON.stringify(syntheticCreds()))
    rmSync(marker)
    symlinkSync(creds, marker)
    expect(sessionAttempt(session, false)).toBeNull()
  })

  it('takes an instruction without an attempt or a generation for no answer at all', async () => {
    const attemptId = randomUUID()
    const bad = [
      { desired: 'run', attemptId: null, generation: 0 },
      { desired: 'pair', attemptId: null, generation: 1 },
      { desired: 'pair', attemptId, generation: 0 },
      { desired: 'run', attemptId: null, generation: 1 }
    ]
    for (const answer of bad) {
      const server = createServer((_request, response) => response.writeHead(200).end(JSON.stringify(answer)))
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      const session = join(tmpDir('aira-wa-answer-'), 'session')
      mkdirSync(session, { mode: 0o700 })
      writeFileSync(join(session, 'kept.json'), '{}')
      const bundle = fakeBundle()
      const events: string[] = []
      let answered = 0
      const real = createLinkClient(`http://127.0.0.1:${port}`, 'a'.repeat(64))
      const runtime = createRuntime({
        client: {
          ...real,
          sync: async (body) => {
            const result = await real.sync(body)
            answered++
            return result
          }
        },
        bridgeDir: bundle.dir,
        sessionDir: session,
        bundleId: bundle.registry.id,
        buildSha: 'unknown',
        registry: bundle.registry,
        treeId: bundle.tree,
        log: (event) => events.push(event),
        syncMs: 10
      })
      runtimes.push(runtime)
      runtime.start()
      await until(() => expect(answered).toBeGreaterThan(3))
      await runtime.stop()
      server.close()
      expect(events, JSON.stringify(answer)).toEqual([])
      expect(readdirSync(session), JSON.stringify(answer)).toEqual(['kept.json'])
    }
  })
})
