import { describe, expect, it } from 'vitest'
import { createAgents } from '../../src/agents/service.js'
import { AGENT_MOMENTS, type AgentMoment } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

const capabilities = { send: true, mentions: true, groups: false, resolveLid: false }
const lines = Object.fromEntries(AGENT_MOMENTS.map((key) => [key, ['voice ' + key]])) as Record<AgentMoment, string[]>

function setup(enabled = true) {
  const f = agentFixture()
  if (!enabled) f.runtime.config.enabled = 'off'
  const voices = { ...lines }
  const options = {
    gatewayToken: 'fixture',
    selfIds: ['self@lid'],
    lines: () => voices,
    settings: () => ({ muted: false as const }),
    packId: () => 'test',
    outage: () => 'outage',
    checkPack: () => {},
    packsMissingLines: () => [],
    spendAllows: () => false
  } as const
  return { ...f, options, ...createAgents(f.runtime, options) }
}

describe('shared agent service', () => {
  it('marks enabled chats, records capabilities and renews member proof without a poll storm', () => {
    const f = setup()
    const { poll, sweep } = f.service
    const response = poll(capabilities)
    expect(response.members).toEqual(['fixture@g.us'])
    expect(response.chats).toContainEqual({ id: 'owner@lid', on: true, outage: 'outage' })
    expect(poll(capabilities).members).toEqual([])
    expect(f.admin.status()).toMatchObject({
      capabilities,
      adapterSeenAt: f.runtime.now().toISOString(),
      listener: false
    })
    expect(f.membership.put('fixture@g.us', 'Room', [{ id: 'owner@lid' }, { id: 'self@lid' }])).toBe(true)
    f.advance(121000)
    sweep(f.runtime.now())
    expect(f.runtime.alert).toHaveBeenCalledWith('agents_adapter_silent')
    expect(poll(capabilities).members).toEqual([])
    f.advance(180000)
    expect(poll(capabilities).members).toEqual(['fixture@g.us'])
  })
  it('a forced disconnect cancels first, leaves a single reply and ends the open wait', async () => {
    const f = setup()
    f.options.lines().trouble = ['First voice', 'Second voice']
    f.storage.tx((db) => {
      const id = f.outbox.queue(db, { class: 'reply', chatId: f.dm, forSubject: 'owner', moment: 'trouble' })
      db.prepare("UPDATE agent_outbox SET state='confirmed',variant=0,finished_at=? WHERE delivery_id=?").run(
        f.runtime.now().toISOString(),
        id
      )
    })
    const waiting = f.service.reserve(
      f.actor,
      { ...f.caller, call: 'wait', seconds: 6, resend: false },
      new AbortController().signal
    )
    f.service.ask(f.actor, { ...f.caller, question: 'private test question' })
    f.admin.setPerson('owner', 'disconnect', 'operator')
    await expect(waiting).resolves.toEqual([])
    const { deliveries } = f.service.poll(capabilities)
    expect(deliveries).toHaveLength(1)
    const reply = f.outbox.claim(deliveries[0]!.id, f.runtime.now())
    expect(reply?.text).toContain('Disconnected')
    expect(reply?.text).toContain('Second voice')
    expect(reply?.text).not.toContain('private test question')
    expect(f.value('SELECT count(*) FROM agent_session')).toBe(0)
  })
  it('leaves shares intact on missing proof, but retracts a share on departure', () => {
    const f = setup()
    f.storage.tx((db) =>
      db
        .prepare('INSERT INTO agent_share VALUES (?,?,?,?)')
        .run(f.session, f.group, 'shared', f.runtime.now().toISOString())
    )
    f.membership.put('fixture@g.us', 'Room', [{ id: 'owner@lid' }, { id: 'self@lid' }])
    expect(f.membership.put('fixture@g.us', 'Room', [])).toBe(false)
    expect(f.value('SELECT count(*) FROM agent_share')).toBe(1)
    f.membership.put('fixture@g.us', 'Room', [{ id: 'self@lid' }, { id: 'peer@lid' }])
    expect(f.value('SELECT count(*) FROM agent_share')).toBe(0)
    const { deliveries } = f.service.poll(capabilities)
    expect(deliveries).toHaveLength(1)
    expect(f.outbox.claim(deliveries[0]!.id, f.runtime.now())?.chat).toBe('owner@lid')
  })
  it('asks for unquoted answers only while a question can take one', () => {
    const f = setup()
    const marked = () => f.service.poll(capabilities).chats.find((c) => c.id === 'owner@lid')?.approval
    f.service.ask(f.actor, { ...f.caller, question: 'Tea or coffee?' })
    // The poll that hands out the card already asks, or a quick answer would be missed.
    const { deliveries, chats } = f.service.poll(capabilities)
    expect(chats.find((c) => c.id === 'owner@lid')?.approval).toBe(true)
    const id = deliveries[0]!.id
    const claim = f.outbox.claim(id, f.runtime.now())!
    f.outbox.ack(id, claim.chat, 'confirmed', ['asked'])
    expect(marked()).toBe(true)
    f.service.report(f.actor, { ...f.caller, outcome: 'finished', text: 'done' })
    expect(marked()).toBeUndefined()
  })
  it('marks a waiting question only while its card is due, claimed or confirmed', () => {
    const f = setup()
    const marked = () => f.service.poll(capabilities).chats.find((c) => c.id === 'owner@lid')?.approval
    f.service.ask(f.actor, { ...f.caller, question: 'Tea or coffee?' })
    const later = new Date(+f.runtime.now() + 60000).toISOString()
    f.storage.tx((db) => db.prepare('UPDATE agent_outbox SET not_before=?').run(later))
    expect(f.service.poll(capabilities)).toMatchObject({ deliveries: [] })
    expect(marked()).toBeUndefined()
    f.advance(60000)
    const id = f.service.poll(capabilities).deliveries[0]!.id
    f.outbox.claim(id, f.runtime.now())
    expect(f.service.poll(capabilities)).toMatchObject({ deliveries: [] })
    expect(marked()).toBe(true)
  })
  it('off opens no listener, keeps marks for sent cards and cancels unsent ones on restart', () => {
    const f = setup()
    f.service.report(f.actor, { ...f.caller, outcome: 'finished', text: 'done' })
    const [{ id }] = f.service.poll(capabilities).deliveries as [{ id: string }]
    const claim = f.outbox.claim(id, f.runtime.now())!
    expect(f.outbox.ack(id, claim.chat, 'confirmed', ['sent'])).toBe(true)
    f.service.ask(f.actor, { ...f.caller, question: 'never delivered' })
    f.service.shutdown()
    f.runtime.config.enabled = 'off'
    const off = createAgents(f.runtime, f.options)
    expect(off.listener).toBeUndefined()
    expect(off.service.poll(capabilities)).toEqual({
      deliveries: [],
      members: [],
      chats: [{ id: 'owner@lid', on: false, outage: 'outage' }],
      requests: []
    })
    expect(f.value("SELECT count(*) FROM agent_outbox WHERE state='pending'")).toBe(0)
    expect(off.outbox.quoted('owner@lid', 'sent', '')).toBe('agent')
  })
})
