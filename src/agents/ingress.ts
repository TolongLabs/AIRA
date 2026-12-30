import { randomUUID } from 'node:crypto'
import type { Db } from '../storage/database.js'
import { isPrivateText, readCommand } from './commands.js'
import { allowedDm } from './membership.js'
import { renderSlash } from './render.js'
import { isRequest, requestAccess } from './requests.js'
import {
  type Actor,
  AgentError,
  type AgentRuntime,
  type AgentsService,
  type Authority,
  type InboundEvent,
  NOTICES,
  type Outbox,
  type OutboxItem,
  TEXT_TTL_MS
} from './types.js'

type Speaker = Exclude<Actor, { door: 'mcp' }>
interface Explanation {
  messageId: string
  request: string
  dmChatId: string
}
type Response = boolean | Explanation

interface Options {
  authority: Authority
  commands: (db: Db, actor: Speaker, event: InboundEvent) => boolean
  reply: (db: Db, actor: Speaker, event: InboundEvent) => Response
  outbox: Pick<Outbox, 'queue'>
  wake: () => void
  muted: (chat: string) => boolean
  explain: (input: Explanation, subject: string) => Promise<'explained' | 'gone' | 'unavailable' | 'limit' | 'failed'>
}

interface Quote {
  moment: string
  for_subject_id: string | null
  session_id: string | null
}

function decide(
  runtime: AgentRuntime,
  options: Options,
  db: Db,
  actor: Speaker,
  event: InboundEvent,
  known: boolean,
  refuse: boolean
): Response {
  function answer(moment: OutboxItem['moment'], reason?: string) {
    options.outbox.queue(db, {
      class: 'reply',
      chatId: actor.chatId,
      forSubject: actor.subjectId,
      moment,
      reason,
      about: moment === 'notOwner' && actor.chatType === 'group' ? event.quotedMid : undefined,
      replyTo: event.mid
    })
    return true
  }
  const quoted = event.quotedMid
    ? db
        .prepare<[string, string], Quote>(
          'SELECT moment,for_subject_id,session_id FROM agent_native WHERE chat_id=? AND native_mid=?'
        )
        .get(actor.chatId, event.quotedMid)
    : null
  if (event.quotedMid && !quoted) return answer('gone')
  if (quoted && quoted.for_subject_id !== actor.subjectId)
    return actor.chatType === 'group' && !event.mentionsBot ? false : answer('notOwner')
  if (actor.provenance !== 'authored')
    return answer('trouble', actor.provenance === 'transcript' ? 'text_only' : 'type')
  if (actor.chatType === 'dm' && known && allowedDm(runtime, db, actor.subjectId) !== actor.chatId) return false
  if (
    !event.approvalOnly &&
    (!quoted || (!quoted.session_id && (quoted.moment === 'connect' || NOTICES.includes(quoted.moment))))
  ) {
    if (options.commands(db, actor, event)) return true
  }
  if (quoted && !quoted.session_id) return answer('gone')
  // An unverified speaker cannot use a send code. Give the same refusal for a real or invented code.
  if (!known) return answer(readCommand(event.text).send ? 'notOwner' : 'notAllowed')
  if (quoted && !event.text.trim()) return answer('trouble', 'text_only')
  if (quoted && event.text.length > 1000) return answer('trouble', 'long')
  const result = options.reply(db, actor, event)
  if (!result && quoted) return answer('gone')
  if (!result && refuse) return answer('trouble')
  return result
}

