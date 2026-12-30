import { expect, it, vi } from 'vitest'
import { createAgentsAdmin } from '../../src/agents/admin.js'
import { createMembership, resolvePerson } from '../../src/agents/membership.js'
import { AgentError } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

function setup() {
  const f = agentFixture()
  const checkPack = vi.fn((_chatId: string) => {})
  const status = () => ({
    listener: false,
    publicUrl: '',
    capabilities: null,
    adapterSeenAt: null,
    packsMissingLines: []
  })
  const outbox = { queue: vi.fn(() => 'delivery') }
  const admin = createAgentsAdmin(f.runtime, { endAccess: f.endAccess, status, checkPack, outbox })
  return { ...f, outbox, admin, checkPack, status, at: f.runtime.now().toISOString() }
}

it('checks the pack and enables the selected DM atomically while the listener is off', () => {
  const { runtime, storage, admin, checkPack, status, peer, value, at } = setup()
  runtime.config.enabled = 'off'
  storage.tx((db) => {
    db.exec("DELETE FROM agent_person WHERE subject_id='peer'")
    db.prepare("INSERT INTO agent_request VALUES ('peer',?,'pending',?,NULL)").run(peer, at)
  })
  expect(admin.status()).toEqual(status())
  const allow = () => admin.setPerson('peer', 'allow', 'site', at)
  expect(() => admin.setPerson('peer', 'allow', 'site')).toThrow('This request has changed')
  checkPack.mockImplementationOnce(() => {
    throw new Error('missing lines')
  })
  expect(allow).toThrow('missing lines')
  expect(checkPack).toHaveBeenCalledWith(peer)
  expect(value("SELECT count(*) FROM setting WHERE key='features.agents'")).toBe(0)
  expect(value("SELECT count(*) FROM setting_change WHERE key LIKE 'agents.%'")).toBe(0)
  expect(admin.people().find((p) => p.subjectId === 'peer')?.allowed).toBe(false)
  allow()
  expect(value("SELECT dm_chat_id FROM agent_person WHERE subject_id='peer'")).toBe(peer)
  expect(value("SELECT value FROM setting WHERE level='chat' AND scope=? AND key='features.agents'", peer)).toBe('true')
  expect(value("SELECT actor FROM setting_change WHERE key='agents.allow'")).toBe('site')
})

it('lists each subject once, hides native labels and counts only live machines and apps', () => {
  const { storage, admin, dm, peer, at, value } = setup()
  storage.tx((db) => {
    db.prepare("UPDATE chat SET label='Synthetic Kite' WHERE chat_id=?").run(dm)
    db.prepare('UPDATE chat SET label=wa_id WHERE chat_id=?').run(peer)
    db.prepare("INSERT INTO chat VALUES ('alternate','alternate-id','dm','Alternate','active',?)").run(at)
    db.prepare("INSERT INTO identity (wa_id,subject_id,created_at) VALUES ('alternate-id','owner',?)").run(at)
    db.prepare("INSERT INTO identity (wa_id,subject_id,created_at) VALUES ('fixture@g.us','group-only',?)").run(at)
    const add = db.prepare(
      `INSERT INTO agent_connection VALUES (?,'owner','app',?,?,'resource','active',NULL,?,?,NULL)`
    )
    add.run('second', 'test-box', 'opencode', at, at)
    add.run('third', 'other-box', 'codex', at, at)
  })
  expect(admin.people()).toEqual([
    {
      subjectId: 'owner',
      name: 'Synthetic Kite',
      allowed: true,
      connections: 3,
      machines: 2,
      apps: 2,
      lastUsedAt: at,
      conflicted: false,
      request: null
    },
    {
      subjectId: 'peer',
      name: 'Unnamed person',
      allowed: true,
      connections: 0,
      machines: 0,
      apps: 0,
      lastUsedAt: null,
      conflicted: false,
      request: null
    }
  ])
  admin.setPerson('owner', 'disconnect', 'site')
  expect(admin.people()[0]).toMatchObject({ allowed: true, connections: 0, machines: 0, apps: 0 })
  expect(value("SELECT count(*) FROM agent_connection WHERE end_reason='operator'")).toBe(3)
  expect(value('SELECT count(*) FROM agent_session')).toBe(0)
  const audit = value(
    "SELECT json_array(actor,scope,key,old_value,new_value) FROM setting_change WHERE key='agents.disconnect'"
  )
  expect(audit).toBe(JSON.stringify(['site', 'owner', 'agents.disconnect', '"allowed"', '"allowed"']))
})

