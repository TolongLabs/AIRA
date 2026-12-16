import { ensureSubject, getChat, getChatByWaId, rewriteMentions, setDisplayName } from '../settings/chats.js'
import { type Resolved, resolveSettings } from '../settings/settings.js'
import { type Db, isoNow, type Storage } from '../storage/database.js'

// Context chaining for unaddressed group messages (docs/trd/prompt-engine.md#context-chaining).
// Kept outside session_message so memory, mood, commands, tools and URLs never read them.

const MAX_MESSAGE_CODE_POINTS = 500
const MAX_KEPT_PER_CHAT = 50
const MAX_CHAIN_CHARS = 6000
const MS_PER_DAY = 86_400_000

export interface GroupContextMessage {
  senderId: string
  content: string
  at: string
}

export interface GroupContextInput {
  chat: string
  sender: string
  mid: string
  name: string
  text: string
  addressed: boolean
}

export interface GroupContextNames {
  selfIds?: readonly string[]
  packName?: string | ((characterId: string) => string | undefined)
}

/** True when context chaining is enabled for this chat: active-capable group with live context and maxMessages > 0. */
export function chainingOn(settings: Record<string, Resolved>, chatType: 'dm' | 'group'): boolean {
  if (chatType !== 'group') return false
  if (settings['features.contextChaining']?.value !== true) return false
  if (settings['features.context']?.value === false) return false
  const rawMax = settings['context.maxMessages']?.value
  const maxMessages =
    typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 0 && rawMax <= 100 ? rawMax : 40
  return maxMessages > 0
}

/**
 * Stores one group message or addressed marker for context chaining. Returns false when the chat is not an
 * active group with chaining on, the sender is outside allowedSenders, the text is empty, or mid is a repeat.
 */
export function keepGroupMessage(
  storage: Storage,
  input: GroupContextInput,
  names: GroupContextNames = {},
  now: () => Date = () => new Date()
): boolean {
  const chat = getChatByWaId(storage, input.chat)
  if (chat?.status !== 'active' || chat.type !== 'group') return false
  const settings = resolveSettings(storage, chat)
  if (!chainingOn(settings, chat.type)) return false

  const senderId = ensureSubject(storage, input.sender, now)
  const allowed = settings['allowedSenders']?.value
  if (Array.isArray(allowed) && !allowed.includes(senderId)) return false
  if (input.name) setDisplayName(storage, input.sender, input.name)

  let content: string | null = null
  if (!input.addressed) {
    const charId = settings['character']?.value
    const packName =
      typeof names.packName === 'function'
        ? typeof charId === 'string'
          ? names.packName(charId)
          : undefined
        : names.packName
    const rewritten = rewriteMentions(storage, input.text, { selfIds: names.selfIds, packName }).trim()
    const clipped = Array.from(rewritten).slice(0, MAX_MESSAGE_CODE_POINTS).join('').trim()
    if (clipped === '') return false
    content = clipped
  }

  const createdAt = isoNow(now)
  return storage.tx((db) => {
    const inserted = db
      .prepare(
        `INSERT INTO group_context (chat_id, mid, sender_id, content, created_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
      )
      .run(chat.chatId, input.mid, senderId, content, createdAt)
    if (inserted.changes === 0) return false

    db.prepare(
      `DELETE FROM group_context
       WHERE chat_id = ?
         AND position NOT IN (
           SELECT position FROM group_context
           WHERE chat_id = ?
           ORDER BY position DESC
           LIMIT ?
         )`
    ).run(chat.chatId, chat.chatId, MAX_KEPT_PER_CHAT)
    return true
  })
}

interface ChainRow {
  sender_id: string
  content: string
  created_at: string
}

/**
 * Reads up to `limit` newest kept messages before the trigger, within `windowDays`, excluding addressed markers
 * and messages already in `session_message` for this chat, oldest first within the 6,000-character budget.
 */
export function readChain(
  storage: Storage,
  input: { chatId: string; triggerMid: string; limit: number; windowDays: number },
  now: () => Date = () => new Date()
): GroupContextMessage[] {
  if (input.limit <= 0) return []
  const cutoff = new Date(now().getTime() - input.windowDays * MS_PER_DAY).toISOString()

  const rows = storage.read((db) => {
    const marker = db
      .prepare('SELECT position FROM group_context WHERE chat_id = ? AND mid = ?')
      .get(input.chatId, input.triggerMid) as { position: number } | undefined

    if (marker !== undefined) {
      return db
        .prepare(
          `SELECT gc.sender_id, gc.content, gc.created_at
           FROM (
             SELECT mid, sender_id, content, created_at, position
             FROM group_context
             WHERE chat_id = ? AND position < ? AND created_at >= ?
             ORDER BY position DESC
             LIMIT ?
           ) gc
           WHERE gc.content IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM session_message sm
               WHERE sm.chat_id = ? AND sm.role = 'user' AND sm.mid = gc.mid
             )
           ORDER BY gc.position ASC`
        )
        .all(input.chatId, marker.position, cutoff, input.limit, input.chatId) as ChainRow[]
    }

    const trigger = db
      .prepare(
        `SELECT created_at FROM session_message
         WHERE chat_id = ? AND role = 'user' AND mid = ?
         ORDER BY id DESC LIMIT 1`
      )
      .get(input.chatId, input.triggerMid) as { created_at: string } | undefined
    const beforeAt = trigger?.created_at ?? isoNow(now)

    return db
      .prepare(
        `SELECT gc.sender_id, gc.content, gc.created_at
         FROM (
           SELECT mid, sender_id, content, created_at, position
           FROM group_context
           WHERE chat_id = ? AND created_at < ? AND created_at >= ?
           ORDER BY position DESC
           LIMIT ?
         ) gc
         WHERE gc.content IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM session_message sm
             WHERE sm.chat_id = ? AND sm.role = 'user' AND sm.mid = gc.mid
           )
         ORDER BY gc.position ASC`
      )
      .all(input.chatId, beforeAt, cutoff, input.limit, input.chatId) as ChainRow[]
  })

  let total = 0
  const kept: GroupContextMessage[] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (total + row.content.length > MAX_CHAIN_CHARS) break
    total += row.content.length
    kept.push({ senderId: row.sender_id, content: row.content, at: row.created_at })
  }
  kept.reverse()
  return kept
}

/** Deletes all kept group context rows for one chat. */
export function clearGroupContext(db: Db, chatId: string): number {
  return db.prepare('DELETE FROM group_context WHERE chat_id = ?').run(chatId).changes
}

/** Deletes kept group context rows for every chat that is not an active group with chaining on. */
export function pruneGroupContext(storage: Storage): number {
  const chatIds = storage.read(
    (db) => db.prepare('SELECT DISTINCT chat_id FROM group_context').pluck().all() as string[]
  )
  if (chatIds.length === 0) return 0

  const toDelete: string[] = []
  for (const chatId of chatIds) {
    const chat = getChat(storage, chatId)
    if (chat?.status !== 'active' || chat.type !== 'group') {
      toDelete.push(chatId)
      continue
    }
    const settings = resolveSettings(storage, chat)
    if (!chainingOn(settings, chat.type)) {
      toDelete.push(chatId)
    }
  }
  if (toDelete.length === 0) return 0

  return storage.tx((db) => {
    let deleted = 0
    const stmt = db.prepare('DELETE FROM group_context WHERE chat_id = ?')
    for (const chatId of toDelete) {
      deleted += stmt.run(chatId).changes
    }
    return deleted
  })
}
