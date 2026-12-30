import { createHash, randomUUID } from 'node:crypto'
import type { Db } from '../storage/database.js'
import { type DeliverySettings, mayDeliver } from '../turn/deliver.js'
import { allowedDm } from './membership.js'
import { quietAfter } from './render.js'
import { requireTextSlot } from './spool.js'
import {
  type Actor,
  AgentError,
  type AgentRuntime,
  type AgentsService,
  type Authority,
  type Caller,
  type Outbox,
  type Spool,
  type Store,
  TEXT_TTL_MS
} from './types.js'

interface Options {
  authority: Authority
  outbox: Pick<Outbox, 'queue'>
  settings: (chat: string) => DeliverySettings
  spool: Spool
  store: Store
}

type Report = ReturnType<AgentsService['report']>
type Ask = ReturnType<AgentsService['ask']>
type Result = Report | Ask

function cap(actor: Actor) {
  return actor.door === 'mcp' && actor.app === 'claude-code' ? 110 : 50
}

function previous(db: Db, session: string, operation: string | null): Result | undefined {
  if (!operation) return
  const row = db
    .prepare<[string, string], { message_id: string; kind: string; delivery: Report['delivery']; expires_at: string }>(
      'SELECT message_id,kind,delivery,expires_at FROM agent_message WHERE session_id=? AND operation_id=?'
    )
    .get(session, operation)
  if (!row) return
  if (row.kind === 'question')
    return {
      repeated: true,
      question_id: row.message_id,
      delivery: row.delivery === 'held' ? 'held' : 'dm',
      expires_at: row.expires_at
    }
  return { repeated: true, delivery: row.delivery }
}

