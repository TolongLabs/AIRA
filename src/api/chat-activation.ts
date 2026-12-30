import { createHash } from 'node:crypto'
import type { Pack } from '../character/loader.js'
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

/** Every refusal of an activation and its status, in the order the checks run. The page handles each one. */
export const ACTIVATION_REFUSALS = {
  unknown_character: 400,
  unverifiable_character: 409,
  stale_character: 409,
  chat_not_pending: 409,
  stale_revision: 409,
  pack_lines_missing: 400
} as const

type Refusal = keyof typeof ACTIVATION_REFUSALS

/** Why the previewed character can no longer be used, or undefined. */
export function characterRefusal(
  pack: Pack | undefined,
  revision: string
): 'unknown_character' | 'unverifiable_character' | 'stale_character' | undefined {
  if (!pack) return 'unknown_character'
  const current = activationRevision(pack)
  if (current === undefined) return 'unverifiable_character'
  return current === revision ? undefined : 'stale_character'
}

/** The opaque value an activation preview is made against: the chat's settings and its newest status change. */
export function chatActivationRevision(db: Db, chatId: string, settingsRevision: string): string {
  const newest = db
    .prepare("SELECT max(id) FROM setting_change WHERE target = 'chat' AND scope = ? AND key = 'status'")
    .pluck()
    .get(chatId) as number | null
  return revisionOfStatus(settingsRevision, newest)
}

const revisionOfStatus = (settingsRevision: string, newest: number | null) =>
  createHash('sha256')
    .update(JSON.stringify([settingsRevision, newest]))
    .digest('hex')

/** The same value for a list of chats, from one read of every chat's newest status change. */
export function listedActivationRevisions(db: Db): (chatId: string, settingsRevision: string) => string {
  const rows = db
    .prepare(
      "SELECT scope, max(id) AS newest FROM setting_change WHERE target = 'chat' AND key = 'status' GROUP BY scope"
    )
    .all() as { scope: string; newest: number }[]
  const newest = new Map(rows.map((row) => [row.scope, row.newest]))
  return (chatId, settingsRevision) => revisionOfStatus(settingsRevision, newest.get(chatId) ?? null)
}

/** Checks the previewed choice and writes the chat's character and active status in one transaction, or nothing. */
export function activateWithCharacter(deps: SiteApiDeps, choice: CharacterChoice, actor: string): RouteResult {
  const { chatId, character } = choice
  const refused = deps.storage.tx((db): Refusal | undefined => {
    const pack = deps.packs().packs.get(character)
    const unusable = characterRefusal(pack, choice.characterRevision)
    if (unusable || !pack) return unusable ?? 'unknown_character'
    if (getChat(deps.storage, chatId)?.status !== 'pending') return 'chat_not_pending'
    const snapshot = scopeSnapshot(db, 'chat', chatId)
    if (chatActivationRevision(db, chatId, snapshot.revision) !== choice.expectedRevision) return 'stale_revision'
    if (snapshot.effective['features.agents']?.value === true && !pack.lines.agents) return 'pack_lines_missing'
    const bind = snapshot.values['character'] !== character
    if (bind)
      setSetting(deps.storage, { level: 'chat', scope: chatId, key: 'character', value: character, actor }, deps.now)
    setChatStatus(deps.storage, { chatId, status: 'active', actor }, deps.now)
    return undefined
  })
  if (refused) return { status: ACTIVATION_REFUSALS[refused], body: { error: refused } }
  deps.onWrite?.()
  return { status: 200, body: { chatId, status: 'active', changed: true } }
}
