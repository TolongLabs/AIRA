import { describe, expect, it, vi } from 'vitest'
import { createAnswerGuard } from '../../site/src/dashboard/answer-guard.js'
import {
  cardState,
  healthRead,
  hostSummary,
  replyStop,
  standaloneUnits,
  unitLabel
} from '../../site/src/dashboard/card-state.js'
import { credentialFeed, signedTransport } from '../../site/src/dashboard/credential.js'
import { setupAction, setupSteps } from '../../site/src/dashboard/setup-progress.js'
import {
  ADAPTER_VERSIONS,
  CoreError,
  type CoreHealth,
  core,
  type SetupProgress,
  timed,
  useCoreTransport
} from '../../site/src/lib/core.js'
import { STANDALONE_ADAPTER_VERSIONS } from '../../src/gateway/standalone.js'

const isEmpty = (rows: number[]) => rows.length === 0

describe('overview card state', () => {
  it('maps each read to exactly one state', () => {
    expect(cardState({}, isEmpty)).toEqual({ status: 'loading' })
    expect(cardState({ data: null }, isEmpty)).toEqual({ status: 'loading' })
    expect(cardState({ data: [1] }, isEmpty)).toEqual({ status: 'ready', data: [1] })
    expect(cardState({ data: [] }, isEmpty)).toEqual({ status: 'empty', data: [] })
  })

  it('separates a refused credential from a silent source', () => {
    const retry = () => undefined
    expect(cardState({ error: new CoreError(401, 'refused') }, isEmpty, retry)).toEqual({ status: 'denied' })
    // Every 403 is the address, whatever reason it names.
    expect(cardState({ error: new CoreError(403, 'refused') }, isEmpty, retry)).toEqual({
      status: 'denied',
      address: true
    })
    // The credential is fine there, so a card must not blame it.
    for (const code of ['origin_refused', 'host_refused'])
      expect(cardState({ error: new CoreError(403, code) }, isEmpty, retry)).toEqual({
        status: 'denied',
        address: true
      })
    for (const error of [new CoreError(503, 'unavailable'), new TypeError('failed'), true])
      expect(cardState({ error }, isEmpty, retry)).toEqual({ status: 'offline', retry })
  })

  it('takes a 403 without a readable reason for a refused address', () => {
    expect(cardState({ error: new CoreError(403, 'http_403') }, isEmpty)).toEqual({ status: 'denied', address: true })
    expect(cardState({ error: new CoreError(401, 'http_401') }, isEmpty)).toEqual({ status: 'denied' })
  })

  it('keeps data a source already answered with', () => {
    expect(cardState({ data: [1], error: 'late failure' }, isEmpty)).toEqual({ status: 'ready', data: [1] })
  })
})

describe('standalone service health card', () => {
  const data = { status: 'ready', configuration: 'configured', hermes: { state: 'connected' } } as CoreHealth

  it('says that the address was refused when the pairing read alone is answered 403', () => {
    const read = healthRead({ data }, { error: new CoreError(403, 'origin_refused') })
    expect(cardState(read, () => false)).toEqual({ status: 'denied', address: true })
  })
})