export function createSessions(runtime: AgentRuntime, options: Options) {
  const { storage } = runtime
  const { store, authority, spool, outbox } = options
  function active(db: Db, actor: Actor) {
    const dm = allowedDm(runtime, db, actor.subjectId)
    if (runtime.config.enabled !== 'on' || actor.door !== 'mcp' || !dm)
      throw new AgentError('unavailable', 'No active DM.')
    return dm
  }

  const checkIn: AgentsService['checkIn'] = (actor, input) => {
    if (actor.door !== 'mcp') throw new AgentError('unavailable', 'Connect first.')
    return storage.tx((db) => {
      active(db, actor)
      if (
        !db
          .prepare("SELECT 1 FROM agent_connection WHERE connection_id=? AND subject_id=? AND state='active'")
          .get(actor.connectionId, actor.subjectId)
      )
        throw new AgentError('unavailable', 'Connect first.')
      const session = store.checkIn(db, actor.connectionId, input)
      return { session: session.id, name: session.name, statusOnly: session.statusOnly, maxWait: cap(actor) }
    })
  }

  function validate(db: Db, actor: Actor, caller: Caller) {
    const dm = active(db, actor)
    authority.check(db, actor, { do: 'call', session: caller.session, clientSessionId: caller.clientSessionId })
    const session = store.session(db, caller.session)
    if (!session) throw new AgentError('unknown_session', 'Check in first.')
    return { session, dm }
  }

  const inspect: AgentsService['inspect'] = (actor, caller) =>
    storage.tx((db) => {
      const { session } = validate(db, actor, caller)
      db.prepare('UPDATE agent_session SET last_seen_at=? WHERE session_id=?').run(
        runtime.now().toISOString(),
        caller.session
      )
      return { statusOnly: session.statusOnly, maxWait: cap(actor) }
    })

  /** The caller proves nothing, so this only ages the row, and the next tool call undoes it. */
  const leave: AgentsService['leave'] = (clientSessionId) => {
    const key = createHash('sha256').update(clientSessionId).digest('hex')
    const now = runtime.now()
    const quiet = new Date(+now - quietAfter * 60_000).toISOString()
    // A time ahead of the clock is left alone: moving it here could take more than 30 minutes from it.
    storage.tx((db) =>
      db
        .prepare('UPDATE agent_session SET last_seen_at=? WHERE client_key=? AND last_seen_at>? AND last_seen_at<=?')
        .run(quiet, key, quiet, now.toISOString())
    )
  }

  function note(
    actor: Actor,
    input: Caller & { operationId?: string },
    kind: 'finished' | 'failed' | 'question',
    text: string
  ): Result {
    if (!text || text.length > (kind === 'question' ? 1000 : 1500))
      throw new AgentError('text_too_long', 'Check the text length.')
    return storage.tx((db) => {
      const { dm, session } = validate(db, actor, input)
      const operation = input.operationId ? createHash('sha256').update(input.operationId).digest('hex') : null
      const repeated = previous(db, session.id, operation)
      if (repeated) return repeated
      const now = runtime.now()
      const at = now.toISOString()
      const cutoff = new Date(+now - 3600_000).toISOString()
      const deadline = new Date(+now + TEXT_TTL_MS)
      const expires = deadline.toISOString()
      const question = kind === 'question'
      const subject = actor.subjectId
      const spent = db
        .prepare("SELECT count(*) FROM agent_event WHERE subject_id=? AND kind='card' AND at>?")
        .pluck()
        .get(subject, cutoff) as number
      const finished = db
        .prepare("SELECT count(*) FROM agent_outbox WHERE session_id=? AND moment='finished' AND created_at>?")
        .pluck()
        .get(session.id, cutoff) as number
      if (question) {
        const count = db
          .prepare("SELECT count(*) FROM agent_message WHERE session_id=? AND state='open'")
          .pluck()
          .get(session.id) as number
        if (count >= 3) throw new AgentError('too_many_questions', 'Three questions are open.')
        if (spent >= 30) throw new AgentError('slow_down', 'Card limit reached.', 3600)
      }
      const budget = Math.min(30 - spent, kind === 'finished' ? 6 - finished : Infinity)
      const policy = mayDeliver(options.settings(dm), { kind: 'agent_update' }, now)
      const muted = !policy.allowed && policy.reason === 'muted'
      const sendDm = budget > 0 && !muted
      const posts = question
        ? []
        : db
            .prepare<[string, string], { post_id: string; chat_id: string; origin_mid: string | null }>(
              "SELECT post_id,chat_id,origin_mid FROM agent_group_post WHERE session_id=? AND state='armed' AND expires_at>? ORDER BY created_at,rowid"
            )
            .all(session.id, at)
      const groups = posts
        .filter((post) => {
          if (!store.move(db, 'post', post.post_id, 'armed', 'used')) return false
          if (!runtime.enabledHere(post.chat_id) || !session.shares.some((s) => s.chatId === post.chat_id)) return false
          const p = mayDeliver(options.settings(post.chat_id), { kind: 'agent_update' }, now)
          return p.allowed || p.reason === 'quiet'
        })
        .slice(0, Math.max(0, budget - Number(sendDm)))
      const delivery: Report['delivery'] =
        !sendDm && !groups.length
          ? question
            ? 'held'
            : 'list_only'
          : !policy.allowed
            ? 'held'
            : groups.length
              ? 'dm_and_group'
              : 'dm'
      const id = 'message_' + randomUUID()
      if (session.statusOnly) db.prepare("INSERT INTO agent_event VALUES (?,'status_only',?)").run(subject, at)
      else if (delivery !== 'list_only') {
        requireTextSlot(db, runtime, subject)
        spool.write(id, text, deadline)
      }
      store.add(db, 'message', {
        message_id: id,
        session_id: session.id,
        kind,
        state: question ? 'open' : 'noted',
        operation_id: operation,
        delivery,
        created_at: at,
        expires_at: expires,
        text_expires_at: expires,
        settled_at: question ? null : at
      })
      if (kind === 'finished')
        db.prepare("UPDATE agent_message SET state='closed',settled_at=? WHERE session_id=? AND state='open'").run(
          at,
          session.id
        )
      const state = question ? 'needs_you' : kind === 'failed' ? 'failed' : 'idle'
      db.prepare('UPDATE agent_session SET state=?,state_at=?,last_seen_at=? WHERE session_id=? AND state=?').run(
        state,
        at,
        at,
        session.id,
        session.state
      )
      function queue(chatId: string, replyTo?: string) {
        outbox.queue(db, {
          class: 'card',
          chatId,
          session: session.id,
          forSubject: subject,
          moment: kind,
          about: id,
          replyTo
        })
        db.prepare("INSERT INTO agent_event VALUES (?,'card',?)").run(subject, at)
      }
      if (sendDm) queue(dm)
      for (const post of groups) queue(post.chat_id, post.origin_mid ?? undefined)
      return question
        ? { delivery: delivery === 'dm' ? 'dm' : 'held', question_id: id, expires_at: expires }
        : { delivery }
    })
  }

  const report: AgentsService['report'] = (actor, input) => note(actor, input, input.outcome, input.text)
  const ask: AgentsService['ask'] = (actor, input) => {
    const result = note(actor, input, 'question', input.question)
    // Operation ids are per session, including a retry through the other tool.
    if ('question_id' in result) return result
    return { delivery: result.delivery, repeated: true }
  }
  return { inspect, checkIn, leave, report, ask }
}
