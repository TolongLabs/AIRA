import { describe, expect, it } from 'vitest'
import {
  balanceLines,
  failureWords,
  formatCheckedAt,
  formatLastCall,
  formatUsd,
  modelStatusLabel,
  relativeTime
} from '../src/lib/model-status'

const now = new Date('2026-12-17T12:00:00Z')
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString()
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

// The Models tab status block (docs/trd/site.md#model-status).
describe('model status label', () => {
  it('words each check state in plain text', () => {
    expect(modelStatusLabel('ok')).toBe('Working')
    expect(modelStatusLabel('auth_failed')).toBe('Key rejected')
    expect(modelStatusLabel('unreachable')).toBe('Not reachable')
    expect(modelStatusLabel('unsupported')).toBe('Not checked')
  })
})

describe('money', () => {
  it('rounds to two decimals with the US$ prefix', () => {
    expect(formatUsd(2)).toBe('US$2.00')
    expect(formatUsd(0)).toBe('US$0.00')
    expect(formatUsd(12.344)).toBe('US$12.34')
    expect(formatUsd(12.346)).toBe('US$12.35')
    expect(formatUsd(12.3)).toBe('US$12.30')
  })
})

describe('relative time', () => {
  it('says just now inside a minute', () => {
    expect(relativeTime(ago(0), now)).toBe('just now')
    expect(relativeTime(ago(30_000), now)).toBe('just now')
    expect(relativeTime(ago(59_000), now)).toBe('just now')
  })

  it('steps through minutes, hours and days', () => {
    expect(relativeTime(ago(minute), now)).toBe('1 min ago')
    expect(relativeTime(ago(59 * minute), now)).toBe('59 min ago')
    expect(relativeTime(ago(hour), now)).toBe('1 h ago')
    expect(relativeTime(ago(23 * hour), now)).toBe('23 h ago')
    expect(relativeTime(ago(day), now)).toBe('1 d ago')
    expect(relativeTime(ago(30 * day), now)).toBe('30 d ago')
  })

  it('leaves an unparseable time as it arrived', () => {
    expect(relativeTime('not-a-date', now)).toBe('not-a-date')
  })

  it('prefixes the checked time', () => {
    expect(formatCheckedAt(ago(2 * hour), now)).toBe('Checked 2 h ago')
  })
})

describe('last call', () => {
  it('says there were no calls yet', () => {
    expect(formatLastCall(null, now)).toBe('No calls yet')
  })

  it('reports a successful call with its age', () => {
    expect(formatLastCall({ at: ago(5 * minute), ok: true }, now)).toBe('Last call 5 min ago: OK')
  })

  it('reports a failed call with its failure kind', () => {
    expect(formatLastCall({ at: ago(5 * minute), ok: false, failureKind: 'timeout' }, now)).toBe(
      'Last call 5 min ago: failed (timeout)'
    )
  })

  it('reports a failed call without a kind plainly', () => {
    expect(formatLastCall({ at: ago(day), ok: false }, now)).toBe('Last call 1 d ago: failed')
  })
})

describe('balance lines', () => {
  it('shows the remaining balance', () => {
    expect(balanceLines({ remainingUsd: 12.3 })).toEqual(['Balance US$12.30'])
  })

  it('adds the key limit and its reset when present', () => {
    expect(balanceLines({ remainingUsd: 12.346, keyLimitRemainingUsd: 4, keyLimitReset: 'daily' })).toEqual([
      'Balance US$12.35',
      'Key limit US$4.00 left, resets daily'
    ])
  })

  it('adds the key limit alone when it has no reset', () => {
    expect(balanceLines({ remainingUsd: 1, keyLimitRemainingUsd: 2.5 })).toEqual([
      'Balance US$1.00',
      'Key limit US$2.50 left'
    ])
  })

  it('names failure kinds in plain words and shows a key limit without a balance', () => {
    expect(failureWords('auth')).toBe('key rejected')
    expect(failureWords('rate_limit')).toBe('rate limit')
    expect(balanceLines({ keyLimitRemainingUsd: 2, keyLimitReset: 'daily' })).toEqual([
      'Key limit US$2.00 left, resets daily'
    ])
  })
})
