import { vi } from 'vitest'
import { createEndAccess, recoverEpoch } from '../../src/agents/end-access.js'
import { createSpool } from '../../src/agents/spool.js'
import { createStore } from '../../src/agents/store.js'
import type { Actor, AgentRuntime } from '../../src/agents/types.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { tmpDir, tmpStorage } from './tmp.js'

/** Synthetic author, peer, group and owned session. The fixture never opens a socket. */
export function agentFixture() {
  let time = Date.UTC(2031, 3, 1, 1)
  const root = tmpDir('aira-sessions-')
  const storage = tmpStorage({ dir: root })
  const runtime: AgentRuntime = {
    storage,
    root,
    now: () => new Date(time),
    diskOk: () => true,
    enabledHere: () => true,
    log: vi.fn(),
    alert: vi.fn(),
    config: {
      enabled: 'on',
      port: 9884,
      publicUrl: 'https://fixture.invalid',
      clientIpHeader: '',
      maxFileBytes: 5242880,
      explainPerDay: 20
    }
  }
  const spool = createSpool(runtime)
  const endAccess = createEndAccess(runtime, spool)
  recoverEpoch(runtime, endAccess)
  const store = createStore(runtime, endAccess)
  const at = runtime.now().toISOString()
  const chat = (waId: string, type: 'dm' | 'group') => {
    const { chatId } = ensureChat(storage, { waId, type })
    setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' })
    return chatId
  }
  const dm = chat('owner@lid', 'dm')
  const peer = chat('peer@lid', 'dm')
  const group = chat('fixture@g.us', 'group')
  const clientSessionId = 'fixture-session'
  const actor: Actor = { door: 'mcp', subjectId: 'owner', connectionId: 'machine', app: 'codex' }
  const session = storage.tx((db) => {
    for (const [subject, id] of [
      ['owner', dm],
      ['peer', peer]
    ] as const) {
      db.prepare('INSERT INTO identity (wa_id,subject_id,created_at) VALUES (?,?,?)').run(subject + '@lid', subject, at)
      db.prepare("INSERT INTO agent_person VALUES (?,'allowed',?,'fixture',?)").run(subject, id, at)
    }
    db.prepare("INSERT INTO agent_client VALUES ('app','registered','codex','[]',?,?)").run(at, at)
    db.prepare(
      "INSERT INTO agent_connection VALUES ('machine','owner','app','test-box','codex',?,'active',NULL,?,?,NULL)"
    ).run(runtime.config.publicUrl + '/mcp', at, at)
    return store.checkIn(db, 'machine', { clientSessionId, name: 'fixture run', project: 'test' }).id
  })
  return {
    root,
    runtime,
    storage,
    spool,
    store,
    endAccess,
    dm,
    peer,
    group,
    session,
    actor,
    caller: { session, clientSessionId },
    advance: (ms: number) => {
      time += ms
    },
    value: (sql: string, ...values: string[]) =>
      storage.read((db) =>
        db
          .prepare(sql)
          .pluck()
          .get(...values)
      )
  }
}
