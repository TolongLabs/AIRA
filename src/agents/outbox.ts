import { createHmac } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from '../storage/database.js'
import { type DeliverySettings, mayDeliver } from '../turn/deliver.js'
import { allowedDm } from './membership.js'
import { type CardOptions, cardClock, renderCard, renderList } from './render.js'
import { isReceipt, requestAnswer } from './requests.js'
import { agentPath, requireTextSlot, unlinkIfPresent } from './spool.js'
import {
  AgentError,
  type AgentMoment,
  type AgentRuntime,
  type Authority,
  type Delivery,
  NOTICES,
  type Outbox,
  type OutboxItem,
  type SessionRow,
  type Spool,
  type Store,
  TEXT_TTL_MS
} from './types.js'
import { chooseVariant } from './voice.js'

interface Options {
  store: Store
  authority: Authority
  spool: Spool
  gatewayToken: string
  lines: (chatId: string) => Record<AgentMoment, string[]>
  settings: (chatId: string) => DeliverySettings
  mentions: () => boolean
}

interface Row {
  delivery_id: string
  created_at: string
  chat_id: string
  wa_id: string
  type: 'dm' | 'group'
  class: OutboxItem['class']
  moment: OutboxItem['moment']
  session_id: string | null
  for_subject_id: string
  file_id: string | null
  about: string | null
  reason: string | null
  reply_to_mid: string | null
  page: number | null
  attempts: number
  variant: number | null
  state: string
  text_expires_at: string
}

const select = 'SELECT o.*, c.wa_id, c.type FROM agent_outbox o JOIN chat c USING(chat_id)'
const delays = [5, 30, 120, 600, 1800]
const updates = new Set(['finished', 'failed', 'question', 'pickedUp', 'expired', 'file'])
const mime: Record<string, string> = {
  pdf: 'application/pdf',
  html: 'text/html',
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  jpg: 'image/jpeg',
  png: 'image/png'
}

function filePath(runtime: AgentRuntime, id: string) {
  return agentPath(join(runtime.root, 'agents', 'files'), id)
}

function attachment(runtime: AgentRuntime, db: Db, row: Row, now: Date): Delivery['file'] {
  const file = db
    .prepare<[string | null, string, string], { name: string; bytes: number }>(
      "SELECT name,bytes FROM agent_file WHERE file_id=? AND target_chat_id=? AND state='stored' AND expires_at>?"
    )
    .get(row.file_id, row.chat_id, now.toISOString())
  if (!row.file_id || !file?.name || !file.bytes || file.bytes > runtime.config.maxFileBytes) return
  const type = mime[file.name.split('.').at(-1) ?? '']
  if (!type) return
  const path = filePath(runtime, row.file_id)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size !== file.bytes) return
  return { name: file.name, mime: type, base64: readFileSync(path).toString('base64') }
}

function confirmation(db: Db, row: Row, card: CardOptions, spool: Spool, now: Date): boolean {
  if (!row.about) return false
  const draft = db
    .prepare<unknown[], { want: string; type: string; name: string | null }>(
      `SELECT d.want,c.type,g.name FROM agent_draft d JOIN chat c ON c.chat_id=d.target_chat_id
     LEFT JOIN agent_group g ON g.chat_id=d.target_chat_id
     WHERE d.draft_id=? AND d.session_id=? AND d.sender_subject_id=? AND d.chat_id=? AND d.state='open' AND d.expires_at>?`
    )
    .get(row.about, row.session_id, row.for_subject_id, row.chat_id, now.toISOString())
  if (!draft) return false
  card.quote = spool.read(row.about, now) ?? undefined
  if (draft.want === 'message') return !!card.quote
  if (draft.want === 'file' && draft.type === 'dm') card.target = { fileTo: 'dm' }
  else {
    if (!draft.name) return false
    if (draft.want === 'group_post') {
      card.status = '✉️ Ready To Post'
      card.target = { nextResultIn: draft.name }
    } else card.target = { fileTo: 'here', group: draft.name }
  }
  return true
}

