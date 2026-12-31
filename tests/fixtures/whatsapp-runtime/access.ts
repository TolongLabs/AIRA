import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, onTestFailed, vi } from 'vitest'
import { activationRevision } from '../../../src/character/revision.js'
import type { ModelClient, ModelRequest } from '../../../src/models/types.js'
import type { LinkAnswer } from '../../../src/whatsapp/protocol.js'
import { createLinkClient, type LinkClient } from '../../../src/whatsapp-runtime/client.js'
import { createRuntime, STOP_AFTER_MS } from '../../../src/whatsapp-runtime/runtime.js'
import { type Answer, queueModel } from '../../support/app.js'
import { tmpDir } from '../../support/tmp.js'
import { fakeBundle } from './bundle.js'
import { type Core, startCore } from './core.js'

// The real core, the real runtime and the real gate over the stand-in bridge. Every id is invented.

export const PHONE = '1234567@s.whatsapp.net'
export const OTHER = '123456@s.whatsapp.net'

const runtimes: ReturnType<typeof createRuntime>[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.stop()
})

export const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 20 })
export const seconds = () => Math.floor(Date.now() / 1000)
export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** Every regular file below these directories that holds the words. */
export function filesHolding(words: string, ...dirs: string[]): string[] {
  return dirs.flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .map((name) => join(dir, name))
      .filter((path) => statSync(path).isFile() && readFileSync(path).includes(words))
  )
}

export interface Sent {
  chatId: string
  message: string
}

/** A model whose first answer waits until the test releases it. */
export function heldModel(answers: Answer[] = [{ text: 'late reply' }]) {
  const requests: ModelRequest[] = []
  const signals: (AbortSignal | undefined)[] = []
  let release = () => {}
  const held = new Promise<void>((done) => (release = done))
  const inner = queueModel(answers)
  const model: ModelClient & { requests: ModelRequest[] } = {
    requests,
    async call(request, signal) {
      requests.push(request)
      signals.push(signal)
      await held
      return inner.call(request, signal)
    }
  }
  return { model, signals, release }
}

