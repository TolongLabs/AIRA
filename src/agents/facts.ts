import type { Db } from '../storage/database.js'
import { allowedDm } from './membership.js'
import type { Actor, AgentRuntime, AgentsService, Store } from './types.js'

export function setupCommands(publicUrl: string): [string, string] {
  return [`claude mcp add --transport http aira ${publicUrl}/mcp`, 'claude mcp login aira']
}

const failures = [
  'off_here',
  'not_allowed',
  'not_connected',
  'disconnected',
  'never_checked_in',
  'expired',
  'code_expired',
  'text_gone',
  'delivery_unknown',
  'status_only'
]

function problems(db: Db, subjectId: string) {
  const events = db
    .prepare<string[], { code: string; at: string }>(
      `SELECT kind AS code, at FROM agent_event
     WHERE subject_id=? AND kind IN (${failures.map(() => '?').join(',')})
     ORDER BY at DESC, rowid DESC LIMIT 3`
    )
    .all(subjectId, ...failures)
  return events.map((event) => {
    if (event.code !== 'disconnected') return event
    // There is no connection id on events. Attribute only an unambiguous end at the same instant.
    const end = db
      .prepare<[string, string], { by: string }>(
        `SELECT min(end_reason) AS "by" FROM agent_connection
       WHERE subject_id=? AND ended_at=? HAVING count(DISTINCT end_reason)=1`
      )
      .get(subjectId, event.at)
    return { ...event, ...end }
  })
}

type Speaker = Exclude<Actor, { door: 'mcp' }>

function allowed(runtime: AgentRuntime, db: Db, actor: Speaker) {
  const dm = allowedDm(runtime, db, actor.subjectId)
  return dm !== null && (actor.chatType === 'group' || actor.chatId === dm)
}

function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

export function createFacts(runtime: AgentRuntime, store: Store): Pick<AgentsService, 'factsLine' | 'lookup'> {
  function shared(db: Db, actor: Speaker) {
    if (!allowed(runtime, db, actor)) return []
    return store.sessions(db, { subjectId: actor.subjectId, sharedIn: actor.chatId }).flatMap((row) => {
      const share = row.shares.find((item) => item.chatId === actor.chatId)
      return share ? [{ name: share.shownName, state: row.state }] : []
    })
  }

  return {
    factsLine(actor, enabledHere) {
      if (
        !enabledHere ||
        actor.door === 'mcp' ||
        runtime.config.enabled === 'off' ||
        !runtime.enabledHere(actor.chatId)
      )
        return 'Agents: off in this chat.'
      return runtime.storage.read((db) => {
        if (actor.chatType === 'group') {
          const total = shared(db, actor).length
          return `Agents: on. This speaker shares ${count(total, 'session')} here. For anything else about their agents, point them to /dev in the DM.`
        }
        if (!allowed(runtime, db, actor)) return 'Agents: on. The operator has not allowed this speaker yet.'
        const rows = store.sessions(db, { subjectId: actor.subjectId })
        const machines = db
          .prepare("SELECT count(DISTINCT machine) FROM agent_connection WHERE subject_id=? AND state='active'")
          .pluck()
          .get(actor.subjectId) as number
        if (!machines) return 'Agents: on. This speaker has connected no agent.'
        const needs = rows.filter((row) => row.state === 'needs_you').length
        return `Agents: on. This speaker has ${count(rows.length, 'session')} on ${count(machines, 'machine')}. ${needs} need${needs === 1 ? 's' : ''} them.`
      })
    },
    lookup(actor, topic) {
      if (actor.door === 'mcp' || runtime.config.enabled === 'off' || !runtime.enabledHere(actor.chatId))
        return { code: 'off_here' }
      if (topic === 'setup') {
        return {
          commands: setupCommands(runtime.config.publicUrl),
          steps:
            'In one project run both commands. Follow the browser steps in your DM, check the name and choose Finish.'
        }
      }
      return runtime.storage.read((db) => {
        if (actor.chatType === 'group') return topic === 'problem' ? { code: 'ask_in_dm' } : shared(db, actor)
        if (!allowed(runtime, db, actor)) return { code: 'not_allowed' }
        if (topic === 'problem') return problems(db, actor.subjectId)
        return store.sessions(db, { subjectId: actor.subjectId }).map((row, index) => ({
          number: index + 1,
          name: row.name,
          project: row.project,
          machine: row.machine,
          app: row.app,
          state: row.state,
          seen: row.lastSeenAt,
          shared: row.shares.length > 0
        }))
      })
    }
  }
}