describe('standalone service units', () => {
  const health = (patch: Partial<CoreHealth>): CoreHealth => ({
    status: 'ready',
    version: '0.0.0',
    activeTurns: 0,
    roles: {},
    ...patch
  })
  const hermes = (state: 'connected' | 'disconnected') => ({
    state,
    adapterVersion: null,
    profile: null,
    verifiedAt: null
  })

  const main = (configured: boolean) => ({
    roles: { main: { configured, breakerOpen: false } },
    repliesBlocked: null
  })

  it('names the reply model truly for every fact the core can report', () => {
    const flags = [true, false]
    const seen: Record<string, number> = {}
    for (const configuration of ['setup_required', 'configured', 'invalid', 'pending_activation'] as const)
      for (const [loaded, mainOpen, spare, spareOpen, capped] of flags.flatMap((a) =>
        flags.flatMap((b) => flags.flatMap((c) => flags.flatMap((d) => flags.map((e) => [a, b, c, d, e] as const))))
      )) {
        const roles = {
          main: { configured: loaded, breakerOpen: mainOpen },
          fallback: { configured: spare, breakerOpen: spareOpen }
        }
        const unit = standaloneUnits(
          health({ configuration, roles, repliesBlocked: capped ? 'budget_reached' : null })
        )['Reply Model']!
        // Stated apart from the code: each name with the one set of facts it may stand for.
        const stored = configuration === 'configured'
        const known = stored || configuration === 'setup_required'
        const reachable = !mainOpen || (spare && !spareOpen)
        const truth = {
          changes_pending: configuration === 'pending_activation',
          invalid_configuration: configuration === 'invalid',
          inactive: known && !loaded,
          budget_reached: known && loaded && capped,
          breaker_open: known && loaded && !capped && !reachable,
          setup_required: configuration === 'setup_required' && loaded && !capped && reachable,
          active: stored && loaded && !capped && reachable
        }
        const names = Object.entries(truth).filter(([, holds]) => holds)
        expect(names.map(([name]) => name)).toEqual([unit])
        seen[unit] = (seen[unit] ?? 0) + 1
      }
    expect(seen).toEqual({
      active: 5,
      setup_required: 5,
      breaker_open: 6,
      budget_reached: 16,
      inactive: 32,
      changes_pending: 32,
      invalid_configuration: 32
    })
  })

  it('blames the core for a block inside it, and names what stops an attached chatbot', () => {
    const running = { configuration: 'configured' as const, ...main(true), hermes: hermes('connected') }
    for (const [patch, unit, stop] of [
      [{}, 'active', undefined],
      [{ repliesBlocked: 'storage_failing' }, 'storage_failing', 'storage_failing'],
      [{ repliesBlocked: 'no_characters' }, 'no_characters', 'no_characters'],
      [{ repliesBlocked: 'budget_reached' }, 'active', 'budget_reached'],
      [{ roles: { main: { configured: true, breakerOpen: true } } }, 'active', 'breaker_open'],
      [{ configuration: 'pending_activation' }, 'active', undefined],
      [{ configuration: 'invalid' }, 'active', undefined],
      // The running model is stopped, whatever is stored for the next one.
      ...(['pending_activation', 'invalid', 'setup_required'] as const).flatMap(
        (configuration) =>
          [
            [{ configuration, repliesBlocked: 'budget_reached' }, 'active', 'budget_reached'],
            [{ configuration, roles: { main: { configured: true, breakerOpen: true } } }, 'active', 'breaker_open']
          ] as const
      ),
      [{ status: 'starting', repliesBlocked: 'storage_failing' }, 'inactive', undefined]
    ] as const) {
      const answer = health({ ...running, ...patch })
      expect([standaloneUnits(answer)['AIRA Core'], replyStop(answer)], JSON.stringify(patch)).toEqual([unit, stop])
    }
    expect(['active', 'no_characters'].map(unitLabel)).toEqual(['Online', 'No Characters'])
  })

  it('counts three units, each online only when health proves it', () => {
    expect(
      standaloneUnits(health({ configuration: 'configured', ...main(true), hermes: hermes('connected') }))
    ).toEqual({
      'AIRA Core': 'active',
      'Reply Model': 'active',
      'WhatsApp Route': 'active'
    })
    expect(
      standaloneUnits(
        health({ status: 'starting', configuration: 'pending_activation', hermes: hermes('disconnected') })
      )
    ).toEqual({ 'AIRA Core': 'inactive', 'Reply Model': 'changes_pending', 'WhatsApp Route': 'inactive' })
    expect(Object.values(standaloneUnits(health({})))).toEqual(['active', 'inactive', 'inactive'])
  })

  it('counts the WhatsApp unit online for a managed runtime that is ready and online', () => {
    const route = (runtime: Parameters<typeof standaloneUnits>[1], state: 'connected' | 'disconnected') =>
      standaloneUnits(health({ hermes: hermes(state) }), runtime)['WhatsApp Route']
    expect(route({ data: { state: 'ready', online: true } }, 'disconnected')).toBe('active')
    expect(route({ data: { state: 'ready', online: false } }, 'disconnected')).toBe('inactive')
    expect(route({ data: { state: 'linked_unapproved', online: false } }, 'disconnected')).toBe('inactive')
    expect(route({ error: new CoreError(503, 'whatsapp_unavailable') }, 'disconnected')).toBe('unavailable')
    expect(route({ error: new CoreError(503, 'whatsapp_unavailable') }, 'connected')).toBe('active')
  })
})

