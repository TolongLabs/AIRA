import { describe, expect, it } from 'vitest'
import { signInToken } from '../src/lib/sign-in'

// The sign-in link from `aira login` (docs/trd/site.md#owner-sign-in).
describe('sign-in link', () => {
  it('reads the owner token from the fragment', () => {
    const hex = 'a'.repeat(64)
    expect(signInToken(`#token=${hex}`)).toBe(hex)
    expect(signInToken('#token=legacy-owner-fixture-token')).toBe('legacy-owner-fixture-token')
  })

  it('ignores other fragments, so old bookmarks still work', () => {
    expect(signInToken('')).toBeUndefined()
    expect(signInToken('#/chats')).toBeUndefined()
    expect(signInToken('#tokens=abc')).toBeUndefined()
  })

  it('refuses a token that is too short, too long or not URL-safe, so it is removed but never stored', () => {
    expect(signInToken('#token=')).toBeNull()
    expect(signInToken('#token=short')).toBeNull()
    expect(signInToken(`#token=${'a'.repeat(129)}`)).toBeNull()
    expect(signInToken('#token=abc%20def%3Cscript%3E')).toBeNull()
    expect(signInToken('#token=%E0%A4%A')).toBeNull()
  })
})
