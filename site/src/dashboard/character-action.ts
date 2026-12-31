import type { ChatFacts } from './activation-state.js'

/* One character action of a standalone chat page: a radio, a picker choice, a clear or a conflict draft applied.
   No React, so a test can overlap two of them with other reads in any order. */

export interface CharacterPage {
  /** Whether the chat's character goes through the activation block, as the newest reads have it. */
  gated: () => boolean
  /** Takes the action's number; a later action or a Reload overtakes it. */
  begin: () => number
  overtaken: (action: number) => boolean
  /** Reads the chats now and applies what came back. */
  reread: () => Promise<{ n: number; chat?: ChatFacts }>
  seen: (n: number, chat: ChatFacts) => void
  write: (id: string | null) => Promise<boolean>
  /** Stages the pack in the preview; false when the preview did not take it. */
  choose: (id: string, action: number) => boolean
  /** Given when a draft is applied: reads the characters again and tells whether the chosen pack is still the same. */
  verify?: () => Promise<boolean>
  /** Whether no choice is accepted now, which keeps a draft from being applied. */
  blocked?: () => boolean
}

/** `kept`: a clear of a gated chat, which writes nothing. `refused`: the preview did not take the pack. `changed`:
 *  the pack is no longer the one the draft chose. `taken`: the draft's status read showed another session's activation
 *  over the preview. `gone`: a successful read no longer lists the chat. */
export type CharacterOutcome =
  | { name: 'written' | 'unwritten' | 'staged' | 'kept' | 'refused' | 'changed' | 'overtaken' | 'taken' | 'gone' }
  /** `unsent`: a clear whose status read failed, so nothing was sent. */
  | { name: 'failed'; error: unknown; unsent?: boolean }

export async function characterAction(page: CharacterPage, id: string | null): Promise<CharacterOutcome> {
  const action = page.begin()
  if (page.verify) {
    try {
      const same = await page.verify()
      if (page.overtaken(action)) return { name: 'overtaken' }
      if (!same) return { name: 'changed' }
    } catch (error) {
      return page.overtaken(action) ? { name: 'overtaken' } : { name: 'failed', error }
    }
  }
  if (!page.gated()) {
    // A chat shown as active is read again before the write.
    try {
      const { n, chat } = await page.reread()
      if (page.overtaken(action)) return { name: 'overtaken' }
      if (!chat) return { name: 'gone' }
      page.seen(n, chat)
    } catch (error) {
      return page.overtaken(action) ? { name: 'overtaken' } : { name: 'failed', error, unsent: id === null }
    }
    if (!page.gated()) {
      if (page.verify && page.blocked?.()) return { name: 'taken' }
      return { name: (await page.write(id)) ? 'written' : 'unwritten' }
    }
  }
  if (id === null) return { name: 'kept' }
  return { name: page.choose(id, action) ? 'staged' : 'refused' }
}
