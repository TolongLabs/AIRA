import { describe, expect, it, vi } from 'vitest'

// The real pairing store behind the real sign-in transport, with answers released by hand. Invented values only.

interface Sent {
  path: string
  once: boolean
  answer(body: unknown, status?: number): Promise<void>
}

const settle = async () => {
  for (let turn = 0; turn < 10; turn++) await new Promise((done) => setTimeout(done, 0))
}

async function load() {
  vi.resetModules()
  const { core, useCoreTransport } = await import('../../site/src/lib/core.js')
  const { credentialFeed, signedTransport } = await import('../../site/src/dashboard/credential.js')
  const { pairingStore } = await import('../../site/src/dashboard/whatsapp-pairing-store.js')
  const reducer = await import('../../site/src/dashboard/whatsapp-pairing-reducer.js')
  const sent: Sent[] = []
  let token: string | null = 'fixture-token'
  let signIn = () => {}
  const prompt = () =>
    new Promise<void>((done) => {
      signIn = () => {
        token = 'fixture-token-2'
        done()
      }
    })
  const signed = signedTransport(
    () => token,
    prompt,
    () => {
      token = null
    }
  )
  useCoreTransport((path, { once }) =>
    signed(
      () =>
        new Promise<Response>((done) => {
          sent.push({
            path,
            once: once === true,
            async answer(body, status = 200) {
              done(new Response(JSON.stringify(body), { status }))
              await settle()
            }
          })
        }),
      once
    )
  )
  const seen = { setup: 0 }
  credentialFeed.subscribe({
    refused() {},
    renewed() {},
    replaced() {},
    written(read) {
      if (read === core.setup) seen.setup++
    }
  })
  pairingStore.mount(false)
  const reads = () => sent.filter((request) => request.path === '/api/whatsapp')
  const posts = (action: string) => sent.filter((request) => request.path === '/api/whatsapp/' + action)
  /** Starts a read and hands back the request. */
  const read = () => {
    pairingStore.read()
    return reads().at(-1)!
  }
  return { pairingStore, reducer, sent, reads, posts, read, seen, signIn: () => signIn() }
}

const view = (state: string, generation = 3, patch: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  state,
  reason: state === 'failed' ? 'wrong_account' : null,
  generation,
  attemptId: state === 'prepared' ? null : 'fixture-attempt',
  expiresAt: state === 'awaiting_scan' ? new Date(Date.now() + 120_000).toISOString() : null,
  online: false,
  account: state === 'linked_unapproved' || state === 'ready' ? '1234567890' : null,
  ...patch
})
const damaged = { error: 'whatsapp_unavailable' }

async function linked() {
  const world = await load()
  await world.reads()[0]!.answer(view('linked_unapproved'))
  return world
}
type World = Awaited<ReturnType<typeof load>>
const act = (world: World, kind: 'pair' | 'confirm' | 'cancel' | 'unlink') =>
  void world.pairingStore.act(kind, world.pairingStore.get().view!)

describe('pairing store', () => {
  it('settles an action that a recovery overtook without showing its old state', async () => {
    const world = await linked()
    act(world, 'confirm')
    await world.read().answer(damaged, 503)
    // The record was restored: its generation is lower than the one shown before.
    await world.read().answer(view('prepared', 0))
    await world.posts('confirm')[0]!.answer(view('ready'))
    const state = world.pairingStore.get()
    expect(state.view).toMatchObject({ state: 'prepared', generation: 0 })
    expect(world.reducer.isLocked(state)).toBe(false)
    await world.reads().at(-1)!.answer(view('prepared', 0))
    expect(world.pairingStore.get().view).toMatchObject({ state: 'prepared', generation: 0 })
    expect(world.reducer.noticeLines(world.pairingStore.get())).toEqual([world.reducer.changedElsewhere])
  })

  it('keeps what a later read showed when the delayed action answers', async () => {
    const world = await linked()
    act(world, 'confirm')
    await world.read().answer(view('failed'))
    await world.posts('confirm')[0]!.answer(view('ready'))
    expect(world.pairingStore.get().view).toMatchObject({ state: 'failed' })
  })

  it('refreshes setup when the state differs from the last one it knew, also across failures and damage', async () => {
    const world = await linked()
    const setups = () => world.seen.setup
    let count = setups()
    await world.read().answer({ error: 'internal' }, 500)
    await world.read().answer(view('ready'))
    expect(world.seen.setup).toBeGreaterThan(count)
    await world.read().answer(damaged, 503)
    count = setups()
    // Lifted again, to the same state: setup was told that the route is down while it was damaged.
    await world.read().answer(view('ready'))
    expect(world.seen.setup).toBeGreaterThan(count)
    count = setups()
    await world.read().answer(view('ready'))
    expect(world.seen.setup).toBe(count)
  })

  it('takes a Show Code answer that did not open the next attempt as an unknown result', async () => {
    const world = await load()
    await world.reads()[0]!.answer(view('prepared', 0))
    act(world, 'pair')
    await world.posts('pair')[0]!.answer(view('prepared', 0), 202)
    const state = world.pairingStore.get()
    expect(world.reducer.isLocked(state)).toBe(true)
    expect(world.reducer.noticeLines(state)[0]).toMatch(/^The result of that action is unknown\./)
  })

  it('never sends an action again after sign-in, and says that it was not sent', async () => {
    const world = await linked()
    act(world, 'confirm')
    await world.posts('confirm')[0]!.answer({ error: 'owner_token_required' }, 401)
    expect(world.posts('confirm')[0]!.once).toBe(true)
    world.signIn()
    await settle()
    expect(world.posts('confirm')).toHaveLength(1)
    await world.reads().at(-1)!.answer(view('linked_unapproved'))
    const state = world.pairingStore.get()
    expect(world.reducer.isLocked(state)).toBe(false)
    expect(world.reducer.noticeLines(state)).toEqual(['The action was not sent. Sign in and try again.'])
  })

  it('shows why a code request failed and asks again only when told to', async () => {
    const world = await load()
    await world.reads()[0]!.answer(view('awaiting_scan'))
    await world.posts('code')[0]!.answer({ error: 'code_pending' }, 409)
    world.pairingStore.tick()
    expect(world.posts('code')).toHaveLength(2)
    await world.posts('code')[1]!.answer({ error: 'origin_refused' }, 403)
    await world.read().answer(view('awaiting_scan'))
    world.pairingStore.tick()
    expect(world.posts('code')).toHaveLength(2)
    expect(world.pairingStore.get().codeError).toMatchObject({ error: { code: 'origin_refused' } })
    world.pairingStore.retryCode()
    expect(world.posts('code')).toHaveLength(3)
  })
})
