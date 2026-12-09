import { forReplay } from '../format/footer.js'
import { photoHistoryText } from '../format/photo-reply.js'
import { forgetEpoch } from '../memory/store.js'
import { FORGOTTEN_MESSAGE } from '../memory/types.js'
import type { resolveSettings } from '../settings/settings.js'
import { readVerifiedAssistantQuote } from '../storage/assistant-quote.js'
import type { Db } from '../storage/database.js'
import {
  authoredHash,
  type PhotoAttempt,
  type PhotoBinding,
  type PhotoQuote,
  photoQuoteHash,
  photoQuoteIdentityHash
} from '../storage/web-photo.js'
import type { PhotoDecisionInput, PhotoWindowMessage } from './photo-decision.js'
import type { PhotoFence } from './photo-resolution-types.js'

export function currentPhotoHistoryLimits(
  settings: ReturnType<typeof resolveSettings>,
  windowDays: number,
  override?: number
) {
  const value = settings['context.maxMessages']?.value
  const limit =
    override ?? (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100 ? value : 40)
  return {
    historyEnabled: settings['features.context']?.value !== false && limit > 0,
    maxMessages: limit,
    windowDays
  }
}

type PhotoHistoryLimits = ReturnType<typeof currentPhotoHistoryLimits>

interface WindowRow {
  id: number
  mid: string | null
  role: 'user' | 'assistant'
  content: string
  created_at: string
  turn_id: string | null
  turn_state: string | null
  quote: string | null
  quote_mid: string | null
  quote_of_aira: number
  authored_hash: string | null
  action_hash: string | null
  quote_hash: string | null
  quote_identity_hash: string | null
}

const selectWindow = `SELECT s.id,s.mid,s.role,s.content,s.created_at,s.turn_id,s.quote,s.quote_mid,s.quote_of_aira,
    p.authored_hash,p.action_hash,p.quote_hash,p.quote_identity_hash,t.state AS turn_state FROM session_message s
    LEFT JOIN turn t ON t.turn_id=s.turn_id AND t.chat_id=s.chat_id
    LEFT JOIN web_photo_ingress p ON p.chat_id=s.chat_id AND p.inbound_mid=s.mid
      AND p.sender_id=s.sender_id AND p.forget_epoch=?`

function currentRow(db: Db, attempt: PhotoAttempt, epoch: number): WindowRow | undefined {
  return db
    .prepare(
      `${selectWindow}
    WHERE s.chat_id=? AND s.mid=? AND s.sender_id=? AND s.turn_id=? AND s.role='user' AND p.route_id=?`
    )
    .get(epoch, attempt.chatId, attempt.mid, attempt.senderId, attempt.turnId, attempt.routeId) as WindowRow | undefined
}

function verifiedUser(row: WindowRow): boolean {
  return row.role === 'user' && row.content !== FORGOTTEN_MESSAGE && row.authored_hash === authoredHash(row.content)
}

export function photoFenceValid(db: Db, attempt: PhotoAttempt, fence: PhotoFence): boolean {
  if (
    fence.chatId !== attempt.chatId ||
    fence.requestId !== attempt.mid ||
    fence.forgetEpoch !== forgetEpoch(db, attempt.chatId)
  )
    return false
  const row = currentRow(db, attempt, fence.forgetEpoch)
  return !!row && row.id === fence.cutoff && verifiedUser(row)
}

