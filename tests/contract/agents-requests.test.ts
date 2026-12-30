import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { recoverEpoch } from '../../src/agents/end-access.js'
import { createAgents } from '../../src/agents/service.js'
import { AGENT_MOMENTS, AgentError, type AgentMoment, type InboundEvent } from '../../src/agents/types.js'
import { setChatStatus } from '../../src/settings/chats.js'
import type { DeliverySettings } from '../../src/turn/deliver.js'
import { agentFixture } from '../support/agents.js'

const day = 86_400_000

/** `peer` is an active DM with no agent access. `owner` has access. */
function fixture() {
  const f = agentFixture()
  const { runtime, storage, peer } = f
  storage.tx((db) => db.exec("DELETE FROM agent_person WHERE subject_id='peer'"))
  runtime.enabledHere = (id) =>
    id === f.dm ||
    storage.read(
      (db) =>
        !!db
          .prepare("SELECT 1 FROM setting WHERE level='chat' AND scope=? AND key='features.agents' AND value='true'")
          .get(id)
    )
  let muted: DeliverySettings['muted'] = false
  const lines = Object.fromEntries(AGENT_MOMENTS.map((m) => [m, [m]])) as Record<AgentMoment, string[]>
  const agents = createAgents(runtime, {
    gatewayToken: 'test-key',
    selfIds: ['bot@lid'],
    settings: () => ({ muted }),
    lines: () => lines,
    packId: () => 'example',
    outage: () => 'Unavailable',
    packsMissingLines: () => [],
    checkPack: () => {},
    spendAllows: () => false
  })
  let turn = 0
  const send = (text: string, extra: Partial<InboundEvent> = {}) =>
    agents.service.ingress({
      chat: 'peer@lid',
      kind: 'dm',
      sender: 'peer@lid',
      mid: 'mid-' + ++turn,
      text,
      mentionsBot: false,
      provenance: 'authored',
      eventAtMs: +runtime.now(),
      ...extra
    })
  const poll = () => agents.service.poll({ send: true, mentions: true, groups: true, resolveLid: true })
  /** Delivers everything that is due and returns the texts. */
  function delivered() {
    const { chats, deliveries } = poll()
    return deliveries.flatMap(({ id }) => {
      const claim = agents.outbox.claim(id, runtime.now())
      // The adapter refuses to send to a chat the same poll did not mark.
      if (claim) expect(chats.map((c) => c.id)).toContain(claim.chat)
      if (claim) agents.outbox.ack(claim.id, claim.chat, 'confirmed', ['native-' + claim.id])
      return claim ? [claim.text] : []
    })
  }
  const person = () => agents.admin.people().find((p) => p.subjectId === 'peer')!
  const mark = () => poll().chats.find((c) => c.id === 'peer@lid')
  const asks = () => poll().requests.includes('peer@lid')
  const decide = (change: 'allow' | 'decline' | 'block' | 'unblock', at = person().request?.at) =>
    agents.admin.setPerson('peer', change, 'site', at)
  return {
    ...f,
    agents,
    asks,
    peer,
    send,
    poll,
    delivered,
    person,
    mark,
    decide,
    mute: () => (muted = { by: 'fixture', at: runtime.now().toISOString() })
  }
}
const sent = '*Invite Request Sent*\nAsk The Owner To Approve It, Then Send `/dev` Again'
const refused = '*Not Available To You Yet*\nAsk The Person Who Runs This Bot'

