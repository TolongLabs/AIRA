import { expect, it, vi } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createIngress } from '../../src/agents/ingress.js'
import { createMembership } from '../../src/agents/membership.js'
import { createAgents } from '../../src/agents/service.js'
import { AGENT_MOMENTS, type AgentMoment, type InboundEvent } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

function setup() {
  const f = agentFixture()
  const queue = vi.fn(() => 'queued')
  const commands = vi.fn(() => true)
  const reply = vi.fn(() => true)
  const wake = vi.fn()
  const authority = createAuthority(f.runtime, createMembership(f.runtime, []))
  const receive = createIngress(f.runtime, {
    authority,
    commands,
    reply,
    wake,
    muted: () => false,
    outbox: { queue },
    explain: async () => 'gone'
  })
  const send = (event: Partial<InboundEvent> = {}) =>
    receive({
      kind: 'dm',
      chat: 'owner@lid',
      sender: 'owner@lid',
      provenance: 'authored',
      mid: 'one',
      text: '/dev',
      mentionsBot: false,
      ...event
    })
  f.storage.tx((db) => {
    for (const chat of [f.dm, f.group])
      db.prepare("INSERT INTO agent_native VALUES (?, 'card',?,NULL,'finished','owner',?,NULL)").run(
        chat,
        f.session,
        f.runtime.now().toISOString()
      )
  })
  return { ...f, queue, commands, reply, wake, send }
}

it('deduplicates a taken message before any action and keeps one text-free command record', async () => {
  const f = setup()
  const event = { quotedMid: 'card', text: 'private fixture answer' }
  await Promise.all([f.send(event), f.send(event)])
  expect(f.reply).toHaveBeenCalledOnce()
  expect(f.commands).not.toHaveBeenCalled()
  expect(
    f.value(
      "SELECT count(*) FROM turn WHERE kind='command' AND source='agents' AND state='delivered' AND request_chars=?",
      String(event.text.length)
    )
  ).toBe(1)
  for (const table of ['session_message', 'inbound_message', 'failure_diagnostics', 'group_context'])
    expect(f.value('SELECT count(*) FROM ' + table)).toBe(0)
})

it('refuses non-authored replies and unknown quotes, including commands that look valid', async () => {
  const f = setup()
  await f.send({ quotedMid: 'card', text: 'send K7', provenance: 'forwarded' })
  expect(f.queue).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ moment: 'trouble', reason: 'type' })
  )
  await f.send({ mid: 'two', quotedMid: 'lost', text: 'send K7' })
  expect(f.queue).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ moment: 'gone' }))
  expect(f.reply).not.toHaveBeenCalled()
  expect(f.commands).not.toHaveBeenCalled()
})

it('never replies to a group bystander unless mentioned, and refuses a DM identity mismatch', async () => {
  const f = setup()
  const group = { kind: 'group' as const, chat: 'fixture@g.us', quotedMid: 'card', sender: 'peer@lid', text: 'nice' }
  await f.send(group)
  expect(f.queue).not.toHaveBeenCalled()
  await f.send({ ...group, mid: 'two', mentionsBot: true })
  expect(f.queue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ moment: 'notOwner' }))
  await f.send({ mid: 'three', sender: 'peer@lid', text: 'link 5AA2' })
  expect(f.reply).not.toHaveBeenCalled()
  expect(f.commands).not.toHaveBeenCalled()
})

it('rolls back a failed command without retaining the detail or repeating the mutation', async () => {
  const f = setup()
  f.commands.mockImplementation(() => {
    f.storage.tx((db) => db.exec('DELETE FROM agent_native'))
    throw new Error('private fixture detail')
  })
  await f.send()
  await f.send()
  expect(f.value('SELECT count(*) FROM agent_native')).toBe(2)
  expect(f.commands).toHaveBeenCalledOnce()
  expect(f.value('SELECT state FROM turn')).toBe('failed')
  expect(f.value('SELECT count(*) FROM failure_diagnostics')).toBe(0)
  expect(f.queue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ moment: 'slash' }))
  expect(JSON.stringify(vi.mocked(f.runtime.log).mock.calls)).not.toContain('private fixture detail')
})

it('has no effects while disabled', async () => {
  const f = setup()
  f.runtime.config.enabled = 'off'
  expect(await f.send({ quotedMid: 'card' })).toBe(false)
  expect(f.value('SELECT count(*) FROM agent_inbound')).toBe(0)
  expect(f.value('SELECT count(*) FROM turn')).toBe(0)
  expect(f.queue).not.toHaveBeenCalled()
})

it('silently consumes an unmentioned reply by another member even when forwarded or transcribed', async () => {
  const f = setup()
  for (const provenance of ['forwarded', 'transcript', 'unknown'] as const)
    await f.send({
      mid: provenance,
      kind: 'group',
      chat: 'fixture@g.us',
      sender: 'peer@lid',
      quotedMid: 'card',
      text: 'hello',
      provenance,
      mentionsBot: false
    })
  expect(f.queue).not.toHaveBeenCalled()
  expect(f.reply).not.toHaveBeenCalled()
  f.commands.mockReturnValue(false)
  await f.send({ mid: 'guest', kind: 'group', chat: 'fixture@g.us', sender: 'guest@lid', text: 'send K7' })
  expect(f.queue).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ moment: 'notOwner' }))
})

// Spelled out, so that a moment dropped from NOTICES fails here.
const notices = ['slash', 'connected', 'cancelled', 'notAllowed', 'notOwner', 'gone', 'trouble', 'connect']