function sanitized(text: string): string {
  if (text === FORGOTTEN_MESSAGE) return ''
  return text
    .replace(/https?:\/\/\S+|[@][\p{L}\p{N}_.:-]+/gu, ' ')
    .replace(/^MEDIA:.*$|^\[System note:.*$|^\s*>.*$/gim, '')
    .replace(/\n\s*\n/g, '\n')
    .trim()
}
function resolutionText(text: string, role: 'user' | 'assistant'): string {
  if (role === 'assistant') text = photoHistoryText(forReplay(text))
  return sanitized(text)
    .replace(/^\[Code wrote this reply[^\n]*$/gim, '')
    .replace(/^\s*_\p{Extended_Pictographic}️? [^\n]*_\s*$/gmu, '')
    .replace(/```[\s\S]*?```|`[^`\n]*`/gu, ' ')
    .replace(/\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|_([^_\n]+)_/gu, '$1$2$3')
    .replace(
      /\b(?:https?|ftp|file|data|mailto|tel):\S+|(?:www\.)?\b(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,}\b[^\s]*|\+?\d(?:[ -]?\d){6,}/giu,
      ' '
    )
    .replace(/<[^>\n]*>|\[[^\]\n]*\]|\{[^}\n]*\}|[@<>[\]{}*`~\p{Cf}]/gu, ' ')
    .trim()
}

function confirmedPhotoSubject(
  db: Db,
  chatId: string,
  epoch: number,
  turnId: string,
  oldest: string,
  latest: string
): string | undefined {
  return db
    .prepare(
      `SELECT p.subject
    FROM web_photo_ingress p JOIN standalone_delivery d
      ON d.chat_id=p.chat_id AND d.inbound_mid=p.inbound_mid AND d.route_id=p.route_id AND d.turn_id=p.attempt_turn_id
      AND d.web_photo_receipt_id=p.preparation_receipt_id AND d.file_sha256=p.file_sha256
    WHERE p.chat_id=? AND p.forget_epoch=? AND p.attempt_turn_id=? AND p.subject IS NOT NULL
      AND p.created_at>=? AND d.finished_at BETWEEN ? AND ? AND d.kind='document'
      AND d.state='confirmed' AND d.web_photo_native_id_hash IS NOT NULL LIMIT 1`
    )
    .pluck()
    .get(chatId, epoch, turnId, oldest, oldest, latest) as string | undefined
}

export function quotesConfirmedPhoto(
  db: Db,
  binding: PhotoBinding,
  quote: PhotoQuote | undefined,
  limits: PhotoHistoryLimits,
  at: Date
): boolean {
  if (!quote?.ofAira || !quote.id) return false
  const epoch = forgetEpoch(db, binding.chatId)
  const verified = readVerifiedAssistantQuote(db, binding.chatId, quote.id, quote.text, epoch, binding.routeId, at)
  if (!verified) return false
  const oldest = new Date(at.getTime() - limits.windowDays * 86_400_000).toISOString()
  return confirmedPhotoSubject(db, binding.chatId, epoch, verified.turnId, oldest, at.toISOString()) !== undefined
}

