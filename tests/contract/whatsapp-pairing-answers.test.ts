import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { core, useCoreTransport } from '../../site/src/lib/core.js'
import { createWhatsAppLink } from '../../src/whatsapp/link.js'
import { loadBundleRegistry } from '../../src/whatsapp/protocol.js'
import { tmpDir } from '../support/tmp.js'

// The dashboard's checks against what the real link answers: no valid answer may be refused. Invented values only.

const ACCOUNT = '1234567890'
const bundleId = loadBundleRegistry().id

function fixture() {
  let at = Date.parse('2030-01-01T00:00:00.000Z')
  const link = createWhatsAppLink({
    dataRoot: tmpDir('aira-wa-answers-'),
    bundleId,
    buildSha: 'unknown',
    now: () => new Date(at),
    monotonic: () => at
  })
  at += 10_000
  const runtimeId = randomUUID()
  let seq = 0
  const sync = (phase = 'idle') =>
    link.sync({
      schemaVersion: 3,
      runtimeId,
      seq: ++seq,
      bundleId,
      buildSha: 'unknown',
      phase,
      session: link.view().attemptId,
      account: null,
      connected: false,
      attemptId: phase === 'pairing' ? link.view().attemptId : null,
      generation: phase === 'pairing' ? link.view().generation : null
    })
  const send = (body: Record<string, unknown>) => {
    const { attemptId, generation } = link.view()
    link.event({ schemaVersion: 3, runtimeId, attemptId, generation, ...body })
  }
  const pair = () => {
    sync()
    return link.pair({ expectedGeneration: link.view().generation }).attemptId!
  }
  const linked = () => {
    const attemptId = pair()
    send({ type: 'linked', account: ACCOUNT })
    return attemptId
  }
  const unlink = () => link.unlink({ expectedGeneration: link.view().generation })
  return { link, sync, send, pair, linked, unlink }
}
type Fixture = ReturnType<typeof fixture>

const ready = (f: Fixture) => f.link.confirm({ attemptId: f.linked() })
const fail = (f: Fixture, reason: string) => f.send({ type: 'failed', reason })
/** A new attempt, or a confirmed account, that then fails. */
const failed = (reach: (f: Fixture) => unknown, reason: string) => (f: Fixture) => {
  reach(f)
  fail(f, reason)
}
const unlinked = (reach: (f: Fixture) => unknown) => (f: Fixture) => {
  reach(f)
  f.unlink()
}

const states: [string, (f: Fixture) => unknown][] = [
  ['absent', () => {}],
  ['prepared', (f) => f.sync()],
  ['awaiting_scan', (f) => f.pair()],
  ['linked_unapproved', (f) => f.linked()],
  ['ready', ready],
  ['expired', failed((f) => f.pair(), 'timeout')],
  ['failed', failed((f) => f.pair(), 'bridge_exited')],
  ['failed', failed(ready, 'logged_out')],
  ['cancelled', (f) => f.link.cancel({ attemptId: f.pair() })],
  ['cancelled', (f) => f.link.cancel({ attemptId: f.linked() })],
  ['unlinked', unlinked(ready)],
  ['unlinked', unlinked((f) => f.sync())]
]

const answers = (body: unknown) => useCoreTransport(async () => new Response(JSON.stringify(body)))

describe('the pairing answers the dashboard accepts', () => {
  it.each(states)('takes the real %s answer', async (state, reach) => {
    const f = fixture()
    reach(f)
    const view = f.link.view()
    expect(view.state).toBe(state)
    answers(view)
    await expect(core.whatsapp()).resolves.toMatchObject({ ...view })
  })

  const next = (f: Fixture) => ({ expectedGeneration: f.link.view().generation })
  const actions: [string, (f: Fixture) => [unknown, () => Promise<unknown>]][] = [
    [
      'Show Code',
      (f) => {
        f.sync()
        const asked = next(f)
        return [f.link.pair(asked), () => core.pairWhatsApp(asked.expectedGeneration)]
      }
    ],
    [
      'Confirm',
      (f) =>
        asked(f.linked(), (attemptId) => {
          const answer = f.link.confirm({ attemptId })
          return [answer, (id) => core.confirmWhatsApp(id, answer.account!)]
        })
    ],
    ['Cancel', (f) => asked(f.pair(), (attemptId) => [f.link.cancel({ attemptId }), core.cancelWhatsApp])],
    [
      'a Cancel of a confirmed account',
      (f) => asked(ready(f).attemptId!, (attemptId) => [f.link.cancel({ attemptId }), core.cancelWhatsApp])
    ],
    [
      'a Cancel that another attempt overtook',
      (f) => {
        const first = f.pair()
        f.link.cancel({ attemptId: first })
        f.pair()
        return asked(first, (attemptId) => [f.link.cancel({ attemptId }), core.cancelWhatsApp])
      }
    ],
    [
      'Unlink',
      (f) => {
        ready(f)
        return unlinking(f)
      }
    ],
    ['an Unlink before any runtime', unlinking]
  ]
  function asked(
    attemptId: string,
    run: (attemptId: string) => [unknown, (attemptId: string) => Promise<unknown>]
  ): [unknown, () => Promise<unknown>] {
    const [answer, ask] = run(attemptId)
    return [answer, () => ask(attemptId)]
  }
  function unlinking(f: Fixture): [unknown, () => Promise<unknown>] {
    const body = next(f)
    return [f.link.unlink(body), () => core.unlinkWhatsApp(body.expectedGeneration)]
  }

  it.each(actions)('takes the real answer to %s', async (_name, run) => {
    const [answer, ask] = run(fixture())
    answers(answer)
    await expect(ask()).resolves.toMatchObject(answer as object)
  })

  it('takes the real code answer', async () => {
    const f = fixture()
    const attemptId = f.pair()
    // The pairing bridge reports itself before it shows a code.
    f.sync('pairing')
    f.send({ type: 'code', ordinal: 1, size: 21, modules: '1'.repeat(441), expiresInMs: 20_000 })
    const code = f.link.code({ attemptId })
    answers(code)
    await expect(core.whatsAppCode(attemptId)).resolves.toMatchObject(code)
  })
})
