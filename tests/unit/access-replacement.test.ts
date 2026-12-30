import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToGate } from '../../src/access/gate-protocol.js'
import type { LinkAnswer } from '../../src/whatsapp/protocol.js'
import type { BridgeHandlers, startBridge } from '../../src/whatsapp-runtime/bridge.js'
import { markSession } from '../../src/whatsapp-runtime/files.js'
import { createRuntime } from '../../src/whatsapp-runtime/runtime.js'
import { fakeBundle } from '../fixtures/whatsapp-runtime/bundle.js'
import { syntheticCreds } from '../fixtures/whatsapp-runtime/creds.mjs'
import { tmpDir } from '../support/tmp.js'

// Which bridge gets the access of an answer (docs/trd/access-requests.md#runtime-connection). Invented values only.

const ATTEMPT = '00000000-0000-4000-8000-000000000001'
const PHONE = '1234567@s.whatsapp.net'
const GRANT = { kind: 'dm' as const, address: PHONE, lid: null, epoch: 1, cutoff: 1 }
const ANSWER: LinkAnswer = {
  desired: 'run',
  attemptId: ATTEMPT,
  generation: 1,
  access: { generation: 1, grants: [GRANT], commands: [{ type: 'open', requestId: 'r', epoch: 2, cutoff: 5 }] }
}

let runtime: ReturnType<typeof createRuntime> | undefined
afterEach(async () => {
  await runtime?.stop()
})

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 8000, interval: 10 })

describe('a bridge that replaced the one a synchronization showed', () => {
  it('gets no grant and no command until it is itself connected and confirmed', async () => {
    const bundle = fakeBundle()
    const session = join(tmpDir('aira-replace-'), 'session')
    mkdirSync(session, { mode: 0o700 })
    writeFileSync(join(session, 'creds.json'), JSON.stringify(syntheticCreds()), { mode: 0o600 })
    markSession(session, ATTEMPT)

    let time = 0
    let hold: Promise<void> | undefined
    let held = 0
    let syncs = 0
    const bridges: { handlers: BridgeHandlers; posted: ToGate[]; stopped: boolean }[] = []
    const spawn: typeof startBridge = async (_options, handlers) => {
      const bridge = { handlers, posted: [] as ToGate[], stopped: false }
      bridges.push(bridge)
      return {
        post: (message) => void bridge.posted.push(message),
        send: async () => 'confirmed',
        group: async () => undefined,
        stop: async () => {
          bridge.stopped = true
        }
      }
    }
    runtime = createRuntime({
      client: {
        async sync() {
          syncs++
          if (hold) {
            held++
            await hold
          }
          return ANSWER
        },
        event: async () => true
      },
      bridgeDir: bundle.dir,
      sessionDir: session,
      bundleId: bundle.registry.id,
      buildSha: 'x',
      registry: bundle.registry,
      treeId: bundle.tree,
      gate: bundle.gate,
      startBridge: spawn,
      log: () => {},
      syncMs: 10,
      lossMs: 5000,
      monotonic: () => time
    })
    runtime.start()
    const user = { id: '1234567890:7@s.whatsapp.net' }
    const listed = (index: number) =>
      bridges[index]!.posted.flatMap((message) => (message.type === 'grants' ? message.grants : []))
    await until(() => expect(bridges).toHaveLength(1))
    bridges[0]!.handlers.event({ event: 'connected', user })
    await until(() => expect(listed(0)).not.toEqual([]))

    // A request leaves late in the lease, and the watchdog fires while its answer travels.
    time = 4000
    let release = () => {}
    hold = new Promise<void>((done) => (release = done))
    await until(() => expect(held).toBe(1))
    time = 5500
    await until(() => expect(bridges[0]!.stopped).toBe(true))
    hold = undefined
    const before = syncs
    release()
    await until(() => expect(bridges).toHaveLength(2))
    await until(() => expect(syncs).toBeGreaterThan(before + 2))
    expect(listed(1)).toEqual([])
    expect(bridges[1]!.posted.filter((message) => message.type !== 'grants')).toEqual([])

    bridges[1]!.handlers.event({ event: 'connected', user })
    await until(() => expect(listed(1)).not.toEqual([]))
  })
})