function message(db: Db, row: Row, card: CardOptions, spool: Spool, now: Date, timeZone?: string): boolean {
  if (!row.about) return false
  const source = db
    .prepare<unknown[], { kind: string; state: string; created_at: string; text_expires_at: string }>(
      'SELECT kind,state,created_at,text_expires_at FROM agent_message WHERE message_id=? AND session_id=?'
    )
    .get(row.about, row.session_id)
  if (!source) return false
  if (row.moment === 'pickedUp' || row.moment === 'expired') {
    if (source.kind !== 'instruction' && source.kind !== 'answer') return false
    if (source.state !== (row.moment === 'pickedUp' ? 'picked_up' : 'expired')) return false
  } else if (source.kind !== row.moment || (source.kind === 'question' && source.state !== 'open')) return false
  if (card.group) {
    if (source.kind !== 'finished' && source.kind !== 'failed') return false
    if (
      !db
        .prepare(
          `SELECT 1 FROM agent_group_post WHERE session_id=? AND chat_id=? AND state='used'
      AND created_at<=? AND expires_at>?`
        )
        .get(row.session_id, row.chat_id, source.created_at, source.created_at)
    )
      return false
  }
  if (source.text_expires_at <= now.toISOString()) {
    const status = {
      expired: '⏳ Expired',
      pickedUp: '📨 Picked Up',
      question: '❓ Needs You',
      failed: '⚠️ Stopped',
      finished: '✅ Done'
    }
    card.status =
      status[row.moment as keyof typeof status] + ' · Sent ' + cardClock(timeZone).format(new Date(source.created_at))
  } else if (row.moment !== 'pickedUp' && (!card.statusOnly || row.moment === 'expired')) {
    card.quote = spool.read(row.about, now) ?? undefined
  }
  return true
}

const troubleHints = new Map([
  ['choose_draft', 'Use WhatsApp Reply on the draft you want. Send 1 for yes or 2 to cancel.'],
  ['unclear_draft', 'Nothing sent. Reply to the draft with 1 to send or 2 to cancel.'],
  ['question_closed', 'Nothing Sent. That Question Is Closed'],
  ['not_sent', 'Nothing Sent. Please Send It Again'],
  ['code_expired', 'That Code Is Not Valid Now'],
  ['group_post_stopped', 'Result Could Not Be Posted In The Group'],
  ['group_file_stopped', 'File Could Not Be Posted In The Group'],
  ['type', 'Please Type It Yourself'],
  ['text_only', 'Text Only For Now'],
  ['long', 'Keep It Under 1,000 Characters'],
  ['limit', 'That Is Enough Explaining For Today'],
  ['failed', 'I Cannot Read It Again. Ask The Agent Instead'],
  ['unavailable', 'Try Again Later']
])

// A refusal is addressed to the other speaker, never to the owner of the quoted session.
function sharedCardName(runtime: AgentRuntime, db: Db, row: Row, now: Date) {
  if (row.type !== 'group' || !row.about) return
  const shared = db
    .prepare<[string, string, string, string], { shown_name: string; for_subject_id: string }>(
      `SELECT s.shown_name,n.for_subject_id FROM agent_native n
       JOIN agent_share s USING(chat_id, session_id)
       JOIN agent_member m ON m.chat_id=n.chat_id AND m.subject_id=n.for_subject_id
       JOIN agent_group g ON g.chat_id=n.chat_id
       WHERE n.chat_id=? AND n.native_mid=? AND s.created_at<=n.sent_at
       AND g.checked_at>? AND g.checked_at<=?`
    )
    .get(row.chat_id, row.about, new Date(now.getTime() - 10000).toISOString(), now.toISOString())
  if (shared && allowedDm(runtime, db, shared.for_subject_id)) return shared.shown_name
}

function savedOrder(saved: string | null | undefined): { at: string; ids: string[] } | undefined {
  if (!saved) return
  try {
    const order = JSON.parse(saved) as { at?: unknown; ids?: unknown } | null
    if (typeof order?.at === 'string' && Array.isArray(order.ids)) return order as { at: string; ids: string[] }
  } catch {
    // Any other value counts as no saved order.
  }
}

/**
 * The order of a group list, as page 1 took it. Each page's row keeps it in `reason`, so later pages use the same
 * numbers for 30 minutes. A session that is not shared there now holds its place as null.
 */
