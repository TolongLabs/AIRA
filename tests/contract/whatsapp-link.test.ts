import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, cpSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type App, createApp } from '../../src/app.js'
import { createLogger } from '../../src/records/logger.js'
import { createWhatsAppLink, LinkError, type WhatsAppLink } from '../../src/whatsapp/link.js'
import { loadBundleRegistry } from '../../src/whatsapp/protocol.js'
import { queueModel, startApp } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

// Invented values only: no scannable payload and no real account.
const ACCOUNT = '1234567890'
const OTHER = '123456789'
const MODULES = '10'.repeat(220) + '1'
const BUILD = 'unknown'
const bundleId = loadBundleRegistry().id
const UNAVAILABLE = [503, 'whatsapp_unavailable']

// A directory that cannot be synced: the rename has happened, its durability is unknown.
const disk = vi.hoisted(() => ({
  failDirectorySync: false,
  published: [] as string[],
  failOpen: 0,
  failed: false,
  onOpen: undefined as ((path: string) => void) | undefined
}))
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  const fsyncSync = (fd: number) => {
    if (disk.failDirectorySync && fs.fstatSync(fd).isDirectory()) throw new Error('EIO')
    fs.fsyncSync(fd)
  }
  const renameSync: typeof fs.renameSync = (from, to) => {
    const record = String(to).endsWith('whatsapp.json') ? fs.readFileSync(from, 'utf8') : undefined
    fs.renameSync(from, to)
    if (record !== undefined) disk.published.push(JSON.parse(record).state)
  }
  /** `failOpen` counts down over opens of standalone files; the one that reaches zero fails as a disk would. */
  const openSync = ((path: string, ...rest: [number, number?]) => {
    disk.onOpen?.(String(path))
    if (disk.failOpen > 0 && String(path).includes('/standalone/') && --disk.failOpen === 0) {
      disk.failed = true
      throw Object.assign(new Error('EIO'), { code: 'EIO' })
    }
    return fs.openSync(path, ...rest)
  }) as typeof fs.openSync
  return { ...fs, fsyncSync, renameSync, openSync }
})

const apps: App[] = []
const logs: string[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  logs.splice(0)
  disk.failDirectorySync = false
  disk.failOpen = 0
  disk.onOpen = undefined
})

function clock() {
  // Each core starts ten seconds before the first request, past its start-up wait.
  let at = Date.parse('2029-12-31T23:59:50.000Z')
  return {
    now: () => new Date(at),
    monotonic: () => at,
    advance: (ms: number) => (at += ms)
  }
}

/** An account as a bridge reports it: with the attempt and generation of that bridge. */
const observed = (id: string, attemptId: unknown, generation = 1) => ({ id, attemptId, generation })

let seq = 0
function syncBody(runtimeId: string, over: Record<string, unknown> = {}) {
  const account = typeof over['account'] === 'string' ? observed(over['account'], over['session']) : over['account']
  return {
    schemaVersion: 3,
    runtimeId,
    seq: ++seq,
    bundleId,
    buildSha: BUILD,
    phase: 'idle',
    session: null,
    account: null,
    connected: false,
    attemptId: null,
    generation: null,
    capabilities: ['admission'],
    ...over,
    ...(account === undefined ? {} : { account })
  }
}

/** A binding as grants are keyed: all three fields. */
const bound = (account: string, generation: number) => ({
  installationId: expect.stringMatching(/^[0-9a-f]{32}$/),
  account,
  generation
})

function setup(root = tmpDir('aira-wa-'), time = clock(), hermes = { active: false }) {
  const invalidated: { installationId: string; account: string; generation: number }[] = []
  const grants = { fail: false }
  const link = createWhatsAppLink({
    dataRoot: root,
    bundleId,
    buildSha: BUILD,
    now: time.now,
    monotonic: time.monotonic,
    hermesActive: () => hermes.active,
    onBindingInvalidated: (binding) => {
      if (grants.fail) throw new Error('grants unavailable')
      invalidated.push({ ...binding })
    }
  })
  time.advance(10_000)
  const runtimeId = randomUUID()
  // The runtime reports the session of the latest attempt unless a test says otherwise, also over a damaged file.
  let known: string | null = null
  let generation = 0
  const attempted = (): string | null => {
    try {
      const view = link.view()
      known = view.attemptId
      generation = view.generation
    } catch {
      // The runtime keeps what it knew.
    }
    return known
  }
  const sync = (over: Record<string, unknown> = {}, id = runtimeId) => {
    const session = attempted()
    // A runtime that reports a bridge names its attempt.
    const named = over['phase'] === 'pairing' || over['phase'] === 'running'
    const bridge = named ? { attemptId: known, generation } : {}
    const account = typeof over['account'] === 'string' ? { account: observed(over['account'], known, generation) } : {}
    return link.sync(syncBody(id, { session, ...bridge, ...over, ...account }))
  }
  /** A sync from a connected bridge. */
  const connected = (account = ACCOUNT) => sync({ phase: 'running', account, connected: true })
  const ahead = (ms: number) => new Date(time.now().getTime() + ms).toISOString()
  let ordinal = 0
  const send = (body: Record<string, unknown>, at = link.view()) =>
    link.event({
      schemaVersion: 3,
      runtimeId,
      attemptId: at.attemptId,
      generation: at.generation,
      ...(body['type'] === 'code' ? { ordinal: ++ordinal } : {}),
      ...body
    })
  const pair = () => {
    sync()
    const attempt = link.pair({ expectedGeneration: link.view().generation })
    known = attempt.attemptId
    // Its bridge starts and reports itself.
    sync({ phase: 'pairing' })
    return attempt
  }
  const linked = (account = ACCOUNT) => {
    const attempt = pair()
    send({ type: 'linked', account })
    return attempt.attemptId!
  }
  const ready = (account = ACCOUNT) => link.confirm({ attemptId: linked(account) })
  return { root, time, link, invalidated, grants, runtimeId, sync, connected, ahead, send, pair, linked, ready }
}

type Fixture = ReturnType<typeof setup>

function refusal(run: () => unknown): [number, string] {
  try {
    run()
  } catch (error) {
    if (error instanceof LinkError) return [error.status, error.code]
    throw error
  }
  throw new Error('expected a refusal')
}

interface Stored {
  generation: number
  binding: { installationId: string; account: string; generation: number }
}

const stored = (root: string) => readFileSync(join(root, 'standalone', 'whatsapp.json'), 'utf8')
const restart = (root: string, time = clock()) =>
  createWhatsAppLink({ dataRoot: root, bundleId, buildSha: BUILD, now: time.now, monotonic: time.monotonic })

