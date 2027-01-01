import { aboveFloor } from '../access/floor.js'
import { PORTABLE_HISTORY_VISIBLE, PORTABLE_REMINDER_PREFIX, portableHistoryArgs } from '../gateway/reminder-scope.js'
import { FORGOTTEN_MESSAGE } from '../memory/types.js'
import { type Db, isoNow, type Storage } from '../storage/database.js'
import { MEMBER_ROW } from '../storage/turns.js'
import type { WindowMessage } from './types.js'

// The conversation window (docs/trd/system.md#gateway-contract). The core keeps its own window in SQLite and
// rebuilds it from there after a restart. Every query filters by chat id.

/** Stores one user message of a chat. A message id is stored once: a repeat changes nothing. */
export function storeUserMessage(
  db: Db,
  message: {
    chatId: string
    senderId: string
    content: string
    mid?: string
    quote?: { text: string; id?: string; ofAira: boolean }
  },
  now: () => Date = () => new Date()
): boolean {
  const result = db
    .prepare(
      `INSERT INTO session_message (chat_id, role, sender_id, content, mid, quote, quote_mid, quote_of_aira, created_at)
       VALUES (?, 'user', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
    )
    .run(
      message.chatId,
      message.senderId,
      message.content,
      message.mid ?? null,
      message.quote?.text ?? null,
      message.quote?.id ?? null,
      message.quote?.ofAira ? 1 : 0,
      isoNow(now)
    )
  return result.changes === 1
}

/** Which open member texts only their own turn takes, and since when they must have arrived to be left to it. */
export interface Apart {
  runsAlone: (content: string) => boolean
  since: string
}

/**
 * The rows of a chat's open messages that wait for their own repeat: other turns neither claim nor read them. An
 * older one is an ordinary message again.
 */
function leftAlone(db: Db, chatId: string, apart: Apart, own: readonly string[] = []): number[] {
  const rows = db
    .prepare(
      `SELECT id, mid, content FROM session_message
       WHERE chat_id = ? AND role = 'user' AND created_at >= ? AND ${MEMBER_ROW}
         AND (turn_id IS NULL OR turn_id IN (SELECT turn_id FROM turn WHERE chat_id = ? AND state = 'interrupted'))
         AND EXISTS (SELECT 1 FROM inbound_message i
           WHERE i.chat_id = session_message.chat_id AND i.mid = session_message.mid AND i.state = 'received')`
    )
    .all(chatId, apart.since, chatId) as { id: number; mid: string; content: string }[]
  return rows.filter((row) => !own.includes(row.mid) && apart.runsAlone(row.content)).map((row) => row.id)
}

/**
 * Gives a turn the user messages it answers: every message of the chat that no turn has claimed, and those of a
 * turn that was interrupted. Call it in the transaction that opens the turn. A message that arrives later
 * stays unclaimed, for the next turn.
 */
/**
 * Claims the chat's unanswered user messages for a turn, up to and including the latest stored message of
 * `upToMid`, one id or the ids of a batch. A message after it waits for its own turn, so a command is never answered
 * inside another turn. For the same reason the texts `apart` names are left to their own turn.
 */
export function claimPending(
  db: Db,
  chatId: string,
  turnId: string,
  upToMid?: string | readonly string[],
  excludePortable = false,
  apart?: Apart
): number {
  const last =
    upToMid === undefined
      ? undefined
      : (
          db
            .prepare(
              `SELECT max(id) AS id FROM session_message
               WHERE chat_id = ? AND role = 'user' AND mid IN (SELECT value FROM json_each(?))`
            )
            .get(chatId, JSON.stringify([upToMid].flat())) as { id: number | null }
        ).id
  const own = upToMid === undefined ? [] : [upToMid].flat()
  const left = apart ? leftAlone(db, chatId, apart, own) : []
  return db
    .prepare(
      `UPDATE session_message SET turn_id = ?
       WHERE chat_id = ? AND role = 'user' AND id <= ?
         AND id NOT IN (SELECT value FROM json_each(?))
         AND ${aboveFloor('session_message')}
         AND (? = 0 OR mid IS NULL OR substr(mid,1,?) <> ?)
         AND (mid IS NULL OR mid NOT LIKE 'notice-%')
         AND NOT EXISTS (SELECT 1 FROM web_photo_ingress photo
           WHERE photo.chat_id = session_message.chat_id AND photo.inbound_mid = session_message.mid
             AND photo.disposition = 'owned')
         AND (turn_id IS NULL
           OR turn_id IN (SELECT turn_id FROM turn WHERE chat_id = ? AND state = 'interrupted'))`
    )
    .run(
      turnId,
      chatId,
      last ?? Number.MAX_SAFE_INTEGER,
      JSON.stringify(left),
      Number(excludePortable),
      PORTABLE_REMINDER_PREFIX.length,
      PORTABLE_REMINDER_PREFIX,
      chatId
    ).changes
}

/**
 * A portable reminder, a media notice and a turn of a managed group claim only their own stored message: one that no
 * turn holds, or an interrupted one.
 */
export function claimOwn(db: Db, chatId: string, turnId: string, mid: string): number {
  return db
    .prepare(
      `UPDATE session_message SET turn_id = ? WHERE chat_id = ? AND role = 'user' AND mid = ?
         AND (turn_id IS NULL OR turn_id IN (SELECT turn_id FROM turn WHERE chat_id = ? AND state = 'interrupted'))`
    )
    .run(turnId, chatId, mid, chatId).changes
}

interface Row {
  role: 'user' | 'assistant'
  sender_id: string | null
  content: string
  quote: string | null
  quote_of_aira: number
  created_at: string
  turn_id: string | null
  by_code: number
  photo_reply: number
  photo_subject: string | null
}

/**
 * The newest messages of one chat, oldest first, no older than windowDays and no earlier than `since` when it is
 * a valid date-time; the user messages of `turnId` stay whatever `since` says. A reply is placed after the messages its turn answered, so a message that arrived while that
 * turn ran comes after the reply.
 */
export function readWindow(
  storage: Storage,
  chatId: string,
  limits: {
    windowDays: number
    maxMessages: number
    excludeAbandonedPortable?: boolean
    throughMid?: string
    since?: string
    /** The turn being built: its newest own messages come first, and `since` never leaves them out. */
    turnId?: string
    /** How many messages the turn answers: they stay whatever `maxMessages` says. */
    batch?: number
    /** Open texts that wait for their own turn: never read into another's window. */
    apart?: Apart
    /** Of the user messages, only those of this turn and those that were answered. */
    answeredOr?: string
  },
  now: () => Date = () => new Date()
): WindowMessage[] {
  const windowCutoff = new Date(now().getTime() - limits.windowDays * 86_400_000)
  const since = limits.since === undefined ? undefined : new Date(limits.since)
  const cutoff = (since && !Number.isNaN(since.getTime()) && since > windowCutoff ? since : windowCutoff).toISOString()
  const ageCutoff = windowCutoff.toISOString()
  const rows = storage.read(
    (db) =>
      db
        .prepare(
          `SELECT role, sender_id, content, quote, quote_of_aira, created_at, turn_id,
             CASE WHEN role = 'assistant' AND turn_id IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM model_call WHERE model_call.turn_id = message.turn_id) THEN 1 ELSE 0 END AS by_code,
             CASE WHEN role = 'assistant' AND EXISTS (
               SELECT 1 FROM web_photo_ingress p WHERE p.chat_id=message.chat_id
                 AND p.attempt_turn_id=message.turn_id AND p.disposition='owned') THEN 1 ELSE 0 END AS photo_reply,
             CASE WHEN role = 'assistant' THEN (
               SELECT p.subject FROM web_photo_ingress p JOIN standalone_delivery d
                 ON d.chat_id=p.chat_id AND d.inbound_mid=p.inbound_mid AND d.route_id=p.route_id
                 AND d.turn_id=p.attempt_turn_id AND d.web_photo_receipt_id=p.preparation_receipt_id
                 AND d.file_sha256=p.file_sha256
               WHERE p.chat_id=message.chat_id AND p.attempt_turn_id=message.turn_id AND p.disposition='owned'
                 AND p.file_sha256 IS NOT NULL AND d.kind='document' AND d.state='confirmed'
                 AND d.web_photo_native_id_hash IS NOT NULL LIMIT 1
             ) END AS photo_subject,
             CASE WHEN role = 'assistant' THEN coalesce(
               (SELECT max(asked.id) FROM session_message AS asked
                WHERE asked.chat_id = message.chat_id AND asked.turn_id = message.turn_id AND asked.role = 'user'),
               message.id) + 0.5
             ELSE message.id END AS position
           FROM session_message AS message
           WHERE chat_id = ? AND created_at >= ? AND (created_at >= ? OR message.turn_id = ?)
             AND ${PORTABLE_HISTORY_VISIBLE}
             AND ${aboveFloor('message')}
             AND message.id NOT IN (SELECT value FROM json_each(?))
             AND NOT (message.role = 'user' AND message.mid LIKE 'notice-%' AND NOT EXISTS (
               SELECT 1 FROM turn t WHERE t.turn_id = message.turn_id AND t.state IN ('running', 'delivered')))
             AND (? IS NULL OR position <= (SELECT id FROM session_message WHERE chat_id=message.chat_id AND mid=? AND role='user'))
             AND (? IS NULL OR message.role <> 'user' OR message.turn_id = ? OR EXISTS (SELECT 1
               FROM session_message AS reply WHERE reply.turn_id = message.turn_id AND reply.role = 'assistant'))
           ORDER BY (message.turn_id IS ? AND message.role = 'user') DESC, position DESC
           LIMIT ?`
        )
        .all(
          chatId,
          ageCutoff,
          cutoff,
          limits.turnId ?? '',
          ...portableHistoryArgs(limits.excludeAbandonedPortable ?? false),
          JSON.stringify(limits.apart ? leftAlone(db, chatId, limits.apart) : []),
          limits.throughMid ?? null,
          limits.throughMid ?? null,
          limits.answeredOr ?? null,
          limits.answeredOr ?? null,
          limits.turnId ?? '',
          Math.max(limits.maxMessages, limits.batch ?? 0)
        ) as (Row & { position: number })[]
  )
  return rows
    .sort((a, b) => a.position - b.position)
    .map((row) => ({
      role: row.role,
      ...(row.sender_id === null ? {} : { senderId: row.sender_id }),
      ...(row.turn_id === null ? {} : { turnId: row.turn_id }),
      ...(row.by_code === 1 ? { byCode: true } : {}),
      ...(row.photo_reply === 1 ? { photoReply: true } : {}),
      ...(row.photo_subject ? { photoSubject: row.photo_subject } : {}),
      content: row.content,
      ...(row.quote === null ? {} : { quote: { text: row.quote, ofAira: row.quote_of_aira === 1 } }),
      at: row.created_at
    }))
}

/** The isolated reminder's exact row, independent of later activity or the normal window limit. */
export function readPortableReminderWindow(
  storage: Storage,
  chatId: string,
  turnId: string,
  mid: string
): WindowMessage[] {
  const row = storage.read(
    (db) =>
      db
        .prepare(
          "SELECT sender_id, content, created_at FROM session_message WHERE chat_id=? AND turn_id=? AND mid=? AND role='user'"
        )
        .get(chatId, turnId, mid) as { sender_id: string; content: string; created_at: string } | undefined
  )
  return row ? [{ role: 'user', senderId: row.sender_id, turnId, content: row.content, at: row.created_at }] : []
}

/** The user messages a turn claimed: what it has to answer. */
export function pendingOf(window: WindowMessage[], turnId: string): WindowMessage[] {
  return window.filter((message) => message.role === 'user' && message.turnId === turnId)
}

/** The user texts of one chat that have no reply yet, read inside a transaction, to tell a repeat from a new text. */
export function unansweredTexts(db: Db, chatId: string, excludePortable = false): string[] {
  return db
    .prepare(
      `SELECT content FROM session_message AS message
       WHERE chat_id = ? AND role = 'user' AND ${aboveFloor('message')}
         AND (?=0 OR mid IS NULL OR substr(mid,1,?)<>?)
         AND (turn_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM session_message AS reply WHERE reply.turn_id = message.turn_id AND reply.role = 'assistant'))
       ORDER BY id`
    )
    .pluck()
    .all(chatId, Number(excludePortable), PORTABLE_REMINDER_PREFIX.length, PORTABLE_REMINDER_PREFIX) as string[]
}

/** Quote hops a link may be read through, counted from the message a member quotes. */
export const QUOTE_HOPS = 3

/**
 * The stored texts of the user messages a quote chain reaches, from the quoted message up, in this chat only. A
 * missing or empty message ends the chain, as does a removed one. A quoted message that is itself removed returns
 * 'removed', so the saved quote note is not read in its place.
 */
function storedQuoteTexts(db: Db, chatId: string, quoteId: string, excludePortable: boolean): string[] | 'removed' {
  const texts: string[] = []
  let mid: string | null = quoteId
  for (let hop = 0; hop < QUOTE_HOPS && mid !== null; hop++) {
    const row = db
      .prepare(
        `SELECT content, quote_mid FROM session_message AS message
         WHERE chat_id = ? AND role = 'user' AND mid = ? AND ${PORTABLE_HISTORY_VISIBLE}
           AND ${aboveFloor('message')}
         ORDER BY id DESC LIMIT 1`
      )
      .get(chatId, mid, ...portableHistoryArgs(excludePortable)) as
      { content: string; quote_mid: string | null } | undefined
    if (!row && excludePortable && mid.startsWith(PORTABLE_REMINDER_PREFIX)) return hop === 0 ? 'removed' : texts
    if (row?.content === FORGOTTEN_MESSAGE) return hop === 0 ? 'removed' : texts
    if (!row || row.content.trim() === '') break
    texts.push(row.content)
    mid = row.quote_mid
  }
  return texts
}

/**
 * The texts a turn's messages reach through their quotes, newest message first. Each follows its stored quote chain
 * in the same chat for up to QUOTE_HOPS messages. A message whose chain reaches nothing keeps its quote note, unless
 * the quoted message was removed: then nothing is read, not even the saved note.
 */
export function quoteChainTexts(db: Db, chatId: string, turnId: string, excludePortable = false): string[] {
  const rows = db
    .prepare(
      `SELECT quote, quote_mid FROM session_message
       WHERE chat_id = ? AND turn_id = ? AND role = 'user' AND ${aboveFloor('session_message')} ORDER BY id DESC`
    )
    .all(chatId, turnId) as { quote: string | null; quote_mid: string | null }[]
  return rows.flatMap((row) => {
    const note = row.quote === null || row.quote.trim() === '' ? [] : [row.quote]
    if (row.quote_mid === null) return note
    const stored = storedQuoteTexts(db, chatId, row.quote_mid, excludePortable)
    if (stored === 'removed') return []
    return stored.length > 0 ? stored : note
  })
}