const answer: SetupProgress = {
  schemaVersion: 1,
  state: 'open',
  completedBy: null,
  milestones: { model: true, whatsapp: true, chat: false, reply: 'none' },
  next: 'chat'
}

const openSetup = answer

describe('setup progress', () => {
  it('refuses a truncated or malformed success', async () => {
    const bodies = [
      '{"schemaVersion":1,',
      '{}',
      JSON.stringify({ ...answer, milestones: undefined }),
      JSON.stringify({ ...answer, next: 'other' }),
      JSON.stringify({ ...answer, milestones: { ...answer.milestones, reply: 'read' } })
    ]
    for (const body of bodies) {
      useCoreTransport(async () => new Response(body, { status: 200 }))
      await expect(core.setup()).rejects.toMatchObject({ code: 'setup_unavailable' })
      await expect(core.confirmSetup()).rejects.toMatchObject({ code: 'setup_unavailable' })
    }
    useCoreTransport(async () => new Response(JSON.stringify(answer), { status: 200 }))
    await expect(core.setup()).resolves.toEqual(answer)
  })

  it('requires next to be the first unfinished milestone', async () => {
    const done = { model: true, whatsapp: true, chat: true, reply: 'sent' as const }
    for (const [milestones, next] of [
      [{ ...done, model: false }, 'confirm'],
      [{ ...done, whatsapp: false }, 'chat'],
      [{ ...done, reply: 'none' as const }, 'confirm'],
      [done, 'reply']
    ] as const) {
      useCoreTransport(async () => new Response(JSON.stringify({ ...answer, milestones, next }), { status: 200 }))
      await expect(core.setup()).rejects.toMatchObject({ code: 'setup_unavailable' })
    }
  })

  it('names a skipped setup instead of claiming the owner received a reply', () => {
    const steps = setupSteps({ ...answer, state: 'complete', completedBy: 'existing', next: null })
    expect(steps.map((step) => step.label)).not.toContain('Reply Received')
    expect(steps.at(-1)).toMatchObject({ label: 'Setup Skipped Because AIRA Was Already in Use', done: null })
    expect(setupSteps({ ...answer, state: 'complete', completedBy: 'owner' }).at(-1)).toMatchObject({
      label: 'Reply Received',
      done: true
    })
  })

  it('asks for a first message while there is no chat', () => {
    expect(setupAction(answer, true)).toBe('Message the Bot First, Then Enable the Chat with a Character')
    expect(setupAction(answer, false)).toBe('Enable a Chat with a Character')
  })
})

describe('answer order', () => {
  it('drops an older read', () => {
    const guard = createAnswerGuard()
    const [older, middle, newer] = [guard.read(), guard.read(), guard.read()]
    expect([middle(), older(), newer()]).toEqual([true, false, true])
  })

  it('forgets every read of a withdrawn credential', () => {
    const guard = createAnswerGuard()
    const old = guard.read()
    guard.withdraw()
    expect([old(), guard.read()()]).toEqual([false, true])
  })
})

