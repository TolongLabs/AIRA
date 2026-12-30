import { expect, it, vi } from 'vitest'
import { createAuthority } from '../../src/agents/authority.js'
import { createIngress } from '../../src/agents/ingress.js'
import { createMembership } from '../../src/agents/membership.js'
import type { InboundEvent } from '../../src/agents/types.js'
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
