import { describe, expect, it } from 'vitest'
import { followHost, nextLook, startHostApply } from '../../site/src/dashboard/host-apply.js'

const apply = startHostApply('b', 0)
const host = (state: string, revision = 'b') => ({ state, revision }) as Parameters<typeof followHost>[1]

describe('following an Apply on the host', () => {
  it.each([
    ['current', 'b', 'active'],
    // Another Apply or a later Save took its place, so this one gets neither credit nor blame.
    ['current', 'c', 'replaced'],
    ['pending', 'c', 'replaced'],
    ['restored', 'a', 'restored'],
    ['failed', 'b', 'failed']
  ])('ends at %s for revision %s as %s', (state, revision, end) => {
    expect(followHost(apply, host(state, revision), 59_999)).toBe(end)
    // The same answer after the deadline proves nothing.
    expect(followHost(apply, host(state, revision), 60_000)).toBe('silent')
  })

  it('waits for a host that has not started or did not answer, and for no longer than its deadline', () => {
    for (const next of [host('pending'), undefined]) {
      expect(followHost(apply, next, 59_999)).toBe(apply)
      expect(followHost(apply, next, 60_000)).toBe('silent')
    }
  })

  it('gives a host that reports it applies another minute each time, and none to its silence', () => {
    let waiting = apply
    for (const now of [50_000, 100_000, 150_000]) {
      const next = followHost(waiting, host('applying'), now)
      expect(next).toEqual({ revision: 'b', until: now + 60_000 })
      waiting = next as typeof apply
    }
    expect(followHost(waiting, undefined, 209_999)).toBe(waiting)
    expect(followHost(waiting, undefined, 210_000)).toBe('silent')
    expect(followHost(apply, host('applying'), 60_000)).toBe('silent')
  })

  it('looks at the host again no later than the deadline', () => {
    const apply = startHostApply('b', 0)
    expect([0, 57_999, 59_999, 60_000, 61_000].map((now) => nextLook(apply, now))).toEqual([2000, 2000, 1, 0, 0])
    expect([0, 59_500].map((now) => nextLook(apply, now, 1500))).toEqual([1500, 500])
  })
})