describe('checked Overview answers', () => {
  const health = {
    status: 'ready',
    version: '0.0.0',
    activeTurns: 0,
    roles: Object.fromEntries(
      ['main', 'fallback', 'judge', 'media'].map((name) => [name, { configured: true, breakerOpen: false }])
    ),
    schemaVersion: 1,
    installationMode: 'standalone',
    configuration: 'configured',
    appliedRevision: '11111111-1111-4111-8111-111111111111',
    chatbot: 'ready',
    repliesBlocked: null,
    hermes: {
      state: 'connected',
      adapterVersion: 'hermes-v0.23.4',
      profile: 'fixture',
      verifiedAt: '2026-01-01T00:00:00.000Z'
    }
  }
  const typedRoute = {
    protocolVersion: 2,
    routeId: '22222222-2222-4222-8222-222222222222',
    capabilities: ['text', 'document']
  }
  const activity = { start: '2025-10-05', today: '2026-01-02', counts: [{ day: '2026-01-01', count: 2 }] }
  const answer = (body: string) => useCoreTransport(async () => new Response(body, { status: 200 }))

  it('passes a valid answer on unchanged', async () => {
    answer(JSON.stringify(health))
    await expect(core.checkedHealth()).resolves.toEqual(health)
    const detached = {
      ...health,
      hermes: { state: 'disconnected', adapterVersion: null, profile: null, verifiedAt: null }
    }
    answer(JSON.stringify(detached))
    await expect(core.checkedHealth()).resolves.toEqual(detached)
    const typed = { ...health, hermes: { ...health.hermes, ...typedRoute } }
    answer(JSON.stringify(typed))
    await expect(core.checkedHealth()).resolves.toEqual(typed)
    answer(JSON.stringify(activity))
    await expect(core.checkedActivity()).resolves.toEqual(activity)
  })

  it('refuses a truncated or malformed success', async () => {
    const bad = (value: object) => JSON.stringify(value)
    for (const body of [
      '{"status":',
      '{}',
      'null',
      bad({ ...health, status: 'fine' }),
      bad({ ...health, configuration: undefined }),
      bad({ ...health, roles: null }),
      bad({ ...health, roles: {} }),
      bad({ ...health, roles: { main: health.roles.main } }),
      bad({ ...health, hermes: undefined }),
      bad({ ...health, hermes: { state: 'maybe' } }),
      bad({ ...health, appliedRevision: 5 }),
      bad({ ...health, activeTurns: -1 }),
      bad({ ...health, activeTurns: 1.5 }),
      bad({ ...health, chatbotReason: {} }),
      bad({ ...health, repliesBlocked: undefined }),
      bad({ ...health, repliesBlocked: 'another' }),
      bad({ ...health, hermes: { ...health.hermes, profile: {} } }),
      bad({ ...health, hermes: { ...health.hermes, adapterVersion: 1 } }),
      bad({ ...health, hermes: { ...health.hermes, verifiedAt: 'yesterday' } }),
      bad({ ...health, hermes: { ...health.hermes, verifiedAt: '2026-02-30T12:00:00.000Z' } }),
      bad({ ...health, hermes: { ...health.hermes, verifiedAt: '2026-01-01' } }),
      bad({ ...health, hermes: { ...health.hermes, profile: 'two words' } }),
      bad({ ...health, hermes: { ...health.hermes, adapterVersion: ' ' } }),
      bad({ ...health, hermes: { ...health.hermes, adapterVersion: 'hermes-v9.99.99' } }),
      bad({ ...health, hermes: { ...health.hermes, verifiedAt: '2026-01-10T24:00:00Z' } }),
      bad({ ...health, hermes: { ...health.hermes, protocolVersion: '2' } }),
      bad({ ...health, hermes: { state: 'connected' } }),
      bad({ ...health, chatbot: 'maybe' }),
      bad({ ...health, chatbot: undefined }),
      bad({ ...health, appliedRevision: 'a1' }),
      bad({ ...health, appliedRevision: '12345678-1234-f000-8000-123456789abc' }),
      bad({ ...health, appliedRevision: '12345678-1234-4000-0000-123456789abc' }),
      bad({ ...health, appliedRevision: undefined }),
      // Typed fields belong to a connected typed route only.
      bad({ ...health, hermes: { ...health.hermes, ...typedRoute, protocolVersion: undefined } }),
      bad({ ...health, hermes: { ...health.hermes, routeId: typedRoute.routeId } }),
      bad({ ...health, hermes: { ...health.hermes, capabilities: ['text'] } }),
      bad({ ...health, hermes: { state: 'disconnected', ...typedRoute } }),
      bad({ ...health, hermes: { ...health.hermes, state: 'disconnected' } }),
      bad({ ...health, hermes: { ...health.hermes, ...typedRoute, routeId: undefined } }),
      bad({ ...health, hermes: { ...health.hermes, ...typedRoute, routeId: 'r1' } }),
      ...[
        undefined,
        {},
        [],
        ['document'],
        ['text', 5],
        ['text', 'text'],
        ['text', 'everything'],
        ['text', 'scheduler'],
        ['document', 'text'],
        ['text', 'document', 'receive-image']
      ].map((capabilities) => bad({ ...health, hermes: { ...health.hermes, ...typedRoute, capabilities } }))
    ]) {
      answer(body)
      await expect(core.checkedHealth(), body).rejects.toMatchObject({ code: 'invalid_answer' })
    }
    for (const body of [
      '{"start":',
      '{}',
      'null',
      bad({ ...activity, counts: undefined }),
      bad({ ...activity, today: 'later' }),
      bad({ ...activity, counts: [{ day: '2026-01-01' }] }),
      bad({ ...activity, start: '2026-01-03' }),
      bad({ ...activity, start: '2025-02-30' }),
      bad({ ...activity, counts: [{ day: '2026-01-03', count: 1 }] }),
      bad({ ...activity, counts: [{ day: '2026-01-01', count: 1.5 }] }),
      bad({ ...activity, counts: [activity.counts[0], activity.counts[0]] }),
      // One day more than the calendar draws.
      bad({ start: '2026-01-01', today: '2026-04-02', counts: [] })
    ]) {
      answer(body)
      await expect(core.checkedActivity(), body).rejects.toMatchObject({ code: 'invalid_answer' })
    }
  })

  it('knows the adapter versions the gateway supports', () => {
    expect(ADAPTER_VERSIONS).toEqual(STANDALONE_ADAPTER_VERSIONS)
  })

  it('accepts the whole range the calendar draws', async () => {
    answer(JSON.stringify({ start: '2026-01-04', today: '2026-04-01', counts: [] }))
    await expect(core.checkedActivity()).resolves.toMatchObject({ today: '2026-04-01' })
  })

  it('refuses a chat list with a malformed time', async () => {
    const chat = { chatId: 'c_1', waId: '1', label: '', type: 'dm', status: 'active' }
    for (const lastInboundAt of [undefined, null, '2026-01-01T00:00:00.000Z']) {
      answer(JSON.stringify({ chats: [{ ...chat, lastInboundAt }] }))
      await expect(core.checkedChats()).resolves.toMatchObject({ chats: [{ chatId: 'c_1' }] })
    }
    for (const lastInboundAt of [5, 'soon', {}, '2026-02-30T12:00:00.000Z']) {
      answer(JSON.stringify({ chats: [{ ...chat, lastInboundAt }] }))
      await expect(core.checkedChats()).rejects.toMatchObject({ code: 'invalid_answer' })
    }
  })

  it('refuses a blank service state and a malformed library count of a host', () => {
    for (const value of [
      { services: { Core: ' ' } },
      { services: {}, brain: { note: '3' } },
      { services: {}, brain: { note: -1 } },
      { services: {}, brain: { note: 1.5 } },
      { services: {}, brain: [] }
    ])
      expect(hostSummary(value as never), JSON.stringify(value)).toBeUndefined()
  })

  it('accepts only the 13 weeks that the core calculates', async () => {
    // 2026-04-01 is a Wednesday: the range starts on the Sunday 12 weeks before its week.
    answer(JSON.stringify({ start: '2026-01-04', today: '2026-04-01', counts: [] }))
    await expect(core.checkedActivity()).resolves.toMatchObject({ today: '2026-04-01' })
    for (const start of ['2026-01-03', '2026-01-05', '2026-03-01']) {
      answer(JSON.stringify({ start, today: '2026-04-01', counts: [] }))
      await expect(core.checkedActivity(), start).rejects.toMatchObject({ code: 'invalid_answer' })
    }
  })

  it('takes a confirmation only when it reports a complete setup', async () => {
    answer(
      JSON.stringify({
        ...openSetup,
        milestones: { ...openSetup.milestones, chat: true, reply: 'sent' },
        next: 'confirm'
      })
    )
    await expect(core.confirmSetup()).rejects.toMatchObject({ code: 'setup_unavailable' })
  })

  it('names the next action from what the installation reports', () => {
    const model: SetupProgress = { ...openSetup, milestones: { ...openSetup.milestones, model: false }, next: 'model' }
    expect(setupAction(model, false, { configuration: 'pending_activation' })).toBe('Apply the Saved Model Setup')
    expect(setupAction(model, false, { configuration: 'configured' })).toBe(
      'Restart AIRA to Load the Repaired Model Setup'
    )
    expect(setupAction(model, false, { configuration: 'setup_required' })).toBe('Configure the Main Model')
    const reply: SetupProgress = { ...openSetup, milestones: { ...openSetup.milestones, chat: true }, next: 'reply' }
    const chat = (status: string, value: unknown) => ({ status, settings: { allowedSenders: { value } } }) as never
    expect(setupAction(reply, false, { chats: [chat('active', []), chat('pending', 'all')] })).toBe(
      'Allow a Sender in an Enabled Chat'
    )
    expect(setupAction(reply, false, { chats: [chat('active', []), chat('active', ['one'])] })).toBe(
      'Send a Message in the Enabled Chat'
    )
  })

  it('names an unsupported adapter and an invalid route receipt', () => {
    const route = (state: 'invalid' | 'unsupported') =>
      unitLabel(
        standaloneUnits({ status: 'ready', version: '0', activeTurns: 0, roles: {}, hermes: { state } } as never)[
          'WhatsApp Route'
        ]!
      )
    expect(route('invalid')).toBe('Invalid Route Receipt')
    expect(route('unsupported')).toBe('Unsupported Adapter')
  })

  it('takes the host summary only with its services and library', () => {
    const host = { services: { Core: 'active' }, brain: { note: 3 } }
    expect(hostSummary(host)).toBe(host)
    const noLibrary = { services: {} }
    expect(hostSummary(noLibrary)).toBe(noLibrary)
    for (const value of [{}, { brain: {} }, { services: { Core: 1 } }, { services: {}, brain: null }])
      expect(hostSummary(value)).toBeUndefined()
  })
})

