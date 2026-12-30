import type { Db } from '../storage/database.js'
import { allowedDm } from './membership.js'
import { renderCard } from './render.js'
import { type AgentRuntime, type EndAccess, type EndScope, type OutboxItem, TEXT_TTL_MS } from './types.js'
import { chooseVariant } from './voice.js'

interface Target {
  subject_id: string
  machine: string | null
  name: string | null
}

function targets(db: Db, scope: EndScope): Target[] {
  const query = `SELECT DISTINCT p.subject_id,c.machine,s.name FROM agent_person p
    LEFT JOIN agent_connection c ON c.subject_id=p.subject_id AND c.state='active'
    LEFT JOIN agent_session s USING(connection_id) WHERE `
  if (scope === 'cards' || scope === 'route' || scope === 'groups') return []
  if (scope === 'everything')
    return db
      .prepare<[], Target>("SELECT subject_id,NULL AS name,NULL AS machine FROM agent_person WHERE state='allowed'")
      .all()
  if ('person' in scope)
    return db
      .prepare<[string], Target>('SELECT subject_id,NULL AS name,NULL AS machine FROM agent_person WHERE subject_id=?')
      .all(scope.person)
  if ('connection' in scope)
    return db.prepare<[string], Target>(query + 'c.connection_id=? LIMIT 1').all(scope.connection)
  if ('session' in scope) return db.prepare<[string], Target>(query + 's.session_id=?').all(scope.session)
  return db
    .prepare<[string, string], Target>(
      query +
        `s.session_id=? AND EXISTS
    (SELECT 1 FROM agent_share h WHERE h.session_id=s.session_id AND h.chat_id=?)`
    )
    .all(scope.share.session, scope.share.chatId)
}

function ended(scope: EndScope, row: Target) {
  // Only 'everything' of the string scopes has receivers.
  if (typeof scope === 'string') return 'Agent Access Was Reset'
  if ('person' in scope) return 'All Your Agents Were Disconnected'
  if ('connection' in scope) return row.machine + ' Was Disconnected'
  return row.name + ('session' in scope ? ' Was Forgotten' : ' Is No Longer Shared')
}

/** Capture names before deletion. Notification failure must never restore a permission. */
export function withEndNotices(
  runtime: AgentRuntime,
  cancel: EndAccess,
  options: {
    queue: (db: Db, item: OutboxItem) => void
    lines: (chat: string) => string[]
    wake: () => void
  }
): EndAccess {
  return (scope, reason, change) => {
    runtime.storage.tx((db) => {
      const notify = reason !== 'user' && reason !== 'block' && scope !== 'cards' && runtime.config.enabled === 'on'
      const receivers = notify
        ? targets(db, scope).flatMap((row) => {
            const chat = allowedDm(runtime, db, row.subject_id)
            return chat ? [{ row, chat }] : []
          })
        : []
      const prior = receivers.length
        ? db.prepare<[], number>('SELECT coalesce(max(rowid),0) FROM agent_outcome').pluck().get()!
        : 0
      cancel(scope, reason, change)
      for (const { row, chat } of receivers) {
        try {
          runtime.storage.tx((writer) => {
            const count = writer
              .prepare<[string, number], number>(
                "SELECT count(*) FROM agent_outcome WHERE subject_id=? AND rowid>? AND outcome='cancelled'"
              )
              .pluck()
              .get(row.subject_id, prior)!
            const next = [ended(scope, row)]
            if (count > 0)
              next.push(count + (count === 1 ? ' Waiting Message Was Deleted' : ' Waiting Messages Were Deleted'))
            const lines = options.lines(chat)
            const variant = chooseVariant(writer, chat, 'trouble', lines)
            const body = renderCard({ moment: 'trouble', line: lines[variant]!, next })
            options.queue(writer, {
              class: 'reply',
              chatId: chat,
              forSubject: row.subject_id,
              moment: 'trouble',
              variant,
              text: { body, deadline: new Date(+runtime.now() + TEXT_TTL_MS) }
            })
          })
        } catch {
          runtime.alert('agents_delivery_stuck')
        }
      }
    })
    queueMicrotask(options.wake)
  }
}