function groupList(db: Db, row: Row, shared: SessionRow[], now: Date): (SessionRow | null)[] {
  const saved =
    row.reason ??
    (row.page === 1
      ? undefined
      : db
          .prepare<[string, string], string>(
            `SELECT reason FROM agent_outbox WHERE chat_id=? AND for_subject_id=? AND moment='slash'
            AND page IS NOT NULL AND reason IS NOT NULL ORDER BY rowid DESC LIMIT 1`
          )
          .pluck()
          .get(row.chat_id, row.for_subject_id))
  let list = savedOrder(saved)
  if (!list || list.at <= new Date(+now - 30 * 60000).toISOString() || list.at > now.toISOString())
    list = { at: now.toISOString(), ids: shared.map((session) => session.id) }
  db.prepare('UPDATE agent_outbox SET reason=? WHERE delivery_id=?').run(JSON.stringify(list), row.delivery_id)
  const current = new Map(shared.map((session) => [session.id, session]))
  return list.ids.map((id) => current.get(id) ?? null)
}

function render(runtime: AgentRuntime, options: Options, db: Db, row: Row, now: Date) {
  const { store, spool } = options
  const { moment, chat_id: chatId, for_subject_id: subjectId, delivery_id: id } = row
  const group = row.type === 'group'
  const delivery: Delivery = { id, chat: row.wa_id, goodForMs: 5000, text: '' }
  if (row.reply_to_mid) delivery.replyTo = row.reply_to_mid
  if (group && moment === 'slash' && row.page !== null) {
    const member = db
      .prepare(
        `SELECT 1 FROM agent_member JOIN agent_group USING(chat_id)
      WHERE chat_id=? AND subject_id=? AND checked_at>? AND checked_at<=?`
      )
      .get(chatId, subjectId, new Date(now.getTime() - 10000).toISOString(), now.toISOString())
    const sessions =
      member && allowedDm(runtime, db, subjectId)
        ? groupList(db, row, store.sessions(db, { subjectId, sharedIn: chatId }), now)
        : []
    delivery.text = renderList({ sessions, groupId: chatId, now, page: row.page })
    return { delivery, variant: null }
  }
  if (row.class === 'reply' && !updates.has(moment) && moment !== 'confirm') {
    if (group && moment === 'explained') return
    const body = spool.read(id, now)
    if (body) return { delivery: { ...delivery, text: body }, variant: row.variant }
    if (moment === 'connect' || moment === 'connected') return
  }
  if (moment === 'slash' || moment === 'explained') return
  const session = row.session_id ? store.session(db, row.session_id) : null
  if ((row.session_id || updates.has(moment) || moment === 'confirm') && !session) return
  const name = group ? session?.shares.find((s) => s.chatId === chatId)?.shownName : session?.name
  if (session && (!name || session.subjectId !== subjectId)) return
  const lines = options.lines(chatId)[moment]
  const variant = chooseVariant(db, chatId, moment, lines)
  const card: CardOptions = {
    moment,
    line: lines[variant]!,
    session: moment === 'notOwner' ? (sharedCardName(runtime, db, row, now) ?? 'this session') : name,
    group,
    machine: group ? undefined : session?.machine,
    statusOnly: session?.statusOnly
  }
  if (moment === 'trouble' && row.reason) {
    const hint = troubleHints.get(row.reason)
    if (hint) card.next = [hint]
  }
  if (moment === 'confirm' && session) {
    if (!confirmation(db, row, card, spool, now)) return
    card.quietMinutes = (now.getTime() - Date.parse(session.lastSeenAt)) / 60000
  } else if (moment === 'file') {
    delivery.file = attachment(runtime, db, row, now)
    if (!delivery.file) return
    if (group && !delivery.replyTo) {
      const mid = db
        .prepare(
          `SELECT origin_mid FROM agent_file JOIN agent_message USING(message_id)
        WHERE file_id=? AND origin_chat_id=?`
        )
        .pluck()
        .get(row.file_id, chatId) as string | null
      if (mid) delivery.replyTo = mid
    }
  } else if (updates.has(moment) && !message(db, row, card, spool, now, runtime.timeZone)) return
  if (group && ['file', 'finished', 'failed'].includes(moment)) {
    const owner = db
      .prepare<[string], { wa_id: string; display_name: string | null }>(
        'SELECT c.wa_id,i.display_name FROM agent_person p JOIN chat c ON c.chat_id=p.dm_chat_id JOIN identity i ON i.wa_id=c.wa_id WHERE p.subject_id=?'
      )
      .get(subjectId)
    const label = owner?.display_name?.trim()
    card.mentionName = label && !/[@\p{Nd}\p{C}]/u.test(label) ? [...label].slice(0, 48).join('') : 'You'
    if (options.mentions() && owner) delivery.mentions = [owner.wa_id]
  }
  delivery.text = renderCard(card)
  return { delivery, variant }
}