it('records one request, answers it and grants nothing', async () => {
  const f = fixture()
  expect(f.asks()).toBe(true)
  // No agent history here, so nothing holds this chat's quotes.
  expect(f.mark()).toBeUndefined()
  expect(await f.send('/dev')).toBe(true)
  expect(f.delivered()).toEqual([sent])
  const at = f.person().request!.at
  for (let i = 0; i < 10; i++) {
    f.advance(1000)
    await f.send(' /DEV help')
  }
  expect(f.delivered()).toEqual(Array(10).fill(sent))
  expect(f.value('SELECT count(*) FROM agent_request')).toBe(1)
  expect(f.person()).toMatchObject({ allowed: false, request: { state: 'pending', at } })
  // Nothing else from this chat reaches agents, and nothing was switched on.
  for (const text of ['link 7K4P', 'yes 7K4P', 'send K7', 'what does /dev do?']) expect(await f.send(text)).toBe(false)
  expect(f.value("SELECT count(*) FROM setting WHERE key='features.agents'")).toBe(0)
  expect(f.value("SELECT count(*) FROM agent_person WHERE subject_id='peer'")).toBe(0)
  expect(f.value("SELECT count(*) FROM turn WHERE source='agents' AND state='delivered'")).toBe(11)
})

it('answers a repeated event once', async () => {
  const f = fixture()
  await f.send('/dev', { mid: 'same' })
  await f.send('/dev', { mid: 'same' })
  expect(f.delivered()).toEqual([sent])
})

it('ignores groups, quotes, forwards, unknown and inactive chats', async () => {
  const f = fixture()
  expect(await f.send('/dev', { provenance: 'forwarded' })).toBe(false)
  expect(await f.send('/dev', { quotedMid: 'other' })).toBe(false)
  expect(await f.send('/dev', { chat: 'fixture@g.us', kind: 'group' })).toBe(false)
  expect(await f.send('/dev', { chat: 'stranger@lid', sender: 'stranger@lid' })).toBe(false)
  setChatStatus(f.storage, { chatId: f.peer, status: 'pending', actor: 'fixture' })
  expect(f.asks()).toBe(false)
  expect(await f.send('/dev')).toBe(false)
  expect(f.value('SELECT count(*) FROM agent_request')).toBe(0)
})

it('does not offer or accept requests in a muted chat or while Agents is off', async () => {
  const f = fixture()
  f.mute()
  expect(f.asks()).toBe(false)
  // The adapter can still act on the list from its last poll.
  expect(await f.send('/dev')).toBe(false)
  expect(f.value('SELECT count(*) FROM agent_request')).toBe(0)
  const g = fixture()
  g.runtime.config.enabled = 'off'
  expect(g.asks()).toBe(false)
})

it('approves the request the owner saw and tells the person once', async () => {
  const f = fixture()
  await f.send('/dev')
  f.delivered()
  expect(() => f.decide('allow', '2000-01-01T00:00:00.000Z')).toThrow(AgentError)
  expect(f.person().allowed).toBe(false)
  f.decide('allow')
  expect(f.person()).toMatchObject({ allowed: true, request: null })
  expect(f.delivered()).toEqual(['*You Can Connect Your Agent Now*\nSend `/dev`'])
  expect(f.mark()).toMatchObject({ on: true })
  expect(f.asks()).toBe(false)
  await f.send('/dev')
  expect(f.delivered()[0]).toContain('*Connect Your Coding Agent*')
  expect(() => f.decide('decline')).toThrow('This request has changed')
})

it('keeps a decline and a block silent and gives both the same later answer', async () => {
  for (const change of ['decline', 'block'] as const) {
    const f = fixture()
    await f.send('/dev')
    f.delivered()
    f.decide(change)
    expect(f.delivered()).toEqual([])
    await f.send('/dev')
    expect(f.delivered()).toEqual([refused])
    expect(f.person().request?.state).toBe(change === 'block' ? 'blocked' : undefined)
    f.advance(day)
    await f.send('/dev')
    expect(f.delivered()).toEqual([change === 'block' ? refused : sent])
    if (change === 'block') {
      f.decide('unblock')
      await f.send('/dev')
      expect(f.delivered()).toEqual([sent])
    }
  }
})

it('lets an unanswered request lapse after seven days', async () => {
  const f = fixture()
  await f.send('/dev')
  const at = f.person().request!.at
  f.advance(7 * day)
  expect(f.person().request).toBeNull()
  expect(() => f.decide('allow', at)).toThrow('This request has changed')
  await f.send('/dev')
  expect(f.person().request?.state).toBe('pending')
})

