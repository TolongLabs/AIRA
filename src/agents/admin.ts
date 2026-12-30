import { setSetting } from '../settings/settings.js'
import type { Db } from '../storage/database.js'
import { displayLabel } from './membership.js'
import { renderSlash } from './render.js'
import { ACCESS_APPROVED, accessRequest, contested } from './requests.js'
import { AgentError, type AgentRuntime, type AgentsAdmin, type EndAccess, type Outbox, TEXT_TTL_MS } from './types.js'

// Keep the selected DM stable when the same subject has several identities.
const candidates = `
  WITH active AS (
    SELECT i.subject_id, c.chat_id, coalesce(nullif(trim(c.label),''),i.display_name) AS label, c.wa_id,
      row_number() OVER (PARTITION BY i.subject_id ORDER BY
        c.chat_id IS coalesce(r.dm_chat_id,p.dm_chat_id) DESC, c.created_at, c.chat_id) AS priority
    FROM identity i JOIN chat c USING(wa_id)
    LEFT JOIN agent_person p USING(subject_id)
    LEFT JOIN agent_request r ON r.subject_id=i.subject_id AND r.state='pending'
    WHERE c.type='dm' AND c.status='active'
  ), people AS (
    SELECT subject_id, chat_id, label, wa_id FROM active WHERE priority=1
    UNION ALL
    SELECT subject_id, NULL, NULL, NULL FROM agent_person p
    WHERE state='allowed' AND NOT EXISTS (SELECT 1 FROM active WHERE subject_id=p.subject_id)
  )`

interface Person {
  subjectId: string
  waId: string | null
  label: string | null
  allowed: number
  connections: number
  machines: number
  apps: number
  lastUsedAt: string | null
  conflicted: number
}

function listPeople(db: Db, now: Date) {
  const rows = db
    .prepare<[], Person>(
      `${candidates}
    SELECT d.subject_id AS subjectId, d.wa_id AS waId, NULLIF(trim(d.label), d.wa_id) AS label,
      p.state IS 'allowed' AS allowed, count(c.connection_id) AS connections,
      count(DISTINCT c.machine) AS machines, count(DISTINCT c.app) AS apps,
      max(c.last_used_at) AS lastUsedAt,
      EXISTS (SELECT 1 FROM agent_alias a WHERE a.subject_id=d.subject_id AND a.conflicted=1) AS conflicted
    FROM people d LEFT JOIN agent_person p USING(subject_id)
    LEFT JOIN agent_connection c ON c.subject_id=d.subject_id AND c.state='active'
    GROUP BY d.subject_id ORDER BY d.subject_id`
    )
    .all()
  const people = rows.map(({ waId, label, allowed, conflicted, ...counts }) => {
    const open = accessRequest(db, counts.subjectId, now)
    return {
      ...counts,
      name: displayLabel(label) ?? 'Unnamed person',
      allowed: !!allowed,
      // A request the bridge contradicts cannot be approved, so show why and offer to clear it.
      conflicted: !!conflicted || (open?.state === 'pending' && !!waId && contested(db, waId, counts.subjectId)),
      request: open && open.state !== 'declined' ? { state: open.state, at: open.requested_at } : null
    }
  })
  // The oldest waiting request comes first.
  const waiting = (person: (typeof people)[number]) => (person.request?.state === 'pending' ? person.request.at : '~')
  return people.sort((a, b) => (waiting(a) < waiting(b) ? -1 : waiting(a) > waiting(b) ? 1 : 0))
}