/** Cancels the draft of an unsent confirmation whose question has closed or expired. */
function ended(db: Db, row: Row, at: string) {
  if (row.moment !== 'confirm' || !row.reason) return false
  return !!db
    .prepare(
      `UPDATE agent_draft SET state='cancelled' WHERE draft_id=? AND state='open' AND NOT EXISTS (
      SELECT 1 FROM agent_message WHERE message_id=? AND kind='question' AND state='open' AND expires_at>?)`
    )
    .run(row.about, row.reason, at).changes
}

/**
 * Offered answers whose confirmation can no longer arrive: it ended unsent or unproven, or lapsed before it was
 * confirmed. Each gets one notice, and its question may be offered again. An answered draft is not lost.
 */
function lost(db: Db, at: string) {
  const rows = db
    .prepare<
      [number, string],
      { id: string; draft: string; question: string; chat_id: string; for_subject_id: string }
    >(
      `SELECT o.delivery_id AS id,d.draft_id AS draft,o.reason AS question,o.chat_id,o.for_subject_id
      FROM agent_outbox o
      JOIN agent_draft d ON d.draft_id=o.about
      WHERE o.moment='confirm' AND o.reason IS NOT NULL AND o.state<>'confirmed' AND d.state IN ('open','lapsed')
      AND NOT EXISTS (SELECT 1 FROM agent_outbox a WHERE a.about=d.draft_id AND a.moment='trouble')
      AND (o.state IN ('unknown','cancelled') OR (o.state='failed' AND o.attempts>?) OR d.state='lapsed'
      OR d.expires_at<=?)`
    )
    .all(delays.length, at)
  for (const row of rows) {
    db.prepare("UPDATE agent_draft SET state='cancelled' WHERE draft_id=?").run(row.draft)
    db.prepare(
      `UPDATE agent_outbox SET state='cancelled',finished_at=coalesce(finished_at,?)
      WHERE delivery_id=? AND state IN ('pending','failed')`
    ).run(at, row.id)
    // An edit leaves earlier cards. Without their reason none of them counts as the question's one offer.
    db.prepare("UPDATE agent_outbox SET reason=NULL WHERE moment='confirm' AND reason=? AND for_subject_id=?").run(
      row.question,
      row.for_subject_id
    )
  }
  return rows
}

function settleFile(db: Db, file: string | null, confirmed: boolean) {
  if (!file) return
  db.prepare("UPDATE agent_file SET state=? WHERE file_id=? AND state='stored'").run(
    confirmed ? 'sent' : 'cancelled',
    file
  )
}

function logDelivery(
  runtime: AgentRuntime,
  row: Pick<Row, 'moment' | 'attempts' | 'created_at'>,
  state: string,
  now: Date
) {
  const waitMs = Math.max(0, +now - Date.parse(row.created_at))
  runtime.log('agents.delivery', { moment: row.moment, state, attempts: row.attempts, waitMs })
}

function cleanup(runtime: AgentRuntime, rows: Row[], spool?: Spool) {
  for (const row of rows) {
    try {
      if (spool) spool.remove(row.delivery_id)
      else unlinkIfPresent(agentPath(join(runtime.root, 'agents', 'text'), row.delivery_id))
      if (row.file_id) unlinkIfPresent(filePath(runtime, row.file_id))
    } catch {
      runtime.alert('agents_spool_overdue')
    }
  }
}