it('drops waiting requests on a restore but keeps blocks', async () => {
  const f = fixture()
  await f.send('/dev')
  f.endAccess('everything', 'restore')
  expect(f.person().request).toBeNull()
  await f.send('/dev')
  f.decide('block')
  f.endAccess('everything', 'restore')
  expect(f.person().request?.state).toBe('blocked')
})

it('accepts only the person the DM belongs to', async () => {
  const f = fixture()
  expect(await f.send('/dev', { sender: 'stranger@lid' })).toBe(false)
  expect(await f.send('/dev', { sender: 'owner@lid' })).toBe(false)
  expect(f.value('SELECT count(*) FROM agent_request')).toBe(0)
})

it('lets only the fixed answer leave a DM where Agents is off', async () => {
  const f = fixture()
  await f.send('/dev')
  f.storage.tx((db) =>
    f.agents.outbox.queue(db, {
      class: 'reply',
      chatId: f.peer,
      forSubject: 'peer',
      moment: 'slash',
      text: { body: 'PRIVATE-MACHINE', deadline: new Date(+f.runtime.now() + day) }
    })
  )
  expect(f.delivered()).toEqual([sent])
  f.advance(3600_000)
  expect(f.delivered()).toEqual([])
})

it.each(['allow', 'decline', 'block'] as const)('cancels an unsent answer on %s', async (change) => {
  const f = fixture()
  await f.send('/dev')
  const id = f.poll().deliveries[0]!.id
  const claim = f.agents.outbox.claim(id, f.runtime.now())!
  f.agents.outbox.ack(id, claim.chat, 'failed', [])
  f.decide(change)
  f.advance(10_000)
  expect(f.delivered()).toEqual(change === 'allow' ? ['*You Can Connect Your Agent Now*\nSend `/dev`'] : [])
})

it('answers and approves the right DM for a person with two', async () => {
  const f = fixture()
  const at = f.runtime.now().toISOString()
  f.storage.tx((db) => {
    db.prepare("INSERT INTO chat VALUES ('second','second@lid','dm','Second DM','active',?)").run(at)
    db.prepare("INSERT INTO identity (wa_id,subject_id,created_at) VALUES ('second@lid','peer',?)").run(at)
  })
  await f.send('/dev', { chat: 'second@lid', sender: 'second@lid' })
  await f.send('/dev')
  expect(f.delivered()).toEqual([sent, sent])
  expect(f.person().name).toBe('Second DM')
  f.decide('allow')
  expect(f.value("SELECT dm_chat_id FROM agent_person WHERE subject_id='peer'")).toBe('second')
})

it('refuses to approve a chat the bridge ties to somebody else', async () => {
  const f = fixture()
  await f.send('/dev')
  f.storage.tx((db) =>
    db.prepare("INSERT INTO agent_alias VALUES ('peer@lid','owner',0,?)").run(f.runtime.now().toISOString())
  )
  expect(() => f.decide('allow')).toThrow('ties this chat to another person')
  expect(f.person().allowed).toBe(false)
})

it('returns a DM to ordinary chat, apart from requests, when access ends', async () => {
  const f = fixture()
  await f.send('/dev')
  f.decide('allow')
  f.agents.admin.setPerson('peer', 'remove', 'site')
  expect(f.asks()).toBe(true)
  expect(f.mark()?.on ?? false).toBe(false)
  await f.send('/dev')
  expect(f.person().request?.state).toBe('pending')
})

it('applies an unblock only to the block the owner saw', async () => {
  const f = fixture()
  await f.send('/dev')
  f.decide('block')
  const old = f.person().request!.at
  f.decide('unblock')
  f.advance(1000)
  await f.send('/dev')
  f.decide('block')
  expect(() => f.decide('unblock', old)).toThrow('This request has changed')
  expect(() => f.agents.admin.setPerson('peer', 'unblock', 'site')).toThrow('This request has changed')
  expect(f.person().request?.state).toBe('blocked')
})

