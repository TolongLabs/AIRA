import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  codeExpired,
  codePath,
  remainingText,
  secondsLeft,
  stateLine,
  stateViews,
  supersedes,
  timeCue
} from '../../site/src/dashboard/whatsapp-pairing-state.js'
import { CoreError, core, reasonText, useCoreTransport, type WhatsAppView } from '../../site/src/lib/core.js'

const states: WhatsAppView['state'][] = [
  'absent',
  'prepared',
  'awaiting_scan',
  'linked_unapproved',
  'ready',
  'expired',
  'failed',
  'cancelled',
  'unlinked'
]
const reasons: NonNullable<WhatsAppView['reason']>[] = [
  'interrupted',
  'timeout',
  'owner_cancelled',
  'wrong_account',
  'logged_out',
  'passkey_required',
  'runtime_lost',
  'bundle_mismatch',
  'session_missing',
  'bridge_exited'
]

describe('WhatsApp pairing view', () => {
  it('gives every state a heading and the contract actions', () => {
    expect(Object.keys(stateViews).sort()).toEqual([...states].sort())
    for (const state of states) expect(stateViews[state].heading).toMatch(/^[A-Z]/)
    expect(Object.fromEntries(states.map((state) => [state, stateViews[state].actions]))).toEqual({
      absent: ['check'],
      prepared: ['show'],
      awaiting_scan: ['cancel'],
      linked_unapproved: ['confirm', 'cancel'],
      ready: ['unlink'],
      expired: ['new', 'check'],
      failed: ['new', 'check'],
      cancelled: ['new', 'check'],
      unlinked: ['new', 'check']
    })
  })

  it('has words for every reason, and the phone instruction once an account is unlinked', () => {
    const lines = reasons.map((reason) => stateLine({ state: 'failed', reason }))
    for (const line of lines) expect(line).toMatch(/\. \S.*\.$/)
    expect(new Set(lines).size).toBe(reasons.length)
    for (const reason of ['owner_cancelled', 'session_missing'] as const)
      expect(stateLine({ state: 'unlinked', reason })).toContain('Linked devices')
    expect(stateLine({ state: 'unlinked', reason: 'owner_cancelled' })).toContain('You unlinked')
    expect(stateLine({ state: 'failed', reason: null })).toMatch(/\S/)
  })

  it('words every refusal of the owner routes', () => {
    for (const code of [
      'stale_generation',
      'pairing_in_progress',
      'runtime_absent',
      'code_pending',
      'code_expired',
      'not_linked',
      'whatsapp_unavailable',
      'hermes_route_active'
    ])
      expect(reasonText(new CoreError(409, code))).not.toContain(code)
  })

  it('drops an answer that is stale or overtaken', () => {
    const shown = { seq: 4, generation: 2 }
    expect(supersedes(undefined, { seq: 1, generation: 0 })).toBe(true)
    expect(supersedes(shown, { seq: 5, generation: 2 })).toBe(true)
    expect(supersedes(shown, { seq: 5, generation: 3 })).toBe(true)
    expect(supersedes(shown, { seq: 5, generation: 1 })).toBe(false)
    expect(supersedes(shown, { seq: 3, generation: 2 })).toBe(false)
    expect(supersedes(shown, { seq: 3, generation: 3 })).toBe(false)
  })

  it('words the remaining time and announces the start, 30 seconds and the end only', () => {
    const now = Date.parse('2030-01-01T00:00:00.000Z')
    expect(secondsLeft('2030-01-01T00:03:00.000Z', now)).toBe(180)
    expect(secondsLeft('2029-12-31T23:59:00.000Z', now)).toBe(0)
    expect(secondsLeft(null, now)).toBe(0)
    expect([180, 121, 61, 60, 1, 0].map(remainingText)).toEqual([
      '3 minutes',
      '2 minutes 1 second',
      '1 minute 1 second',
      '1 minute',
      '1 second',
      '0 seconds'
    ])
    const cues: string[] = []
    for (let seconds = 180, before: number | undefined; seconds >= 0; before = seconds, seconds--) {
      const cue = timeCue(before, seconds)
      if (cue) cues.push(cue)
    }
    expect(cues).toEqual(['3 minutes left to scan.', '30 seconds left to scan.', 'The time to scan has ended.'])
    expect(timeCue(undefined, 12)).toBe('12 seconds left to scan.')
    expect(timeCue(12, 11)).toBeUndefined()
    expect(timeCue(0, 0)).toBeUndefined()
  })

  it('knows when a code has expired', () => {
    const at = '2030-01-01T00:00:20.000Z'
    expect(codeExpired(at, Date.parse(at) - 1)).toBe(false)
    expect(codeExpired(at, Date.parse(at))).toBe(true)
  })

  it('draws each dark module of an invented matrix, row by row', () => {
    expect(codePath(3, '101010001')).toBe('M0 0h1v1h-1zM2 0h1v1h-1zM1 1h1v1h-1zM2 2h1v1h-1z')
    expect(codePath(3, '10101000')).toBe('')
  })
})