function real() {
  const f = agentFixture()
  const lines = Object.fromEntries(AGENT_MOMENTS.map((m) => [m, ['Fixture line.']])) as Record<AgentMoment, string[]>
  const agents = createAgents(f.runtime, {
    gatewayToken: 'fixture',
    selfIds: ['self@lid'],
    lines: () => lines,
    settings: () => ({ muted: false }),
    packId: () => 'test',
    outage: () => 'outage',
    checkPack: () => {},
    packsMissingLines: () => [],
    spendAllows: () => false
  })
  let seq = 0
  const send = (text: string, event: Partial<InboundEvent> = {}) =>
    agents.service.ingress({
      kind: 'dm',
      chat: 'owner@lid',
      sender: 'owner@lid',
      provenance: 'authored',
      mid: 'real-' + ++seq,
      text,
      eventAtMs: +f.runtime.now(),
      mentionsBot: false,
      ...event
    })
  const login = () =>
    f.storage.tx((db) => {
      db.exec('DELETE FROM agent_login')
      db.prepare(
        `INSERT INTO agent_login(login_id,state,client_id,redirect_uri,resource,code_challenge,
        cookie_hash,machine,link_code,created_at,expires_at)
        VALUES('synthetic','coded','app','fixture',?,'fixture',?,'test-box','7K4P',?,?)`
      ).run(
        f.runtime.config.publicUrl + '/mcp',
        'a'.repeat(64),
        f.runtime.now().toISOString(),
        new Date(+f.runtime.now() + 600000).toISOString()
      )
    })
  const moment = () => f.value('SELECT moment FROM agent_outbox ORDER BY rowid DESC LIMIT 1')
  return { ...f, ...agents, send, login, moment }
}

it('runs commands and codes sent as a reply to any notice, once per message', async () => {
  const f = real()
  for (const name of notices) {
    f.storage.tx((db) =>
      db
        .prepare("INSERT INTO agent_native VALUES (?,?,NULL,NULL,?,'owner',?,NULL)")
        .run(f.dm, name, name, f.runtime.now().toISOString())
    )
    const before = Number(f.value('SELECT count(*) FROM agent_outbox'))
    expect(await f.send('/dev help', { quotedMid: name, mid: name })).toBe(true)
    expect(await f.send('/dev help', { quotedMid: name, mid: name })).toBe(true)
    expect(f.value('SELECT count(*) FROM agent_outbox'), name).toBe(before + 1)
    expect(f.moment(), name).toBe('slash')
    f.login()
    await f.send('link 7K4P', { quotedMid: name })
    expect(f.value('SELECT state FROM agent_login'), name).toBe('claimed')
    await f.send('send K7', { quotedMid: name })
    expect(f.moment(), name).toBe('gone')
    await f.send('just chatting', { quotedMid: name })
    expect(f.moment(), name).toBe('gone')
  }
  expect(f.value('SELECT count(*) FROM agent_message')).toBe(0)
})

it.each(['link\u00a07K4P', '\ufefflink\u20037K4P', '*link* `7K4P`'])(
  'runs an unquoted %j from an older adapter as a sign-in, never as an answer',
  async (text) => {
    const f = real()
    f.service.ask(f.actor, { ...f.caller, question: 'Tea or coffee?' })
    const id = f.service.poll({ send: true, mentions: false, groups: false, resolveLid: false }).deliveries[0]!.id
    const card = f.outbox.claim(id, f.runtime.now())!
    f.outbox.ack(id, card.chat, 'confirmed', ['asked'])
    f.advance(1000)
    f.login()
    expect(await f.send(text, { approvalOnly: true })).toBe(true)
    expect(f.value('SELECT state FROM agent_login')).toBe('claimed')
    expect(f.value('SELECT count(*) FROM agent_draft')).toBe(0)
  }
)

it.each(['send\u00a0K7', 'yes ab2d', '@123 link 7K4P', '/dev help'])(
  'never answers an offered %j as ordinary chat, and says what happened',
  async (text) => {
    const f = real()
    const answer = await f.gateway('ingress', {
      kind: 'dm',
      chat: 'owner@lid',
      sender: 'owner@lid',
      provenance: 'authored',
      mid: 'offered',
      text,
      mentionsBot: false,
      approvalOnly: true
    })
    expect(answer).toEqual({ accepted: true })
    expect(f.value('SELECT count(*) FROM agent_outbox')).toBe(1)
  }
)

it('refuses an edit that is a code and keeps the draft', async () => {
  const f = real()
  const caps = { send: true, mentions: false, groups: false, resolveLid: false }
  const flush = (mid: string) => {
    for (const { id } of f.service.poll(caps).deliveries) {
      const card = f.outbox.claim(id, f.runtime.now())
      if (card) f.outbox.ack(id, card.chat, 'confirmed', [mid])
    }
    f.advance(1000)
  }
  f.service.ask(f.actor, { ...f.caller, question: 'Tea or coffee?' })
  flush('asked')
  await f.send('water', { approvalOnly: true })
  flush('offer')
  const draft = f.value("SELECT draft_id FROM agent_draft WHERE state='open'")
  await f.send('edit: send K7', { quotedMid: 'offer' })
  expect(f.moment()).toBe('trouble')
  expect(f.value("SELECT draft_id FROM agent_draft WHERE state='open'")).toBe(draft)
  await f.send('yes', { quotedMid: 'offer' })
  expect(f.value("SELECT kind FROM agent_message WHERE kind<>'question'")).toBe('answer')
  expect(
    f.spool.read(String(f.value("SELECT message_id FROM agent_message WHERE kind='answer'")), f.runtime.now())
  ).toBe('water')
})