it('removes lapsed rows in the sweep', async () => {
  const f = fixture()
  await f.send('/dev')
  f.advance(6 * day)
  f.agents.service.sweep(f.runtime.now())
  expect(f.value('SELECT count(*) FROM agent_request')).toBe(1)
  f.advance(day)
  f.agents.service.sweep(f.runtime.now())
  expect(f.value('SELECT count(*) FROM agent_request')).toBe(0)
})

it('detects a restored database that holds only requests', () => {
  const f = agentFixture()
  f.storage.tx((db) => {
    db.exec('DELETE FROM agent_connection; DELETE FROM agent_person')
    db.prepare("INSERT INTO agent_request VALUES ('peer',?,'pending',?,NULL)").run(
      f.peer,
      f.runtime.now().toISOString()
    )
  })
  expect(f.value('SELECT epoch FROM agent_state')).toBe(0)
  rmSync(join(f.root, 'agents/epoch'))
  recoverEpoch(f.runtime, f.endAccess)
  expect(f.value('SELECT count(*) FROM agent_request')).toBe(0)
})

it('refuses to allow a blocked person before an unblock', async () => {
  const f = fixture()
  await f.send('/dev')
  f.decide('block')
  expect(() => f.agents.admin.setPerson('peer', 'allow', 'site')).toThrow('This request has changed')
  expect(() => f.decide('allow')).toThrow('This request has changed')
  expect(f.person()).toMatchObject({ allowed: false, request: { state: 'blocked' } })
})

it('consumes a retry after a lost answer, even once muted', async () => {
  const f = fixture()
  expect(await f.send('/dev', { mid: 'same' })).toBe(true)
  f.mute()
  expect(await f.send('/dev', { mid: 'same' })).toBe(true)
  expect(await f.send('/dev', { mid: 'other' })).toBe(false)
  f.runtime.config.enabled = 'off'
  expect(await f.send('/dev', { mid: 'same' })).toBe(true)
})

it('hides a request while its DM is inactive', async () => {
  const f = fixture()
  await f.send('/dev')
  const { at } = f.person().request!
  const setStatus = (status: string) =>
    f.storage.tx((db) => db.prepare("UPDATE chat SET status=? WHERE wa_id='peer@lid'").run(status))
  f.storage.tx((db) => {
    db.prepare("INSERT INTO chat VALUES ('second','second@lid','dm','Second DM','active',?)").run(at)
    db.prepare("INSERT INTO identity (wa_id,subject_id,created_at) VALUES ('second@lid','peer',?)").run(at)
  })
  setStatus('pending')
  expect(f.person()).toMatchObject({ name: 'Second DM', request: null })
  expect(() => f.decide('allow', at)).toThrow('This request has changed')
  setStatus('active')
  expect(f.person().name).not.toBe('Second DM')
  expect(f.person().request).toEqual({ state: 'pending', at })
})

it('offers a request again when access no longer works', async () => {
  const f = fixture()
  await f.send('/dev')
  f.decide('allow')
  expect(f.asks()).toBe(false)
  f.storage.tx((db) => db.exec("UPDATE setting SET value='false' WHERE key='features.agents'"))
  expect(f.asks()).toBe(true)
  await f.send('/dev')
  f.decide('allow')
  expect(f.asks()).toBe(false)
})

it('shows and clears a tie to another person', async () => {
  const f = fixture()
  await f.send('/dev')
  f.storage.tx((db) =>
    db.prepare("INSERT INTO agent_alias VALUES ('peer@lid','owner',0,?)").run(f.runtime.now().toISOString())
  )
  expect(f.person().conflicted).toBe(true)
  f.agents.admin.setPerson('peer', 'clear_conflict', 'site')
  expect(f.person().conflicted).toBe(false)
  f.decide('allow')
  expect(f.person().allowed).toBe(true)
})

it('never sends an answer to an earlier request', async () => {
  const f = fixture()
  await f.send('/dev')
  const { id } = f.poll().deliveries[0]!
  f.agents.outbox.ack(id, f.agents.outbox.claim(id, f.runtime.now())!.chat, 'failed', [])
  f.decide('block')
  f.decide('unblock')
  f.advance(1000)
  await f.send('/dev')
  f.advance(10_000)
  expect(f.delivered()).toEqual([sent])
})

