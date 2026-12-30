import { randomInt, randomUUID } from 'node:crypto'
import type { Db } from '../storage/database.js'
import { decision, mentionsDevCommand, SHORT_REPLY } from './approvals.js'
import { isPrivateText, readCommand } from './commands.js'
import { allowedDm } from './membership.js'
import { requireTextSlot } from './spool.js'
import {
  type Actor,
  AgentError,
  type AgentRuntime,
  type AgentsService,
  type Authority,
  type InboundEvent,
  type Outbox,
  type Spool,
  type Store,
  TEXT_TTL_MS
} from './types.js'

type Speaker = Exclude<Actor, { door: 'mcp' }>
interface Options {
  store: Store
  outbox: Outbox
  authority: Authority
  spool: Spool
  waiting: (session: string) => boolean
}
interface Draft {
  draft_id: string
  session_id: string
  want: 'message' | 'file' | 'group_post'
  target_chat_id: string
  created_at: string
  expires_at: string
}
interface Card {
  session_id: string
  moment: string
  about: string | null
  for_subject_id: string
}
type Response = boolean | { messageId: string; request: string; dmChatId: string }

const day = 86_400_000
const codes = [...'ABCDEFGHJKMNPQRSTVWXYZ'].flatMap((letter) => [...'23456789'].map((digit) => letter + digit))
const results = new Set(['question', 'finished', 'failed'])
const instructions = new Set(['file', 'saved', 'pickedUp', 'expired', 'groupNext'])

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new AgentError('invalid_request', 'Action unavailable.')
}

function action<Args extends unknown[], Result>(run: (...args: Args) => Result) {
  return (...args: Args): Result => {
    try {
      return run(...args)
    } catch (error) {
      if (error instanceof AgentError) throw error
      throw new AgentError('unavailable', 'Action unavailable.')
    }
  }
}

function nextCode(db: Db, subject: string, now: Date) {
  const count = db
    .prepare<[string, string], number>("SELECT count(*) FROM agent_event WHERE subject_id=? AND kind='draft' AND at>?")
    .pluck()
    .get(subject, new Date(+now - day).toISOString())
  const used = new Set(
    db.prepare<[string], string>('SELECT confirm_code FROM agent_draft WHERE sender_subject_id=?').pluck().all(subject)
  )
  const free = codes.filter((code) => !used.has(code))
  if ((count ?? 0) >= 100 || !free.length) throw new AgentError('slow_down', 'Draft limit reached.', 60)
  return free[randomInt(free.length)]!
}

function resolveSession(db: Db, store: Store, actor: Speaker, query: string) {
  const group = actor.chatType === 'group'
  const sessions = store.sessions(db, { subjectId: actor.subjectId, sharedIn: group ? actor.chatId : undefined })
  const visible = sessions.flatMap((row) => {
    const name = group ? row.shares.find((s) => s.chatId === actor.chatId)?.shownName : row.name
    return name ? [{ name, id: row.id, project: group ? '' : row.project }] : []
  })
  const key = query.trim().normalize('NFC').toLowerCase()
  requireValid(key)
  let matches = visible.filter((row) => row.name.toLowerCase() === key)
  if (!matches.length) matches = visible.filter((row) => row.name.toLowerCase().includes(key))
  if (!matches.length && group) throw new AgentError('not_shared_here', 'Not shared here.')
  if (!matches.length) matches = visible.filter((row) => row.project.toLowerCase() === key)
  if (matches.length === 1 && matches[0]) return matches[0].id
  return (matches.length ? matches : visible).map((row) => row.name)
}

function openQuestion(db: Db, card: Omit<Card, 'for_subject_id'>, at: string) {
  if (card.moment !== 'question' || !card.about) return null
  return db
    .prepare(
      `SELECT 1 FROM agent_message WHERE message_id=? AND session_id=?
    AND kind='question' AND state='open' AND expires_at>?`
    )
    .get(card.about, card.session_id, at)
    ? card.about
    : null
}

