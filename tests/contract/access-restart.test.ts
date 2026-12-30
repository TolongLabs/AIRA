import { describe, expect, it } from 'vitest'
import { accessFlow, filesHolding, sleep, until } from '../fixtures/whatsapp-runtime/access.js'

// What a restart of either side keeps closed (docs/trd/access-requests.md#activation).

const MARKER = 'marker-4c1d9e77'
const turns = <T extends { path: string }>(asked: T[]) => asked.filter((a) => a.path === 'turn')

describe('managed access across restarts', () => {
  // On the real clock: the cutoff is waited out, as an installation would.
  it('never answers text from before the cutoff, also after a restart of either side', async () => {
    const f = await accessFlow(undefined, { realClock: true })
    await f.link()
    const early = f.message(MARKER)
    await f.emit([early])
    const { cutoff } = await f.approve()
    await f.restartRuntime()
    await f.online()
    await until(() => expect(f.bridgeStarted()).toBe(true))
    await sleep(500)
    await f.emit([early, f.message(MARKER, { at: cutoff })])
    await f.restartCore()
    await sleep(500)
    await f.emit([early, f.message(MARKER, { at: cutoff })])
    await sleep(500)
    expect(turns(f.asked)).toEqual([])
    expect(f.model.requests).toEqual([])
    expect(f.sent()).toEqual([])
    expect(filesHolding(MARKER, f.core().root, f.home)).toEqual([])
    // And the grant still works for what arrives now.
    await f.emit([f.message('after both restarts')])
    await until(() => expect(f.sent()).toHaveLength(1))
  }, 60_000)

  it('refuses an approval until a restarted bridge has seen a message, and then approves', async () => {
    const f = await accessFlow()
    await f.link()
    await f.emit([f.message('first')])
    await until(async () => expect((await f.requests()).requests).toHaveLength(1))
    await f.restartRuntime()
    await f.online()
    await until(() => expect(f.bridgeStarted()).toBe(true))
    await sleep(500)
    const refused = await f.tryApprove()
    expect(refused).toMatchObject({ status: 409, body: { error: 'clock_unverified' } })
    expect(f.rows('SELECT state FROM access_scope')).toEqual([{ state: 'requested' }])
    expect(f.rows('SELECT * FROM chat')).toEqual([])
    // The contact's next message gives the connection WhatsApp's time; it is not answered.
    await f.emit([f.message('another one')])
    await sleep(300)
    await f.approve()
    await f.emit([f.message('after approval')])
    await until(() => expect(f.sent()).toHaveLength(1))
    expect(f.model.requests).toHaveLength(1)
  }, 60_000)
})
