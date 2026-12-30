import { createHash } from 'node:crypto'
import { activationRevision } from '../character/revision.js'
import { getChat, setChatStatus } from '../settings/chats.js'
import { scopeSnapshot, setSetting } from '../settings/settings.js'
import type { Db } from '../storage/database.js'
import type { RouteResult, SiteApiDeps } from './routes.js'

// Activation with a character (docs/trd/site.md#activation-with-a-character).

export interface CharacterChoice {
  chatId: string
  character: string
  characterRevision: string
  expectedRevision: string
}

/** The opaque value an activation preview is made against: the chat's settings and its newest status change. */
export function chatActivationRevision(db: Db, chatId: string, settingsRevision: string): string {
  const newest = db
    .prepare("SELECT max(id) FROM setting_change WHERE target = 'chat' AND scope = ? AND key = 'status'")
    .pluck()
    .get(chatId) as number | null
  return createHash('sha256')
    .update(JSON.stringify([settingsRevision, newest]))
    .digest('hex')
}

/** Checks the previewed choice and writes the chat's character and active status in one transaction, or nothing. */
export function activateWithCharacter(deps: SiteApiDeps, choice: CharacterChoice, actor: string): RouteResult {
  const { chatId, character } = choice
  const result = deps.storage.tx((db): { status: number; error: string } | undefined => {
    const pack = deps.packs().packs.get(character)
    if (!pack) return { status: 400, error: 'unknown_character' }
    const current = activationRevision(pack)
    if (current === undefined) return { status: 409, error: 'unverifiable_character' }
    if (current !== choice.characterRevision) return { status: 409, error: 'stale_character' }
    if (getChat(deps.storage, chatId)?.status !== 'pending') return { status: 409, error: 'chat_not_pending' }
    const snapshot = scopeSnapshot(db, 'chat', chatId)
    if (chatActivationRevision(db, chatId, snapshot.revision) !== choice.expectedRevision)
      return { status: 409, error: 'stale_revision' }
    if (snapshot.effective['features.agents']?.value === true && !pack.lines.agents)
      return { status: 400, error: 'pack_lines_missing' }
    const bind = snapshot.values['character'] !== character
    if (bind)
      setSetting(deps.storage, { level: 'chat', scope: chatId, key: 'character', value: character, actor }, deps.now)
    setChatStatus(deps.storage, { chatId, status: 'active', actor }, deps.now)
    return undefined
  })
  if (result) return { status: result.status, body: { error: result.error } }
  deps.onWrite?.()
  return { status: 200, body: { chatId, status: 'active', changed: true } }
}