/** The one question that a short unquoted DM may answer. Each question gets a single offer. */
export function waitingQuestion(db: Db, subject: string, chat: string, at: string) {
  const rows = db
    .prepare<[string, string], { id: string; session: string }>(
      `SELECT m.message_id AS id,m.session_id AS session FROM agent_message m JOIN agent_session USING(session_id)
      JOIN agent_connection c USING(connection_id)
      WHERE c.subject_id=? AND m.kind='question' AND m.state='open' AND m.expires_at>? LIMIT 2`
    )
    .all(subject, at)
  const question = rows[0]
  if (!question || rows.length > 1) return
  const busy = db
    .prepare(
      `SELECT 1 FROM agent_login WHERE subject_id=? AND state='claimed' AND expires_at>?
      UNION ALL SELECT 1 FROM agent_draft WHERE sender_subject_id=? AND state='open' AND expires_at>?
      UNION ALL SELECT 1 FROM agent_outbox WHERE moment IN ('confirm','trouble') AND reason=? LIMIT 1`
    )
    .get(subject, at, subject, at, question.id)
  if (busy) return
  const card = db
    .prepare<[string, string, string], { id: string; state: string; at: string }>(
      `SELECT delivery_id AS id,state,finished_at AS at FROM agent_outbox WHERE about=? AND chat_id=? AND for_subject_id=?
      AND moment='question' AND state IN ('pending','claimed','confirmed')`
    )
    .get(question.id, chat, subject)
  // The poll needs the question before its card is sent, or it would miss a quick answer.
  return card && { ...question, card, shownAt: card.state === 'confirmed' ? card.at : null }
}

