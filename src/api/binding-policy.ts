import { getChat, listChats } from '../settings/chats.js'
import { resolveSettings, type SettingLevel, scopeSnapshot } from '../settings/settings.js'
import type { Db } from '../storage/database.js'
import type { SiteApiDeps } from './routes.js'

/** Enforces that active chats keep a loaded effective character binding. */
export class ChatBindingPolicy {
  constructor(private readonly deps: Pick<SiteApiDeps, 'storage' | 'packs'>) {}

  activationError(chatId: string) {
    const chat = getChat(this.deps.storage, chatId)
    if (!chat) return 'missing_character'
    const resolved = resolveSettings(this.deps.storage, chat)
    const id = resolved['character']?.value
    const pack = typeof id === 'string' && this.deps.packs().packs.get(id)
    if (!pack) return 'missing_character'
    if (resolved['features.agents']?.value === true && !pack.lines.agents) return 'pack_lines_missing'
  }

  canClearCharacter(level: SettingLevel, scope: string): boolean {
    const chats = level === 'chat' ? [getChat(this.deps.storage, scope)] : listChats(this.deps.storage)
    const loaded = this.deps.packs().packs
    for (const chat of chats) {
      if (chat?.status !== 'active' || (level === 'type' && chat.type !== scope)) continue
      const binding = resolveSettings(this.deps.storage, chat)['character']
      if (binding?.level !== level) continue
      const next = resolveSettings(this.deps.storage, chat, { level, key: 'character' })['character']?.value
      if (typeof next !== 'string' || !loaded.has(next)) return false
    }
    return true
  }

  /** Validate effective bindings on the writer, so an inherited or cleared setting is checked before commit. */
  canUseAgents(db: Db, level: SettingLevel, scope: string, key: string): boolean {
    const loaded = this.deps.packs().packs
    const accepts = (at: SettingLevel, id: string, type?: string) => {
      const { effective } = scopeSnapshot(db, at, id, type)
      if (effective['features.agents']?.value !== true) return true
      const origin = effective[key]?.level
      if (level !== at && (origin === 'chat' || (level === 'global' && origin === 'type'))) return true
      const pack = effective['character']?.value
      return typeof pack === 'string' && !!loaded.get(pack)?.lines.agents
    }
    if (!accepts(level, scope)) return false
    if (level === 'chat') return true
    if (level === 'global' && (!accepts('type', 'dm') || !accepts('type', 'group'))) return false
    return db
      .prepare<[string | null, string | null], { chat_id: string; type: string }>(
        'SELECT chat_id,type FROM chat WHERE (? IS NULL OR type=?)'
      )
      .all(level === 'type' ? scope : null, scope)
      .every((row) => accepts('chat', row.chat_id, row.type))
  }
}