export function createAgentsAdmin(
  runtime: AgentRuntime,
  options: {
    endAccess: EndAccess
    status: AgentsAdmin['status']
    checkPack: (chatId: string) => void
    outbox: Pick<Outbox, 'queue'>
  }
): AgentsAdmin {
  const { storage } = runtime
  return {
    status: options.status,
    people: () => storage.read((db) => listPeople(db, runtime.now())),
    setPerson(subjectId, change, actor, requestedAt) {
      storage.tx((db) => {
        // Validate before endAccess publishes an epoch that a rejected change cannot roll back.
        const person = db
          .prepare<[string], { chat_id: string | null; wa_id: string | null; state: string | null }>(
            `${candidates}
          SELECT chat_id, wa_id, state FROM people LEFT JOIN agent_person USING(subject_id) WHERE subject_id=?`
          )
          .get(subjectId)
        const decision = ['allow', 'decline', 'block', 'unblock'].includes(change)
        if (!person) {
          // The only DM of someone who asked can go inactive while the owner looks at the request.
          if (decision && db.prepare('SELECT 1 FROM agent_request WHERE subject_id=?').get(subjectId))
            throw new AgentError('stale_request', 'This request has changed')
          throw new AgentError('unknown_person', 'Unknown person')
        }
        const now = runtime.now()
        const at = now.toISOString()
        const previous = person.state
        const open = accessRequest(db, subjectId, now)
        const pending = open?.state === 'pending' ? open : undefined
        const wanted = change === 'unblock' ? (open?.state === 'blocked' ? open : undefined) : pending
        // Bind the decision to the request the owner saw. Access starts only from a waiting one.
        if (
          ['allow', 'decline', 'block', 'unblock'].includes(change) &&
          (!wanted || wanted.requested_at !== requestedAt)
        )
          throw new AgentError('stale_request', 'This request has changed')
        const audit = (writer: Db, next = previous) => {
          writer
            .prepare(
              `INSERT INTO setting_change (target,actor,level,scope,key,old_value,new_value,changed_at)
            VALUES ('chat',?,NULL,?,?,?,?,?)`
            )
            .run(
              actor,
              subjectId,
              'agents.' + change,
              previous && JSON.stringify(previous),
              next && JSON.stringify(next),
              at
            )
        }

        const removeAccess = (writer: Db) =>
          writer
            .prepare("UPDATE agent_person SET state='removed',changed_by=?,changed_at=? WHERE subject_id=?")
            .run(actor, at, subjectId)

        if (change === 'allow') {
          // The candidate query puts the DM that asked first.
          const chatId = person.chat_id
          if (!chatId || pending?.dm_chat_id !== chatId) throw new AgentError('unknown_person', 'No active direct chat')
          if (contested(db, person.wa_id ?? '', subjectId))
            throw new AgentError('identity_conflict', 'The bridge ties this chat to another person')
          options.checkPack(chatId)
          setSetting(storage, { level: 'chat', scope: chatId, key: 'features.agents', value: true, actor }, () => now)
          db.prepare(
            `INSERT INTO agent_person (subject_id,state,dm_chat_id,changed_by,changed_at)
            VALUES (?,'allowed',?,?,?) ON CONFLICT(subject_id) DO UPDATE SET
            state='allowed', dm_chat_id=excluded.dm_chat_id, changed_by=excluded.changed_by,
            changed_at=excluded.changed_at`
          ).run(subjectId, chatId, actor, at)
          db.prepare('DELETE FROM agent_request WHERE subject_id=?').run(subjectId)
          audit(db, 'allowed')
          options.outbox.queue(db, {
            class: 'reply',
            chatId,
            forSubject: subjectId,
            moment: 'slash',
            reason: ACCESS_APPROVED,
            text: { body: renderSlash({ kind: 'approved' }), deadline: new Date(+now + TEXT_TTL_MS) }
          })
        } else if (change === 'decline' || change === 'block') {
          const decide = (writer: Db) =>
            writer
              .prepare('UPDATE agent_request SET state=?,decided_at=? WHERE subject_id=?')
              .run(change === 'block' ? 'blocked' : 'declined', at, subjectId)
          // Someone whose access stopped working can ask again. A block must end that access for good, silently.
          if (change === 'block' && previous === 'allowed')
            options.endAccess({ person: subjectId }, 'block', (writer) => {
              decide(writer)
              removeAccess(writer)
              audit(writer, 'removed')
            })
          else {
            decide(db)
            audit(db)
          }
        } else if (change === 'unblock') {
          db.prepare("DELETE FROM agent_request WHERE subject_id=? AND state='blocked'").run(subjectId)
          audit(db)
        } else if (change === 'clear_conflict') {
          // The bridge can also have tied this person's own id to somebody else, without a contradiction yet.
          const own = `wa_id IN (SELECT wa_id FROM identity WHERE subject_id=@subjectId)
            AND (conflicted=1 OR subject_id<>@subjectId)`
          db.prepare(
            `DELETE FROM agent_member WHERE subject_id=@subjectId
            OR subject_id IN (SELECT subject_id FROM agent_alias WHERE ${own})`
          ).run({ subjectId })
          db.prepare(`DELETE FROM agent_alias WHERE (subject_id=@subjectId AND conflicted=1) OR (${own})`).run({
            subjectId
          })
          audit(db)
        } else if (change === 'disconnect' || change === 'remove') {
          options.endAccess({ person: subjectId }, 'operator', (writer) => {
            if (change === 'remove') {
              removeAccess(writer)
            }
            audit(writer, change === 'remove' && previous ? 'removed' : previous)
          })
        }
      })
    }
  }
}
