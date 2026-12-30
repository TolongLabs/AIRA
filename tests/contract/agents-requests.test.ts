import { expect, it } from 'vitest'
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
    return poll().deliveries.flatMap(({ id }) => {
      const claim = agents.outbox.claim(id, runtime.now())
      if (claim) agents.outbox.ack(claim.id, claim.chat, 'confirmed', ['native-' + claim.id])
      return claim ? [claim.text] : []
    })
  }
  const person = () => agents.admin.people().find((p) => p.subjectId === 'peer')!
  const mark = () => poll().chats.find((c) => c.id === 'peer@lid')
  const decide = (change: 'allow' | 'decline' | 'block' | 'unblock', at = person().request?.at) =>
    agents.admin.setPerson('peer', change, 'site', at)
  return {
    ...f,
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
  expect(f.mark()).toMatchObject({ on: false, request: true })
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
  expect(f.mark()).toBeUndefined()
  expect(await f.send('/dev')).toBe(false)
  expect(f.value('SELECT count(*) FROM agent_request')).toBe(0)
})

it('does not offer requests in a muted chat or while Agents is off', () => {
  const f = fixture()
  f.mute()
  expect(f.mark()).toBeUndefined()
  const g = fixture()
  g.runtime.config.enabled = 'off'
  expect(g.mark()).toBeUndefined()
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
  expect(f.mark()?.request).toBeUndefined()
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
