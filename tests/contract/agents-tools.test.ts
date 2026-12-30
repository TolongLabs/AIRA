import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { createFacts, setupCommands } from '../../src/agents/facts.js'
import { renderHelp, renderSlash } from '../../src/agents/render.js'
import { createStore } from '../../src/agents/store.js'
import type { AgentRuntime } from '../../src/agents/types.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const dm = { door: 'turn', subjectId: 'subject_a', chatId: 'chat_a', chatType: 'dm' } as const
const group = { ...dm, chatId: 'room_a', chatType: 'group' } as const
const at = '2031-05-01T00:00:00.000Z'
const publicUrl = 'https://fixture.invalid'

function fixture() {
  const root = tmpDir()
  const storage = tmpStorage({ dir: root })
  const runtime: AgentRuntime = {
    storage,
    root,
    config: { enabled: 'on', port: 9884, publicUrl, clientIpHeader: '', maxFileBytes: 1024, explainPerDay: 20 },
    now: () => new Date(at),
    enabledHere: (id) => id !== 'room_off',
    diskOk: () => true,
    log: () => {},
    alert: () => {}
  }
  storage.tx((db) => {
    db.prepare(
      "INSERT INTO chat(chat_id,wa_id,type,status,created_at) VALUES ('chat_a','native_a','dm','active',?)"
    ).run(at)
    db.prepare("INSERT INTO identity(wa_id,subject_id,created_at) VALUES ('native_a','subject_a',?)").run(at)
    db.prepare("INSERT INTO agent_person VALUES ('subject_a','allowed','chat_a','fixture',?)").run(at)
  })
  function connect() {
    storage.tx((db) => {
      db.prepare("INSERT INTO agent_client VALUES ('client_a','registered','codex','[]',?,?)").run(at, at)
      for (const machine of ['machine_a', 'machine_b']) {
        db.prepare(
          `INSERT INTO agent_connection VALUES
          (?, 'subject_a','client_a',?,'codex','fixture','active',NULL,?,?,NULL)`
        ).run(machine, machine, at, at)
      }
      for (const i of [1, 2, 3, 4]) {
        db.prepare('INSERT INTO agent_session VALUES (?,?,?,?,?,?,0,?,?,?)').run(
          'session_' + i,
          i === 1 ? 'machine_a' : 'machine_b',
          createHash('sha256')
            .update('client_session_' + i)
            .digest('hex'),
          'hidden_' + i,
          'project_' + i,
          i === 1 ? 'needs_you' : 'idle',
          at,
          at,
          at
        )
      }
      db.prepare("INSERT INTO agent_share VALUES ('session_1','room_b','other_label',?)").run(at)
    })
  }
  return {
    ...createFacts(
      runtime,
      createStore(runtime, () => {})
    ),
    connect,
    storage
  }
}

it('counts only the shares visible to the synthetic speaker here', () => {
  const { factsLine, lookup, storage, connect } = fixture()
  expect(factsLine(dm, false)).toBe('Agents: off in this chat.')
  expect(factsLine({ ...dm, subjectId: 'guest' }, true)).toBe(
    'Agents: on. The operator has not allowed this speaker yet.'
  )
  expect(factsLine(dm, true)).toBe('Agents: on. This speaker has connected no agent.')
  const empty = factsLine(group, true)
  expect(empty).toBe(
    'Agents: on. This speaker shares 0 sessions here. For private details, point them to /dev in the DM.'
  )
  connect()
  expect(factsLine(group, true)).toBe(empty)
  expect(lookup(group, 'sessions')).toEqual([])
  expect(factsLine(dm, true)).toBe('Agents: on. This speaker has 4 sessions on 2 machines. 1 needs them.')
  storage.tx((db) => db.prepare("INSERT INTO agent_share VALUES ('session_1','room_a','shown_a',?)").run(at))
  expect(factsLine(group, true)).toBe(
    'Agents: on. This speaker shares 1 session here. For private details, point them to /dev in the DM.'
  )
  expect(lookup(group, 'sessions')).toEqual([{ name: 'shown_a', state: 'needs_you' }])
  expect(lookup({ ...group, subjectId: 'guest' }, 'sessions')).toEqual([])
  expect(lookup(dm, 'sessions')).toContainEqual({
    number: 1,
    name: 'hidden_1',
    project: 'project_1',
    machine: 'machine_a',
    app: 'codex',
    state: 'needs_you',
    seen: at,
    shared: true
  })
})

it('grounds DM and group explanations in the same generic guide, even before setup', () => {
  const { lookup, connect } = fixture()
  expect(lookup(dm, 'help')).toBe(renderHelp())
  connect()
  expect(lookup(dm, 'help')).toBe(renderHelp())
  expect(lookup(group, 'help')).toBe(renderHelp())
  expect(lookup({ ...group, chatId: 'room_off' }, 'help')).toEqual({ code: 'off_here' })
})

it('keeps synthetic failures in the DM and excludes quota events', () => {
  const { storage, lookup, connect } = fixture()
  connect()
  storage.tx((db) => {
    const record = db.prepare('INSERT INTO agent_event VALUES (?,?,?)')
    for (const code of ['not_connected', 'expired', 'status_only', 'text_gone', 'link_block'])
      record.run(dm.subjectId, code, at)
    record.run('subject_b', 'delivery_unknown', at)
    db.prepare(
      "UPDATE agent_connection SET state='ended', ended_at=?, end_reason='user' WHERE machine='machine_a'"
    ).run(at)
    record.run(dm.subjectId, 'disconnected', at)
  })
  expect(lookup(dm, 'problem')).toEqual([
    { code: 'disconnected', at, by: 'user' },
    { code: 'text_gone', at },
    { code: 'status_only', at }
  ])
  expect(lookup(group, 'problem')).toEqual({ code: 'ask_in_dm' })
  expect(lookup({ ...group, chatId: 'room_off' }, 'problem')).toEqual({ code: 'off_here' })
  expect(lookup(dm, 'setup')).toMatchObject({ apps: setupCommands(publicUrl) })
  expect(setupCommands(publicUrl).map((setup) => setup.app)).toEqual(['claude-code', 'codex', 'opencode'])
  for (const { commands } of setupCommands(publicUrl)) expect(commands[0]).toContain('https://fixture.invalid/mcp')
  expect(setupCommands(publicUrl).map((setup) => setup.plugin)).toEqual([
    [
      'claude plugin marketplace add TolongLabs/AIRA',
      'claude plugin install aira@aira --config public_url=https://fixture.invalid'
    ],
    undefined,
    undefined
  ])
  const guide = renderSlash({ kind: 'setup', apps: setupCommands('https://' + 'a'.repeat(240) + '.invalid') })
  expect(guide.length).toBeLessThanOrEqual(3900)
  expect(guide.indexOf('claude mcp login aira')).toBeLessThan(guide.indexOf('claude plugin install'))
})