export function sweepDeliveries(runtime: AgentRuntime, now: Date): void {
  const at = now.toISOString()
  const stale = new Date(now.getTime() - 120000).toISOString()
  const rows = runtime.storage.tx((db) => {
    const lost = db
      .prepare(
        `UPDATE agent_outbox SET state='unknown',finished_at=?
      WHERE state='claimed' AND claimed_at<=? RETURNING *`
      )
      .all(at, stale) as Row[]
    for (const row of lost) settleFile(db, row.file_id, false)
    db.prepare(
      `UPDATE agent_outbox SET state='pending',finished_at=NULL
      WHERE state='failed' AND attempts BETWEEN 1 AND ? AND not_before<=?`
    ).run(delays.length, at)
    return lost
  })
  for (const row of rows) logDelivery(runtime, row, 'unknown', now)
  cleanup(runtime, rows)
}

function told(db: Db, row: Row) {
  if (!row.about) return
  if (row.moment === 'pickedUp' || row.moment === 'expired') {
    db.prepare('DELETE FROM agent_outcome WHERE subject_id=? AND message_id=? AND outcome=?').run(
      row.for_subject_id,
      row.about,
      row.moment === 'pickedUp' ? 'picked_up' : 'expired'
    )
  } else if (row.type === 'dm' && row.moment === 'slash' && row.reason?.startsWith('[')) {
    db.prepare(
      `DELETE FROM agent_outcome WHERE subject_id=? AND at<=?
      AND message_id IN (SELECT value FROM json_each(?))`
    ).run(row.for_subject_id, row.about, row.reason)
  }
}

