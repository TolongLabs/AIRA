/* A sign-in link from `aira login` carries the owner token in the URL fragment, which no request sends
 * (docs/trd/site.md#owner-sign-in). */

const SIGN_IN = /^#token=(.*)$/s
const TOKEN = /^[A-Za-z0-9_-]{8,128}$/

/**
 * Reads a sign-in fragment. `undefined`: not a sign-in link. `null`: a sign-in fragment without a usable token,
 * to remove all the same. Otherwise the token to store.
 */
export function signInToken(hash: string): string | null | undefined {
  const match = SIGN_IN.exec(hash)
  if (!match) return undefined
  let value: string
  try {
    value = decodeURIComponent(match[1] ?? '').trim()
  } catch {
    return null
  }
  return TOKEN.test(value) ? value : null
}
