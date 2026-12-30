import { activationRevision } from '../character/revision.js'
import { getChat, setChatStatus } from '../settings/chats.js'
import { scopeSnapshot, setSetting } from '../settings/settings.js'
import type { RouteResult, SiteApiDeps } from './routes.js'

// Activation with a character (docs/trd/site.md#activation-with-a-character).

export interface CharacterChoice {
  chatId: string
  character: string
  characterRevision: string
  expectedRevision: string
}

/** Checks the previewed choice and writes the chat's character and active status in one transaction, or nothing. */
export function activateWithCharacter(deps: SiteApiDeps, choice: CharacterChoice, actor: string): RouteResult {
  const { chatId, character } = choice
  const result = deps.storage.tx((db): { status: number; error: string } | { changed: boolean } => {
    const pack = deps.packs().packs.get(character)
    if (!pack) return { status: 400, error: 'unknown_character' }
    const current = activationRevision(pack)
    if (current === undefined) return { status: 409, error: 'unverifiable_character' }
    if (current !== choice.characterRevision) return { status: 409, error: 'stale_character' }
    const snapshot = scopeSnapshot(db, 'chat', chatId)
    if (snapshot.revision !== choice.expectedRevision) return { status: 409, error: 'stale_revision' }
    if (snapshot.effective['features.agents']?.value === true && !pack.lines.agents)
      return { status: 400, error: 'pack_lines_missing' }
    const bind = snapshot.values['character'] !== character
    if (bind)
      setSetting(deps.storage, { level: 'chat', scope: chatId, key: 'character', value: character, actor }, deps.now)
    const activated = getChat(deps.storage, chatId)?.status !== 'active'
    if (activated) setChatStatus(deps.storage, { chatId, status: 'active', actor }, deps.now)
    return { changed: bind || activated }
  })
  if ('error' in result) return { status: result.status, body: { error: result.error } }
  if (result.changed) deps.onWrite?.()
  return { status: 200, body: { chatId, status: 'active', changed: result.changed } }
}
