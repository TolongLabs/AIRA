import type { Db } from '../storage/database.js'
import type { AgentRuntime, Membership } from './types.js'

export function displayLabel(label: string | null) {
  const value = label?.trim()
  return value && !/@|(?:\p{Nd}[\s()+.-]*){7}|\p{C}/u.test(value) ? value : null
}

export function allowedDm(runtime: AgentRuntime, db: Db, subject: string): string | null {
  const dm = db
    .prepare<[string], { chat_id: string }>(
      `
    SELECT c.chat_id FROM agent_person p JOIN chat c ON c.chat_id=p.dm_chat_id
    JOIN identity i ON i.wa_id=c.wa_id AND i.subject_id=p.subject_id
    WHERE p.subject_id=? AND p.state='allowed' AND c.type='dm' AND c.status='active'
      AND NOT EXISTS (SELECT 1 FROM agent_alias a WHERE a.wa_id=c.wa_id
        AND (a.conflicted=1 OR a.subject_id<>p.subject_id))`
    )
    .get(subject)
  return dm && runtime.enabledHere(dm.chat_id) ? dm.chat_id : null
}

function binding(db: Db, id: string) {
  return db
    .prepare<[string], { direct: string | null; alias: string | null; conflicted: number | null }>(
      `
    SELECT p.subject_id AS direct, a.subject_id AS alias, a.conflicted
    FROM (SELECT ? AS wa_id) w LEFT JOIN identity i USING(wa_id)
    LEFT JOIN agent_person p ON p.subject_id=i.subject_id
    LEFT JOIN agent_alias a USING(wa_id)`
    )
    .get(id)
}

export function resolvePerson(runtime: AgentRuntime, db: Db, id: string): string | null {
  const row = binding(db, id)
  if (!row || row.conflicted || (row.direct && row.alias && row.direct !== row.alias)) return null
  const subject = row.alias ?? row.direct
  return subject && allowedDm(runtime, db, subject) ? subject : null
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[^\s\p{Cc}]+$/u.test(id)
}

// Only the bridge can pair ids. Never move the core identity for a group speaker.
function recordPair(runtime: AgentRuntime, db: Db, id: string, alt: string, at: string) {
  const left = binding(db, id)
  const right = binding(db, alt)
  if (!left || !right || left.conflicted || right.conflicted) return
  const record = db.prepare(`INSERT INTO agent_alias VALUES (?,?,?,?)
    ON CONFLICT(wa_id) DO UPDATE SET seen_at=excluded.seen_at,
    conflicted=conflicted OR excluded.conflicted OR subject_id<>excluded.subject_id`)
  function learn(alias: string, direct: string | null, prior: NonNullable<typeof left>) {
    // A new pairing can contradict an old one even if the new DM is not allowed.
    if (prior.alias && prior.alias !== direct) {
      db.prepare('UPDATE agent_alias SET conflicted=1, seen_at=? WHERE wa_id=?').run(at, alias)
      db.prepare('DELETE FROM agent_member WHERE subject_id=?').run(prior.alias)
      return
    }
    if (!direct || !allowedDm(runtime, db, direct)) return
    const conflict = prior.direct !== null && prior.direct !== direct
    record.run(alias, direct, Number(conflict), at)
    // Cached member rows carry no source id. Drop stale proof across groups on a conflict.
    if (conflict) db.prepare('DELETE FROM agent_member WHERE subject_id IN (?,?)').run(direct, prior.direct)
  }
  learn(id, right.direct, left)
  learn(alt, left.direct, right)
}

export function createMembership(runtime: AgentRuntime, selfIds: readonly string[]): Membership {
  const self = new Set(selfIds.filter(validId))
  return {
    put(chat, name, people) {
      return runtime.storage.tx((db) => {
        const group = db
          .prepare<[string], { chat_id: string; status: string }>(
            "SELECT chat_id,status FROM chat WHERE wa_id=? AND type='group'"
          )
          .get(chat)
        if (!group) return false
        const key = group.chat_id
        db.prepare('DELETE FROM agent_group WHERE chat_id=?').run(key)
        if (
          group.status !== 'active' ||
          !runtime.enabledHere(key) ||
          !Array.isArray(people) ||
          !people.length ||
          !people.every((p) => validId(p?.id) && (p.alt === undefined || validId(p.alt)))
        )
          return false

        const at = runtime.now().toISOString()
        const participants = people.filter((p) => !self.has(p.id) && !(p.alt && self.has(p.alt)))
        if (participants.length === people.length) return false
        for (const p of participants) {
          if (p.alt && p.alt !== p.id) recordPair(runtime, db, p.id, p.alt, at)
        }
        db.prepare('INSERT INTO agent_group VALUES (?,?,?)').run(key, name, at)
        const add = db.prepare('INSERT OR IGNORE INTO agent_member VALUES (?,?)')
        for (const { id, alt } of participants) {
          const subject = resolvePerson(runtime, db, id)
          if (subject && (!alt || resolvePerson(runtime, db, alt) === subject)) add.run(key, subject)
        }
        return true
      })
    },
    has(db, chat, subject, maxAgeMs) {
      const group = db
        .prepare<[string], { checked_at: string }>(
          `
        SELECT checked_at FROM agent_group JOIN chat USING(chat_id)
        WHERE chat_id=? AND type='group' AND status='active'`
        )
        .get(chat)
      if (!group || !runtime.enabledHere(chat) || !self.size) return null
      const age = runtime.now().getTime() - Date.parse(group.checked_at)
      if (!(age >= 0 && age < maxAgeMs)) return null
      return (
        !!allowedDm(runtime, db, subject) &&
        !!db.prepare('SELECT 1 FROM agent_member WHERE chat_id=? AND subject_id=?').get(chat, subject)
      )
    }
  }
}
