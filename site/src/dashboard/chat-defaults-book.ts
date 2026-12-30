import { type CoreCharacter, CoreError, reasonText, type Resolved } from '../lib/core.js'
import { type Draft, draftBook, draftPack, packIdentity, packRefusal, reviewedRevision } from '../lib/drafts.js'
import { pageReads, type ReadsState, unreadState } from '../lib/page-reads.js'

/* The writes, reads and drafts of a standalone Chat Defaults page (docs/trd/site.md#starter-selection). No React, so a
   test can answer them in any order. */

export interface DefaultsSnapshot {
  revision: string
  values: Record<string, unknown>
  effective: Record<string, Resolved>
}

export interface DefaultsCore {
  load: () => Promise<DefaultsSnapshot>
  save: (
    key: string,
    value: unknown,
    expectedRevision: string,
    characterRevision?: string
  ) => Promise<{ changed: boolean }>
  characters: () => Promise<CoreCharacter[]>
}

export interface DefaultsView {
  read: ReadsState<DefaultsSnapshot>
  drafts: Draft[]
  busy: boolean
}

export const idleDefaults: DefaultsView = { read: unreadState, drafts: [], busy: false }

export type DefaultsBook = ReturnType<typeof defaultsBook>

/** One level of a standalone Chat Defaults page: its ordered reads and its drafts by key. */
export function defaultsBook(
  core: DefaultsCore,
  publish: (view: DefaultsView) => void,
  heard: { done: (result: { changed: boolean }, value: unknown) => void; failed: (error: unknown) => void }
) {
  let view = idleDefaults
  const set = (patch: Partial<DefaultsView>) => {
    view = { ...view, ...patch }
    publish(view)
  }
  const drafts = draftBook(true, (next) => set({ drafts: next }))
  const reads = pageReads(core.load, (next) => set({ read: next }), reasonText)
  /** A failed read is in the state, beside the last good snapshot. */
  const read = () =>
    reads.reread().then(
      () => undefined,
      () => undefined
    )
  return {
    enter: drafts.enter,
    leave: drafts.leave,
    read,
    /** `picked`: the pack as shown for a choice. `applied`: the draft this write applies. */
    async save(key: string, value: unknown, picked?: CoreCharacter, applied?: Draft) {
      const snapshot = view.read.data
      if (!snapshot) return
      const about = applied ? applied.about : packIdentity(picked)
      set({ busy: true })
      try {
        let characterRevision: string | undefined
        if (applied && key === 'character' && value !== null) {
          const packs = await core.characters()
          // A level that was left writes nothing. A pack that differs keeps the draft, which shows why.
          if (!drafts.speaks() || draftPack(applied, packs) !== undefined) return
          characterRevision = reviewedRevision(applied.about)
        }
        const result = await drafts.write(
          key,
          value,
          snapshot.revision,
          () => core.save(key, value, snapshot.revision, characterRevision),
          { about, origin: applied?.origin }
        )
        if (drafts.speaks()) heard.done(result, value)
        await read()
      } catch (error) {
        if (drafts.speaks()) heard.failed(error)
        if (error instanceof CoreError && error.code === 'unconfirmed_write') await read()
        // The pack is not as this page shows it.
        if (packRefusal(error)) await core.characters().catch(() => undefined)
      } finally {
        set({ busy: false })
      }
    },
    discard(key: string) {
      drafts.discard(key)
      void read()
    }
  }
}
