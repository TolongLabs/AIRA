import { type CoreCharacter, CoreError } from './core.js'

/* The drafts of one Chat Settings page: writes that met a change made elsewhere, and clears that wrote nothing. No
   React, so a test can answer the writes in any order. A host-managed page keeps one draft, settled as it always was. */

export interface Draft {
  key: string
  value: unknown
  /** The settings revision the refused write was made against; absent when nothing was sent. */
  revision?: string
  sent: number
  /** The number of the first write or clear that carried this draft, which its applications keep. */
  origin: number
  /** The source and revision of the pack a character draft chose. */
  about?: string
}

/** A refusal because the pack is not as the page shows it, so the characters are read again. */
export const packRefusal = (error: unknown) =>
  error instanceof CoreError && ['unknown_character', 'stale_character', 'unverifiable_character'].includes(error.code)

/** The heading of a standalone draft. One that no refused write made blames no other session. */
export const draftHeading = (draft: Draft) =>
  draft.revision === undefined ? 'Unsaved Draft' : 'Settings Changed in Another Session'

/** What tells one pack's content from another's under the same id. A pack without a revision cannot be told apart. */
export const packIdentity = (pack?: CoreCharacter) => (pack?.revision ? `${pack.source}:${pack.revision}` : undefined)

/** Why a character draft cannot be applied to the packs as read, if it cannot. */
export function draftPack({ value, about }: Pick<Draft, 'value' | 'about'>, packs: CoreCharacter[]) {
  const now = packs.find((pack) => pack.id === value)
  if (!now) return 'gone' as const
  return about !== undefined && about === packIdentity(now) ? undefined : ('changed' as const)
}

/** The revision in a draft's `source:revision`, which the write that applies it carries. */
export const reviewedRevision = (about?: string) => about?.split(':')[1]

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
  /** Discarded drafts, so that no application of one brings it back. */
  const dropped = new Set<number>()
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
    if (draft.sent <= (settled.get(draft.key) ?? 0) || dropped.has(draft.origin)) return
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
    /** Sends one setting write and settles the drafts of its key by the answer. `of` carries what a draft holds on
     *  to when it is applied again. */
    async write<T>(
      key: string,
      value: unknown,
      revision: string | undefined,
      send: () => Promise<T>,
      of: { about?: string; origin?: number } = {}
    ): Promise<T> {
      const number = ++sent
      try {
        const result = await send()
        settle(key, number)
        return result
      } catch (error) {
        if (error instanceof CoreError && error.code === 'stale_revision')
          hold({ key, value, revision, sent: number, origin: of.origin ?? number, about: of.about })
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
      const number = ++sent
      hold({ key, value: null, sent: number, origin: number })
    },
    /** Where the numbering stands, for a settlement that is decided later. */
    mark: () => sent,
    /** A newer choice took the key's place: drafts made before it, or before `upTo`, are settled. */
    resolve(key: string, upTo = sent) {
      settle(key, upTo)
    },
    discard(key: string) {
      const draft = drafts.find((item) => item.key === key)
      if (!draft) return
      if (standalone) dropped.add(draft.origin)
      settle(key, draft.sent)
    }
  }
}
