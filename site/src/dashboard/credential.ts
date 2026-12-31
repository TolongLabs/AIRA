/* The one place that knows the owner credential was refused or replaced, and that a write settled
   (docs/trd/site.md#setup-progress). Views subscribe through useCoreRead. */

interface Listener {
  /** `unsigned`: no credential had been given, so nothing was read under one. */
  refused(unsigned: boolean): void
  renewed(): void
  replaced(): void
  written(read: unknown): void
  outdated?(read: unknown): void
  resent?(path: string): void
}

const listeners = new Set<Listener>()
let refusals = 0
let replacements = 0
let unsigned = false
let held = (): string | null => null

export const credentialFeed = {
  subscribe(listener: Listener): () => void {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  },
  /** Changes when the credential is refused, or replaced here or by another tab: an answer that outlived that belongs
   *  to the old one. */
  epoch: () => {
    let token = ''
    try {
      token = held() ?? ''
    } catch {
      // The browser refuses its storage. Requests fail and say so; a view must still render.
    }
    return `${refusals}:${replacements}:${token}`
  },
  /** From a request sent before any sign-in until that sign-in: reads that are out are sent again and stay good. */
  unsigned: () => unsigned,
  /** Another tab changed the stored credential, even if it is the same again by now. */
  replaced() {
    replacements++
    for (const listener of listeners) listener.replaced()
  },
  refused(missing = false) {
    refusals++
    unsigned = missing
    for (const listener of listeners) listener.refused(missing)
  },
  renewed() {
    for (const listener of listeners) listener.renewed()
    unsigned = false
  },
  /** A request that was refused, or refused late, is being sent again. */
  resent(path: string) {
    for (const listener of listeners) listener.resent?.(path)
  },
  /** A later answer showed that what this read holds on screen is old. */
  outdated(read: unknown) {
    for (const listener of listeners) listener.outdated?.(read)
  },
  written(read: unknown) {
    for (const listener of listeners) listener.written(read)
  }
}

/**
 * Sends a request under the credential of the moment. A refusal of a credential that has since been replaced changes
 * nothing, and the request is sent again with the current one. A refusal of the current one withdraws what it had
 * read and drops the stored token, then asks once: requests refused together share that prompt. A request sent `once` is
 * never sent again: its refusal is returned at once, for the caller to say that nothing was sent.
 */
export function signedTransport(
  token: () => string | null,
  signIn: () => Promise<void>,
  forget: () => void = () => {}
) {
  held = token
  let signIns = 0
  // The dropped token stands for itself until the sign-in, so that requests refused with it still count as current.
  let dropped: string | null = null
  const current = () => `${signIns}:${replacements}:${token() ?? dropped ?? ''}`
  return async (load: () => Promise<Response>, once = false, again?: () => void): Promise<Response> => {
    let asked = false
    for (let first = true; ; first = false) {
      if (!first) again?.()
      const sent = current()
      const result = await load()
      if (result.status !== 401) return result
      const late = sent !== current()
      if (late && once) return result
      if (!late) {
        credentialFeed.refused(!token() && dropped === null)
        dropped = token() ?? dropped
        forget()
      } else if (token()) continue
      // Refused, or refused late with nothing stored by now: nothing is sent without a credential.
      if (asked) return result
      asked = true
      const prompted = signIns
      const renew = async () => {
        // An empty submission stores nothing, so the prompt opens again.
        do await signIn()
        while (!token())
        // The first request to resume announces the sign-in for all of them.
        if (prompted !== signIns) return
        signIns++
        dropped = null
        credentialFeed.renewed()
      }
      if (once) {
        void renew()
        return result
      }
      await renew()
    }
  }
}