describe('managed WhatsApp pairing states', () => {
  it('remembers the order of every runtime, whatever another one sends in between', () => {
    const { link, time, runtimeId, ready, sync } = setup()
    const { attemptId } = ready()
    const late = syncBody(runtimeId, { session: null })
    expect(sync().desired).toBe('run')
    expect(refusal(() => link.sync(syncBody(randomUUID())))).toEqual([409, 'runtime_conflict'])
    expect(refusal(() => link.sync(late))).toEqual([409, 'stale_event'])
    expect(link.view()).toMatchObject({ state: 'ready', attemptId })
    // Also once its lease has run out and nobody holds one.
    time.advance(10_000)
    expect(refusal(() => link.sync(late))).toEqual([409, 'stale_event'])
  })

  it('refuses unknown runtime ids once it holds 4,096, and never forgets one', () => {
    const { link, time, runtimeId, ready } = setup()
    const { attemptId } = ready()
    const late = syncBody(runtimeId, { session: attemptId })
    link.sync(syncBody(runtimeId, { session: attemptId }))
    let refused = 0
    for (let i = 1; i < 4096; i++) refused += refusal(() => link.sync(syncBody(randomUUID())))[0] === 409 ? 1 : 0
    expect(refused).toBe(4095)
    // Even once nobody holds the lease.
    time.advance(10_000)
    const unknown = syncBody(randomUUID())
    expect(refusal(() => link.sync(unknown))).toEqual([409, 'runtime_conflict'])
    expect(link.sync(syncBody(runtimeId, { session: attemptId })).desired).toBe('run')
    expect(refusal(() => link.sync(late))).toEqual([409, 'stale_event'])
  }, 30_000)

  it('counts a heartbeat only with the attempt and the generation of the pairing', () => {
    const { link, time, runtimeId, send, pair } = setup()
    const { attemptId, generation } = pair()
    send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 60_000 })
    time.advance(5_000)
    expect(refusal(() => link.code({ attemptId }))).toEqual([409, 'code_pending'])
    for (const other of [generation - 1, null]) {
      link.sync(syncBody(runtimeId, { phase: 'pairing', attemptId, generation: other }))
      expect(refusal(() => link.code({ attemptId }))).toEqual([409, 'code_pending'])
    }
  })

  it('changes nothing about the bridge on a heartbeat that matches only one identifier', () => {
    const { link, runtimeId, send, pair } = setup()
    const { attemptId, generation } = pair()
    send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 60_000 })
    for (const other of [
      { attemptId, generation: generation - 1 },
      { attemptId: randomUUID(), generation }
    ]) {
      link.sync(syncBody(runtimeId, { phase: 'pairing', connected: true, ...other }))
      expect(link.code({ attemptId }).modules).toBe(MODULES)
    }
    send({ type: 'code', size: 21, modules: '0'.repeat(441), expiresInMs: 60_000 })
    expect(link.code({ attemptId }).modules).toBe('0'.repeat(441))
  })

  it('is online only when the report itself names the attempt and generation', () => {
    const { link, ready, sync, connected } = setup()
    const { attemptId, generation } = ready()
    connected()
    expect(link.view().online).toBe(true)
    const account = observed(ACCOUNT, attemptId, generation)
    for (const other of [{ generation: generation - 1 }, { attemptId: randomUUID() }, { generation: null }]) {
      sync({ phase: 'running', account, connected: true, ...other })
      expect(link.view(), JSON.stringify(other)).toMatchObject({ state: 'ready', online: false })
    }
  })

  it('never lets an earlier code replace a later one', () => {
    const { link, send, pair } = setup()
    const { attemptId } = pair()
    const code = (ordinal: number, modules: string) =>
      send({ type: 'code', ordinal, size: 21, modules, expiresInMs: 20_000 })
    const later = '0'.repeat(441)
    code(2, later)
    // The first one was held up on its way, and the core has never seen it.
    code(1, MODULES)
    code(2, MODULES)
    expect(link.code({ attemptId }).modules).toBe(later)
  })

  it('takes no contradiction from an event', () => {
    for (const reason of ['wrong_account', 'session_missing']) {
      const { link, send, ready, invalidated } = setup()
      ready()
      expect(refusal(() => send({ type: 'failed', reason }))).toEqual([400, 'invalid_body'])
      expect(link.view()).toMatchObject({ state: 'ready', account: ACCOUNT })
      expect(invalidated).toEqual([])
    }
  })

  it('reaches the same grants when it stopped between ending them and saying so', () => {
    // Whoever holds grants: keyed by the whole binding, durable, and the same however often it is asked.
    const grants = new Set<string>()
    const key = (b: { installationId: string; account: string; generation: number }) =>
      `${b.installationId}:${b.account}:${b.generation}`
    let crash: (() => void) | undefined
    const root = tmpDir('aira-wa-')
    const open = (time: ReturnType<typeof clock>) =>
      createWhatsAppLink({
        dataRoot: root,
        bundleId,
        buildSha: BUILD,
        now: time.now,
        monotonic: time.monotonic,
        onBindingInvalidated: (binding) => {
          grants.delete(key(binding))
          crash?.()
        }
      })
    const time = clock()
    const link = open(time)
    time.advance(10_000)
    const runtimeId = randomUUID()
    link.sync(syncBody(runtimeId))
    const attempt = link.pair({ expectedGeneration: 0 })
    link.event({ schemaVersion: 3, runtimeId, ...ids(attempt), type: 'linked', account: ACCOUNT })
    link.confirm({ attemptId: attempt.attemptId })
    const { installationId } = JSON.parse(stored(root))
    const live = key({ installationId, account: ACCOUNT, generation: 1 })
    const other = key({ installationId, account: OTHER, generation: 9 })
    grants.add(live).add(other)

    const directory = join(root, 'standalone')
    crash = () => {
      // Nothing more reaches the disk, as if the process had ended here.
      chmodSync(directory, 0o500)
    }
    try {
      expect(() => link.unlink({ expectedGeneration: 1 })).toThrow()
    } finally {
      chmodSync(directory, 0o700)
    }
    expect([...grants]).toEqual([other])
    expect(JSON.parse(stored(root)).ending).toHaveLength(1)

    crash = undefined
    grants.add(live)
    open(clock())
    expect([...grants]).toEqual([other])
    expect(JSON.parse(stored(root))).toMatchObject({ state: 'unlinked', binding: null, ending: [] })
  })

  it('judges no synchronization that a later one has overtaken', () => {
    const { link, sync, runtimeId, ready, connected } = setup()
    ready()
    const late = syncBody(runtimeId, { session: null })
    expect(connected().desired).toBe('run')
    const before = link.view()
    expect(before).toMatchObject({ state: 'ready', online: true })
    // It would say that the session is missing and end the binding.
    for (const body of [late, { ...late, phase: 'stopping' }]) {
      expect(refusal(() => link.sync(body))).toEqual([409, 'stale_event'])
      expect(link.view()).toEqual(before)
    }
    expect(sync({ session: null }).desired).not.toBe('run')
  })

  it('goes from absent through a code to ready', () => {
    const { link, sync, send, pair, root, connected } = setup()
    expect(link.view()).toMatchObject({ state: 'absent', generation: 0, online: false, account: null })
    expect(refusal(() => link.pair({ expectedGeneration: 0 }))).toEqual([409, 'runtime_absent'])
    expect(sync()).toEqual({ desired: 'idle', attemptId: null, generation: 0 })
    expect(link.view().state).toBe('prepared')

    const attempt = pair()
    expect(attempt).toMatchObject({ state: 'awaiting_scan', generation: 1, expiresAt: '2030-01-01T00:03:00.000Z' })
    const attemptId = attempt.attemptId!
    expect(sync({ phase: 'pairing' })).toEqual({ desired: 'pair', attemptId, generation: 1 })
    expect(refusal(() => link.pair({ expectedGeneration: 1 }))).toEqual([409, 'pairing_in_progress'])
    expect(refusal(() => link.pair({ expectedGeneration: 0 }))).toEqual([409, 'stale_generation'])
    expect(refusal(() => link.code({ attemptId }))).toEqual([409, 'code_pending'])

    send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 60_000 })
    expect(link.code({ attemptId })).toEqual({ size: 21, modules: MODULES, expiresAt: '2030-01-01T00:01:00.000Z' })
    expect(JSON.stringify(link.view())).not.toContain(MODULES)
    expect(stored(root)).not.toContain(MODULES)

    send({ type: 'linked', account: ACCOUNT })
    send({ type: 'linked', account: ACCOUNT })
    expect(link.view()).toMatchObject({ state: 'linked_unapproved', account: ACCOUNT, expiresAt: null })
    expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
    expect(sync().desired).toBe('idle')

    expect(link.confirm({ attemptId }).state).toBe('ready')
    expect(link.confirm({ attemptId }).state).toBe('ready')
    expect(sync().desired).toBe('run')
    expect(connected().desired).toBe('run')
    expect(link.view()).toMatchObject({ state: 'ready', online: true, account: ACCOUNT })
    sync({ phase: 'running' })
    expect(link.view().online).toBe(false)

    expect(statSync(join(root, 'standalone', 'whatsapp.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, 'standalone', 'whatsapp-link.token')).mode & 0o777).toBe(0o600)
  })

  it('expires codes and attempts, and refuses events of an earlier attempt', () => {
    const { link, time, sync, send, pair } = setup()
    const first = pair()
    send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 20_000 })
    time.advance(9_000)
    sync({ phase: 'pairing' })
    time.advance(9_000)
    sync({ phase: 'pairing' })
    time.advance(2_000)
    expect(refusal(() => link.code({ attemptId: first.attemptId }))).toEqual([410, 'code_expired'])
    for (let elapsed = 20_000; elapsed < 180_000; elapsed += 8_000) {
      sync({ phase: 'pairing' })
      time.advance(8_000)
    }
    expect(link.view()).toMatchObject({ state: 'expired', reason: 'timeout', expiresAt: null })
    expect(sync().desired).toBe('unlink')
    expect(refusal(() => send({ type: 'linked', account: ACCOUNT }, first))).toEqual([409, 'stale_event'])

    const second = pair()
    expect(second.generation).toBeGreaterThan(first.generation)
    expect(sync().desired).toBe('pair')
    expect(refusal(() => send({ type: 'linked', account: ACCOUNT }, first))).toEqual([409, 'stale_event'])
    expect(refusal(() => link.code({ attemptId: first.attemptId }))).toEqual([410, 'code_expired'])
    expect(refusal(() => send({ type: 'linked', account: ACCOUNT }, { ...second, generation: 1 }))).toEqual([
      409,
      'stale_event'
    ])
    expect(link.view().state).toBe('awaiting_scan')
  })

  it('cancels an open or unconfirmed attempt and has the session deleted', () => {
    const { link, sync, send, linked, pair } = setup()
    const attemptId = pair().attemptId!
    send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 20_000 })
    expect(link.cancel({ attemptId: randomUUID() }).state).toBe('awaiting_scan')
    expect(link.cancel({ attemptId })).toMatchObject({ state: 'cancelled', reason: 'owner_cancelled' })
    expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
    expect(sync().desired).toBe('unlink')
    send({ type: 'unlinked' })
    expect(sync().desired).toBe('idle')

    const next = linked()
    expect(link.cancel({ attemptId: next })).toMatchObject({ state: 'cancelled', account: null })
    expect(sync().desired).toBe('unlink')
    expect(refusal(() => link.confirm({ attemptId: next }))).toEqual([409, 'not_linked'])
    expect(refusal(() => link.confirm({ attemptId: randomUUID() }))).toEqual([409, 'stale_generation'])
  })

  it('ends an attempt or a run with the reason the runtime reports', () => {
    for (const [reason, state] of [
      ['passkey_required', 'failed'],
      ['bridge_exited', 'failed'],
      ['timeout', 'expired']
    ] as const) {
      const { link, send, pair } = setup()
      pair()
      send({ type: 'failed', reason })
      expect(link.view()).toMatchObject({ state, reason })
    }
    const { link, send, ready, sync } = setup()
    ready()
    send({ type: 'failed', reason: 'logged_out' })
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'logged_out', account: null })
    expect(sync().desired).toBe('idle')
  })

  it('stops a bridge that reports another account', () => {
    const { link, ready, sync, connected } = setup()
    ready()
    expect(connected(OTHER).desired).toBe('idle')
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'wrong_account', online: false })
    expect(sync({ phase: 'running' }).desired).toBe('idle')
  })

  it('never answers run again after another account, even when the result cannot be stored', () => {
    const { root, link, ready, sync, connected } = setup()
    ready()
    expect(connected().desired).toBe('run')
    const directory = join(root, 'standalone')
    chmodSync(directory, 0o500)
    try {
      expect(connected(OTHER).desired).toBe('idle')
      expect(link.view()).toMatchObject({ state: 'ready', online: false })
      expect(sync().desired).toBe('idle')
      expect(connected().desired).toBe('idle')
      expect(link.view().online).toBe(false)
    } finally {
      chmodSync(directory, 0o700)
    }
    expect(sync().desired).toBe('idle')
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'wrong_account' })
  })

  it('invalidates the earlier binding before a different account can run', () => {
    const { link, invalidated, send, ready, sync } = setup()
    ready()
    send({ type: 'failed', reason: 'bridge_exited' })
    ready()
    expect(invalidated).toEqual([])
    send({ type: 'failed', reason: 'logged_out' })
    const attempt = link.pair({ expectedGeneration: link.view().generation })
    send({ type: 'linked', account: OTHER })
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
    expect(sync().desired).toBe('idle')
    expect(link.confirm({ attemptId: attempt.attemptId }).account).toBe(OTHER)
  })

  it('unlinks: invalidates grants and leaves ready before the runtime deletes the session', () => {
    const { link, invalidated, send, ready, sync } = setup()
    const { generation } = ready()
    expect(refusal(() => link.unlink({ expectedGeneration: generation - 1 }))).toEqual([409, 'stale_generation'])
    expect(link.unlink({ expectedGeneration: generation })).toMatchObject({
      state: 'unlinked',
      reason: 'owner_cancelled',
      generation: generation + 1,
      account: null
    })
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
    expect(sync().desired).toBe('unlink')
    send({ type: 'unlinked' })
    expect(sync().desired).toBe('idle')
    expect(link.view().state).toBe('unlinked')
  })

  it('refuses a second runtime for ten seconds and loses an attempt with its runtime', () => {
    const { link, time, sync, pair } = setup()
    const attempt = pair()
    const second = randomUUID()
    time.advance(9_999)
    expect(refusal(() => sync({}, second))).toEqual([409, 'runtime_conflict'])
    expect(
      refusal(() =>
        link.event({ schemaVersion: 3, runtimeId: second, ...ids(attempt), type: 'linked', account: ACCOUNT })
      )
    ).toEqual([409, 'runtime_conflict'])
    time.advance(1)
    expect(sync({}, second).desired).toBe('unlink')
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'runtime_lost' })
  })

  it('keeps ready but offline while the runtime is silent', () => {
    const { link, time, ready, connected } = setup()
    ready()
    connected()
    expect(link.view().online).toBe(true)
    time.advance(10_000)
    expect(link.view()).toMatchObject({ state: 'ready', online: false })
  })

  it('answers idle while the build or the bundle differs', () => {
    for (const over of [{ buildSha: 'other-build' }, { bundleId: 'a'.repeat(64) }]) {
      const { link, sync, pair, ready } = setup()
      expect(sync(over).desired).toBe('idle')
      expect(link.view().state).toBe('absent')
      expect(refusal(() => link.pair({ expectedGeneration: 0 }))).toEqual([409, 'runtime_absent'])
      pair()
      expect(sync(over).desired).toBe('idle')
      expect(link.view()).toMatchObject({ state: 'failed', reason: 'bundle_mismatch' })
      ready()
      expect(sync(over).desired).toBe('idle')
      expect(link.view()).toMatchObject({ state: 'ready', online: false })
    }
  })

  it('keeps the binding across a restart and fails an open attempt as interrupted', () => {
    const open = setup()
    const attempt = open.pair()
    const after = restart(open.root)
    expect(after.view()).toMatchObject({
      state: 'failed',
      reason: 'interrupted',
      generation: attempt.generation,
      expiresAt: null
    })
    expect(refusal(() => after.code({ attemptId: attempt.attemptId }))).toEqual([410, 'code_expired'])

    const done = setup()
    done.ready()
    expect(restart(done.root).view()).toMatchObject({ state: 'ready', account: ACCOUNT, online: false })
  })

  it('unlinks a linked binding whose session is missing, as after a restored backup', () => {
    for (const confirmed of [false, true]) {
      const { root, linked, link } = setup()
      const attemptId = linked()
      if (confirmed) link.confirm({ attemptId })
      const { generation } = link.view()
      const restored = setup(root)
      const answer = restored.sync({ session: null })
      expect(answer).toEqual({ desired: 'idle', attemptId, generation: generation + 1 })
      expect(restored.link.view()).toMatchObject({ state: 'unlinked', reason: 'session_missing', account: null })
      expect(restored.invalidated).toEqual([bound(ACCOUNT, 1)])
    }
  })

  it('refuses a restored older binding when the session belongs to a newer attempt', () => {
    const first = setup()
    first.ready()
    const path = join(first.root, 'standalone', 'whatsapp.json')
    const older = stored(first.root)
    first.link.unlink({ expectedGeneration: first.link.view().generation })
    first.sync()
    first.send({ type: 'unlinked' })
    const newer = first.link.pair({ expectedGeneration: first.link.view().generation }).attemptId
    writeFileSync(path, older)
    const restored = setup(first.root)
    expect(restored.sync({ session: newer }).desired).toBe('idle')
    expect(restored.link.view()).toMatchObject({ state: 'unlinked', reason: 'session_missing' })
    expect(restored.invalidated).toEqual([bound(ACCOUNT, 1)])
  })

  it('needs no session before an account is linked', () => {
    const { link, sync, pair } = setup()
    sync({ session: null })
    expect(link.view().state).toBe('prepared')
    pair()
    expect(sync({ session: null }).desired).toBe('pair')
    expect(refusal(() => sync({ session: undefined }))).toEqual([400, 'invalid_body'])
    expect(refusal(() => sync({ account: undefined }))).toEqual([400, 'invalid_body'])
    expect(refusal(() => sync({ connected: undefined }))).toEqual([400, 'invalid_body'])
  })

  it('keeps the binding when a compatible runtime brings a newer reviewed bundle', () => {
    const before = setup()
    before.ready()
    const newer = 'b'.repeat(64)
    const { now, monotonic } = before.time
    const link = createWhatsAppLink({ dataRoot: before.root, bundleId: newer, buildSha: 'next', now, monotonic })
    before.time.advance(10_000)
    const answer = link.sync(
      syncBody(randomUUID(), { bundleId: newer, buildSha: 'next', session: before.link.view().attemptId })
    )
    expect(answer.desired).toBe('run')
    expect(JSON.parse(stored(before.root))).toMatchObject({ state: 'ready', bundleId: newer })
  })

  it('knows a connected bridge again from the first sync after a fast core restart', () => {
    const before = setup()
    const { attemptId } = before.ready()
    const after = restart(before.root, before.time)
    const id = randomUUID()
    const report = (over: Record<string, unknown>) => after.sync(syncBody(id, { session: attemptId, ...over }))
    const bridge = { attemptId, generation: 1 }
    expect(report({ phase: 'running', account: ACCOUNT, connected: true, ...bridge }).desired).toBe('run')
    expect(after.view().online).toBe(true)
  })

  it('starts no bridge in its first ten seconds, so that an unknown running one can report first', () => {
    const before = setup()
    const { attemptId } = before.ready()
    const after = restart(before.root, before.time)
    const id = randomUUID()
    const report = (phase: string) => after.sync(syncBody(id, { session: attemptId, phase })).desired
    for (const phase of ['idle', 'paired']) expect(report(phase)).toBe('idle')
    expect(report('stopping')).toBe('run')
    expect(report('running')).toBe('run')
    before.time.advance(9_999)
    expect(report('idle')).toBe('idle')
    before.time.advance(1)
    expect(report('idle')).toBe('run')
  })

  it('answers idle and refuses to pair while a Hermes route is connected', () => {
    const hermes = { active: false }
    const { link, sync, ready, connected } = setup(undefined, undefined, hermes)
    ready()
    hermes.active = true
    expect(sync().desired).toBe('idle')
    expect(connected().desired).toBe('idle')
    link.unlink({ expectedGeneration: link.view().generation })
    expect(sync().desired).toBe('idle')
    expect(refusal(() => link.pair({ expectedGeneration: link.view().generation }))).toEqual([
      409,
      'hermes_route_active'
    ])
  })

  it('is active while a runtime is in contact or a pairing is open, not because of a binding', () => {
    const { link, time, ready } = setup()
    expect(link.active()).toBe(false)
    ready()
    expect(link.active()).toBe(true)
    time.advance(10_000)
    expect(link.view().state).toBe('ready')
    expect(link.active()).toBe(false)
  })

  it('takes a code expiry once, never extends it and forgets the code', () => {
    const { link, time, send, pair, ahead, sync } = setup()
    const { attemptId } = pair()
    const code = { type: 'code', ordinal: 1, size: 21, modules: MODULES }
    expect(refusal(() => send({ ...code, expiresInMs: 60_001 }))).toEqual([400, 'invalid_body'])
    const expiresAt = ahead(20_000)
    send({ ...code, expiresInMs: 20_000 })
    time.advance(5_000)
    send({ ...code, expiresInMs: 20_000 })
    sync({ phase: 'pairing' })
    expect(link.code({ attemptId }).expiresAt).toBe(expiresAt)
    for (const step of [8_000, 7_000]) {
      sync({ phase: 'pairing' })
      time.advance(step)
    }
    expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
    send({ ...code, expiresInMs: 20_000 })
    expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
  })

  it('treats an inconsistent record or a shared credential as damaged and keeps the file', () => {
    for (const change of [
      { attemptId: null },
      { bundleId: null },
      { account: null },
      { state: 'awaiting_scan', expiresAt: null },
      { state: 'awaiting_scan', attemptId: null, expiresAt: '2030-01-01T00:03:00.000Z' },
      { state: 'linked_unapproved', account: null }
    ]) {
      const { root, ready } = setup()
      ready()
      const path = join(root, 'standalone', 'whatsapp.json')
      const damaged = JSON.stringify({ ...JSON.parse(stored(root)), ...change }) + '\n'
      writeFileSync(path, damaged)
      expect(() => restart(root)).toThrow()
      expect(stored(root)).toBe(damaged)
    }
    for (const other of ['owner.token', 'gateway.token']) {
      const { root } = setup()
      const shared = 'c'.repeat(64) + '\n'
      writeFileSync(join(root, 'standalone', other), shared, { mode: 0o600 })
      writeFileSync(join(root, 'standalone', 'whatsapp-link.token'), shared)
      expect(() => restart(root)).toThrow()
    }
  })

  it('stays closed when another account and a missing session meet a failing write', () => {
    const { root, link, ready, sync, connected, invalidated } = setup()
    const { attemptId } = ready()
    const directory = join(root, 'standalone')
    chmodSync(directory, 0o500)
    try {
      expect(sync({ phase: 'running', account: OTHER, session: null }).desired).toBe('idle')
      expect(sync({ session: attemptId }).desired).toBe('idle')
      expect(connected().desired).toBe('idle')
      expect(link.view().online).toBe(false)
    } finally {
      chmodSync(directory, 0o700)
    }
    expect(sync({ session: attemptId }).desired).not.toBe('run')
    expect(link.view().state).not.toBe('ready')
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
  })

  it('stays closed after an unlink whose durability is unknown, until the record is read back', () => {
    const { root, link, ready, sync, connected } = setup()
    const { attemptId, generation } = ready()
    disk.failDirectorySync = true
    expect(() => link.unlink({ expectedGeneration: generation })).toThrow()
    expect(JSON.parse(stored(root)).state).toBe('unlinked')
    expect(sync({ session: attemptId }).desired).toBe('idle')
    expect(connected().desired).toBe('idle')
    expect(link.view().online).toBe(false)
    disk.failDirectorySync = false
    expect(sync({ session: attemptId }).desired).toBe('unlink')
    expect(link.view().state).toBe('unlinked')
  })

  it('stays closed while the stored record is not the one in memory', () => {
    const { root, link, ready, sync, connected } = setup()
    ready()
    const path = join(root, 'standalone', 'whatsapp.json')
    disk.failDirectorySync = true
    expect(sync({ phase: 'running', account: OTHER }).desired).toBe('idle')
    disk.failDirectorySync = false
    writeFileSync(path, '{}\n')
    expect(refusal(connected)).toEqual(UNAVAILABLE)
    expect(refusal(link.view)).toEqual(UNAVAILABLE)
    expect(stored(root)).toBe('{}\n')
  })

  it('stays closed when the grants cannot be invalidated, and finishes later', () => {
    const { link, ready, sync, grants, invalidated } = setup()
    const { attemptId, generation } = ready()
    grants.fail = true
    expect(() => link.unlink({ expectedGeneration: generation })).toThrow()
    expect(sync({ session: attemptId }).desired).toBe('idle')
    grants.fail = false
    expect(sync({ session: attemptId }).desired).toBe('unlink')
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
  })

  it('refuses credentials that are malformed or not all different', () => {
    const value = 'c'.repeat(64) + '\n'
    const token = (root: string, name: string) => join(root, 'standalone', name)
    for (const [left, right] of [
      ['owner.token', 'gateway.token'],
      ['owner.token', 'whatsapp-link.token'],
      ['gateway.token', 'whatsapp-link.token']
    ] as const) {
      const { root } = setup()
      for (const name of [left, right]) writeFileSync(token(root, name), value, { mode: 0o600 })
      expect(() => restart(root)).toThrow()
    }
    for (const name of ['owner.token', 'gateway.token', 'whatsapp-link.token']) {
      const { root } = setup()
      writeFileSync(token(root, name), 'd'.repeat(64), { mode: 0o600 })
      expect(() => restart(root)).toThrow()
    }
  })

  it('treats an impossible generation or an overlap as damage', () => {
    for (const change of [
      () => ({ generation: 0 }),
      (record: Stored) => ({ binding: { ...record.binding, generation: 2 } }),
      (record: Stored) => ({ binding: { ...record.binding, generation: 0 } }),
      (record: Stored) => ({ ending: [record.binding] }),
      (record: Stored) => ({ ending: [{ ...record.binding, account: OTHER, generation: 2 }] }),
      (record: Stored) => {
        const ended = { ...record.binding, account: OTHER }
        return { ending: [ended, ended] }
      },
      () => ({ state: 'awaiting_scan', expiresAt: '2030-01-01T00:03:00.000Z' }),
      // An attempt has a positive generation, and an open one only bindings of an earlier one.
      () => ({ state: 'awaiting_scan', expiresAt: '2030-01-01T00:03:00.000Z', generation: 0, binding: null }),
      () => ({ state: 'failed', reason: 'bridge_exited', generation: 0, binding: null }),
      (record: Stored) => ({
        state: 'awaiting_scan',
        expiresAt: '2030-01-01T00:03:00.000Z',
        binding: null,
        ending: [record.binding]
      }),
      () => ({ state: 'failed', reason: 'wrong_account' })
    ]) {
      const { root, ready } = setup()
      ready()
      const record = JSON.parse(stored(root)) as Stored
      const damaged = JSON.stringify({ ...record, ...change(record) }) + '\n'
      writeFileSync(join(root, 'standalone', 'whatsapp.json'), damaged)
      expect(() => restart(root), damaged).toThrow()
      expect(stored(root)).toBe(damaged)
    }
  })

  it('treats a contradictory record as damaged', () => {
    const ended = { state: 'failed', reason: 'bridge_exited' }
    for (const change of [
      { reason: 'wrong_account' },
      { cleanup: true },
      { expiresAt: '2030-01-01T00:03:00.000Z' },
      { state: 'linked_unapproved', reason: 'timeout' },
      { state: 'linked_unapproved', cleanup: true },
      { state: 'awaiting_scan', expiresAt: '2030-01-01T00:03:00.000Z', reason: 'timeout' },
      { state: 'awaiting_scan', expiresAt: '2030-01-01T00:03:00.000Z', cleanup: true },
      { state: 'prepared' },
      { state: 'absent' },
      { ...ended, reason: null },
      { ...ended, expiresAt: '2030-01-01T00:03:00.000Z' },
      { state: 'unlinked', reason: 'owner_cancelled' }
    ]) {
      const { root, ready } = setup()
      ready()
      writeFileSync(
        join(root, 'standalone', 'whatsapp.json'),
        JSON.stringify({ ...JSON.parse(stored(root)), ...change })
      )
      expect(() => restart(root), JSON.stringify(change)).toThrow()
    }
  })

  it('gives an idle runtime no lease and changes nothing in its first ten seconds', () => {
    const before = setup()
    const { attemptId } = before.ready()
    const invalidated: string[] = []
    const after = createWhatsAppLink({
      dataRoot: before.root,
      bundleId,
      buildSha: BUILD,
      now: before.time.now,
      monotonic: before.time.monotonic,
      onBindingInvalidated: (binding) => invalidated.push(binding.account)
    })
    expect(after.active()).toBe(true)
    const idle = syncBody(randomUUID())
    expect(after.sync(idle)).toMatchObject({ desired: 'idle' })
    expect(after.view().state).toBe('ready')
    expect(invalidated).toEqual([])
    const real = syncBody(randomUUID(), { phase: 'running', account: ACCOUNT, session: attemptId })
    expect(after.sync(real).desired).toBe('run')
    before.time.advance(10_000)
    expect(after.active()).toBe(false)
  })

  it('asks a runtime it does not hear yet to send its event again', () => {
    const before = setup()
    const { attemptId, generation } = before.ready()
    const after = restart(before.root, before.time)
    const event = { schemaVersion: 3, runtimeId: randomUUID(), attemptId, generation }
    const send = () => after.event({ ...event, type: 'failed', reason: 'logged_out' })
    expect(refusal(send)).toEqual([503, 'starting'])
    before.time.advance(10_000)
    expect(refusal(send)).toEqual([409, 'runtime_conflict'])
  })

  it('does not hold an account report of an ended binding against the next pairing', () => {
    const { link, ready, sync, send, connected } = setup()
    ready()
    send({ type: 'failed', reason: 'logged_out' })
    const attempt = link.pair({ expectedGeneration: link.view().generation })
    sync({ phase: 'idle', account: OTHER })
    send({ type: 'linked', account: ACCOUNT })
    link.confirm({ attemptId: attempt.attemptId })
    expect(connected().desired).toBe('run')
  })

  it('measures the lease with the monotonic clock only', () => {
    const root = tmpDir('aira-wa-')
    let wall = Date.parse('2030-01-01T00:00:00.000Z')
    let mono = 0
    const link = createWhatsAppLink({
      dataRoot: root,
      bundleId,
      buildSha: BUILD,
      now: () => new Date(wall),
      monotonic: () => mono
    })
    mono += 10_000
    link.sync(syncBody(randomUUID()))
    wall += 3_600_000
    expect(link.active()).toBe(true)
    wall -= 7_200_000
    mono += 10_000
    expect(link.active()).toBe(false)
  })

  it('never shows an earlier code of the attempt again', () => {
    const { link, time, send, pair, sync } = setup()
    const { attemptId } = pair()
    const code = (modules: string, ms = 20_000) => {
      const ordinal = modules === MODULES ? 1 : 2
      return send({ type: 'code', ordinal, size: 21, modules, expiresInMs: ms })
    }
    const other = '0'.repeat(441)
    code(MODULES)
    code(other)
    code(MODULES, 60_000)
    expect(link.code({ attemptId }).modules).toBe(other)
    for (const step of [9_000, 9_000, 3_000]) {
      sync({ phase: 'pairing' })
      time.advance(step)
    }
    code(MODULES, 60_000)
    code(other, 60_000)
    expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
  })

  it('is online only for a compatible runtime with a running bridge of the bound account', () => {
    const { link, ready, sync, connected } = setup()
    ready()
    connected()
    expect(link.view().online).toBe(true)
    for (const over of [
      { phase: 'paired', account: ACCOUNT, connected: true },
      { phase: 'stopping', account: ACCOUNT, connected: true },
      { phase: 'running', account: null, connected: true },
      { phase: 'running', account: ACCOUNT, connected: false },
      { phase: 'running', account: ACCOUNT, connected: true, buildSha: 'other-build' }
    ]) {
      sync(over)
      expect(link.view().online, JSON.stringify(over)).toBe(false)
    }
  })

  it('keeps an account report without a bridge for later in the start window', () => {
    const before = setup()
    const { attemptId } = before.ready()
    const after = restart(before.root, before.time)
    const gone = syncBody(randomUUID(), { account: ACCOUNT, session: attemptId })
    for (const phase of ['idle', 'paired'])
      expect(refusal(() => after.sync({ ...gone, seq: ++seq, phase }))).toEqual([503, 'starting'])
    const real = syncBody(randomUUID(), { phase: 'running', account: ACCOUNT, connected: true, session: attemptId })
    expect(after.sync(real).desired).toBe('run')
    before.time.advance(9_000)
    after.sync({ ...real, seq: ++seq })
    before.time.advance(1_000)
    expect(refusal(() => after.sync({ ...gone, seq: ++seq }))).toEqual([409, 'runtime_conflict'])
  })

  it('shows nothing online from a judgement that a later synchronization overtook', () => {
    const before = setup()
    const { attemptId } = before.ready()
    const after = restart(before.root, before.time)
    const id = randomUUID()
    const bridge = { session: attemptId, attemptId, generation: 1 }
    const running = syncBody(id, { phase: 'running', account: ACCOUNT, connected: true, ...bridge })
    for (const later of [{ ...running, phase: 'idle', account: null, connected: false }, { nope: true }]) {
      after.sync({ ...running, seq: ++seq })
      expect(after.view().online).toBe(true)
      try {
        after.sync({ ...later, seq: ++seq })
      } catch {
        // A body that cannot be read is refused.
      }
      expect(after.view().online).toBe(false)
    }
  })

  it('closes when the stored record is damaged while the core runs, and leaves it alone', () => {
    const { root, link, ready, connected, sync } = setup()
    ready()
    const path = join(root, 'standalone', 'whatsapp.json')
    const good = stored(root)
    for (const damage of [() => writeFileSync(path, '{}\n'), () => chmodSync(path, 0o644), () => rmSync(path)]) {
      expect(connected().desired).toBe('run')
      expect(link.view().online).toBe(true)
      damage()
      const left = existsSync(path) ? stored(root) : undefined
      expect(refusal(link.view)).toEqual(UNAVAILABLE)
      expect(refusal(connected)).toEqual(UNAVAILABLE)
      expect(refusal(sync)).toEqual(UNAVAILABLE)
      expect(existsSync(path) ? stored(root) : undefined).toBe(left)
      writeFileSync(path, good, { mode: 0o600 })
      chmodSync(path, 0o600)
    }
    expect(connected().desired).toBe('run')
  })

  it('never opens over a session that went missing while a confirmation could not be written', () => {
    for (const viewFirst of [false, true]) {
      const { root, link, linked, sync, connected, invalidated } = setup()
      const attemptId = linked()
      const directory = join(root, 'standalone')
      chmodSync(directory, 0o500)
      try {
        expect(() => link.confirm({ attemptId })).toThrow()
        expect(sync({ session: null }).desired).toBe('idle')
      } finally {
        chmodSync(directory, 0o700)
      }
      if (viewFirst) expect(link.view()).toMatchObject({ state: 'unlinked', online: false })
      expect(sync({ session: attemptId }).desired).not.toBe('run')
      expect(connected().desired).not.toBe('run')
      expect(link.view()).toMatchObject({ state: 'unlinked', reason: 'session_missing', online: false })
      expect(invalidated).toEqual([bound(ACCOUNT, 1)])
    }
  })

  it('ends a code and an attempt by elapsed time when the wall clock is moved back', () => {
    let wall = Date.parse('2030-01-01T00:00:00.000Z')
    let mono = 0
    const link = createWhatsAppLink({
      dataRoot: tmpDir('aira-wa-'),
      bundleId,
      buildSha: BUILD,
      now: () => new Date(wall),
      monotonic: () => mono
    })
    mono += 10_000
    const id = randomUUID()
    link.sync(syncBody(id))
    const { attemptId, generation } = link.pair({ expectedGeneration: 0 })
    const event = {
      schemaVersion: 3,
      runtimeId: id,
      attemptId,
      generation,
      type: 'code',
      ordinal: 1,
      size: 21,
      modules: MODULES
    }
    link.sync(syncBody(id, { phase: 'pairing', attemptId, generation }))
    link.event({ ...event, expiresInMs: 20_000 })
    wall -= 3_600_000
    const pass = (ms: number) => {
      for (let step = 0; step < ms; step += 5_000) {
        mono += 5_000
        link.sync(syncBody(id, { phase: 'pairing', attemptId, generation }))
      }
    }
    pass(15_000)
    expect(link.code({ attemptId }).size).toBe(21)
    pass(5_000)
    expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
    pass(155_000)
    expect(link.view().state).toBe('awaiting_scan')
    pass(5_000)
    expect(link.view()).toMatchObject({ state: 'expired', reason: 'timeout' })
  })

  const states = {
    absent: () => {},
    prepared: (f: Fixture) => f.sync(),
    awaiting_scan: (f: Fixture) => f.pair(),
    linked_unapproved: (f: Fixture) => f.linked(),
    ready: (f: Fixture) => f.ready(),
    expired: (f: Fixture) => {
      f.pair()
      f.send({ type: 'failed', reason: 'timeout' })
    },
    failed: (f: Fixture) => {
      f.pair()
      f.send({ type: 'failed', reason: 'bridge_exited' })
    },
    cancelled: (f: Fixture) => f.link.cancel({ attemptId: f.pair().attemptId }),
    unlinked: (f: Fixture) => f.link.unlink({ expectedGeneration: f.ready().generation })
  }

  it.each(Object.keys(states) as (keyof typeof states)[])(
    'refuses every answer and owner result over a damaged file in state %s',
    (state) => {
      for (const file of ['whatsapp.json', 'whatsapp-link.token']) {
        for (const damage of ['changed', 'truncated', 'missing', 'unreadable'] as const) {
          const f = setup()
          states[state](f)
          const before = f.link.view()
          expect(before.state).toBe(state)
          const path = join(f.root, 'standalone', file)
          const good = existsSync(path) ? readFileSync(path, 'utf8') : undefined
          // A record that was never written cannot go missing.
          if (good === undefined && damage === 'missing') continue
          if (damage === 'missing') rmSync(path)
          else if (damage === 'unreadable') {
            if (good === undefined) writeFileSync(path, '', { mode: 0o600 })
            chmodSync(path, 0)
          } else {
            const changed = file === 'whatsapp.json' ? (good ?? '') + ' ' : 'e'.repeat(64) + '\n'
            writeFileSync(path, damage === 'changed' ? changed : (good ?? '{"a":1}').slice(0, 5), { mode: 0o600 })
          }
          const left = () => {
            if (!existsSync(path)) return 'missing'
            const mode = statSync(path).mode & 0o777
            return mode === 0 ? 'unreadable' : readFileSync(path, 'utf8')
          }
          const damaged = left()
          const at = { attemptId: before.attemptId ?? randomUUID(), generation: before.generation }
          const entries = {
            sync: () => f.link.sync(syncBody(f.runtimeId, { session: before.attemptId })),
            event: () =>
              f.link.event({ schemaVersion: 3, runtimeId: f.runtimeId, ...at, type: 'linked', account: ACCOUNT }),
            view: () => f.link.view(),
            pair: () => f.link.pair({ expectedGeneration: before.generation }),
            code: () => f.link.code({ attemptId: at.attemptId }),
            cancel: () => f.link.cancel({ attemptId: at.attemptId }),
            confirm: () => f.link.confirm({ attemptId: at.attemptId }),
            unlink: () => f.link.unlink({ expectedGeneration: before.generation })
          }
          for (const [name, entry] of Object.entries(entries))
            expect(refusal(entry), `${file} ${damage} ${name}`).toEqual(UNAVAILABLE)
          expect(left(), `${file} ${damage}`).toBe(damaged)
          // The exact file returns: the link answers again, from the same record.
          if (good === undefined) rmSync(path)
          else {
            if (existsSync(path)) chmodSync(path, 0o600)
            writeFileSync(path, good, { mode: 0o600 })
          }
          expect(f.link.view(), `${file} ${damage}`).toMatchObject({ state, online: false })
        }
      }
    }
  )

  it('drops the code, and offers nothing online before a new judgement, after a file returns', () => {
    const f = setup()
    const { attemptId } = f.pair()
    f.send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 60_000 })
    const token = join(f.root, 'standalone', 'whatsapp-link.token')
    const good = readFileSync(token, 'utf8')
    writeFileSync(token, 'e'.repeat(64) + '\n')
    expect(refusal(() => f.link.code({ attemptId }))).toEqual(UNAVAILABLE)
    writeFileSync(token, good)
    expect(refusal(() => f.link.code({ attemptId }))).toEqual([409, 'code_pending'])

    const run = setup()
    run.ready()
    run.connected()
    const path = join(run.root, 'standalone', 'whatsapp-link.token')
    const original = readFileSync(path, 'utf8')
    writeFileSync(path, 'e'.repeat(64) + '\n')
    expect(refusal(run.connected)).toEqual(UNAVAILABLE)
    writeFileSync(path, original)
    expect(run.link.view().online).toBe(false)
    expect(run.connected().desired).toBe('run')
    expect(run.link.view().online).toBe(true)
  })

  it('refuses over damage while a write is pending, and finishes that write once the file is back', () => {
    const f = setup()
    const attemptId = f.linked()
    const directory = join(f.root, 'standalone')
    const path = join(directory, 'whatsapp.json')
    const good = stored(f.root)
    chmodSync(directory, 0o500)
    try {
      expect(() => f.link.confirm({ attemptId })).toThrow()
      expect(f.sync().desired).toBe('idle')
    } finally {
      chmodSync(directory, 0o700)
    }
    writeFileSync(path, '{}\n')
    expect(refusal(f.sync)).toEqual(UNAVAILABLE)
    expect(stored(f.root)).toBe('{}\n')
    writeFileSync(path, good)
    expect(f.sync().desired).toBe('run')
  })

  it('keeps an account report while a file is damaged, and judges it afterwards', () => {
    const f = setup()
    f.ready()
    const path = join(f.root, 'standalone', 'whatsapp.json')
    const good = stored(f.root)
    writeFileSync(path, '{}\n')
    expect(refusal(() => f.connected(OTHER))).toEqual(UNAVAILABLE)
    writeFileSync(path, good)
    expect(f.sync().desired).toBe('idle')
    expect(f.link.view()).toMatchObject({ state: 'failed', reason: 'wrong_account' })
  })

  it('counts a code from its own clocks, whatever the wall clock did', () => {
    let wall = Date.parse('2030-01-01T00:00:00.000Z')
    let mono = 0
    const link = createWhatsAppLink({
      dataRoot: tmpDir('aira-wa-'),
      bundleId,
      buildSha: BUILD,
      now: () => new Date(wall),
      monotonic: () => mono
    })
    mono += 10_000
    const id = randomUUID()
    link.sync(syncBody(id))
    const { attemptId, generation } = link.pair({ expectedGeneration: 0 })
    wall -= 3_600_000
    const event = {
      schemaVersion: 3,
      runtimeId: id,
      attemptId,
      generation,
      type: 'code',
      ordinal: 1,
      size: 21,
      modules: MODULES
    }
    link.sync(syncBody(id, { phase: 'pairing', attemptId, generation }))
    link.event({ ...event, expiresInMs: 8_000 })
    expect(link.code({ attemptId }).expiresAt).toBe(new Date(wall + 8_000).toISOString())
    mono += 8_000
    link.sync(syncBody(id, { phase: 'pairing', attemptId, generation }))
    expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
  })

  it('settles both contradictions against the pending binding and writes only the final state', () => {
    for (const confirming of [false, true]) {
      for (const first of ['account', 'session'] as const) {
        const { root, link, linked, ready, sync, connected, invalidated } = setup()
        const attemptId = confirming ? linked() : ready().attemptId
        const directory = join(root, 'standalone')
        const account = () => sync({ phase: 'running', account: OTHER, connected: true, session: attemptId })
        const session = () => sync({ session: null })
        disk.published.length = 0
        chmodSync(directory, 0o500)
        try {
          if (confirming) expect(() => link.confirm({ attemptId })).toThrow()
          for (const report of first === 'account' ? [account, session] : [session, account])
            expect(report().desired).toBe('idle')
        } finally {
          chmodSync(directory, 0o700)
        }
        const label = `${first} first, confirming ${confirming}`
        expect(sync({ session: attemptId }).desired, label).not.toBe('run')
        expect(connected().desired, label).not.toBe('run')
        expect(link.view(), label).toMatchObject({ state: 'unlinked', reason: 'session_missing', account: null })
        expect(invalidated, label).toEqual([bound(ACCOUNT, 1)])
        // The grants still to end are stored before they end, so the final state is written twice.
        expect(disk.published, label).toEqual(['unlinked', 'unlinked'])
      }
    }
  })

  it('keeps a later contradiction when an earlier run of the binding is reported after it', () => {
    const { root, link, invalidated, ready, pair, send, sync } = setup()
    const first = ready()
    send({ type: 'failed', reason: 'logged_out' })
    const second = pair()
    send({ type: 'linked', account: ACCOUNT })
    link.confirm({ attemptId: second.attemptId })
    send({ type: 'failed', reason: 'bridge_exited' })
    const path = join(root, 'standalone', 'whatsapp.json')
    const good = stored(root)
    writeFileSync(path, 'damaged')
    for (const [attemptId, generation] of [
      [second.attemptId, 2],
      [first.attemptId, 1]
    ] as const)
      expect(refusal(() => sync({ account: observed(OTHER, attemptId, generation) }))).toEqual(UNAVAILABLE)
    writeFileSync(path, good)
    sync()
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'wrong_account', generation: 2 })
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
  })

  it('counts the life of a code from its arrival, not from the end of the reads behind it', () => {
    for (const [ttl, kept] of [
      [200, false],
      [2_000, true]
    ] as const) {
      const { time, link, runtimeId, pair, ahead } = setup()
      const { attemptId, generation } = pair()
      const expiresAt = ahead(ttl)
      let slow = true
      // Only the reads behind the event are slow: the helpers would read the record before it arrives.
      disk.onOpen = (path) => {
        if (slow && path.endsWith('whatsapp.json')) {
          slow = false
          time.advance(1_200)
        }
      }
      const code = { type: 'code', ordinal: 1, size: 21, modules: MODULES, expiresInMs: ttl }
      link.event({ schemaVersion: 3, runtimeId, attemptId, generation, ...code })
      expect(slow).toBe(false)
      if (kept) expect(link.code({ attemptId }).expiresAt).toBe(expiresAt)
      else expect(refusal(() => link.code({ attemptId }))).toEqual([410, 'code_expired'])
    }
  })

  it('counts the lease of a successor from its arrival, however long its reads took', () => {
    const { time, link, pair } = setup()
    pair()
    time.advance(10_000)
    const successor = syncBody(randomUUID())
    let slow = true
    disk.onOpen = (path) => {
      if (slow && path.endsWith('whatsapp.json')) {
        slow = false
        time.advance(3_000)
      }
    }
    link.sync(successor)
    expect(slow).toBe(false)
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'runtime_lost' })
    time.advance(7_000)
    expect(() => link.sync(syncBody(randomUUID()))).not.toThrow()
  })

  it('ends the grants of a binding once when its bridge reports another account', () => {
    const { link, ready, connected, invalidated, send, pair } = setup()
    ready()
    connected(OTHER)
    connected(OTHER)
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
    pair()
    send({ type: 'linked', account: ACCOUNT })
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
    expect(link.view().state).toBe('linked_unapproved')
  })

  it('drops the code as soon as a synchronization shows no pairing bridge for the attempt', () => {
    const gone = [() => ({ phase: 'idle' }), () => ({ phase: 'stopping' })]
    for (const report of gone) {
      const { link, pair, sync, send } = setup()
      const { attemptId, generation } = pair()
      sync({ phase: 'pairing', attemptId, generation })
      send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 20_000 })
      expect(link.code({ attemptId }).size).toBe(21)
      sync(report())
      expect(refusal(() => link.code({ attemptId }))).toEqual([409, 'code_pending'])
    }
  })

  it('creates the link credential only while no binding is stored', () => {
    const fresh = setup()
    const directory = join(fresh.root, 'standalone')
    const token = join(directory, 'whatsapp-link.token')
    // The first start after an update: neither file exists.
    rmSync(token)
    restart(fresh.root, fresh.time)
    expect(existsSync(token)).toBe(true)

    const bound = setup()
    bound.ready()
    const path = join(bound.root, 'standalone', 'whatsapp-link.token')
    const record = stored(bound.root)
    rmSync(path)
    expect(() => restart(bound.root, bound.time)).toThrow()
    expect(existsSync(path)).toBe(false)
    expect(stored(bound.root)).toBe(record)
  })

  it('checks integrity before it answers a second runtime, and drops the code', () => {
    const { root, link, pair, send, sync } = setup()
    const { attemptId } = pair()
    send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 60_000 })
    const path = join(root, 'standalone', 'whatsapp-link.token')
    const good = readFileSync(path, 'utf8')
    rmSync(path)
    expect(refusal(() => link.sync(syncBody(randomUUID())))).toEqual(UNAVAILABLE)
    writeFileSync(path, good, { mode: 0o600 })
    sync({ phase: 'pairing' })
    expect(refusal(() => link.code({ attemptId }))).toEqual([409, 'code_pending'])
  })

  it('takes no pairing event and no new attempt after damage before a new judgement', () => {
    const { root, link, pair, send, sync } = setup()
    const attempt = pair()
    const path = join(root, 'standalone', 'whatsapp.json')
    const good = stored(root)
    const code = { type: 'code', size: 21, modules: MODULES, expiresInMs: 60_000 }
    writeFileSync(path, '{}\n')
    expect(refusal(link.view)).toEqual(UNAVAILABLE)
    writeFileSync(path, good)
    expect(refusal(() => send(code, attempt))).toEqual([503, 'starting'])
    link.view()
    expect(refusal(() => link.code({ attemptId: attempt.attemptId }))).toEqual([409, 'code_pending'])
    sync({ phase: 'pairing' })
    send(code, attempt)
    expect(link.code({ attemptId: attempt.attemptId }).size).toBe(21)

    link.cancel({ attemptId: attempt.attemptId })
    const ended = stored(root)
    writeFileSync(path, '{}\n')
    expect(refusal(link.view)).toEqual(UNAVAILABLE)
    writeFileSync(path, ended)
    const again = () => link.pair({ expectedGeneration: link.view().generation })
    expect(refusal(again)).toEqual([409, 'runtime_absent'])
    sync()
    expect(again().state).toBe('awaiting_scan')
  })

  it('lets no read failure pass in an owner read', () => {
    for (let k = 1; k <= 8; k++) {
      const { link, ready } = setup()
      ready()
      disk.failed = false
      disk.failOpen = k
      let outcome: unknown = 'answered'
      try {
        link.view()
      } catch (error) {
        outcome = error instanceof LinkError ? [error.status, error.code] : 'other'
      }
      disk.failOpen = 0
      if (disk.failed) expect(outcome, `read ${k}`).toEqual(UNAVAILABLE)
    }
  })

  it('refuses bodies outside the strict shapes', () => {
    const { link, sync, send, pair } = setup()
    expect(refusal(() => sync({ extra: true }))).toEqual([400, 'invalid_body'])
    const attempt = pair()
    const expiresInMs = 1
    for (const body of [
      { type: 'code', size: 22, modules: '1'.repeat(484), expiresInMs },
      { type: 'code', size: 21, modules: MODULES.slice(1), expiresInMs },
      { type: 'code', size: 21, modules: MODULES, ttlMs: 1 },
      { type: 'code', size: 21, modules: MODULES, expiresAt: '2030-01-01T00:00:01.000Z' },
      { type: 'code', size: 21, modules: MODULES, expiresInMs: 0 },
      { type: 'connected', account: ACCOUNT },
      { type: 'linked', account: ACCOUNT + '@s.whatsapp.net' },
      { type: 'linked', account: ACCOUNT, extra: 1 }
    ])
      expect(refusal(() => send(body))).toEqual([400, 'invalid_body'])
    expect(refusal(() => link.cancel({ attemptId: attempt.attemptId, extra: 1 }))).toEqual([400, 'invalid_body'])
  })
})

