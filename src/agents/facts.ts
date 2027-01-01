import type { Db } from '../storage/database.js'
import { allowedDm } from './membership.js'
import { problems } from './problems.js'
import { type AppSetup, renderHelp } from './render.js'
import type { Actor, AgentRuntime, AgentsService, Store } from './types.js'

const GUIDE = 'https://github.com/TolongLabs/AIRA/blob/main/docs/trd/agents.md'

export function setupCommands(publicUrl: string): AppSetup[] {
  const url = publicUrl + '/mcp'
  return [
    {
      app: 'claude-code',
      commands: [`claude mcp add --transport http aira ${url}`, 'claude mcp login aira'],
      plugin: [
        'claude plugin marketplace add TolongLabs/AIRA',
        `claude plugin install aira@aira --config public_url=${publicUrl}`
      ]
    },
    {
      app: 'codex',
      commands: [`codex mcp add aira --url ${url}`, 'codex mcp login aira'],
      guide: GUIDE + '#codex-hooks'
    },
    {
      app: 'opencode',
      commands: [`opencode mcp add aira --url ${url}`, 'opencode mcp auth aira'],
      guide: GUIDE + '#opencode-plugin'
    }
  ]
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
          return `Agents: on. This speaker shares ${count(total, 'session')} here. For private details, point them to /dev in the DM.`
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
      if (topic === 'help') return renderHelp(!!runtime.held)
      if (topic === 'setup') {
        return {
          apps: setupCommands(runtime.config.publicUrl),
          steps:
            'Run both commands for one app, in a terminal on the computer where it works. For Claude Code, use the project folder. The browser opens: name the computer and send the code it shows in this DM. Then go back to the browser, check the name and choose Finish. The Claude Code plugin commands are optional and come after that. They need macOS, Linux, or Windows with Git for Windows. Codex and OpenCode have a guide link instead: optional steps that mark a session not active on exit, for macOS and Linux.'
        }
      }
      return runtime.storage.read((db) => {
        if (actor.chatType === 'group') return topic === 'problem' ? { code: 'ask_in_dm' } : shared(db, actor)
        if (!allowed(runtime, db, actor)) return { code: 'not_allowed' }
        if (topic === 'problem') return problems(db, actor.subjectId, runtime.now())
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
