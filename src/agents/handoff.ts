import type { Db } from '../storage/database.js'
import { allowedDm } from './membership.js'
import {
  AgentError,
  type AgentRuntime,
  type AgentsService,
  type Authority,
  FILE_TYPES,
  type HandedMessage,
  type Outbox,
  type Spool,
  type Store
} from './types.js'

interface Options {
  authority: Authority
  outbox: Pick<Outbox, 'queue'>
  store: Store
  spool: Spool
}

interface Message {
  message_id: string
  session_id: string
  kind: HandedMessage['kind']
  question_id: string | null
  sender_subject_id: string
  expires_at: string
  text_expires_at: string
  reserved_by: string | null
  origin_mid: string | null
  origin_chat_id: string | null
}

const messages = 'SELECT * FROM agent_message'
const windowMs = 10 * 60_000

/** A reservation is durable. Only a complete, written MCP response records a pickup. */
export function createHandoff(runtime: AgentRuntime, { authority, store, spool, outbox }: Options) {
  const { storage } = runtime
  const waits = new Map<string, { stop: () => void; poll: () => void; refuse: () => void }>()
  const refused = () => new AgentError('unavailable', 'AIRA cannot complete this request.')
  let stopping = false

  function outcome(db: Db, row: Message, result: 'picked_up' | 'expired', at: string) {
    const session = store.session(db, row.session_id)
    if (!session || session.subjectId !== row.sender_subject_id) return
    store.add(db, 'outcome', {
      message_id: row.message_id,
      subject_id: session.subjectId,
      session_name: session.name,
      outcome: result,
      at
    })
    const dm = allowedDm(runtime, db, session.subjectId)
    if (dm && runtime.config.enabled === 'on')
      outbox.queue(db, {
        chatId: dm,
        class: 'card',
        session: session.id,
        forSubject: session.subjectId,
        moment: result === 'picked_up' ? 'pickedUp' : 'expired',
        about: row.message_id,
        replyTo: row.origin_chat_id === dm ? (row.origin_mid ?? undefined) : undefined
      })
  }

  function expireOne(db: Db, row: Message, at: string) {
    if (!store.move(db, 'message', row.message_id, 'waiting', 'expired', { settled_at: at })) return false
    db.prepare("UPDATE agent_file SET state='expired' WHERE message_id=? AND state='requested'").run(row.message_id)
    outcome(db, row, 'expired', at)
    return true
  }

  function expire(now: Date) {
    const at = now.toISOString()
    return storage.tx((db) => {
      const rows = db.prepare(messages + " WHERE state='waiting' AND expires_at<=?").all(at) as Message[]
      return rows.filter((row) => expireOne(db, row, at)).length
    })
  }

  const settle: AgentsService['settle'] = (call, written) => {
    const at = runtime.now().toISOString()
    storage.tx((db) => {
      const rows = db.prepare(messages + " WHERE reserved_by=? AND state='reserved'").all(call) as Message[]
      for (const row of rows) {
        if (!written) {
          if (
            store.move(db, 'message', row.message_id, 'reserved', 'waiting', { reserved_by: null }) &&
            row.expires_at <= at
          )
            expireOne(db, row, at)
        } else if (
          store.move(db, 'message', row.message_id, 'reserved', 'picked_up', {
            reserved_by: null,
            picked_up_at: at,
            settled_at: at
          })
        ) {
          outcome(db, row, 'picked_up', at)
        }
      }
    })
  }

  const reserve: AgentsService['reserve'] = async (actor, input, signal) => {
    const { session, call, resend } = input
    function take() {
      if (runtime.held?.() === false) throw refused()
      if (stopping || signal.aborted) return []
      return storage.tx((db) => {
        authority.check(db, actor, { do: 'call', session, clientSessionId: input.clientSessionId })
        const now = runtime.now()
        const at = now.toISOString()
        const cutoff = new Date(+now - windowMs).toISOString()
        // Standalone hands over only what this person sent from their own allowed DM.
        const own = runtime.held ? ' AND origin_chat_id=? AND sender_subject_id=?' : ''
        const dm = runtime.held ? [allowedDm(runtime, db, actor.subjectId), actor.subjectId] : []
        const room = resend
          ? 10
          : 10 -
            (db
              .prepare(
                `SELECT count(*) FROM agent_message WHERE session_id=?
          AND (state='reserved' OR (state='picked_up' AND picked_up_at>?))${own}`
              )
              .pluck()
              .get(session, cutoff, ...dm) as number)
        if (room <= 0) return []
        const rows = (
          resend
            ? db
                .prepare(
                  messages +
                    ` WHERE session_id=? AND state='picked_up' AND picked_up_at>?${own}
                    ORDER BY picked_up_at,rowid LIMIT 10`
                )
                .all(session, cutoff, ...dm)
            : db
                .prepare(`${messages} WHERE session_id=? AND state='waiting'${own} ORDER BY created_at,rowid`)
                .all(session, ...dm)
        ) as Message[]
        const result: HandedMessage[] = []
        for (const row of rows) {
          if (result.length >= room) break
          const text =
            row.text_expires_at > at && (resend || row.expires_at > at) ? spool.read(row.message_id, now) : null
          if (!text) {
            if (!resend) expireOne(db, row, at)
            continue
          }
          if (!resend && !store.move(db, 'message', row.message_id, 'waiting', 'reserved', { reserved_by: call }))
            continue
          const sent: HandedMessage = { id: row.message_id, kind: row.kind, text }
          if (row.question_id) sent.question_id = row.question_id
          const file = db
            .prepare(
              "SELECT file_id FROM agent_file WHERE message_id=? AND state IN ('requested','issued') AND expires_at>?"
            )
            .pluck()
            .get(row.message_id, at)
          if (typeof file === 'string')
            sent.file_request = { id: file, types: [...FILE_TYPES], max_bytes: runtime.config.maxFileBytes }
          result.push(sent)
        }
        return result
      })
    }
    if (!call || actor.door !== 'mcp') throw new AgentError('unavailable', 'A call is required.')
    const seconds = resend ? 0 : Math.min(input.seconds, actor.app === 'claude-code' ? 110 : 50)
    const ready = take()
    if (seconds > 0) waits.get(session)?.stop()
    if (ready.length || !(seconds > 0) || stopping || signal.aborted) return ready
    // Registration and the first read are synchronous. No arrival can fall between them.
    return new Promise<HandedMessage[]>((resolve, reject) => {
      const stop = () => finish([])
      const timer = setTimeout(stop, seconds * 1000)
      function finish(batch: HandedMessage[], error?: unknown) {
        clearTimeout(timer)
        signal.removeEventListener('abort', stop)
        waits.delete(session)
        if (error) reject(error)
        else resolve(batch)
      }
      signal.addEventListener('abort', stop, { once: true })
      waits.set(session, {
        stop,
        refuse: () => finish([], refused()),
        poll() {
          try {
            const next = take()
            if (next.length) finish(next)
          } catch (error) {
            if (error instanceof AgentError) stop()
            else finish([], error)
          }
        }
      })
    })
  }

  return {
    reserve,
    settle,
    expire,
    waiting: (id: string) => waits.has(id),
    refuse() {
      for (const waiter of [...waits.values()]) waiter.refuse()
    },
    wake() {
      for (const waiter of waits.values()) waiter.poll()
    },
    shutdown() {
      stopping = true
      for (const waiter of waits.values()) waiter.stop()
    }
  }
}