it.each(['disconnect', 'remove'] as const)(
  'blocks a racing grant and session on %s in the caller transaction',
  (change) => {
    const { storage, admin, at, value } = setup()
    storage.tx((db) => {
      db.prepare(
        `INSERT INTO agent_login
      (login_id,state,client_id,redirect_uri,code_challenge,cookie_hash,machine,link_code,subject_id,
       grant_hash,created_at,expires_at)
      VALUES ('pending','issued','app','loopback','challenge',?,'box','X1YZ','owner',?,?,?)`
      ).run('a'.repeat(64), 'b'.repeat(64), at, new Date(Date.parse(at) + 60_000).toISOString())
      db.prepare("INSERT INTO agent_listing VALUES ('owner','[]','[]',?)").run(at)
      admin.setPerson('owner', change, 'site')
      expect(db.prepare("UPDATE agent_login SET state='redeemed' WHERE state='issued'").run().changes).toBe(0)
      expect(db.prepare('SELECT state,grant_hash FROM agent_login').get()).toEqual({
        state: 'expired',
        grant_hash: null
      })
      expect(db.prepare('SELECT count(*) FROM agent_listing').pluck().get()).toBe(0)
      expect(db.prepare('SELECT count(*) FROM agent_session').pluck().get()).toBe(0)
      expect(db.prepare("SELECT state FROM agent_person WHERE subject_id='owner'").pluck().get()).toBe(
        change === 'remove' ? 'removed' : 'allowed'
      )
    })
    expect(value('SELECT epoch FROM agent_state')).toBe(1)
    expect(value("SELECT state FROM agent_person WHERE subject_id='peer'")).toBe('allowed')
    expect(value('SELECT count(*) FROM setting_change WHERE key=?', 'agents.' + change)).toBe(1)
  }
)

it('rejects unknown subjects before publishing an epoch and permits removal after a DM goes inactive', () => {
  const { storage, admin, value, dm } = setup()
  storage.tx((db) => {
    db.prepare("UPDATE chat SET status='pending' WHERE chat_id=?").run(dm)
    for (const action of ['allow', 'remove', 'disconnect', 'clear_conflict'] as const) {
      expect(() => admin.setPerson('absent', action, 'site')).toThrow(
        expect.objectContaining({ code: 'unknown_person' })
      )
    }
    expect(() => admin.setPerson('owner', 'allow', 'site')).toThrow(AgentError)
  })
  expect(admin.people().some((p) => p.subjectId === 'owner')).toBe(true)
  admin.setPerson('owner', 'remove', 'site')
  expect(value('SELECT epoch FROM agent_state')).toBe(1)
  expect(admin.people().map((p) => p.subjectId)).toEqual(['peer'])
})

it('clears only the selected conflicts and requires fresh bridge evidence without moving identities', () => {
  const { admin, runtime, storage, at, group, value } = setup()
  const membership = createMembership(runtime, ['bot'])
  storage.tx((db) => {
    const alias = db.prepare('INSERT INTO agent_alias VALUES (?,?,?,?)')
    alias.run('alternate', 'owner', 1, at)
    alias.run('trusted', 'owner', 0, at)
    alias.run('other', 'peer', 1, at)
    db.prepare("INSERT INTO identity (wa_id,subject_id,created_at) VALUES ('alternate','unrelated',?)").run(at)
    db.prepare("INSERT INTO agent_group VALUES (?,'room',?)").run(group, at)
    db.prepare("INSERT INTO agent_member VALUES (?,'owner')").run(group)
  })
  expect(admin.people()[0]?.conflicted).toBe(true)
  admin.setPerson('owner', 'clear_conflict', 'site')
  expect(admin.people().map((p) => p.conflicted)).toEqual([false, true])
  expect(value("SELECT subject_id FROM identity WHERE wa_id='alternate'")).toBe('unrelated')
  expect(value("SELECT count(*) FROM agent_alias WHERE wa_id='trusted'")).toBe(1)
  expect(value("SELECT count(*) FROM setting_change WHERE key='agents.clear_conflict'")).toBe(1)
  const has = () => storage.read((db) => membership.has(db, group, 'owner', 10_000))
  expect(has()).toBe(false)
  expect(storage.read((db) => resolvePerson(runtime, db, 'alternate'))).toBeNull()
  membership.put('fixture@g.us', 'room', [{ id: 'bot' }, { id: 'alternate', alt: 'owner@lid' }])
  expect(has()).toBe(true)
})
