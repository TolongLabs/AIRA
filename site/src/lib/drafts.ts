import { CoreError } from './core.js'

/* The drafts of one Chat Settings page: writes that met a change made elsewhere, and clears that wrote nothing. No
   React, so a test can answer the writes in any order. A host-managed page keeps one draft, settled as it always was. */

export interface Draft {
  key: string
  value: unknown
  /** The settings revision the refused write was made against; absent when nothing was sent. */
  revision?: string
  sent: number
}

/** How a finished write reaches the owner. */
export interface Heard<T> {
  done: (result: T) => void
  failed: (error: unknown) => void
}

export function draftBook(standalone: boolean, publish: (drafts: Draft[]) => void) {
  let drafts: Draft[] = []
  /** Writes are numbered as they are sent. */
  let sent = 0
  let open = true
  /** Per key, the newest write that was written, resolved or discarded. Nothing older comes back. */
  const settled = new Map<string, number>()
  const set = (next: Draft[]) => {
    drafts = next
    publish(next)
  }
  function settle(key: string, upTo: number) {
    if (!standalone) return set([])
    settled.set(key, Math.max(upTo, settled.get(key) ?? 0))
    set(drafts.filter((item) => item.key !== key || item.sent > upTo))
  }
  function hold(draft: Draft) {
    if (!standalone) return set([draft])
    if (draft.sent <= (settled.get(draft.key) ?? 0)) return
    if (drafts.some((item) => item.key === draft.key && item.sent > draft.sent)) return
    set([...drafts.filter((item) => item.key !== draft.key), draft])
  }
  /** Whether a finished write may still be told. */
  const speaks = () => open || !standalone
  return {
    speaks,
    enter() {
      open = true
    },
    /** The page is gone: nothing that answers from now on is told, and nothing is undone. */
    leave() {
      open = false
    },
    /** Sends one setting write and settles the drafts of its key by the answer. */
    async write<T>(key: string, value: unknown, revision: string | undefined, send: () => Promise<T>): Promise<T> {
      const number = ++sent
      try {
        const result = await send()
        settle(key, number)
        return result
      } catch (error) {
        if (error instanceof CoreError && error.code === 'stale_revision') hold({ key, value, revision, sent: number })
        throw error
      }
    },
    /** Runs any write of the page and reports it. A host page reports also after it was left. */
    async deliver<T>(work: () => Promise<T>, heard: Heard<T>): Promise<boolean> {
      try {
        const result = await work()
        if (speaks()) heard.done(result)
        return true
      } catch (error) {
        if (speaks()) heard.failed(error)
        return false
      }
    },
    /** A clear that wrote nothing is still wanted. */
    keep(key: string) {
      hold({ key, value: null, sent: ++sent })
    },
    /** A newer choice took the key's place. */
    resolve(key: string) {
      settle(key, sent)
    },
    discard(key: string) {
      const draft = drafts.find((item) => item.key === key)
      if (draft) settle(key, draft.sent)
    }
  }
}