export function createOutbox(
  runtime: AgentRuntime,
  options: Options
): Outbox & { unverified(chat: string, now: Date): void } {
  const { storage } = runtime
  const { store, spool, authority } = options
  function decision(chat: string, moment: string, now: Date) {
    return mayDeliver(options.settings(chat), { kind: updates.has(moment) ? 'agent_update' : 'agent_reply' }, now)
  }

  function queue(db: Db, item: OutboxItem) {
    const now = runtime.now()
    const at = now.toISOString()
    const policy = decision(item.chatId, item.moment, now)
    const muted = !policy.allowed && policy.reason === 'muted'
    // A dynamic update owns no text. The message's own fixed deadline governs its quote.
    const deadline =
      !item.text && updates.has(item.moment)
        ? '9999-12-31T23:59:59.999Z'
        : new Date(Math.min(now.getTime() + TEXT_TTL_MS, item.text?.deadline.getTime() ?? Infinity)).toISOString()
    // Commands render a chronological prefix in this transaction. Freeze ids so a later
    // outcome at the same millisecond cannot be removed by this acknowledgement.
    const reason =
      item.moment === 'slash' && item.about && item.text
        ? JSON.stringify(
            db
              .prepare('SELECT message_id FROM agent_outcome WHERE subject_id=? AND at<=?')
              .pluck()
              .all(item.forSubject, item.about)
          )
        : (item.reason ?? null)
    if (!muted && item.text) requireTextSlot(db, runtime, item.forSubject)
    const id = store.add(db, 'delivery', {
      class: item.class,
      chat_id: item.chatId,
      session_id: item.session ?? null,
      about: item.about ?? null,
      file_id: item.fileId ?? null,
      moment: item.moment,
      page: item.page ?? null,
      variant: item.variant ?? null,
      reason,
      for_subject_id: item.forSubject,
      reply_to_mid: item.replyTo ?? null,
      created_at: at,
      state: muted ? 'cancelled' : 'pending',
      finished_at: muted ? at : null,
      not_before: at,
      text_expires_at: deadline
    })
    if (muted) logDelivery(runtime, { moment: item.moment, attempts: 0, created_at: at }, 'cancelled', now)
    if (muted && item.fileId) {
      const file = item.fileId
      settleFile(db, file, false)
      queueMicrotask(() => {
        if (db.open && db.prepare("SELECT 1 FROM agent_file WHERE file_id=? AND state='cancelled'").get(file)) {
          try {
            unlinkIfPresent(filePath(runtime, file))
          } catch {
            runtime.alert('agents_spool_overdue')
          }
        }
      })
    } else if (!muted && item.text) spool.write(id, item.text.body, new Date(deadline))
    return id
  }

  function cancel(db: Db, row: Row, now: Date, removed: Row[], denied = false) {
    if (!store.move(db, 'delivery', row.delivery_id, 'pending', 'cancelled', { finished_at: now.toISOString() })) return
    settleFile(db, row.file_id, false)
    removed.push(row)
    logDelivery(runtime, row, 'cancelled', now)
    if (denied && row.type === 'group' && (row.file_id || ['finished', 'failed'].includes(row.moment))) {
      const dm = allowedDm(runtime, db, row.for_subject_id)
      if (dm)
        queue(db, {
          class: 'reply',
          moment: 'trouble',
          chatId: dm,
          forSubject: row.for_subject_id,
          reason: row.file_id ? 'group_file_stopped' : 'group_post_stopped'
        })
    }
  }

  function ready(db: Db, row: Row, now: Date, removed: Row[]) {
    const open = requestAnswer(runtime, db, row, row.for_subject_id, now) ?? runtime.enabledHere(row.chat_id)
    if (!open || row.text_expires_at <= now.toISOString()) {
      cancel(db, row, now, removed, true)
      return false
    }
    const policy = decision(row.chat_id, row.moment, now)
    if (!policy.allowed && policy.reason === 'muted') cancel(db, row, now, removed)
    return policy.allowed
  }

  return {
    queue,
    // The adapter skips the claim after a failed participant lookup. Stop that send here too.
    unverified(chat, now) {
      const removed: Row[] = []
      storage.tx((db) => {
        const due = db
          .prepare(
            `${select} WHERE c.wa_id=? AND c.type='group' AND o.session_id IS NOT NULL
          AND o.state='pending' AND o.not_before<=?`
          )
          .all(chat, now.toISOString()) as Row[]
        for (const row of due) {
          if (ready(db, row, now, removed)) cancel(db, row, now, removed, true)
        }
      })
      cleanup(runtime, removed, spool)
    },
    due(now) {
      const removed: Row[] = []
      const due = storage.tx((db) => {
        for (const row of lost(db, now.toISOString()))
          queue(db, {
            class: 'reply',
            moment: 'trouble',
            chatId: row.chat_id,
            forSubject: row.for_subject_id,
            reason: 'not_sent'
          })
        const rows = db
          .prepare(
            `${select} WHERE o.state='pending' AND o.not_before<=?
          ORDER BY o.created_at,o.rowid`
          )
          .all(now.toISOString()) as Row[]
        return rows
          .filter((row) => ready(db, row, now, removed))
          .map((row) => (row.type === 'group' ? { id: row.delivery_id, group: row.wa_id } : { id: row.delivery_id }))
      })
      cleanup(runtime, removed, spool)
      return due
    },
    claim(id, now) {
      // A revoked capability sends nothing. The delivery stays pending.
      if (runtime.held?.() === false) return null
      const removed: Row[] = []
      const result = storage.tx((db) => {
        const at = now.toISOString()
        const row = db.prepare(`${select} WHERE delivery_id=? AND o.state='pending' AND not_before<=?`).get(id, at) as
          Row | undefined
        if (!row || !ready(db, row, now, removed)) return null
        try {
          authority.check(
            db,
            {
              door: 'whatsapp',
              provenance: 'authored',
              subjectId: row.for_subject_id,
              chatId: row.chat_id,
              chatType: row.type
            },
            { do: 'deliver', delivery: id }
          )
        } catch (error) {
          if (!(error instanceof AgentError)) throw error
          cancel(db, row, now, removed, true)
          return null
        }
        if (ended(db, row, at)) {
          cancel(db, row, now, removed)
          // The person's words made this draft, so its end is said out loud.
          queue(db, {
            class: 'reply',
            moment: 'trouble',
            chatId: row.chat_id,
            forSubject: row.for_subject_id,
            reason: 'question_closed'
          })
          return null
        }
        const rendered = render(runtime, options, db, row, now)
        if (!rendered) {
          cancel(db, row, now, removed)
          return null
        }
        const preview = [...rendered.delivery.text].slice(0, 500).join('')
        const hash = createHmac('sha256', options.gatewayToken).update(preview).digest('hex')
        if (
          !store.move(db, 'delivery', id, 'pending', 'claimed', {
            claimed_at: at,
            attempts: row.attempts + 1,
            preview_hash: hash,
            variant: rendered.variant
          })
        )
          return null
        logDelivery(runtime, { ...row, attempts: row.attempts + 1 }, 'claimed', now)
        return rendered.delivery
      })
      cleanup(runtime, removed, spool)
      return result
    },
    ack(id, chat, outcome, nativeIds) {
      if ((outcome === 'confirmed' && !nativeIds.length) || (outcome === 'failed' && nativeIds.length)) return false
      const now = runtime.now()
      const at = now.toISOString()
      const removed: Row[] = []
      const accepted = storage.tx((db) => {
        const row = db.prepare(`${select} WHERE delivery_id=? AND c.wa_id=?`).get(id, chat) as Row | undefined
        if (!row) return false
        if (row.state === 'claimed') {
          // A native id already attributed to another send cannot prove this one.
          const known = db.prepare('SELECT 1 FROM agent_native WHERE chat_id=? AND native_mid=?')
          if (nativeIds.some((mid) => known.get(row.chat_id, mid))) return false
          const delay = outcome === 'failed' ? delays[row.attempts - 1] : undefined
          if (
            !store.move(db, 'delivery', id, 'claimed', outcome, {
              finished_at: at,
              not_before: new Date(now.getTime() + (delay ?? 0) * 1000).toISOString()
            })
          )
            return false
          logDelivery(runtime, row, outcome, now)
          if (!delay) {
            if (outcome === 'confirmed') told(db, row)
            settleFile(db, row.file_id, outcome === 'confirmed')
            removed.push(row)
          }
        } else if (row.state === 'pending' || row.state === 'cancelled') {
          // Only a definite refusal can lead back here after a claim. Free a replayed journal
          // entry even if the first acknowledgement response was lost before the retry sweep.
          return row.attempts > 0 && outcome === 'failed'
        } else if (row.state === 'confirmed' && outcome === 'confirmed') {
          if (isReceipt(row.reason)) return true
          const known = db.prepare(`SELECT 1 FROM agent_native WHERE chat_id=? AND native_mid=?
            AND for_subject_id=? AND about IS ? AND moment=?`)
          return nativeIds.every((mid) => !!known.get(row.chat_id, mid, row.for_subject_id, row.about, row.moment))
        } else if (row.state !== 'unknown') return row.state === outcome
        if (isReceipt(row.reason)) return true
        // A late acknowledgement can identify a quote but never reopen a lost claim.
        const insert = db.prepare(`INSERT INTO agent_native
          (chat_id,native_mid,session_id,about,moment,for_subject_id,sent_at,kept_until)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(chat_id,native_mid) DO NOTHING`)
        const until = row.session_id ? null : new Date(now.getTime() + 365 * 86400000).toISOString()
        for (const mid of nativeIds)
          insert.run(row.chat_id, mid, row.session_id, row.about, row.moment, row.for_subject_id, at, until)
        return true
      })
      cleanup(runtime, removed, spool)
      if (outcome === 'failed' && removed.length) runtime.alert('agents_delivery_stuck')
      return accepted
    },
    sessionless(chat, mid) {
      return storage.read(
        (db) =>
          !!db
            .prepare(
              `SELECT 1 FROM agent_native JOIN chat USING(chat_id) WHERE wa_id=? AND native_mid=? AND session_id IS NULL
              AND moment IN (${NOTICES.map(() => '?').join()}) AND (moment<>'cancelled' OR about IS NULL)`
            )
            .get(chat, mid, ...NOTICES)
      )
    },
    quoted(chat, mid, hash) {
      return storage.read((db) => {
        const id = db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(chat)
        if (!id) return 'other'
        if (db.prepare('SELECT 1 FROM agent_native WHERE chat_id=? AND native_mid=?').get(id, mid)) return 'agent'
        if (
          db
            .prepare<[unknown, string], { reason: string | null }>(
              "SELECT reason FROM agent_outbox WHERE chat_id=? AND state='unknown' AND preview_hash=?"
            )
            .all(id, hash)
            .some((row) => !isReceipt(row.reason))
        )
          return 'lost'
        const claimed = db
          .prepare<[unknown], { reason: string | null }>(
            "SELECT reason FROM agent_outbox WHERE chat_id=? AND state='claimed'"
          )
          .all(id)
        if (claimed.some((row) => !isReceipt(row.reason))) return 'unsettled'
        return 'other'
      })
    }
  }
}