export function scopedPhotoWindow(
  db: Db,
  attempt: PhotoAttempt,
  newest: string,
  limits: PhotoHistoryLimits,
  at: Date
): PhotoDecisionInput & { fence: PhotoFence } {
  const epoch = forgetEpoch(db, attempt.chatId)
  const current = currentRow(db, attempt, epoch)
  const fence = {
    chatId: attempt.chatId,
    requestId: attempt.mid,
    cutoff: current?.id ?? 0,
    forgetEpoch: epoch,
    historyEnabled: limits.historyEnabled
  }
  const result: PhotoDecisionInput & { fence: PhotoFence } = { newest, window: [], fence }
  const maxMessages = Math.floor(Math.min(limits.maxMessages, 100))
  if (
    !current ||
    !verifiedUser(current) ||
    !limits.historyEnabled ||
    !(maxMessages > 0) ||
    !Number.isFinite(limits.windowDays) ||
    limits.windowDays < 0 ||
    (current.action_hash ?? current.authored_hash) !== authoredHash(newest)
  )
    return result

  const oldest = new Date(at.getTime() - limits.windowDays * 86_400_000).toISOString()
  const rows = db
    .prepare(
      `${selectWindow} WHERE s.chat_id=? AND s.id<? AND s.created_at BETWEEN ? AND ?
    ORDER BY s.id DESC LIMIT ?`
    )
    .all(epoch, attempt.chatId, current.id, oldest, current.created_at, maxMessages) as WindowRow[]
  const answered = db.prepare(
    `${selectWindow} JOIN inbound_message i ON i.chat_id=s.chat_id AND i.mid=s.mid AND i.sender_id=s.sender_id
      AND i.turn_id=s.turn_id
    WHERE s.chat_id=? AND s.turn_id=? AND s.role='user' AND s.id<? AND p.authored_hash IS NOT NULL`
  )
  const retained = rows.filter(
    (row) =>
      verifiedUser(row) ||
      (row.role === 'assistant' &&
        row.content !== FORGOTTEN_MESSAGE &&
        row.turn_state === 'delivered' &&
        (answered.all(epoch, attempt.chatId, row.turn_id, row.id) as WindowRow[]).some(verifiedUser))
  )
  const message = (row: WindowRow, content: string): PhotoWindowMessage => {
    const photoSubject =
      row.role === 'assistant' && row.turn_id
        ? confirmedPhotoSubject(db, attempt.chatId, epoch, row.turn_id, oldest, current.created_at)
        : undefined
    return {
      role: row.role === 'user' ? 'member' : 'assistant',
      text: resolutionText(content, row.role),
      ...(photoSubject ? { photoSubject } : {})
    }
  }
  const window = retained.map((row) => message(row, row.content))
  const lastPhotoSubject = window.find((row) => row.photoSubject)?.photoSubject
  result.window = window.reverse().filter((row) => row.text || row.photoSubject)
  if (lastPhotoSubject) result.lastPhotoSubject = lastPhotoSubject
  if (!current.quote || !current.quote_mid) return result

  const quote = { id: current.quote_mid, text: current.quote, ofAira: current.quote_of_aira === 1 }
  if (
    current.quote_hash !== photoQuoteHash(quote) &&
    !(quote.ofAira && current.quote_identity_hash === photoQuoteIdentityHash(quote))
  )
    return result
  if (quote.ofAira) {
    const verified = readVerifiedAssistantQuote(db, attempt.chatId, quote.id, quote.text, epoch, attempt.routeId, at)
    const row =
      verified &&
      retained.find(
        (entry) => entry.id === verified.position && entry.turn_id === verified.turnId && entry.role === 'assistant'
      )
    if (row && verified) result.quote = message(row, verified.text)
  } else {
    const row = retained.find(
      (entry) => entry.role === 'user' && entry.mid === quote.id && entry.content === quote.text
    )
    if (row) result.quote = message(row, quote.text)
  }
  return result
}

export function cancelPendingPhoto(db: Db, binding: PhotoBinding, now: () => Date): void {
  const at = now().toISOString()
  db.prepare('DELETE FROM web_photo_clarification WHERE chat_id=? AND sender_id=? AND route_id=?').run(
    binding.chatId,
    binding.senderId,
    binding.routeId
  )
  db.prepare(
    `UPDATE web_photo_ingress SET cancelled_at=coalesce(cancelled_at,?), resolution_plan=NULL
     WHERE chat_id=? AND sender_id=? AND route_id=? AND inbound_mid<>? AND disposition='owned' AND NOT EXISTS (
       SELECT 1 FROM standalone_delivery d WHERE d.chat_id=web_photo_ingress.chat_id AND d.inbound_mid=web_photo_ingress.inbound_mid
         AND d.web_photo_receipt_id IS NOT NULL AND d.state<>'pending')`
  ).run(at, binding.chatId, binding.senderId, binding.routeId, binding.mid)
  db.prepare(
    `UPDATE standalone_delivery SET expires_at=min(expires_at,?) WHERE chat_id=? AND inbound_mid<>? AND web_photo_receipt_id IS NOT NULL AND state='pending'
       AND EXISTS (SELECT 1 FROM web_photo_ingress p WHERE p.chat_id=standalone_delivery.chat_id AND p.inbound_mid=standalone_delivery.inbound_mid AND p.sender_id=? AND p.route_id=?)`
  ).run(at, binding.chatId, binding.mid, binding.senderId, binding.routeId)
}