it('ends access that stopped working when the person is blocked', async () => {
  const f = fixture()
  await f.send('/dev')
  f.decide('allow')
  const feature = (on: boolean) =>
    f.storage.tx((db) => db.prepare("UPDATE setting SET value=? WHERE key='features.agents'").run(String(on)))
  f.delivered()
  feature(false)
  await f.send('/dev')
  f.delivered()
  // The owner can turn Agents on again first. The block still tells the person nothing.
  feature(true)
  f.decide('block')
  expect(f.person()).toMatchObject({ allowed: false, request: { state: 'blocked' } })
  expect(f.delivered()).toEqual([])
  await f.send('/dev')
  expect(f.delivered()).toEqual(['*Not Available To You Yet*\nAsk The Person Who Runs This Bot'])
  f.decide('unblock')
  expect(f.person().allowed).toBe(false)
})

it('approves only a waiting request', async () => {
  const f = fixture()
  expect(() => f.agents.admin.setPerson('peer', 'allow', 'site')).toThrow('This request has changed')
  await f.send('/dev')
  f.decide('decline')
  expect(() => f.agents.admin.setPerson('peer', 'allow', 'site')).toThrow('This request has changed')
  expect(f.person().allowed).toBe(false)
})

it('returns /dev to ordinary chat in a muted DM whose access was removed', async () => {
  const f = fixture()
  await f.send('/dev')
  f.decide('allow')
  f.agents.admin.setPerson('peer', 'remove', 'site')
  // The approval was not sent yet, and it is no longer true.
  expect(f.delivered()).toEqual([expect.stringContaining('All Your Agents Were Disconnected')])
  f.mute()
  expect(await f.send('/dev')).toBe(false)
  expect(f.delivered()).toEqual([])
})

it('sends one approval even when an earlier one still waits', async () => {
  const f = fixture()
  await f.send('/dev')
  f.decide('allow')
  const { id } = f.poll().deliveries[0]!
  f.agents.outbox.ack(id, f.agents.outbox.claim(id, f.runtime.now())!.chat, 'failed', [])
  f.storage.tx((db) => db.exec("UPDATE setting SET value='false' WHERE key='features.agents'"))
  f.advance(1000)
  await f.send('/dev')
  f.decide('allow')
  f.advance(10_000)
  expect(f.delivered()).toEqual(['*You Can Connect Your Agent Now*\nSend `/dev`'])
})

it('treats a reply to a request answer as ordinary chat', async () => {
  const f = fixture()
  await f.send('/dev')
  const { id } = f.poll().deliveries[0]!
  const claim = f.agents.outbox.claim(id, f.runtime.now())!
  const ack = () => f.agents.outbox.ack(id, claim.chat, 'confirmed', ['native'])
  expect(ack()).toBe(true)
  // The adapter repeats an acknowledgement whose answer was lost.
  expect(ack()).toBe(true)
  expect(f.agents.outbox.quoted('peer@lid', 'native', '')).toBe('other')
  expect(f.mark()).toBeUndefined()
  // A second answer whose claim was lost does not hold the reply either.
  await f.send('/dev')
  expect(f.agents.outbox.claim(f.poll().deliveries[0]!.id, f.runtime.now())).toBeTruthy()
  expect(f.agents.outbox.quoted('peer@lid', 'native', '')).toBe('other')
})

it('reports a request as changed when its only DM went inactive', async () => {
  const f = fixture()
  await f.send('/dev')
  const { at } = f.person().request!
  f.storage.tx((db) => db.exec("UPDATE chat SET status='pending' WHERE wa_id='peer@lid'"))
  expect(() => f.decide('allow', at)).toThrow('This request has changed')
  expect(() => f.agents.admin.setPerson('peer', 'clear_conflict', 'site')).toThrow('Unknown person')
})