export async function accessFlow(
  model: ModelClient & { requests: unknown[] } = queueModel([{ text: 'reply one' }]),
  /** `realClock` waits out each cutoff. Without it the core's clock skips there, and messages are stamped after it. */
  options: { realClock?: boolean } = {}
) {
  let core: Core = await startCore({ model })
  /** The earliest server time of a new message: just after the newest cutoff. */
  let after = 0
  const bundle = fakeBundle()
  const home = tmpDir('aira-access-session-')
  const session = join(home, 'session')
  const control = join(home, 'control')
  mkdirSync(session, { mode: 0o700 })
  mkdirSync(control)
  const events: string[] = []
  /** What the runtime asked the access routes, in order. */
  const asked: { path: string; body: Record<string, unknown>; answer?: unknown }[] = []
  // Without this record a lost report looks like one that was never sent.
  onTestFailed(() => console.error('runtime:', events, 'asked:', JSON.stringify(asked)))
  const faults = {
    lose: undefined as string | undefined,
    /** Runs before a synchronization leaves the runtime. */
    sync: undefined as (() => Promise<unknown>) | undefined,
    /** Nothing reaches the core: no synchronization, event or access request. */
    offline: false,
    /** Runs before a request reaches the core, or before its answer reaches the runtime. */
    before: undefined as ((action: string) => Promise<unknown>) | undefined,
    after: undefined as ((action: string) => Promise<unknown>) | undefined
  }
  const real = () => createLinkClient(core.gatewayUrl, core.linkToken)
  /** Every answer of the link to a synchronization. */
  const answers: LinkAnswer[] = []
  const client: LinkClient = {
    async sync(body) {
      if (faults.offline) return undefined
      await faults.sync?.()
      const answer = await real().sync(body)
      if (answer) answers.push(answer)
      return answer
    },
    event: async (body, refused) => !faults.offline && real().event(body, refused),
    async access(action, body, timeoutMs) {
      const entry: (typeof asked)[number] = { path: action, body: body as Record<string, unknown> }
      asked.push(entry)
      if (faults.offline) return undefined
      await faults.before?.(action)
      const answer = await real().access!(action, body, timeoutMs)
      entry.answer = answer
      await faults.after?.(action)
      // The core did it; the answer never arrives.
      return faults.lose === action ? undefined : answer
    }
  }
  const start = () => {
    const runtime = createRuntime({
      client,
      bridgeDir: bundle.dir,
      sessionDir: session,
      bundleId: bundle.registry.id,
      buildSha: 'unknown',
      registry: bundle.registry,
      treeId: bundle.tree,
      gate: bundle.gate,
      log: (event, reason) => events.push(reason ? `${event} ${reason}` : event),
      syncMs: 50,
      // The real limit: a bridge that a short stall stops takes the reports it still holds with it.
      lossMs: STOP_AFTER_MS,
      killMs: 300
    })
    runtimes.push(runtime)
    runtime.start()
    return runtime
  }
  let runtime = start()
  const trigger = (name: string) => writeFileSync(join(control, 'trigger'), name)
  const bridgeStarted = () => existsSync(join(control, 'started.json'))

  async function link() {
    await until(async () => expect((await core.view()).state).not.toBe('absent'))
    let attempt = ''
    await until(async () => {
      const response = await core.owner('/pair', { expectedGeneration: (await core.view()).generation })
      expect(response.status).toBe(202)
      attempt = response.body.attemptId!
    })
    await until(async () => expect((await core.owner('/code', { attemptId: attempt })).status).toBe(200))
    trigger('scan')
    await until(async () => expect((await core.view()).state).toBe('linked_unapproved'))
    await core.owner('/confirm', { attemptId: attempt })
    await online()
  }
  const online = () => until(async () => expect(await core.view()).toMatchObject({ state: 'ready', online: true }))

  /** One batch in the bridge's inbound loop, and until the bridge has read it. */
  async function emit(messages: unknown[], type = 'notify') {
    const path = join(control, 'inbox.json')
    writeFileSync(path + '.tmp', JSON.stringify({ type, messages }))
    renameSync(path + '.tmp', path)
    await until(() => expect(existsSync(path)).toBe(false))
  }
  const message = (text: string, over: { from?: string; alt?: string; mid?: string; at?: number } = {}) => ({
    key: {
      remoteJid: over.from ?? PHONE,
      ...(over.alt ? { remoteJidAlt: over.alt } : {}),
      fromMe: false,
      id: over.mid ?? randomUUID()
    },
    message: { conversation: text },
    messageTimestamp: over.at ?? Math.max(seconds(), after),
    pushName: 'Fixture'
  })

  /** WhatsApp told the library that these two are one person: the records it keeps in the session. */
  const known = (phone: string, lid: string) => {
    const [pn, id] = [phone, lid].map((each) => each.split('@')[0]!)
    writeFileSync(join(session, `lid-mapping-${pn}.json`), JSON.stringify(id))
    writeFileSync(join(session, `lid-mapping-${id}_reverse.json`), JSON.stringify(pn))
  }

  const sent = (): Sent[] => {
    const path = join(control, 'sent.log')
    return existsSync(path)
      ? readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Sent)
      : []
  }
  const rows = <T = Record<string, unknown>>(sql: string) => core.app.storage.read((db) => db.prepare(sql).all() as T[])

  const requests = async () => (await core.access()).body
  async function approve(address = PHONE) {
    let listed: Awaited<ReturnType<typeof requests>>
    await until(async () => {
      listed = await requests()
      expect(listed.requests.some((r) => r.identity.address === address && r.state === 'requested')).toBe(true)
    })
    const request = listed!.requests.find((r) => r.identity.address === address)!
    const pack = [...core.app.packs().packs.values()][0]!
    const result = await core.access(`/${request.requestId}/approve`, {
      nonce: request.nonce,
      policyRevision: listed!.policyRevision,
      character: pack.id,
      characterRevision: activationRevision(pack)
    })
    expect(result).toMatchObject({ status: 200, body: { state: 'active' } })
    const cutoff = rows<{ cutoff: number }>("SELECT cutoff FROM access_scope WHERE state = 'active'").at(-1)!.cutoff
    // Only a message after the cutoff counts.
    if (options.realClock) await until(() => expect(seconds()).toBeGreaterThan(cutoff))
    else {
      after = cutoff + 1
      core.skipTo(after * 1000)
      // Two synchronizations, so that the gate holds the list.
      await sleep(200)
    }
    return { requestId: request.requestId, cutoff }
  }
  /** The approval of the one request, whatever it answers. */
  async function tryApprove() {
    const listed = await requests()
    const request = listed.requests[0]!
    const pack = [...core.app.packs().packs.values()][0]!
    return core.access(`/${request.requestId}/approve`, {
      nonce: request.nonce,
      policyRevision: listed.policyRevision,
      character: pack.id,
      characterRevision: activationRevision(pack)
    })
  }
  /** Attaches a typed Hermes route and returns its turns, or undefined while the core refuses the attachment. */
  async function attachHermes() {
    const post = async (path: string, body: unknown) => {
      const response = await fetch(core.gatewayUrl + path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + readFileSync(join(core.root, 'standalone', 'gateway.token'), 'utf8').trim(),
          'content-type': 'application/json'
        },
        body: JSON.stringify(body)
      })
      return { status: response.status, body: (await response.json()) as { hermes?: { routeId: string } } }
    }
    const attached = await post('/v2/aira/attach-check', {
      schemaVersion: 2,
      adapterVersion: 'hermes-v0.23.4',
      profile: 'fixture',
      action: 'connect',
      capabilities: ['text'],
      // Inside the ten seconds by the core's clock, which tests move forward.
      deadlineMs: core.time() + 9000
    })
    if (attached.status !== 200) return undefined
    const routeId = attached.body.hermes!.routeId
    return {
      routeId,
      turn: (chat: string, mid: string = randomUUID()) =>
        post('/v2/aira/turn', {
          schemaVersion: 2,
          profile: 'fixture',
          routeId,
          platform: 'whatsapp',
          kind: 'dm',
          chat,
          sender: chat,
          mid,
          text: 'from the other route'
        }),
      post
    }
  }
  async function decide(requestId: string, action: 'revoke' | 'block') {
    const listed = await requests()
    const request = listed.requests.find((r) => r.requestId === requestId)!
    return core.access(`/${requestId}/${action}`, { nonce: request.nonce, policyRevision: listed.policyRevision })
  }

  return {
    core: () => core,
    model,
    events,
    asked,
    faults,
    control,
    session,
    home,
    link,
    online,
    emit,
    message,
    known,
    sent,
    rows,
    run: (sql: string) => core.app.storage.tx((db) => db.exec(sql)),
    answers,
    requests,
    approve,
    tryApprove,
    attachHermes,
    decide,
    trigger,
    bridgeStarted,
    stop: () => runtime.stop(),
    token: (file: string) => readFileSync(join(core.root, 'standalone', file), 'utf8').trim(),
    async restartRuntime() {
      await runtime.stop()
      rmSync(join(control, 'started.json'), { force: true })
      // The core admits the next runtime only after ten seconds without the old one.
      core.elapse(10_000)
      runtime = start()
    },
    async restartCore() {
      await core.app.close()
      core = await startCore({ model, root: core.root })
      after = 0
      await online()
    }
  }
}