export function createReplies(runtime: AgentRuntime, options: Options) {
  const { store, authority, spool, outbox } = options

  function dm(db: Db, actor: Speaker) {
    const id = allowedDm(runtime, db, actor.subjectId)
    requireValid(id)
    return id
  }

  function card(
    db: Db,
    actor: Speaker,
    session: string,
    moment: 'confirm' | 'saved' | 'groupNext' | 'cancelled',
    about?: string,
    reason?: string
  ) {
    outbox.queue(db, {
      class: 'card',
      moment,
      session,
      chatId: actor.chatId,
      forSubject: actor.subjectId,
      about,
      reason
    })
  }

  // Never remove the original draft on a failed confirmation. A savepoint cannot undo an unlink.
  function withText<T>(db: Db, actor: Speaker, id: string, text: string | undefined, deadline: Date, publish: () => T) {
    if (text !== undefined) {
      requireValid(text.trim() && text.length <= 1000)
      requireTextSlot(db, runtime, actor.subjectId)
      spool.write(id, text, deadline)
    }
    try {
      return publish()
    } catch (error) {
      if (text !== undefined) spool.remove(id)
      throw error
    }
  }

  // The confirmation's outbox row links a draft to the question it answers.
  function linkedQuestion(db: Db, row: Draft) {
    const about = db
      .prepare<[string], string | null>("SELECT reason FROM agent_outbox WHERE about=? AND moment='confirm'")
      .pluck()
      .get(row.draft_id)
    if (!about) return null
    const source = { session_id: row.session_id, moment: 'question', about }
    return { id: about, open: !!openQuestion(db, source, runtime.now().toISOString()) }
  }

  function draft(
    db: Db,
    actor: Speaker,
    session: string,
    want: Draft['want'],
    target: string,
    text?: string,
    question?: string
  ) {
    authority.check(db, actor, { do: 'draft', session })
    requireValid(text === undefined || !isPrivateText(text))
    requireValid(want === 'group_post' ? actor.chatType === 'group' && target === actor.chatId : text !== undefined)
    const now = runtime.now()
    const code = nextCode(db, actor.subjectId, now)
    const draftId = 'draft_' + randomUUID()
    return withText(db, actor, draftId, text, new Date(+now + TEXT_TTL_MS), () => {
      db.prepare("UPDATE agent_draft SET state='cancelled' WHERE session_id=? AND state='open'").run(session)
      store.add(db, 'draft', {
        draft_id: draftId,
        session_id: session,
        sender_subject_id: actor.subjectId,
        chat_id: actor.chatId,
        want,
        target_chat_id: target,
        confirm_code: code,
        state: 'open',
        created_at: now.toISOString(),
        expires_at: new Date(+now + 600_000).toISOString()
      })
      db.prepare("INSERT INTO agent_event VALUES (?,'draft',?)").run(actor.subjectId, now.toISOString())
      card(db, actor, session, 'confirm', draftId, question)
      return { status: 'ready', draftId } as const
    })
  }

  const prepare: AgentsService['prepare'] = (db, actor, input) => {
    requireValid(actor.door === 'turn')
    authority.check(db, actor, { do: 'list' })
    const session = resolveSession(db, store, actor, input.session)
    if (typeof session !== 'string') return { status: 'which', options: session }
    const want = input.want === 'next_result_here' ? 'group_post' : input.want
    const target = want === 'file' && input.fileTo !== 'here' ? dm(db, actor) : actor.chatId
    return draft(db, actor, session, want, target, input.instruction)
  }

  function requestFile(db: Db, source: Draft, id: string, expires: string) {
    const row = store.session(db, source.session_id)
    requireValid(row)
    store.add(db, 'file', {
      message_id: id,
      connection_id: row.connectionId,
      target_chat_id: source.target_chat_id,
      state: 'requested',
      expires_at: expires
    })
  }

  function answerQuestion(db: Db, session: string, question: string, at: string) {
    requireValid(store.move(db, 'message', question, 'open', 'answered', { settled_at: at }))
    db.prepare(
      `UPDATE agent_session SET state='idle',state_at=? WHERE session_id=? AND state='needs_you'
          AND NOT EXISTS (SELECT 1 FROM agent_message WHERE session_id=? AND state='open')`
    ).run(at, session, session)
    db.prepare(
      `UPDATE agent_draft SET state='cancelled' WHERE state='open'
      AND draft_id IN (SELECT about FROM agent_outbox WHERE moment='confirm' AND reason=?)`
    ).run(question)
  }

  function save(
    db: Db,
    actor: Speaker,
    event: InboundEvent,
    session: string,
    source?: Draft,
    question?: string | null
  ) {
    authority.check(db, actor, { do: 'answer', session })
    const full = db
      .prepare(
        `SELECT 1 FROM agent_message WHERE session_id=?
      AND state IN ('waiting','reserved') LIMIT 1 OFFSET 19`
      )
      .get(session)
    if (full) throw new AgentError('slow_down', 'Waiting message limit reached.', 60)
    const now = runtime.now()
    const at = now.toISOString()
    const text = source ? spool.read(source.draft_id, now) : event.text
    if (!text) throw new AgentError('text_gone', 'Action unavailable.')
    // A command or code never reaches an agent, also where the core would not run it.
    requireValid(!isPrivateText(text))
    const deadline = new Date((source ? Date.parse(source.created_at) : +now) + TEXT_TTL_MS)
    const expires = new Date(+now + 23 * 3600_000).toISOString()
    const id = 'message_' + randomUUID()
    withText(db, actor, id, text, deadline, () => {
      if (source) requireValid(store.move(db, 'draft', source.draft_id, 'open', 'confirmed'))
      store.add(db, 'message', {
        message_id: id,
        session_id: session,
        kind: question ? 'answer' : 'instruction',
        state: 'waiting',
        sender_subject_id: actor.subjectId,
        origin_chat_id: actor.chatId,
        origin_mid: event.mid,
        question_id: question ?? null,
        created_at: at,
        expires_at: expires,
        text_expires_at: deadline.toISOString()
      })
      if (source?.want === 'file') requestFile(db, source, id, expires)
      if (question) answerQuestion(db, session, question, at)
      if (!options.waiting(session)) card(db, actor, session, 'saved', id)
    })
  }

  function arm(db: Db, actor: Speaker, event: InboundEvent, row: Draft) {
    requireValid(actor.chatType === 'group' && row.target_chat_id === actor.chatId)
    const now = runtime.now()
    requireValid(store.move(db, 'draft', row.draft_id, 'open', 'confirmed'))
    db.prepare("UPDATE agent_group_post SET state='cancelled' WHERE session_id=? AND chat_id=? AND state='armed'").run(
      row.session_id,
      actor.chatId
    )
    store.add(db, 'post', {
      session_id: row.session_id,
      chat_id: actor.chatId,
      origin_mid: event.mid,
      state: 'armed',
      created_at: now.toISOString(),
      expires_at: new Date(+now + day).toISOString()
    })
    card(db, actor, row.session_id, 'groupNext')
  }

  function act(db: Db, actor: Speaker, event: InboundEvent, code: string, cancel: boolean) {
    const row = db
      .prepare<[string, string, string], Draft>(
        "SELECT * FROM agent_draft WHERE sender_subject_id=? AND confirm_code=? AND chat_id=? AND state='open'"
      )
      .get(actor.subjectId, code, actor.chatId)
    if (
      !row &&
      db
        .prepare(
          `SELECT 1 FROM agent_draft WHERE chat_id=? AND confirm_code=?
      AND sender_subject_id<>? AND state='open' AND expires_at>?`
        )
        .get(actor.chatId, code, actor.subjectId, runtime.now().toISOString())
    )
      throw new AgentError('not_owner', 'Action unavailable.')
    if (!row || row.expires_at <= runtime.now().toISOString())
      throw new AgentError('code_expired', 'Action unavailable.')
    requireValid(delivered(db, actor, row))
    settle(db, actor, event, row, cancel)
  }

  function settle(db: Db, actor: Speaker, event: InboundEvent, row: Draft, cancel: boolean) {
    authority.check(db, actor, { do: 'confirm', draft: row.draft_id })
    const question = linkedQuestion(db, row)
    if (!cancel && question && !question.open) return closed(db, actor, event, row)
    if (cancel) {
      requireValid(store.move(db, 'draft', row.draft_id, 'open', 'cancelled'))
      card(db, actor, row.session_id, 'cancelled', row.draft_id)
    } else if (row.want === 'group_post') arm(db, actor, event, row)
    else save(db, actor, event, row.session_id, row, question?.id)
  }

  // An answer to a question that ended must never turn into a new instruction.
  function closed(db: Db, actor: Speaker, event: InboundEvent, row: Draft) {
    requireValid(store.move(db, 'draft', row.draft_id, 'open', 'cancelled'))
    clarify(db, actor, event, 'question_closed')
  }

  function clarify(
    db: Db,
    actor: Speaker,
    event: InboundEvent,
    reason: 'choose_draft' | 'unclear_draft' | 'question_closed',
    about?: string
  ) {
    outbox.queue(db, {
      class: 'reply',
      moment: 'trouble',
      chatId: actor.chatId,
      forSubject: actor.subjectId,
      replyTo: event.mid,
      reason,
      about
    })
    return true
  }

  function delivered(db: Db, actor: Speaker, row: Draft) {
    return db
      .prepare(
        `SELECT 1 FROM agent_outbox WHERE about=? AND session_id=? AND chat_id=? AND for_subject_id=?
          AND moment='confirm' AND state='confirmed' AND finished_at<?`
      )
      .get(row.draft_id, row.session_id, actor.chatId, actor.subjectId, new Date(actor.eventAtMs ?? 0).toISOString())
  }

  function approve(db: Db, actor: Speaker, event: InboundEvent, row: Draft, choice = decision(event.text)) {
    const answered = !!choice && choice !== 'unclear'
    // A yes or no that came too early still answers the draft. Named on the notice, so that it is not taken for lost.
    if (!answered || !delivered(db, actor, row))
      return clarify(db, actor, event, 'unclear_draft', answered ? row.draft_id : undefined)
    settle(db, actor, event, row, choice === 'cancel')
    return true
  }

  function reply(db: Db, actor: Speaker, event: InboundEvent): Response {
    const command = !event.approvalOnly && readCommand(event.text).send
    const choice = !event.quotedMid && actor.chatType === 'dm' ? decision(event.text) : undefined
    if (!command && !event.quotedMid && !choice && !event.approvalOnly) return false
    requireValid(
      actor.door === 'whatsapp' &&
        actor.chatType === event.kind &&
        event.provenance === 'authored' &&
        actor.provenance === 'authored' &&
        (actor.quotedMid === undefined || actor.quotedMid === event.quotedMid) &&
        (actor.eventAtMs === undefined || actor.eventAtMs === event.eventAtMs) &&
        event.mid &&
        event.text.trim() &&
        event.text.length <= 1000
    )
    actor = { ...actor, quotedMid: event.quotedMid, eventAtMs: event.eventAtMs }
    if (command) {
      act(db, actor, event, command[2]!.toUpperCase(), command[1]!.toLowerCase() === 'cancel')
      return true
    }
    if (!event.quotedMid) {
      const now = runtime.now().toISOString()
      const rows = db
        .prepare<[string, string, string], Draft>(
          `SELECT * FROM agent_draft
        WHERE sender_subject_id=? AND chat_id=? AND state='open' AND expires_at>? LIMIT 2`
        )
        .all(actor.subjectId, actor.chatId, now)
      if (!rows[0]) return !!event.approvalOnly && offer(db, actor, event, now)
      if (!choice) return false
      if (
        rows.length > 1 ||
        db
          .prepare(
            `SELECT 1 FROM agent_login
        WHERE subject_id=? AND state='claimed' AND expires_at>?
        UNION ALL SELECT 1 FROM agent_message m JOIN agent_session USING(session_id)
        JOIN agent_connection c USING(connection_id)
        WHERE c.subject_id=? AND m.kind='question' AND m.state='open' AND m.expires_at>?
        AND m.message_id IS NOT ? LIMIT 1`
          )
          .get(actor.subjectId, now, actor.subjectId, now, linkedQuestion(db, rows[0])?.id ?? null)
      )
        return clarify(db, actor, event, 'choose_draft')
      return approve(db, actor, event, rows[0], choice)
    }
    const quoted = db
      .prepare<[string, string], Card>(
        'SELECT session_id,about,moment,for_subject_id FROM agent_native WHERE chat_id=? AND native_mid=? AND session_id IS NOT NULL'
      )
      .get(actor.chatId, event.quotedMid)
    if (!quoted) return false
    if (quoted.for_subject_id !== actor.subjectId) throw new AgentError('not_owner', 'Action unavailable.')
    return respond(db, actor, event, quoted)
  }

  /** Nothing reaches the agent here. The owner still has to confirm. */
  function offer(db: Db, actor: Speaker, event: InboundEvent, now: string) {
    requireValid(!isPrivateText(event.text))
    const text = event.text.trim()
    // The helpers offer no longer text than this.
    if ([...event.text].length > SHORT_REPLY) return false
    if (text.startsWith('/') || /[?？]/.test(text) || mentionsDevCommand(text)) return false
    const question = waitingQuestion(db, actor.subjectId, actor.chatId, now)
    if (!question?.shownAt || question.shownAt >= new Date(event.eventAtMs ?? 0).toISOString()) return false
    try {
      // A savepoint, so that a failed offer leaves no draft to catch the next message.
      db.transaction(() => draft(db, actor, question.session, 'message', actor.chatId, event.text, question.id))()
    } catch {
      // Whatever failed, the person hears it. The id marks the one offer as used.
      outbox.queue(db, {
        class: 'reply',
        moment: 'trouble',
        chatId: actor.chatId,
        forSubject: actor.subjectId,
        replyTo: event.mid,
        reason: question.id
      })
    }
    return true
  }

  function respond(db: Db, actor: Speaker, event: InboundEvent, quoted: Card): Response {
    const session = quoted.session_id
    if (quoted.moment === 'confirm') {
      if (!quoted.about) return false
      const row = db
        .prepare<[string, string, string, string, string], Draft>(
          `SELECT * FROM agent_draft
        WHERE draft_id=? AND session_id=? AND chat_id=? AND sender_subject_id=? AND state='open' AND expires_at>?`
        )
        .get(quoted.about, session, actor.chatId, actor.subjectId, runtime.now().toISOString())
      if (!row) return false
      const edit = /^edit\s*:\s*(.+)$/is.exec(event.text.trim())
      if (!edit || row.want === 'group_post') return approve(db, actor, event, row)
      const question = linkedQuestion(db, row)
      if (question && !question.open) closed(db, actor, event, row)
      else draft(db, actor, session, row.want, row.target_chat_id, edit[1]!, question?.id)
      return true
    }
    const result = results.has(quoted.moment)
    if (!result && !instructions.has(quoted.moment)) return false
    const trigger = result && /^\s*(?:aira,\s*)?explain this\b/i.exec(event.text)
    if (trigger) {
      authority.check(db, actor, { do: 'explain', session })
      if (!quoted.about) return false
      // The request goes to a model.
      requireValid(!isPrivateText(event.text.slice(trigger[0].length)))
      return { messageId: quoted.about, request: event.text.slice(trigger[0].length).trim(), dmChatId: dm(db, actor) }
    }
    save(db, actor, event, session, undefined, openQuestion(db, quoted, runtime.now().toISOString()))
    return true
  }

  return { prepare: action(prepare), reply: action(reply) }
}
