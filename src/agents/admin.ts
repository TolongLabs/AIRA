import { setSetting } from '../settings/settings.js'
import type { Db } from '../storage/database.js'
import { displayLabel } from './membership.js'
import { AgentError, type AgentRuntime, type AgentsAdmin, type EndAccess } from './types.js'

// Keep the selected DM stable when the same subject has several identities.
const candidates = `
  WITH active AS (
    SELECT i.subject_id, c.chat_id, coalesce(nullif(trim(c.label),''),i.display_name) AS label, c.wa_id,
      row_number() OVER (PARTITION BY i.subject_id ORDER BY
        c.chat_id IS p.dm_chat_id DESC, c.created_at, c.chat_id) AS priority
    FROM identity i JOIN chat c USING(wa_id)
    LEFT JOIN agent_person p USING(subject_id)
    WHERE c.type='dm' AND c.status='active'
  ), people AS (
    SELECT subject_id, chat_id, label, wa_id FROM active WHERE priority=1
    UNION ALL
    SELECT subject_id, NULL, NULL, NULL FROM agent_person p
    WHERE state='allowed' AND NOT EXISTS (SELECT 1 FROM active WHERE subject_id=p.subject_id)
  )`

interface Person {
  subjectId: string
  label: string | null
  allowed: number
  connections: number
  machines: number
  apps: number
  lastUsedAt: string | null
  conflicted: number
}

function listPeople(db: Db) {
  const rows = db
    .prepare<[], Person>(
      `${candidates}
    SELECT d.subject_id AS subjectId, NULLIF(trim(d.label), d.wa_id) AS label,
      p.state IS 'allowed' AS allowed, count(c.connection_id) AS connections,
      count(DISTINCT c.machine) AS machines, count(DISTINCT c.app) AS apps,
      max(c.last_used_at) AS lastUsedAt,
      EXISTS (SELECT 1 FROM agent_alias a WHERE a.subject_id=d.subject_id AND a.conflicted=1) AS conflicted
    FROM people d LEFT JOIN agent_person p USING(subject_id)
    LEFT JOIN agent_connection c ON c.subject_id=d.subject_id AND c.state='active'
    GROUP BY d.subject_id ORDER BY d.subject_id`
    )
    .all()
  return rows.map(({ label, allowed, conflicted, ...counts }) => ({
    ...counts,
    name: displayLabel(label) ?? 'Unnamed person',
    allowed: !!allowed,
    conflicted: !!conflicted
  }))
}

export function createAgentsAdmin(
  runtime: AgentRuntime,
  options: { endAccess: EndAccess; status: AgentsAdmin['status']; checkPack: (chatId: string) => void }
): AgentsAdmin {
  const { storage } = runtime
  return {
    status: options.status,
    people: () => storage.read(listPeople),
    setPerson(subjectId, change, actor) {
      storage.tx((db) => {
        // Validate before endAccess publishes an epoch that a rejected change cannot roll back.
        const person = db
          .prepare<[string], { chat_id: string | null; state: string | null }>(
            `${candidates}
          SELECT chat_id, state FROM people LEFT JOIN agent_person USING(subject_id) WHERE subject_id=?`
          )
          .get(subjectId)
        if (!person) {
          throw new AgentError('unknown_person', 'Unknown person')
        }
        const now = runtime.now()
        const at = now.toISOString()
        const previous = person.state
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

        if (change === 'allow') {
          if (!person.chat_id) throw new AgentError('unknown_person', 'No active direct chat')
          options.checkPack(person.chat_id)
          setSetting(
            storage,
            { level: 'chat', scope: person.chat_id, key: 'features.agents', value: true, actor },
            () => now
          )
          db.prepare(
            `INSERT INTO agent_person (subject_id,state,dm_chat_id,changed_by,changed_at)
            VALUES (?,'allowed',?,?,?) ON CONFLICT(subject_id) DO UPDATE SET
            state='allowed', dm_chat_id=excluded.dm_chat_id, changed_by=excluded.changed_by,
            changed_at=excluded.changed_at`
          ).run(subjectId, person.chat_id, actor, at)
          audit(db, 'allowed')
        } else if (change === 'clear_conflict') {
          db.prepare('DELETE FROM agent_alias WHERE subject_id=? AND conflicted=1').run(subjectId)
          db.prepare('DELETE FROM agent_member WHERE subject_id=?').run(subjectId)
          audit(db)
        } else if (change === 'disconnect' || change === 'remove') {
          options.endAccess({ person: subjectId }, 'operator', (writer) => {
            if (change === 'remove') {
              writer
                .prepare("UPDATE agent_person SET state='removed',changed_by=?,changed_at=? WHERE subject_id=?")
                .run(actor, at, subjectId)
            }
            audit(writer, change === 'remove' && previous ? 'removed' : previous)
          })
        }
      })
    }
  }
}
