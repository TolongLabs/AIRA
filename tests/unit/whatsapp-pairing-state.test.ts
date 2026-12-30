import { describe, expect, it } from 'vitest'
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
import { CoreError, reasonText, type WhatsAppView } from '../../site/src/lib/core.js'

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