const ids = (view: ReturnType<WhatsAppLink['view']>) => ({ attemptId: view.attemptId, generation: view.generation })

async function start(root: string, settled = true) {
  const time = clock()
  const app = await createApp({
    config: testConfig((value) => {
      value.storage.path = root
      value.storage.minFreeMb = 2
      value.storage.criticalFreeMb = 1
      value.gateway.hostDataDir = '/host/example'
    }),
    env: { AIRA_INSTALL_MODE: 'standalone' },
    logger: createLogger({ level: 'debug', module: 'test', sink: (line) => logs.push(line) }),
    now: time.now,
    monotonic: time.monotonic,
    clients: { main: queueModel([]) }
  })
  apps.push(app)
  app.completeStartup()
  if (settled) time.advance(10_000)
  const core = await app.listen(0, '127.0.0.1')
  const site = await app.listenSite(0, '127.0.0.1')
  const token = (file: string) => readFileSync(join(root, 'standalone', file), 'utf8').trim()
  return {
    time,
    gateway: `http://127.0.0.1:${core.port}`,
    site: `http://127.0.0.1:${site.port}`,
    owner: token('owner.token'),
    adapter: token('gateway.token'),
    link: token('whatsapp-link.token')
  }
}

describe('managed WhatsApp routes', () => {
  it('keeps the link, gateway and owner credentials apart and never logs a code or account', async () => {
    const root = tmpDir('aira-wa-app-')
    const f = await start(root)
    const runtimeId = randomUUID()
    const link = (path: string, body: unknown, token = f.link) =>
      fetch(f.gateway + '/v3/aira/link/' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    const owner = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(f.site + '/owner-api/core/whatsapp' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-tolongai-token': f.owner, 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })

    for (const token of [f.owner, f.adapter, 'a'.repeat(64), '']) {
      expect((await link('sync', syncBody(runtimeId), token)).status).toBe(401)
      expect((await link('event', {}, token)).status).toBe(401)
    }
    for (const token of [f.link, f.adapter, 'wrong']) {
      const denied = await owner('', undefined, { 'x-tolongai-token': token })
      expect(denied.status).toBe(401)
      expect(denied.headers.get('cache-control')).toBe('no-store')
    }
    // The link credential opens no other route.
    for (const path of ['/v1/aira/turn', '/v2/aira/turn', '/v2/aira/delivery/claim', '/v3/aira/attach-photo'])
      expect((await link('../../..' + path, {})).status).toBe(401)
    expect((await link('../../../v1/chat/completions', {})).status).toBe(503)

    expect((await link('sync', syncBody(runtimeId))).status).toBe(200)
    expect((await link('sync', syncBody(randomUUID()))).status).toBe(409)
    expect((await link('sync', { nope: true })).status).toBe(400)

    expect((await owner('', undefined, { origin: 'https://untrusted.invalid' })).status).toBe(403)
    const badHost = await new Promise<number | undefined>((resolve, reject) => {
      request(f.site + '/owner-api/core/whatsapp', {
        headers: { host: 'untrusted.invalid', 'x-tolongai-token': f.owner }
      })
        .on('response', (response) => resolve(response.statusCode))
        .on('error', reject)
        .end()
    })
    expect(badHost).toBe(403)
    expect((await owner('', {})).status).toBe(405)
    expect((await owner('/pair')).status).toBe(405)
    expect((await owner('/other', {})).status).toBe(404)
    expect((await owner('/pair', {})).status).toBe(400)
    expect((await owner('/pair', {}, { 'content-type': 'text/plain' })).status).toBe(415)

    const view = await owner('')
    expect(view.headers.get('cache-control')).toBe('no-store')
    expect(await view.json()).toEqual({
      schemaVersion: 1,
      state: 'prepared',
      reason: null,
      generation: 0,
      attemptId: null,
      expiresAt: null,
      online: false,
      account: null
    })
    const paired = await owner('/pair', { expectedGeneration: 0 })
    expect(paired.status).toBe(202)
    const { attemptId, generation } = (await paired.json()) as { attemptId: string; generation: number }
    const base = { schemaVersion: 3, runtimeId, attemptId, generation }
    expect((await owner('/code', { attemptId })).status).toBe(409)
    const drawn = { ...base, type: 'code', ordinal: 1, size: 21, modules: MODULES, expiresInMs: 60_000 }
    expect((await link('sync', syncBody(runtimeId, { phase: 'pairing', attemptId, generation }))).status).toBe(200)
    expect((await link('event', drawn)).status).toBe(200)
    const code = await owner('/code', { attemptId })
    expect(code.headers.get('cache-control')).toBe('no-store')
    expect(await code.json()).toMatchObject({ size: 21, modules: MODULES })
    expect(await (await owner('')).text()).not.toContain(MODULES)
    expect((await link('event', { ...base, type: 'linked', account: ACCOUNT })).status).toBe(200)
    expect((await owner('/code', { attemptId })).status).toBe(410)
    expect(await (await owner('/confirm', { attemptId })).json()).toMatchObject({ state: 'ready', account: ACCOUNT })
    expect(await (await owner('/unlink', { expectedGeneration: generation })).json()).toMatchObject({
      state: 'unlinked'
    })

    expect(stored(root)).not.toContain(MODULES)
    expect(logs.join('\n')).not.toContain(MODULES)
    expect(logs.join('\n')).not.toContain(ACCOUNT)
    expect(logs.join('\n')).not.toContain(f.link)
  })

  it('gives a new runtime no lease until the attempt of the lost one has ended', () => {
    const { root, link, time, pair } = setup()
    const attempt = pair()
    time.advance(10_000)
    const next = randomUUID()
    const report = () => link.sync(syncBody(next))
    chmodSync(join(root, 'standalone', 'whatsapp.json'), 0)
    expect(refusal(report)).toEqual(UNAVAILABLE)
    chmodSync(join(root, 'standalone', 'whatsapp.json'), 0o600)
    chmodSync(join(root, 'standalone'), 0o500)
    try {
      expect(report().desired).toBe('idle')
    } finally {
      chmodSync(join(root, 'standalone'), 0o700)
    }
    expect(report().desired).not.toBe('pair')
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'runtime_lost', attemptId: attempt.attemptId })
  })

  it('judges an observed account against the binding of the bridge that saw it, and no other', () => {
    const { link, ready, sync, send, connected, invalidated } = setup()
    const first = ready()
    send({ type: 'failed', reason: 'logged_out' })
    const second = ready()
    for (const stale of [
      observed(OTHER, first.attemptId, first.generation),
      observed(OTHER, second.attemptId, first.generation),
      observed(OTHER, first.attemptId, second.generation)
    ]) {
      expect(sync({ phase: 'running', account: stale, connected: true }).desired).toBe('run')
      expect(link.view()).toMatchObject({ state: 'ready', online: false })
    }
    expect(invalidated).toEqual([])
    expect(connected(OTHER).desired).toBe('idle')
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
  })

  it('ends the grants when a report about an ended run of the same binding arrives late', () => {
    const { link, ready, send, sync, invalidated } = setup()
    const { attemptId, generation } = ready()
    send({ type: 'failed', reason: 'bridge_exited' })
    sync({ phase: 'idle', account: observed(OTHER, attemptId, generation) })
    expect(link.view()).toMatchObject({ state: 'failed', reason: 'wrong_account' })
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
  })

  it('shows a code only while the pairing bridge is known to be alive', () => {
    const { link, time, sync, send } = setup()
    sync()
    const { attemptId } = link.pair({ expectedGeneration: 0 })
    const code = () => send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 60_000 })
    const read = () => link.code({ attemptId })
    // Before any synchronization reported this bridge, its code is not judged yet.
    expect(refusal(code)).toEqual([503, 'starting'])
    sync({ phase: 'pairing' })
    code()
    time.advance(4_999)
    expect(read().size).toBe(21)
    time.advance(1)
    expect(refusal(read)).toEqual([409, 'code_pending'])
    sync({ phase: 'pairing' })
    expect(read().size).toBe(21)
    for (const gone of [{ phase: 'idle' }, { phase: 'pairing', connected: true }]) {
      sync({ phase: 'pairing' })
      sync(gone)
      expect(refusal(read)).toEqual([409, 'code_pending'])
      expect(refusal(code)).toEqual([409, 'stale_event'])
    }
  })

  it('ends a binding that a pending or open attempt keeps when a late report contradicts it', () => {
    for (const write of ['pending', 'stored'] as const) {
      const { root, link, time, runtimeId, invalidated, ready, send, sync } = setup()
      const first = ready()
      send({ type: 'failed', reason: 'bridge_exited' })
      sync()
      disk.failDirectorySync = write === 'pending'
      const pair = () => link.pair({ expectedGeneration: first.generation })
      if (write === 'pending') expect(pair).toThrow()
      else pair()
      // Sent directly: an owner read in between would recover the write first.
      const report = syncBody(runtimeId, {
        session: first.attemptId,
        account: observed(OTHER, first.attemptId, first.generation)
      })
      link.sync(report)
      disk.failDirectorySync = false
      sync()
      // The owner started this attempt on purpose: it goes on, without the contradicted binding.
      const view = link.view()
      expect(view, write).toMatchObject({ state: 'awaiting_scan', generation: first.generation + 1, reason: null })
      expect(invalidated, write).toEqual([bound(ACCOUNT, 1)])
      expect(JSON.parse(stored(root))).toMatchObject({ binding: null, ending: [] })
      // The same account again makes a new binding.
      sync({ phase: 'pairing' })
      send({ type: 'linked', account: ACCOUNT })
      expect(JSON.parse(stored(root)).binding).toEqual(bound(ACCOUNT, 2))
      time.advance(1)
    }
  })

  it('keeps the outcome of a later attempt that only held the contradicted binding', () => {
    const { link, invalidated, ready, send, sync } = setup()
    const first = ready()
    send({ type: 'failed', reason: 'bridge_exited' })
    sync()
    const second = link.pair({ expectedGeneration: first.generation })
    link.cancel({ attemptId: second.attemptId })
    // A generation before the binding's own, or after the attempt's, was never its bridge.
    for (const generation of [0, second.generation + 1]) sync({ account: observed(OTHER, first.attemptId, generation) })
    expect(invalidated).toEqual([])
    sync({ account: observed(OTHER, first.attemptId, first.generation) })
    expect(link.view()).toMatchObject({ state: 'cancelled', reason: 'owner_cancelled' })
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
  })

  it('ends the stored binding when a session goes missing behind a result still to be stored', () => {
    const { root, link, ready, send, sync, invalidated } = setup()
    const { attemptId } = ready()
    const directory = join(root, 'standalone')
    chmodSync(directory, 0o500)
    try {
      expect(() => send({ type: 'failed', reason: 'bridge_exited' })).toThrow()
      expect(sync({ session: null }).desired).toBe('idle')
    } finally {
      chmodSync(directory, 0o700)
    }
    sync({ session: attemptId })
    expect(link.view()).toMatchObject({ state: 'unlinked', reason: 'session_missing', account: null })
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
  })

  it('ends nothing and runs nothing while the runtime cannot read its session', () => {
    const { link, ready, sync, invalidated } = setup()
    const { attemptId } = ready()
    expect(sync({ session: 'unknown' }).desired).toBe('idle')
    expect(link.view()).toMatchObject({ state: 'ready', online: false, attemptId })
    expect(invalidated).toEqual([])
    expect(sync().desired).toBe('run')
  })

  it('refuses every answer when a recovery cannot read the record', () => {
    const { root, link, runtimeId, linked, sync, invalidated } = setup()
    const attemptId = linked()
    const directory = join(root, 'standalone')
    chmodSync(directory, 0o500)
    try {
      expect(() => link.cancel({ attemptId })).toThrow()
    } finally {
      chmodSync(directory, 0o700)
    }
    // The integrity check reads the record and the credential. The third open is the recovery's read.
    const report = syncBody(runtimeId, { session: attemptId })
    for (const run of [
      () => link.view(),
      () => link.code({ attemptId }),
      () => link.confirm({ attemptId }),
      () => link.sync(report)
    ]) {
      disk.failOpen = 3
      disk.failed = false
      expect(refusal(run)).toEqual(UNAVAILABLE)
      expect(disk.failed).toBe(true)
    }
    expect(invalidated).toEqual([])
    sync()
    expect(link.view()).toMatchObject({ state: 'cancelled' })
  })

  it('changes nothing on a refused synchronization of another runtime', () => {
    const { link, runtimeId, ready, connected } = setup()
    const { attemptId } = ready()
    const late = syncBody(runtimeId, { session: attemptId })
    connected()
    const other = syncBody(randomUUID(), { session: null })
    for (const body of [
      { ...other, schemaVersion: 2 },
      { runtimeId: randomUUID() },
      // An earlier report of the holder itself, garbled on its way.
      { ...late, schemaVersion: 2 }
    ]) {
      expect(refusal(() => link.sync(body))).toEqual([400, 'invalid_body'])
      expect(link.view(), JSON.stringify(body)).toMatchObject({ state: 'ready', online: true })
    }
    expect(refusal(() => link.sync({ ...syncBody(runtimeId), schemaVersion: 2 }))).toEqual([400, 'invalid_body'])
    expect(link.view().online).toBe(false)
  })

  it('commits nothing of an operation that it refused', () => {
    // Each prepares a state and gives the operation that will be refused.
    const operations: Record<string, (f: Fixture) => () => unknown> = {
      'link of another account': ({ ready, send, pair, link }) => {
        ready()
        send({ type: 'failed', reason: 'logged_out' })
        pair()
        const at = link.view()
        return () => send({ type: 'linked', account: OTHER }, at)
      },
      cancel: ({ linked, link }) => {
        const attemptId = linked()
        return () => link.cancel({ attemptId })
      },
      confirm: ({ linked, link }) => {
        const attemptId = linked()
        return () => link.confirm({ attemptId })
      },
      unlink: ({ ready, link }) => {
        const { generation } = ready()
        return () => link.unlink({ expectedGeneration: generation })
      },
      pair: ({ sync, link }) => {
        sync()
        return () => link.pair({ expectedGeneration: 0 })
      }
    }
    for (const [name, prepare] of Object.entries(operations)) {
      const f = setup()
      const run = prepare(f)
      const before = stored(f.root)
      const view = f.link.view()
      // The integrity check reads the record and the credential. The third open is the last check before the write.
      disk.failOpen = 3
      disk.failed = false
      expect(refusal(run), name).toEqual(UNAVAILABLE)
      expect(disk.failed, name).toBe(true)
      expect(f.link.view(), name).toEqual(view)
      expect(stored(f.root), name).toBe(before)
      expect(f.invalidated, name).toEqual([])
    }
  })

  it('remembers the seq of an unreadable synchronization of the holder', () => {
    const { link, runtimeId, ready, connected, invalidated } = setup()
    const { attemptId } = ready()
    connected()
    const late = syncBody(runtimeId, { session: null })
    const garbled = syncBody(runtimeId, { session: attemptId, unexpected: true })
    expect(refusal(() => link.sync(garbled))).toEqual([400, 'invalid_body'])
    expect(link.view().online).toBe(false)
    expect(refusal(() => link.sync(late))).toEqual([409, 'stale_event'])
    expect(link.view()).toMatchObject({ state: 'ready' })
    expect(invalidated).toEqual([])
  })

  it('ends the grants of every binding that one recovery overtakes', () => {
    const { root, link, runtimeId, invalidated, ready, send, pair } = setup()
    ready()
    send({ type: 'failed', reason: 'logged_out' })
    const attempt = pair()
    disk.failDirectorySync = true
    expect(() => send({ type: 'linked', account: OTHER })).toThrow()
    disk.failDirectorySync = false
    // The session of the new link is gone before the write of unknown durability is recovered.
    // Sent directly: an owner read in between would recover the write first.
    expect(link.sync(syncBody(runtimeId)).desired).not.toBe('run')
    expect(link.view()).toMatchObject({ state: 'unlinked', reason: 'session_missing' })
    expect(invalidated).toEqual([bound(ACCOUNT, 1), bound(OTHER, 2)])
    expect(JSON.parse(stored(root)).attemptId).toBe(attempt.attemptId)
  })

  it('never starts with equal credentials, also when the first read of one fails', async () => {
    const { root } = setup()
    for (const name of ['owner.token', 'gateway.token'])
      writeFileSync(join(root, 'standalone', name), 'c'.repeat(64) + '\n', { mode: 0o600 })
    for (let k = 1; k <= 3; k++) {
      disk.failOpen = k
      const failure = await start(root).then(
        () => 'started',
        (error: Error) => error.message
      )
      disk.failOpen = 0
      expect(failure, `read ${k}`).not.toBe('started')
    }
  })

  it('ends the grants under the identity they were given, whatever attempts came later', () => {
    const { root, ready, send, pair, link, invalidated } = setup()
    ready()
    const { installationId } = JSON.parse(stored(root))
    send({ type: 'failed', reason: 'bridge_exited' })
    pair()
    send({ type: 'linked', account: OTHER })
    expect(invalidated).toEqual([{ installationId, account: ACCOUNT, generation: 1 }])
    const { generation } = link.confirm({ attemptId: link.view().attemptId })
    link.unlink({ expectedGeneration: generation })
    expect(invalidated.slice(1)).toEqual([{ installationId, account: OTHER, generation: 2 }])
  })

  it('keeps the identity of a binding over a new link of the same account', () => {
    const { link, ready, send, invalidated } = setup()
    ready()
    send({ type: 'failed', reason: 'logged_out' })
    const { generation } = ready()
    link.unlink({ expectedGeneration: generation })
    expect(invalidated).toEqual([bound(ACCOUNT, 1)])
  })

  it('ends after a restart the grants that it could not end before', () => {
    const before = setup()
    const { generation } = before.ready()
    before.grants.fail = true
    expect(() => before.link.unlink({ expectedGeneration: generation })).toThrow()
    const after = setup(before.root)
    expect(after.link.view()).toMatchObject({ state: 'unlinked', reason: 'owner_cancelled' })
    expect(after.invalidated).toEqual([bound(ACCOUNT, 1)])
    expect(setup(before.root).invalidated).toEqual([])
  })

  it('never takes back that an attempt was scanned or lost its bridge', () => {
    for (const gone of [{ phase: 'pairing', connected: true }, { phase: 'idle' }]) {
      const { link, sync, send, pair } = setup()
      const { attemptId } = pair()
      sync(gone)
      sync({ phase: 'pairing' })
      const code = () => send({ type: 'code', size: 21, modules: MODULES, expiresInMs: 60_000 })
      expect(refusal(code)).toEqual([409, 'stale_event'])
      expect(refusal(() => link.code({ attemptId }))).toEqual([409, 'code_pending'])
    }
  })

  it('refuses to start when two of the loaded credentials are equal, however the files changed meanwhile', async () => {
    const { root } = setup()
    const path = (name: string) => join(root, 'standalone', name)
    let swapped = false
    disk.onOpen = (opened) => {
      // The gateway has loaded its credential. The link reads its record next, then the files.
      if (swapped || !opened.endsWith('/standalone/whatsapp.json')) return
      swapped = true
      const [gateway, link] = [readFileSync(path('gateway.token')), readFileSync(path('whatsapp-link.token'))]
      writeFileSync(path('gateway.token'), link)
      writeFileSync(path('whatsapp-link.token'), gateway)
    }
    const failure = await start(root).then(
      () => 'started',
      (error: Error) => error.message
    )
    expect(swapped).toBe(true)
    expect(failure).toBe('the standalone private credentials must all differ')
  })

  it('refuses to start when the link credential equals another one, and says nothing about it', async () => {
    for (const other of ['owner.token', 'gateway.token']) {
      const { root } = setup()
      const value = 'c'.repeat(64)
      for (const name of [other, 'whatsapp-link.token'])
        writeFileSync(join(root, 'standalone', name), value + '\n', { mode: 0o600 })
      const failure = await start(root).then(
        () => 'started',
        (error: Error) => error.message
      )
      expect(failure).toBe('the standalone private credentials must all differ')
      expect(logs.join('\n')).not.toContain(value)
    }
  })

  it('answers 503 on the routes while a file is damaged under a running core', async () => {
    const root = tmpDir('aira-wa-live-')
    const f = await start(root)
    const runtimeId = randomUUID()
    const sync = () =>
      fetch(f.gateway + '/v3/aira/link/sync', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + f.link, 'content-type': 'application/json' },
        body: JSON.stringify(syncBody(runtimeId))
      })
    expect((await sync()).status).toBe(200)
    writeFileSync(join(root, 'standalone', 'whatsapp.json'), '{}\n')
    for (const [route, init] of [
      ['', {}],
      ['/pair', { method: 'POST', body: '{"expectedGeneration":0}' }]
    ] as const) {
      const response = await fetch(f.site + '/owner-api/core/whatsapp' + route, {
        ...init,
        headers: { 'x-tolongai-token': f.owner, 'content-type': 'application/json' }
      })
      expect([response.status, await response.json()]).toEqual([503, { error: 'whatsapp_unavailable' }])
    }
    expect((await sync()).status).toBe(503)
  })

  it('starts with WhatsApp closed when a private file is damaged, and leaves the file alone', async () => {
    for (const file of ['whatsapp.json', 'whatsapp-link.token']) {
      const { root, ready } = setup()
      ready()
      const path = join(root, 'standalone', file)
      const token = readFileSync(join(root, 'standalone', 'whatsapp-link.token'), 'utf8').trim()
      const damaged = '{"account":"' + ACCOUNT
      writeFileSync(path, damaged)
      const f = await start(root)
      for (const [route, init] of [
        ['', {}],
        ['/pair', { method: 'POST', body: '{"expectedGeneration":1}' }]
      ] as const) {
        const response = await fetch(f.site + '/owner-api/core/whatsapp' + route, {
          ...init,
          headers: { 'x-tolongai-token': f.owner, 'content-type': 'application/json' }
        })
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ error: 'whatsapp_unavailable' })
      }
      const sync = await fetch(f.gateway + '/v3/aira/link/sync', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(syncBody(randomUUID()))
      })
      expect(sync.ok).toBe(false)
      expect(readFileSync(path, 'utf8')).toBe(damaged)
      expect(logs.join('\n')).toContain('whatsapp.state_unavailable')
      expect(logs.join('\n')).not.toContain(ACCOUNT)
    }
  })

  it('excludes a Hermes attachment at its start although the link could not be loaded', async () => {
    const connect = {
      schemaVersion: 2,
      adapterVersion: 'hermes-v0.23.4',
      profile: 'fixture',
      action: 'connect',
      capabilities: ['text']
    }
    const cases = [
      ['whatsapp-link.token', true, 409],
      ['whatsapp.json', true, 409],
      // Neither a binding that is not ready nor no binding at all can have a bridge in `run`.
      ['whatsapp-link.token', 'unlinked', 200],
      ['whatsapp-link.token', false, 200]
    ] as const
    for (const [file, binding, status] of cases) {
      const before = setup()
      if (binding) {
        const { generation } = before.ready()
        if (binding === 'unlinked') before.link.unlink({ expectedGeneration: generation })
      }
      writeFileSync(join(before.root, 'standalone', file), 'damaged\n')
      // The token file is read for the link only after it is damaged.
      const f = await start(before.root, false)
      const attach = async () => {
        const response = await fetch(f.gateway + '/v2/aira/attach-check', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + f.adapter, 'content-type': 'application/json' },
          body: JSON.stringify({ ...connect, deadlineMs: f.time.now().getTime() + 5_000 })
        })
        return [response.status, ((await response.json()) as { error?: { code: string } }).error?.code]
      }
      const label = `${file}, binding ${binding}`
      const refused = [409, 'whatsapp_runtime_active']
      expect(await attach(), label).toEqual(status === 409 ? refused : [200, undefined])
      f.time.advance(9_999)
      expect(await attach(), label).toEqual(status === 409 ? refused : [200, undefined])
      f.time.advance(1)
      expect(await attach(), label).toEqual([200, undefined])
    }
  })

  it('drops the judgement on a synchronization that is not JSON, and not on such an event', async () => {
    const before = setup()
    const { attemptId } = before.ready()
    const root = before.root
    const f = await start(root)
    const runtimeId = randomUUID()
    const post = (path: string, body: string) =>
      fetch(f.gateway + '/v3/aira/link/' + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + f.link, 'content-type': 'application/json' },
        body
      })
    const bridge = { attemptId, generation: 1 }
    const running = { phase: 'running', session: attemptId, account: ACCOUNT, connected: true, ...bridge }
    const sync = () => post('sync', JSON.stringify(syncBody(runtimeId, running)))
    const online = async () => {
      const response = await fetch(f.site + '/owner-api/core/whatsapp', { headers: { 'x-tolongai-token': f.owner } })
      return ((await response.json()) as { online: boolean }).online
    }
    // Past the size bound the gateway also cuts the connection, so that no answer may arrive.
    const status = async (path: string, body: string) => {
      try {
        const response = await post(path, body)
        return [response.status, await response.json()]
      } catch {
        return 'cut off'
      }
    }
    for (const [body, answer] of [
      ['{"schemaVersion":3,', [400, { error: { code: 'gateway_malformed' } }]],
      ['x'.repeat(200_000), 'cut off']
    ] as const) {
      expect((await sync()).status).toBe(200)
      expect(await online()).toBe(true)
      expect(await status('event', body)).toEqual(answer)
      expect(await online()).toBe(true)
      expect(await status('sync', body)).toEqual(answer)
      await vi.waitFor(async () => expect(await online()).toBe(false))
    }
  })

  it('keeps a Hermes route and a managed runtime exclusive on every attachment protocol', async () => {
    const f = await start(tmpDir('aira-wa-hermes-'))
    const post = async (path: string, body: unknown, token: string) => {
      const response = await fetch(f.gateway + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
      return { status: response.status, body: (await response.json()) as Record<string, unknown> }
    }
    const profile = { adapterVersion: 'hermes-v0.23.4', profile: 'fixture' }
    const deadlineMs = () => f.time.now().getTime() + 5_000
    const connects = () =>
      [
        ['/v1/aira/attach-check', { schemaVersion: 1, ...profile, action: 'connect' }],
        [
          '/v2/aira/attach-check',
          { schemaVersion: 2, ...profile, action: 'connect', capabilities: ['text'], deadlineMs: deadlineMs() }
        ],
        [
          '/v3/aira/attach-photo',
          {
            schemaVersion: 3,
            ...profile,
            action: 'connect',
            parentRouteId: randomUUID(),
            helperSha256: 'd'.repeat(64),
            mimes: ['image/jpeg', 'image/png'],
            deadlineMs: deadlineMs()
          }
        ]
      ] as const
    const runtimeId = randomUUID()
    const sync = () => post('/v3/aira/link/sync', syncBody(runtimeId), f.link)
    expect((await sync()).status).toBe(200)
    for (const [path, body] of connects()) {
      const refused = await post(path, body, f.adapter)
      expect(refused).toEqual({ status: 409, body: { error: { code: 'whatsapp_runtime_active' } } })
    }
    for (const action of ['disconnect', 'downgrade']) {
      const body = { schemaVersion: 2, ...profile, action, routeId: randomUUID(), deadlineMs: deadlineMs() }
      expect(await post('/v2/aira/attach-check', body, f.adapter)).not.toMatchObject({
        body: { error: { code: 'whatsapp_runtime_active' } }
      })
    }
    // The runtime goes away: its binding alone blocks nothing.
    f.time.advance(10_000)
    const [path, body] = connects()[1]
    expect((await post(path, body, f.adapter)).status).toBe(200)

    expect((await sync()).body).toMatchObject({ desired: 'idle' })
    const pair = await fetch(f.site + '/owner-api/core/whatsapp/pair', {
      method: 'POST',
      headers: { 'x-tolongai-token': f.owner, 'content-type': 'application/json' },
      body: '{"expectedGeneration":0}'
    })
    expect([pair.status, await pair.json()]).toEqual([409, { error: 'hermes_route_active' }])
  })

  it('answers 503 capability_unavailable on a legacy installation and has no link routes', async () => {
    const owner = createServer((_request, response) => response.writeHead(200).end('{"markets":{}}'))
    await new Promise<void>((resolve) => owner.listen(0, '127.0.0.1', resolve))
    const { port } = owner.address() as AddressInfo
    const f = await startApp(queueModel([]), { env: { AIRA_OWNER_API_ORIGIN: 'http://127.0.0.1:' + port } })
    const site = await f.app.listenSite(0, '127.0.0.1')
    for (const [path, method] of [
      ['', 'GET'],
      ['/pair', 'POST']
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${site.port}/owner-api/core/whatsapp${path}`, {
        method,
        headers: { 'x-tolongai-token': 'legacy-owner' }
      })
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'capability_unavailable' })
    }
    expect(existsSync(join(f.app.paths.root, 'standalone'))).toBe(false)
    owner.close()
  })
})

describe('the built bundle registry', () => {
  it('is copied byte for byte to where the host CLI reads it, and its hash is the bundle id', () => {
    const root = tmpDir('aira-wa-build-')
    for (const path of [
      'site/public/dashboard/fonts',
      'src/storage/migrations',
      'scripts/updater/offline-snapshot.py',
      'src/whatsapp-runtime/bundle.json',
      'src/whatsapp-runtime/gate'
    ])
      cpSync(path, join(root, path), { recursive: true })
    execFileSync(process.execPath, [resolve('scripts/copy-assets.mjs')], { cwd: root })
    const built = readFileSync(join(root, 'dist/src/whatsapp-runtime/bundle.json'))
    expect(built.equals(readFileSync('src/whatsapp-runtime/bundle.json'))).toBe(true)
    expect(createHash('sha256').update(built).digest('hex')).toBe(bundleId)
    // The runtime loads its gate and the gate's registry from beside the built code.
    for (const file of ['aira-gate.mjs', 'registry.json']) {
      const source = readFileSync(join('src/whatsapp-runtime/gate', file))
      expect(readFileSync(join(root, 'dist/src/whatsapp-runtime/gate', file)).equals(source)).toBe(true)
    }
  })
})