/** This door never calls ordinary intake. A retry sees the marker even if an explanation is still running. */
export function createIngress(runtime: AgentRuntime, options: Options): AgentsService['ingress'] {
  const { storage } = runtime
  return async (received) => {
    // An older adapter can offer a command or code as an answer. It is handled as what it is, or refused.
    const secret = !!received.approvalOnly && isPrivateText(received.text)
    const event = secret ? { ...received, approvalOnly: undefined } : received
    // A retry after a lost answer must be consumed, whatever changed since.
    const seen = storage.read((db) =>
      db
        .prepare('SELECT 1 FROM agent_inbound JOIN chat USING(chat_id) WHERE wa_id=? AND type=? AND mid=?')
        .get(event.chat, event.kind, event.mid)
    )
    if (seen) return true
    if (runtime.config.enabled !== 'on') return false
    const job = storage.tx((db) => {
      const chat = db
        .prepare<[string, string], string>("SELECT chat_id FROM chat WHERE wa_id=? AND type=? AND status='active'")
        .pluck()
        .get(event.chat, event.kind)
      if (!chat) return false
      // The adapter's list can be a second old, so check mute again here.
      if (isRequest(runtime, db, event))
        return !options.muted(chat) && requestAccess(runtime, options.outbox, db, chat, event)
      if (!runtime.enabledHere(chat)) return false
      const subject = options.authority.person(db, event.sender)
      if (
        event.kind === 'dm' &&
        event.chat !== event.sender &&
        (!subject || options.authority.person(db, event.chat) !== subject)
      )
        return false
      const actor: Speaker = {
        door: 'whatsapp',
        chatId: chat,
        chatType: event.kind,
        subjectId: subject ?? 'guest',
        eventAtMs: event.eventAtMs,
        quotedMid: event.quotedMid,
        provenance: event.provenance
      }
      const at = runtime.now().toISOString()
      // A poll mark can outlive a draft.
      if (event.approvalOnly && (event.kind !== 'dm' || event.quotedMid || event.provenance !== 'authored' || !subject))
        return false
      let response: Response
      let failed = false
      try {
        // A separate savepoint keeps a refused or faulty action from committing partial changes.
        response = storage.tx((writer) => decide(runtime, options, writer, actor, event, !!subject, secret))
      } catch (error) {
        failed = true
        response = true
        const slash = !event.quotedMid && !!readCommand(event.text).command
        const notice: OutboxItem = {
          class: 'reply',
          chatId: chat,
          forSubject: actor.subjectId,
          replyTo: event.mid,
          moment: slash ? 'slash' : 'trouble'
        }
        if (slash)
          notice.text = { body: renderSlash({ kind: 'fault' }), deadline: new Date(+runtime.now() + TEXT_TTL_MS) }
        // The failed action rolled back. Keep only its diagnostic alongside the receipt.
        if (subject && error instanceof AgentError && (error.code === 'code_expired' || error.code === 'text_gone'))
          db.prepare('INSERT INTO agent_event VALUES (?,?,?)').run(subject, error.code, at)
        if (error instanceof AgentError) {
          if (error.code === 'not_owner') notice.moment = 'notOwner'
          if (error.code === 'text_gone') notice.moment = 'gone'
          if (error.code === 'code_expired') notice.reason = 'code_expired'
        }
        options.outbox.queue(db, notice)
      }
      // The action and its receipt commit together. Unmatched DM candidates leave neither.
      if (event.approvalOnly && !response) return false
      db.prepare('INSERT INTO agent_inbound VALUES (?,?,?,?)').run(chat, event.mid, actor.subjectId, at)
      const state = failed ? 'failed' : response ? 'delivered' : 'declined'
      db.prepare(
        `INSERT INTO turn(turn_id,chat_id,sender_id,kind,source,state,outcome,stage,received_at,ended_at,request_chars)
        VALUES(?,?,?,'command','agents',?,?,'returned',?,?,?)`
      ).run(randomUUID(), chat, actor.subjectId, state, state, at, runtime.now().toISOString(), event.text.length)
      if (typeof response === 'object') return { input: response, subject: actor.subjectId }
      return true
    })
    if (typeof job === 'boolean') {
      if (job) options.wake()
      return job
    }
    const { input, subject } = job
    const answer = await options.explain(input, subject).catch(() => 'failed' as const)
    if (answer !== 'explained')
      storage.tx((db) => {
        if (allowedDm(runtime, db, subject) !== input.dmChatId) return
        if (answer === 'gone')
          db.prepare("INSERT INTO agent_event VALUES (?,'text_gone',?)").run(subject, runtime.now().toISOString())
        options.outbox.queue(db, {
          class: 'reply',
          chatId: input.dmChatId,
          forSubject: subject,
          moment: answer === 'gone' ? 'gone' : 'trouble',
          reason: answer
        })
      })
    return true
  }
}