describe('WhatsApp pairing answers', () => {
  afterEach(() => vi.useRealTimers())
  const answers = (body: unknown, headers: Record<string, string> = {}) =>
    useCoreTransport(async () => new Response(JSON.stringify(body), { headers }))
  const view = (patch: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    state: 'prepared',
    reason: null,
    generation: 1,
    attemptId: null,
    expiresAt: null,
    online: false,
    account: null,
    ...patch
  })
  const open = { state: 'awaiting_scan', attemptId: 'fixture-attempt', expiresAt: '2030-01-01T00:03:00.000Z' }
  const linked = { state: 'linked_unapproved', attemptId: 'fixture-attempt', account: '1234567890' }
  const failed = { code: 'invalid_answer', status: 502 }

  it('accepts each consistent state', async () => {
    for (const body of [
      view(),
      view({ state: 'absent', generation: 0 }),
      view(open),
      view(linked),
      view({ ...linked, state: 'ready', online: true }),
      view({ state: 'failed', reason: 'wrong_account', attemptId: 'fixture-attempt' }),
      view({ state: 'unlinked', reason: 'owner_cancelled' })
    ]) {
      answers(body)
      await expect(core.whatsapp()).resolves.toMatchObject({ state: body.state })
    }
  })

  it('treats a malformed, truncated or inconsistent state as a failed read', async () => {
    for (const body of [
      {},
      null,
      [],
      { state: 'ready' },
      view({ schemaVersion: 2 }),
      view({ state: 'linking' }),
      view({ generation: -1 }),
      view({ generation: 9007199254740992 }),
      view({ generation: 9007199254740991 }),
      view({ online: 'yes' }),
      view({ online: true }),
      view({ ...open, attemptId: null }),
      view({ ...open, expiresAt: null }),
      view({ ...open, expiresAt: 'soon' }),
      view({ ...open, expiresAt: '2099' }),
      view({ ...open, expiresAt: '2030-01-01T00:03:00' }),
      view({ ...open, expiresAt: '2030-02-30T12:00:00Z' }),
      view({ modules: '1'.repeat(441) }),
      view({ deadline: 1 }),
      view({ attemptId: 'fixture-attempt' }),
      view({ state: 'absent', attemptId: 'fixture-attempt' }),
      view({ ...open, account: '1234567890' }),
      view({ account: '1234567890' }),
      view({ ...linked, account: null }),
      view({ ...linked, account: 'fixture' }),
      view({ ...linked, attemptId: null }),
      view({ ...linked, reason: 'timeout' }),
      view({ state: 'failed', attemptId: 'fixture-attempt' }),
      view({ state: 'failed', reason: 'tired', attemptId: 'fixture-attempt' })
    ]) {
      answers(body)
      await expect(core.whatsapp(), JSON.stringify(body)).rejects.toMatchObject(failed)
      await expect(core.confirmWhatsApp('fixture-attempt', '1234567890'), JSON.stringify(body)).rejects.toMatchObject(
        failed
      )
      await expect(core.pairWhatsApp(0), JSON.stringify(body)).rejects.toMatchObject(failed)
    }
  })

  it('refuses an action answer that does not fit what was asked', async () => {
    const at = 'fixture-attempt'
    const ready = view({ ...linked, state: 'ready' })
    const wrong: [string, () => Promise<unknown>, unknown][] = [
      ['Show Code unchanged', () => core.pairWhatsApp(1), view()],
      ['Show Code at the same generation', () => core.pairWhatsApp(1), view(open)],
      ['Confirm not ready', () => core.confirmWhatsApp(at, '1234567890'), view(linked)],
      ['Confirm of another attempt', () => core.confirmWhatsApp('other', '1234567890'), ready],
      ['Confirm of another account', () => core.confirmWhatsApp(at, '9999999999'), ready],
      ['Cancel still open', () => core.cancelWhatsApp(at), view(open)],
      ['Cancel still waiting', () => core.cancelWhatsApp(at), view(linked)],
      ['Unlink still linked', () => core.unlinkWhatsApp(1), ready],
      ['Unlink at the same generation', () => core.unlinkWhatsApp(1), view({ state: 'unlinked', reason: 'timeout' })]
    ]
    for (const [name, ask, body] of wrong) {
      answers(body)
      await expect(ask(), name).rejects.toMatchObject(failed)
    }
  })

  it('accepts a code only with size times size modules', async () => {
    const code = { size: 21, modules: '10'.repeat(220) + '1', expiresAt: '2030-01-01T00:01:00.000Z' }
    answers(code)
    await expect(core.whatsAppCode('fixture-attempt')).resolves.toMatchObject({ size: 21 })
    for (const patch of [
      { modules: code.modules.slice(1) },
      { modules: code.modules.replace('1', '2') },
      { size: 22, modules: '1'.repeat(484) },
      { size: 17, modules: '1'.repeat(289) },
      { expiresAt: undefined },
      { expiresAt: '2099' },
      { expiresAt: '2030-02-30T12:00:00Z' },
      { account: '1234567890' }
    ]) {
      answers({ ...code, ...patch })
      await expect(core.whatsAppCode('fixture-attempt')).rejects.toMatchObject(failed)
    }
  })

  it('counts the time from the answer on a steady clock, whatever the browser clock says', async () => {
    const served = { date: 'Tue, 01 Jan 2030 00:00:00 GMT' }
    for (const browser of ['2029-12-31T23:00:00.000Z', '2030-01-01T01:00:00.000Z']) {
      vi.useFakeTimers({ toFake: ['Date', 'performance'], now: Date.parse(browser) })
      answers(view(open), served)
      const { deadline } = await core.whatsapp()
      // The header has whole seconds, so one is held back.
      expect(deadline).toBe(performance.now() + 179_000)
      expect(secondsLeft(deadline, performance.now())).toBe(179)
      answers({ size: 21, modules: '1'.repeat(441), expiresAt: '2029-12-31T23:59:00.000Z' }, served)
      expect((await core.whatsAppCode('fixture-attempt')).deadline).toBeLessThanOrEqual(performance.now())
      vi.useRealTimers()
    }
  })

  it('counts from the start of the request, so an answer that arrives after its expiry is already spent', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'], now: Date.parse('2030-01-01T00:00:00.000Z') })
    const code = { size: 21, modules: '1'.repeat(441), expiresAt: '2030-01-01T00:00:03.000Z' }
    useCoreTransport(async () => {
      vi.advanceTimersByTime(4000)
      return new Response(JSON.stringify(code), { headers: { date: 'Tue, 01 Jan 2030 00:00:00 GMT' } })
    })
    const { deadline } = await core.whatsAppCode('fixture-attempt')
    expect(deadline).toBeLessThanOrEqual(performance.now())
    expect(codeExpired(deadline, performance.now())).toBe(true)
  })
})
