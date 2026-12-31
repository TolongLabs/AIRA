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
  const feed = credentialFeed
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
  const notices = () => reducer.noticeLines(pairingStore.get())
  return { pairingStore, reducer, sent, reads, posts, read, seen, feed, notices, signIn: () => signIn() }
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
    // Held until the next read has said what happened.
    expect(world.reducer.isLocked(state)).toBe(true)
    await world.reads().at(-1)!.answer(view('prepared', 0))
    expect(world.pairingStore.get().view).toMatchObject({ state: 'prepared', generation: 0 })
    expect(world.reducer.noticeLines(world.pairingStore.get())).toEqual([world.reducer.changedElsewhere])
  })

  it.each(['confirm', 'unlink'] as const)('holds every action until an overtaken %s is reported', async (kind) => {
    const world = await load()
    const before = view(kind === 'confirm' ? 'linked_unapproved' : 'ready')
    await world.reads()[0]!.answer(before)
    act(world, kind)
    const later = view('failed', 4)
    await world.read().answer(later)
    const answer = kind === 'confirm' ? view('ready') : view('unlinked', 4, { reason: 'owner_cancelled' })
    await world.posts(kind)[0]!.answer(answer)
    // The report is still to be read: a new action would replace it.
    act(world, 'pair')
    expect(world.posts('pair')).toHaveLength(0)
    await world.reads().at(-1)!.answer(later)
    expect(world.notices()).toEqual([world.reducer.changedElsewhere])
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

  it.each([
    ['answered', 200],
    ['refused', 409]
  ])('shows a newer read that was out when the action was %s', async (_name, status) => {
    const world = await linked()
    act(world, 'confirm')
    const read = world.read()
    await world.posts('confirm')[0]!.answer(status === 200 ? view('ready') : { error: 'not_linked' }, status)
    await read.answer(view('unlinked', 4, { reason: 'logged_out' }))
    expect(world.pairingStore.get().view).toMatchObject({ state: 'unlinked', generation: 4 })
  })

  it('keeps the action’s answer over a read of the same generation that was out with it', async () => {
    const world = await linked()
    act(world, 'confirm')
    const read = world.read()
    await world.posts('confirm')[0]!.answer(view('ready'))
    await read.answer(view('linked_unapproved'))
    expect(world.pairingStore.get().view).toMatchObject({ state: 'ready' })
  })

  it('says that an overtaken Cancel changed elsewhere, also when the next read shows the same', async () => {
    const world = await linked()
    const other = view('linked_unapproved', 4, { attemptId: 'second-attempt' })
    act(world, 'cancel')
    await world.read().answer(other)
    await world.posts('cancel')[0]!.answer(other)
    await world.reads().at(-1)!.answer(other)
    expect(world.notices()).toEqual([world.reducer.changedElsewhere])
  })

  it('drops the not-sent notice at the next change of the credential', async () => {
    const world = await linked()
    act(world, 'confirm')
    await world.posts('confirm')[0]!.answer({ error: 'unauthorized' }, 401)
    expect(world.notices()).toEqual([world.reducer.actionNotSent])
    world.feed.replaced()
    expect(world.notices()).toEqual([])
  })

  it('does not bring a not-sent notice back for a 401 that arrives after another credential', async () => {
    const world = await linked()
    act(world, 'confirm')
    world.feed.replaced()
    await world.posts('confirm')[0]!.answer({ error: 'unauthorized' }, 401)
    expect(world.notices()).toEqual([])
  })

  it('refreshes setup on the first good read after a failed one, with no state known before', async () => {
    const world = await load()
    await world.reads()[0]!.answer({ error: 'internal' }, 500)
    expect(world.seen.setup).toBe(0)
    await world.read().answer(view('ready', 3, { online: true }))
    expect(world.seen.setup).toBe(1)
    await world.read().answer(view('ready', 3, { online: true }))
    expect(world.seen.setup).toBe(1)
  })

  it('does not take a Confirm answer for another account than the one shown', async () => {
    const world = await linked()
    act(world, 'confirm')
    await world.posts('confirm')[0]!.answer(view('ready', 3, { account: '9999999999' }))
    expect(world.notices()[0]).toContain('The result of that action is unknown.')
  })

  it('sends the code request once: a sign-in does not repeat it', async () => {
    const world = await load()
    await world.reads()[0]!.answer(view('awaiting_scan'))
    const codes = () => world.posts('code')
    expect(codes()[0]!.once).toBe(true)
    await codes()[0]!.answer({ error: 'unauthorized' }, 401)
    world.signIn()
    await settle()
    expect(codes()).toHaveLength(1)
  })

  it('takes a 403 with a reason it does not know for a refused address', async () => {
    const world = await load()
    await world.reads()[0]!.answer(view('prepared'))
    act(world, 'pair')
    await world.posts('pair')[0]!.answer({ error: 'forbidden' }, 403)
    expect(world.notices()).toEqual(['The core refused this address.'])
  })

  it('looks by itself only while the last good state asks for it', async () => {
    const world = await load()
    const every = () => world.reducer.lookEvery(world.pairingStore.get(), performance.now())
    const lose = () => world.read().answer({ error: 'internal' }, 500)
    for (const [state, often] of [
      ['awaiting_scan', 1000],
      ['ready', 5000]
    ] as const) {
      await world.read().answer(view(state))
      await lose()
      expect(every(), state).toBe(often)
      world.pairingStore.visibility(true)
      world.pairingStore.visibility(false)
      await lose()
      expect(every(), 'hidden').toBeUndefined()
      await world.read().answer(view(state))
      await world.read().answer(damaged, 503)
      expect(every(), 'damaged').toBeUndefined()
      await world.read().answer(view(state))
      world.feed.refused()
      expect(every(), 'refused').toBeUndefined()
    }
  })

  it('keeps the order of an action’s answer across a failed read', async () => {
    const world = await linked()
    act(world, 'confirm')
    const first = world.read()
    const second = world.read()
    await world.posts('confirm')[0]!.answer(view('ready'))
    await first.answer({ error: 'internal' }, 500)
    await second.answer(view('linked_unapproved'))
    expect(world.pairingStore.get().view?.state).not.toBe('linked_unapproved')
  })

  it('says nothing for a 401 that arrives after the owner has signed in again', async () => {
    const world = await linked()
    const read = world.read()
    act(world, 'confirm')
    await read.answer({ error: 'unauthorized' }, 401)
    world.signIn()
    await settle()
    await world.posts('confirm')[0]!.answer({ error: 'unauthorized' }, 401)
    expect(world.notices()).toEqual([])
  })

  it('records a code request’s refusal that arrives after a failed read of the same attempt', async () => {
    const world = await load()
    await world.reads()[0]!.answer(view('awaiting_scan'))
    await world.read().answer({ error: 'internal' }, 500)
    await world.posts('code')[0]!.answer({ error: 'origin_refused' }, 403)
    await world.read().answer(view('awaiting_scan'))
    expect(world.pairingStore.get().codeError).toBeDefined()
    expect(world.posts('code')).toHaveLength(1)
  })

  it('takes a 403 for the address before it reads any reason', async () => {
    const world = await load()
    await world.reads()[0]!.answer(view('awaiting_scan'))
    await world.posts('code')[0]!.answer({ error: 'code_pending' }, 403)
    expect(world.pairingStore.get().codeError).toBeDefined()
    await world.read().answer(damaged, 403)
    expect(world.pairingStore.get().damage).toBeUndefined()
    await world.read().answer(view('prepared'))
    act(world, 'pair')
    await world.posts('pair')[0]!.answer(damaged, 403)
    expect(world.pairingStore.get().damage).toBeUndefined()
    expect(world.notices()).toEqual(['The core refused this address.'])
  })

  it('does not look every second under damage, or for an attempt past its expiry', async () => {
    const world = await linked()
    const every = () => world.reducer.lookEvery(world.pairingStore.get(), performance.now())
    act(world, 'confirm')
    await world.posts('confirm')[0]!.answer({ error: 'not_linked' }, 409)
    await world.read().answer(damaged, 503)
    expect(every(), 'damaged').toBeUndefined()
    await world.read().answer(view('awaiting_scan', 3, { expiresAt: new Date(Date.now() - 5000).toISOString() }))
    await world
      .reads()
      .at(-1)!
      .answer(view('awaiting_scan', 3, { expiresAt: new Date(Date.now() - 5000).toISOString() }))
    expect(every(), 'past its expiry').toBe(5000)
  })

  it('keeps an owed Cancel notice until it has been shown, and looks for it', async () => {
    const world = await linked()
    const other = view('linked_unapproved', 4, { attemptId: 'second-attempt' })
    act(world, 'cancel')
    await world.read().answer(other)
    await world.posts('cancel')[0]!.answer(other)
    act(world, 'confirm')
    expect(world.posts('confirm')).toHaveLength(0)
    await world.reads().at(-1)!.answer({ error: 'internal' }, 500)
    expect(world.reducer.lookEvery(world.pairingStore.get(), performance.now())).toBe(1000)
    await world.read().answer(other)
    expect(world.notices()).toEqual([world.reducer.changedElsewhere])
  })

  it('counts down the kept attempt through failed reads, and not after damage or a refusal', async () => {
    const world = await load()
    const left = () => world.reducer.countdown(world.pairingStore.get(), performance.now())
    await world.reads()[0]!.answer(view('awaiting_scan'))
    await world.read().answer({ error: 'internal' }, 500)
    expect(left()?.attemptId).toBe('fixture-attempt')
    await world.read().answer(damaged, 503)
    expect(left()).toBeUndefined()
    await world.read().answer(view('awaiting_scan'))
    world.feed.refused()
    expect(left()).toBeUndefined()
  })

  it('keeps the not-sent notice with the state it was first shown with, as every notice', async () => {
    const world = await linked()
    act(world, 'confirm')
    await world.posts('confirm')[0]!.answer({ error: 'unauthorized' }, 401)
    // Left before any state was read under the new credential: it has not been seen with one yet.
    world.signIn()
    await settle()
    await world.read().answer(view('linked_unapproved'))
    expect(world.notices()).toEqual([world.reducer.actionNotSent])
    await world.read().answer(view('ready'))
    expect(world.notices()).toEqual([])
  })
})