describe('credential transport', () => {
  function fixture() {
    let token = 'old'
    let prompts = 0
    let open: Promise<void> | undefined
    let signIn = (_next?: string) => {}
    const events: string[] = []
    credentialFeed.subscribe({
      refused: () => events.push('refused'),
      renewed: () => events.push('renewed'),
      replaced: () => events.push('replaced'),
      written: () => {}
    })
    const send = signedTransport(
      () => token,
      () => {
        open ??= new Promise<void>((done) => {
          prompts++
          signIn = (next = 'new') => {
            token = next
            open = undefined
            done()
          }
        })
        return open
      }
    )
    /** A request whose answer the test decides, one status for each time it is sent. */
    function request() {
      const sent: string[] = []
      const answers: ((status: number) => void)[] = []
      const result = send(() => {
        sent.push(token)
        return new Promise<Response>((done) => answers.push((status) => done(new Response(null, { status }))))
      })
      return { sent, result, answer: (status: number) => answers.shift()!(status) }
    }
    const settle = () => new Promise((done) => setTimeout(done))
    /** A token that arrives through the open prompt, or from another tab while none is open. */
    function replace(next: string) {
      if (open) signIn(next)
      else token = next
    }
    return { send, request, settle, replace, signIn: () => signIn(), prompts: () => prompts, events }
  }

  it('shares one prompt between refusals that arrive together', async () => {
    const t = fixture()
    const [a, b] = [t.request(), t.request()]
    a.answer(401)
    b.answer(401)
    await t.settle()
    t.signIn()
    await t.settle()
    a.answer(200)
    b.answer(200)
    expect([(await a.result).status, (await b.result).status]).toEqual([200, 200])
    expect(t.prompts()).toBe(1)
    expect(t.events.filter((event) => event === 'renewed')).toHaveLength(1)
  })

  it('gives a request its whole time again when it waited for a sign-in', async () => {
    const limits: AbortController[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      limits.push(new AbortController())
      return limits.at(-1)!.signal
    })
    try {
      const t = fixture()
      const sent: (AbortSignal | null | undefined)[] = []
      useCoreTransport((_path, init) =>
        t.send(async () => {
          sent.push(timed(init).signal)
          return new Response(null, { status: sent.length === 1 ? 401 : 503 })
        })
      )
      const read = core.whatsapp().catch((error: unknown) => error)
      await t.settle()
      limits[0]!.abort()
      t.signIn()
      expect(await read).toMatchObject({ status: 503 })
      expect(sent.map((signal) => signal?.aborted)).toEqual([true, false])
    } finally {
      timeout.mockRestore()
    }
  })

  it('sends a late refusal of a replaced credential once more, without a prompt or a withdrawal', async () => {
    const t = fixture()
    const [first, late] = [t.request(), t.request()]
    first.answer(401)
    await t.settle()
    t.signIn()
    await t.settle()
    first.answer(200)
    await first.result
    const seen = t.events.length
    late.answer(401)
    await t.settle()
    late.answer(200)
    expect((await late.result).status).toBe(200)
    expect(late.sent).toEqual(['old', 'new'])
    expect(t.prompts()).toBe(1)
    expect(t.events).toHaveLength(seen)
  })

  it('forgets a refused credential, and never a newer one', async () => {
    let token: string | null = 'wrong'
    let prompts = 0
    const release: (() => void)[] = []
    const send = signedTransport(
      () => token,
      async () => {
        prompts++
        expect(token).toBeNull()
        token = 'right'
      },
      () => (token = null)
    )
    const seen: (string | null)[] = []
    const request = () =>
      send(async () => {
        const used = token
        seen.push(used)
        await new Promise<void>((done) => release.push(done))
        return new Response('{}', { status: used === 'right' ? 200 : 401 })
      })
    const both = [request(), request()]
    release.shift()!()
    await new Promise((done) => setTimeout(done))
    release.shift()!()
    await new Promise((done) => setTimeout(done))
    for (const done of release.splice(0)) done()
    expect((await Promise.all(both)).map((result) => result.status)).toEqual([200, 200])
    expect(token).toBe('right')
    expect(prompts).toBe(1)
    // Nothing went out without a credential in between.
    expect(seen).toEqual(['wrong', 'wrong', 'right', 'right'])
  })

  it('waits for the sign-in instead of asking without a credential', async () => {
    let token: string | null = 'a'
    const seen: (string | null)[] = []
    const prompts: (() => void)[] = []
    let open: Promise<void> | undefined
    const send = signedTransport(
      () => token,
      () => (open ??= new Promise<void>((done) => prompts.push(done)).finally(() => (open = undefined))),
      () => (token = null)
    )
    const held: (() => void)[] = []
    const request = () =>
      send(async () => {
        const used = token
        seen.push(used)
        await new Promise<void>((done) => held.push(done))
        return new Response('{}', { status: used === 'c' ? 200 : 401 })
      })
    const turn = () => new Promise((done) => setTimeout(done))
    const first = request()
    const late = request()
    held.shift()!()
    await turn()
    // A wrong token is refused as well, and only then the second refusal of the first one arrives.
    token = 'b'
    prompts.shift()!()
    await turn()
    held.pop()!()
    expect((await first).status).toBe(401)
    held.shift()!()
    await turn()
    expect(seen).toEqual(['a', 'a', 'b'])
    token = 'c'
    prompts.shift()!()
    await turn()
    held.shift()!()
    expect((await late).status).toBe(200)
    expect(seen).toEqual(['a', 'a', 'b', 'c'])
  })

  it('keeps asking while a sign-in stores nothing, and announces only a stored credential', async () => {
    let token: string | null = 'wrong'
    const offered = ['', '', 'right']
    let renewals = 0
    const stop = credentialFeed.subscribe({
      refused() {},
      renewed: () => void renewals++,
      replaced() {},
      written() {}
    })
    const seen: (string | null)[] = []
    const send = signedTransport(
      () => token,
      async () => {
        token = offered.shift() || null
      },
      () => (token = null)
    )
    const answer = await send(async () => {
      seen.push(token)
      return new Response('{}', { status: token === 'right' ? 200 : 401 })
    })
    stop()
    expect(answer.status).toBe(200)
    expect(seen).toEqual(['wrong', 'right'])
    expect([offered.length, renewals]).toEqual([0, 1])
  })

  it('has an epoch when the browser refuses its storage', () => {
    signedTransport(
      () => {
        throw new Error('SecurityError')
      },
      async () => undefined
    )
    expect(credentialFeed.epoch()).toEqual(expect.any(String))
  })

  it('sends a late refusal once more after another tab went to a second credential and back', async () => {
    let prompts = 0
    let calls = 0
    let release = () => {}
    const gate = new Promise<void>((done) => (release = done))
    const send = signedTransport(
      () => 'a',
      async () => void prompts++
    )
    const answer = send(async () => {
      if (calls++) return new Response('{}', { status: 200 })
      await gate
      return new Response('{}', { status: 401 })
    })
    credentialFeed.replaced()
    credentialFeed.replaced()
    release()
    expect((await answer).status).toBe(200)
    expect([calls, prompts]).toEqual([2, 0])
  })

  it('asks again when the current credential is refused as well', async () => {
    const t = fixture()
    const [first, late] = [t.request(), t.request()]
    first.answer(401)
    await t.settle()
    t.signIn()
    await t.settle()
    first.answer(200)
    late.answer(401)
    await t.settle()
    late.answer(401)
    await t.settle()
    expect(t.prompts()).toBe(2)
    t.signIn()
    await t.settle()
    late.answer(200)
    expect((await late.result).status).toBe(200)
  })

  it('follows a credential that is replaced twice while a request is out', async () => {
    const t = fixture()
    const [first, late] = [t.request(), t.request()]
    first.answer(401)
    await t.settle()
    t.replace('new')
    await t.settle()
    first.answer(200)
    late.answer(401)
    await t.settle()
    expect(late.sent).toEqual(['old', 'new'])
    t.replace('newest')
    const seen = t.events.length
    late.answer(401)
    await t.settle()
    late.answer(200)
    expect((await late.result).status).toBe(200)
    expect(late.sent).toEqual(['old', 'new', 'newest'])
    expect(t.prompts()).toBe(1)
    expect(t.events).toHaveLength(seen)
  })

  it('withdraws what the credential had read when it is refused right after the sign-in', async () => {
    const t = fixture()
    const request = t.request()
    request.answer(401)
    await t.settle()
    t.signIn()
    await t.settle()
    request.answer(401)
    expect((await request.result).status).toBe(401)
    expect(t.events).toEqual(['refused', 'renewed', 'refused'])
    expect(t.prompts()).toBe(1)
  })
})

describe('requests sent once', () => {
  const refusal = { status: 401 } as Response
  const accepted = { status: 200 } as Response

  it('returns a refusal of the current credential without sending again or waiting for the sign-in', async () => {
    let sends = 0
    let signedIn = () => {}
    const events: string[] = []
    const stop = credentialFeed.subscribe({
      refused: () => events.push('refused'),
      renewed: () => events.push('renewed'),
      replaced: () => events.push('replaced'),
      written: () => {}
    })
    const send = signedTransport(
      () => 'fixture',
      () => new Promise<void>((done) => (signedIn = done))
    )
    const result = await send(async () => {
      sends++
      return refusal
    }, true)
    expect([result.status, sends, events]).toEqual([401, 1, ['refused']])
    signedIn()
    await new Promise((done) => setTimeout(done, 0))
    expect(events).toEqual(['refused', 'renewed'])
    stop()
  })

  it('does not send again when another tab replaced the credential meanwhile', async () => {
    let token = 'old'
    let sends = 0
    const send = signedTransport(
      () => token,
      async () => {}
    )
    const load = async () => {
      sends++
      token = 'new'
      return sends === 1 ? refusal : accepted
    }
    expect((await send(load, true)).status).toBe(401)
    expect(sends).toBe(1)
  })
})
