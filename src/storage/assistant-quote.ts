import { createHash } from 'node:crypto'
import { photoReplyBubbles } from '../format/photo-bubbles.js'
import { PORTABLE_REMINDER_PREFIX } from '../gateway/reminder-scope.js'
import { FORGOTTEN_MESSAGE } from '../memory/types.js'
import type { Db } from './database.js'
import type { PhotoBinding } from './web-photo.js'

export interface NativeTextReceipt {
  nativeMid: string
  bubbleIndex: number
  textSha256: string
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const hashes = (values: readonly string[]) => sha(JSON.stringify(values))
const nativeMid = /^[A-Za-z0-9@._:+-]{1,256}$/
const digest = /^[0-9a-f]{64}$/

function epoch(db: Db, chatId: string): number {
  return (db.prepare('SELECT forget_epoch FROM memory_cursor WHERE chat_id=?').pluck().get(chatId) as number) ?? 0
}

interface OrdinaryTextReceipt extends NativeTextReceipt {
  sourceSha256: string
  previewSha256: string
}

/** Neither a native inbound nor a confirmed text/image may already own this ID in the chat. */
function occupiedNativeId(db: Db, chatId: string, mid: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM session_message WHERE chat_id=@chatId AND mid=@mid
    UNION ALL SELECT 1 FROM assistant_native_quote WHERE chat_id=@chatId AND native_mid=@mid
    UNION ALL SELECT 1 FROM inbound_message WHERE chat_id=@chatId AND mid=@mid
    UNION ALL SELECT 1 FROM web_photo_ingress WHERE chat_id=@chatId AND inbound_mid=@mid
    UNION ALL SELECT 1 FROM standalone_delivery WHERE chat_id=@chatId AND web_photo_native_id_hash=@hash LIMIT 1`
    )
    .get({ chatId, mid, hash: sha(mid) })
}

/** An image or owned text acknowledgement must also exclude ordinary receipt identities. */
export function hasNativeIdCollision(db: Db, chatId: string, mid: string): boolean {
  return (
    occupiedNativeId(db, chatId, mid) ||
    !!db.prepare('SELECT 1 FROM ordinary_text_receipt WHERE chat_id=? AND native_mid=?').get(chatId, mid)
  )
}

interface OrdinaryExchange {
  userId: number
  position: number
  turnId: string
  senderId: string
  routeId: string
  forgetEpoch: number
  oldest: string
  authoredHash: string
  question: string
  content: string
}

/** The unique assistant-per-turn index and the sole inbound and user checks exclude merged exchanges. */
function ordinaryExchange(db: Db, chatId: string, mid: string): OrdinaryExchange | undefined {
  const row = db
    .prepare(
      `SELECT u.id AS userId,s.id AS position,t.turn_id AS turnId,
    p.sender_id AS senderId,p.route_id AS routeId,p.forget_epoch AS forgetEpoch,
    min(p.created_at,u.created_at,s.created_at) AS oldest,
    p.authored_hash AS authoredHash,u.content AS question,s.content
    FROM web_photo_ingress p JOIN chat c ON c.chat_id=p.chat_id AND c.status='active'
    JOIN inbound_message i ON i.chat_id=p.chat_id AND i.mid=p.inbound_mid AND i.sender_id=p.sender_id
    JOIN turn t ON t.turn_id=i.turn_id AND t.chat_id=i.chat_id AND t.sender_id=i.sender_id
    JOIN session_message u ON u.chat_id=i.chat_id AND u.mid=i.mid AND u.sender_id=i.sender_id
      AND u.turn_id=t.turn_id AND u.role='user'
    JOIN session_message s ON s.chat_id=t.chat_id AND s.turn_id=t.turn_id AND s.role='assistant' AND s.id>u.id
    WHERE p.chat_id=? AND p.inbound_mid=? AND p.disposition='pass' AND p.ordinary_receipt_eligible=1 AND p.authored_hash IS NOT NULL
      AND p.forget_epoch=? AND i.state='answered' AND t.state='delivered'
      AND NOT EXISTS (SELECT 1 FROM inbound_message other WHERE other.turn_id=t.turn_id
        AND (other.chat_id<>i.chat_id OR other.mid<>i.mid))
      AND NOT EXISTS (SELECT 1 FROM session_message other WHERE other.chat_id=t.chat_id AND other.turn_id=t.turn_id
        AND other.role='user' AND other.id<>u.id)`
    )
    .get(chatId, mid, epoch(db, chatId)) as OrdinaryExchange | undefined
  if (
    row &&
    row.question !== FORGOTTEN_MESSAGE &&
    row.content !== FORGOTTEN_MESSAGE &&
    sha(row.question) === row.authoredHash
  )
    return row
}

function ordinaryBubble(content: string, index: number): string | undefined {
  // The ordinary gateway extracts trailing MEDIA lines before passing its text to the adapter.
  // Accept the core's canonical trailing directives; ambiguous inline media cannot identify a bubble.
  let text = content
  const firstAttachment = content.indexOf('\nMEDIA:')
  if (firstAttachment >= 0) {
    const attachments = content.slice(firstAttachment + 1).split('\n')
    if (!attachments.every((line) => /^MEDIA:\/[^\r\n]+\.(?:webp|pdf|png|jpe?g|gif|mp4)$/iu.test(line))) return
    // BasePlatformAdapter.extract_media on the owner pin collapses blank lines after extracting an attachment.
    text = content.slice(0, firstAttachment).replace(/\n{3,}/g, '\n\n')
  }
  return photoReplyBubbles(text.trim())?.[index]
}

/** Record a successful ordinary send inside the authenticated legacy route transaction. */
export function recordOrdinaryTextReceipt(
  db: Db,
  binding: PhotoBinding,
  receipt: OrdinaryTextReceipt,
  windowDays: number,
  now: Date
): boolean {
  const { chatId, mid } = binding
  const row = ordinaryExchange(db, chatId, mid)
  if (!row || row.routeId !== binding.routeId || row.senderId !== binding.senderId) return false
  const source = ordinaryBubble(row.content, receipt.bubbleIndex)
  const expiresAt = Date.parse(row.oldest) + windowDays * 86_400_000
  if (
    !Number.isFinite(expiresAt) ||
    now.getTime() > expiresAt ||
    source === undefined ||
    sha(source) !== receipt.sourceSha256
  )
    return false
  if (occupiedNativeId(db, chatId, receipt.nativeMid)) return false
  const values = [
    chatId,
    mid,
    receipt.nativeMid,
    row.userId,
    row.position,
    receipt.bubbleIndex,
    receipt.sourceSha256,
    receipt.textSha256,
    receipt.previewSha256,
    row.forgetEpoch
  ]
  const inserted = db
    .prepare(
      `INSERT INTO ordinary_text_receipt
    (chat_id,inbound_mid,native_mid,user_message_id,session_message_id,bubble_index,source_sha256,text_sha256,preview_sha256,forget_epoch,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`
    )
    .run(...values, new Date(expiresAt).toISOString())
  if (inserted.changes === 1) return true
  return !!db
    .prepare(
      `SELECT 1 FROM ordinary_text_receipt WHERE chat_id=? AND inbound_mid=? AND native_mid=?
    AND user_message_id=? AND session_message_id=? AND bubble_index=? AND source_sha256=? AND text_sha256=?
    AND preview_sha256=? AND forget_epoch=? AND expires_at>=? AND conflicted=0`
    )
    .get(...values, now.toISOString())
}

function readOrdinaryQuote(
  db: Db,
  chatId: string,
  mid: string,
  quote: string,
  forgetEpoch: number,
  routeId: string,
  at: Date
) {
  const receipt = db
    .prepare(
      `SELECT inbound_mid,user_message_id,session_message_id,bubble_index,source_sha256,text_sha256,preview_sha256
    FROM ordinary_text_receipt WHERE chat_id=? AND native_mid=? AND forget_epoch=? AND expires_at>=? AND conflicted=0`
    )
    .get(chatId, mid, forgetEpoch, at.toISOString()) as
    | {
        inbound_mid: string
        user_message_id: number
        session_message_id: number
        bubble_index: number
        source_sha256: string
        text_sha256: string
        preview_sha256: string
      }
    | undefined
  if (!receipt || occupiedNativeId(db, chatId, mid)) return
  const body = quote.trim()
  if (
    !body ||
    (sha(quote) !== receipt.text_sha256 &&
      sha(body) !== receipt.text_sha256 &&
      ([...body].length > 500 || sha(body) !== receipt.preview_sha256))
  )
    return
  const row = ordinaryExchange(db, chatId, receipt.inbound_mid)
  if (
    !row ||
    routeId !== row.routeId ||
    row.position !== receipt.session_message_id ||
    row.userId !== receipt.user_message_id
  )
    return
  const text = ordinaryBubble(row.content, receipt.bubble_index)
  if (text !== undefined && sha(text) === receipt.source_sha256)
    return { position: row.position, turnId: row.turnId, text }
}

/** Freeze the exact native text projection in the same transaction that claims the delivery. */
export function captureAssistantTextClaim(db: Db, deliveryId: string, bubbles: readonly string[]): void {
  db.prepare(
    `UPDATE standalone_delivery SET text_claim_hash=?, text_quote_source_id=(
      SELECT s.id FROM session_message s JOIN web_photo_ingress p ON p.chat_id=s.chat_id
        AND p.attempt_turn_id=s.turn_id AND p.disposition='owned'
      WHERE s.chat_id=standalone_delivery.chat_id AND s.turn_id=standalone_delivery.turn_id AND s.role='assistant'
        AND p.inbound_mid=standalone_delivery.inbound_mid AND p.route_id=standalone_delivery.route_id
        AND (p.cancelled_at IS NULL OR p.subject IS NOT NULL OR p.depiction IS NOT NULL OR p.subject_evidence IS NOT NULL))
    WHERE delivery_id=? AND kind='text' AND state='claimed'`
  ).run(hashes(bubbles.map(sha)), deliveryId)
}

/** Validate the complete receipt, without changing delivery outcome. Call only inside the bound v3 ack transaction. */
export function acceptAssistantTextEvidence(
  db: Db,
  deliveryId: string,
  receipts?: readonly NativeTextReceipt[]
): boolean {
  const row = db
    .prepare(
      `SELECT d.chat_id,d.turn_id,d.state,d.text_claim_hash,d.text_ack_hash,
    d.text_quote_source_id,p.forget_epoch,s.content FROM standalone_delivery d
    JOIN web_photo_ingress p ON p.chat_id=d.chat_id AND p.inbound_mid=d.inbound_mid
      AND p.route_id=d.route_id AND p.attempt_turn_id=d.turn_id AND p.disposition='owned'
    LEFT JOIN session_message s ON s.id=d.text_quote_source_id AND s.chat_id=d.chat_id
      AND s.turn_id=d.turn_id AND s.role='assistant'
    WHERE d.delivery_id=? AND d.kind='text' AND d.web_photo_receipt_id IS NULL`
    )
    .get(deliveryId) as
    | {
        chat_id: string
        turn_id: string
        state: string
        text_claim_hash: string | null
        text_ack_hash: string | null
        text_quote_source_id: number | null
        forget_epoch: number
        content: string | null
      }
    | undefined
  if (!row) return false
  if (!receipts) return row.text_ack_hash === null
  if (
    !receipts.length ||
    receipts.length > 32 ||
    new Set(receipts.map((r) => r.nativeMid)).size !== receipts.length ||
    receipts.some(
      (r, index) =>
        r.bubbleIndex !== index ||
        !nativeMid.test(r.nativeMid) ||
        r.nativeMid.startsWith(PORTABLE_REMINDER_PREFIX) ||
        !digest.test(r.textSha256)
    )
  )
    return false
  const receiptHash = sha(JSON.stringify(receipts.map((r) => [r.nativeMid, r.bubbleIndex, r.textSha256])))
  if (row.state === 'confirmed') return row.text_ack_hash === receiptHash
  if (row.state !== 'claimed' || row.text_claim_hash !== hashes(receipts.map((r) => r.textSha256))) return false

  // A late ack can settle transport even if its source has been forgotten or pruned. Never recreate identity.
  if (
    row.text_quote_source_id !== null &&
    row.content !== null &&
    row.content !== FORGOTTEN_MESSAGE &&
    row.forget_epoch === epoch(db, row.chat_id)
  ) {
    const bubbles = photoReplyBubbles(row.content)
    if (!bubbles || hashes(bubbles.map(sha)) !== row.text_claim_hash) return false
    for (const { nativeMid: mid } of receipts) {
      if (hasNativeIdCollision(db, row.chat_id, mid)) return false
    }
    const insert = db.prepare(`INSERT INTO assistant_native_quote
      (chat_id,native_mid,session_message_id,delivery_id,bubble_index,text_sha256,forget_epoch) VALUES (?,?,?,?,?,?,?)`)
    for (const r of receipts) {
      insert.run(
        row.chat_id,
        r.nativeMid,
        row.text_quote_source_id,
        deliveryId,
        r.bubbleIndex,
        r.textSha256,
        row.forget_epoch
      )
    }
    if (receipts.length === 1)
      db.prepare('UPDATE session_message SET mid=? WHERE id=? AND mid IS NULL').run(
        receipts[0]!.nativeMid,
        row.text_quote_source_id
      )
  }
  db.prepare('UPDATE standalone_delivery SET text_ack_hash=? WHERE delivery_id=?').run(receiptHash, deliveryId)
  return true
}

/** Read a verified exact bubble; callers also enforce their own history cutoff and message count. */
export function readVerifiedAssistantQuote(
  db: Db,
  chatId: string,
  nativeMid: string,
  exactQuoteText: string,
  forgetEpoch: number,
  routeId?: string,
  now: Date = new Date()
): { position: number; turnId: string; text: string } | undefined {
  if (forgetEpoch !== epoch(db, chatId)) return
  const row = db
    .prepare(
      `SELECT s.id AS position,s.turn_id AS turnId,s.content,q.bubble_index,q.text_sha256
    FROM assistant_native_quote q JOIN session_message s ON s.id=q.session_message_id AND s.chat_id=q.chat_id
    JOIN standalone_delivery d ON d.delivery_id=q.delivery_id AND d.chat_id=q.chat_id AND d.turn_id=s.turn_id
      AND d.text_quote_source_id=s.id AND d.kind='text' AND d.state='confirmed' AND d.text_ack_hash IS NOT NULL
      AND (? IS NULL OR d.route_id=?)
    WHERE q.chat_id=? AND q.native_mid=? AND q.forget_epoch=? AND s.role='assistant'
      AND NOT EXISTS (SELECT 1 FROM ordinary_text_receipt o WHERE o.chat_id=q.chat_id AND o.native_mid=q.native_mid)
      AND NOT EXISTS (SELECT 1 FROM session_message u WHERE u.chat_id=q.chat_id AND u.mid=q.native_mid AND u.role='user')
      AND NOT EXISTS (SELECT 1 FROM inbound_message i WHERE i.chat_id=q.chat_id AND i.mid=q.native_mid)
      AND NOT EXISTS (SELECT 1 FROM web_photo_ingress p WHERE p.chat_id=q.chat_id AND p.inbound_mid=q.native_mid)`
    )
    .get(routeId ?? null, routeId ?? null, chatId, nativeMid, forgetEpoch) as
    { position: number; turnId: string; content: string; bubble_index: number; text_sha256: string } | undefined
  if (!row)
    return routeId ? readOrdinaryQuote(db, chatId, nativeMid, exactQuoteText, forgetEpoch, routeId, now) : undefined
  if (row.content === FORGOTTEN_MESSAGE) return
  const text = photoReplyBubbles(row.content)?.[row.bubble_index]
  if (text === undefined || text !== exactQuoteText || sha(text) !== row.text_sha256) return
  return { position: row.position, turnId: row.turnId, text }
}

/** The preserved high-water row is not an exception to native quote retention. */
export function pruneAssistantQuotes(db: Db, windowCutoff: string): void {
  db.prepare(
    `DELETE FROM assistant_native_quote WHERE session_message_id IN (
    SELECT id FROM session_message WHERE created_at<?)`
  ).run(windowCutoff)
  db.prepare(
    `UPDATE standalone_delivery SET text_quote_source_id=NULL WHERE text_quote_source_id IN (
    SELECT id FROM session_message WHERE created_at<?)`
  ).run(windowCutoff)
}
