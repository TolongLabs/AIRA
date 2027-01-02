import { MAX_NAME_UNITS } from '../prompt/sender-name.js'
import { ensureSubject, getChat, getChatByWaId, rewriteMentions, setDisplayName } from '../settings/chats.js'
import { type Resolved, resolveSettings } from '../settings/settings.js'
import { type Db, isoNow, type Storage } from '../storage/database.js'

const GATEWAY_NAME = /^[^[\]\n:"]{1,40}$/

// Context chaining for unaddressed group messages (docs/trd/prompt-engine.md#context-chaining).
// Kept outside session_message so memory, mood, commands, tools and URLs never read them.

const MAX_MESSAGE_CODE_POINTS = 500
const MAX_KEPT_PER_CHAT = 50
const MAX_CHAIN_CHARS = 6000
const MS_PER_DAY = 86_400_000
// A rendered line is `name: text`; each kept row is charged its longest name so the slice never passes the cap.
const LINE_OVERHEAD = MAX_NAME_UNITS + 3
// The gateway may hold a message in its queue briefly; a later or far older receipt time is not trusted.
const MAX_RECEIPT_DELAY_MS = 5 * 60_000
const FORGET_PREFIX = 'forget:'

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
  /** When the gateway received the message, so a queued copy keeps its place and its forget order. */
  receivedAt?: string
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

  // Nothing about the sender changes until the message is known to be kept.
  const existing = storage.read(
    (db) =>
      db.prepare('SELECT subject_id FROM identity WHERE wa_id = ?').pluck().get(input.sender) as string | undefined
  )
  const allowed = settings['allowedSenders']?.value
  if (allowed !== 'all' && !(Array.isArray(allowed) && existing !== undefined && allowed.includes(existing))) {
    return false
  }
  const repeat = storage.read((db) =>
    db.prepare('SELECT 1 FROM group_context WHERE chat_id = ? AND mid = ?').get(chat.chatId, input.mid)
  )
  if (repeat !== undefined) return false

  const at = now().getTime()
  const received = input.receivedAt === undefined ? Number.NaN : Date.parse(input.receivedAt)
  const createdAt =
    Number.isFinite(received) && received <= at && received >= at - MAX_RECEIPT_DELAY_MS
      ? new Date(received).toISOString()
      : new Date(at).toISOString()
  const senderId = existing ?? ensureSubject(storage, input.sender, now)
  const kept = storage.tx((db) => {
    // A message the gateway received before a forget is part of what was forgotten.
    const forgotAt = db
      .prepare(`SELECT max(created_at) FROM group_context WHERE chat_id = ? AND mid LIKE '${FORGET_PREFIX}%'`)
      .pluck()
      .get(chat.chatId) as string | null
    if (content !== null && forgotAt !== null && createdAt < forgotAt) return false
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
  // A stray names its sender only with a name the gateway's own group prefix would accept, stored as is, so every
  // chat's window label stays what an addressed message gives (src/gateway/request.ts SENDER_NAME).
  if (kept && !input.addressed && GATEWAY_NAME.test(input.name) && input.name.trim() !== '')
    setDisplayName(storage, input.sender, input.name.trim())
  return kept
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
    if (trigger === undefined) return []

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
      .all(input.chatId, trigger.created_at, cutoff, input.limit, input.chatId) as ChainRow[]
  })

  let total = 0
  const kept: GroupContextMessage[] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    const cost = row.content.length + LINE_OVERHEAD
    if (total + cost > MAX_CHAIN_CHARS) break
    total += cost
    kept.push({ senderId: row.sender_id, content: row.content, at: row.created_at })
  }
  kept.reverse()
  return kept
}

/**
 * Deletes all kept group context rows for one chat with the quotes of them, and leaves a forget mark, so a copy the gateway received before
 * the forget but delivers after it is refused.
 */
export function clearGroupContext(db: Db, chatId: string, at = isoNow()): number {
  db.prepare(
    `UPDATE session_message SET quote = NULL WHERE chat_id = ? AND quote IS NOT NULL AND quote_mid IN (
       SELECT mid FROM group_context WHERE chat_id = ? AND content IS NOT NULL)`
  ).run(chatId, chatId)
  const deleted = db.prepare('DELETE FROM group_context WHERE chat_id = ?').run(chatId).changes
  db.prepare(
    `INSERT INTO group_context (chat_id, mid, sender_id, content, created_at)
     VALUES (?, ?, '', NULL, ?) ON CONFLICT DO NOTHING`
  ).run(chatId, `${FORGET_PREFIX}${at}`, at)
  return deleted
}

/**
 * Deletes kept group context rows for every chat that is not an active group with chaining on, or for every chat
 * when `all` is set (a standalone installation keeps none).
 */
export function pruneGroupContext(storage: Storage, all = false): number {
  const chatIds = storage.read(
    (db) => db.prepare('SELECT DISTINCT chat_id FROM group_context').pluck().all() as string[]
  )
  if (chatIds.length === 0) return 0

  const toDelete: string[] = []
  for (const chatId of chatIds) {
    const chat = getChat(storage, chatId)
    if (all || chat?.status !== 'active' || chat.type !== 'group') {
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
