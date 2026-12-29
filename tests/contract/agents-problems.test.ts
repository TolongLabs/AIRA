import { expect, it } from 'vitest'
import { createAgents } from '../../src/agents/service.js'
import { AGENT_MOMENTS, type AgentMoment, type InboundEvent } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

function fixture() {
  const f = agentFixture()
  const lines = Object.fromEntries(AGENT_MOMENTS.map((moment) => [moment, ['Fixture line.']])) as Record<
    AgentMoment,
    string[]
  >
  const { service, outbox } = createAgents(f.runtime, {
    selfIds: ['fixture-bot'],
    gatewayToken: 'fixture-key',
    settings: () => ({ muted: false }),
    lines: () => lines,
    packId: () => 'fixture',
    outage: () => 'Offline.',
    packsMissingLines: () => [],
    checkPack: () => {},
    spendAllows: () => true,
    explain: async () => 'Fixture explanation.'
  })
  const dm = { door: 'turn', subjectId: 'owner', chatId: f.dm, chatType: 'dm' } as const
  const peer = { ...dm, subjectId: 'peer', chatId: f.peer }
  const lookup = () => service.lookup(dm, 'problem')
  const at = () => f.runtime.now().toISOString()
  const send = (mid: string, text: string, extra: Partial<InboundEvent> = {}) =>
    service.ingress({
      mid,
      text,
      kind: 'dm',
      sender: 'owner@lid',
      chat: 'owner@lid',
      provenance: 'authored',
      mentionsBot: false,
      eventAtMs: +f.runtime.now(),
      ...extra
    })
  function draft() {
    f.storage.tx((db) =>
      service.prepare(db, dm, { session: 'fixture run', want: 'message', instruction: 'Fixture instruction.' })
    )
    const id = String(f.value("SELECT delivery_id FROM agent_outbox WHERE moment='confirm' AND state='pending'"))
    const card = outbox.claim(id, f.runtime.now())!
    expect(outbox.ack(id, card.chat, 'confirmed', [id])).toBe(true)
    return 'send ' + f.value("SELECT confirm_code FROM agent_draft WHERE state='open'")
  }
  return { ...f, service, outbox, dm, peerActor: peer, lookup, at, send, draft }
}

it('limits current state and disconnect history to the allowed DM', () => {
  const f = fixture()
  expect(f.lookup()).toEqual([])
  expect(f.service.lookup(f.peerActor, 'problem')).toEqual([{ code: 'not_connected' }])
  expect(f.service.lookup({ ...f.dm, chatId: f.peer }, 'problem')).toEqual({ code: 'not_allowed' })
  f.storage.tx((db) =>
    db
      .prepare("INSERT INTO agent_connection VALUES ('second','owner','app','box','codex',?,'active',NULL,?,?,NULL)")
      .run(f.runtime.config.publicUrl + '/mcp', f.at(), f.at())
  )
  expect(f.lookup()).toEqual([{ code: 'never_checked_in', at: f.at() }])
  f.advance(1000)
  f.endAccess({ connection: 'second' }, 'user')
  expect(f.lookup()).toEqual([{ code: 'disconnected', at: f.at(), by: 'user' }])
  f.endAccess({ connection: 'machine' }, 'operator')
  expect(f.lookup()).toEqual([{ code: 'not_connected' }, { code: 'disconnected', at: f.at() }])
  const group = { ...f.dm, chatType: 'group', chatId: f.group } as const
  expect(f.service.lookup(group, 'problem')).toEqual({ code: 'ask_in_dm' })
  f.runtime.enabledHere = () => false
  expect(f.service.lookup(group, 'problem')).toEqual({ code: 'off_here' })
  expect(f.lookup()).toEqual({ code: 'off_here' })
})

it('keeps only real code failures, once per receipt, for one day', async () => {
  const f = fixture()
  const send = f.draft()
  await f.send('forward', send, { provenance: 'forwarded' })
  await f.send('early', send)
  expect(f.lookup()).toEqual([])
  await f.send('link', 'link X7X7')
  const link = f.at()
  f.advance(600_000)
  await f.send('late', send)
  await f.send('late', send)
  expect(f.value("SELECT count(*) FROM agent_outbox WHERE moment='trouble' AND reason='code_expired'")).toBe(1)
  expect(f.value("SELECT count(*) FROM agent_event WHERE kind='code_expired'")).toBe(1)
  expect(f.lookup()).toEqual([
    { code: 'code_expired', at: f.at() },
    { code: 'code_expired', at: link }
  ])
  expect(f.service.lookup(f.peerActor, 'problem')).toEqual([{ code: 'not_connected' }])
  f.advance(86_400_000)
  expect(f.lookup()).toEqual([])
})

it('merges dropped text, lost draft, uncertain send and expiry without duplicating the outcome', async () => {
  const f = fixture()
  const send = f.draft()
  f.advance(1000)
  await f.send('send', send)
  f.advance(1000)
  const lost = f.draft()
  f.spool.remove(String(f.value("SELECT draft_id FROM agent_draft WHERE state='open'")))
  f.advance(1000)
  await f.send('lost', lost)
  expect(f.lookup()).toEqual([{ code: 'text_gone', at: f.at() }])
  await f.send('list', '/dev')
  await f.send('mode', '/dev status-only 1')
  f.advance(1000)
  const status = f.at()
  const report = { ...f.caller, outcome: 'finished', text: 'Fixture result.', operationId: 'retry' } as const
  f.service.report(f.actor, report)
  f.advance(1000)
  f.service.report(f.actor, report)
  expect(f.value("SELECT count(*) FROM agent_event WHERE kind='status_only'")).toBe(1)
  const id = String(f.value("SELECT delivery_id FROM agent_outbox WHERE moment='finished'"))
  const claim = f.outbox.claim(id, f.runtime.now())
  expect(f.outbox.ack(id, claim!.chat, 'unknown', [])).toBe(true)
  const unknown = f.at()
  f.advance(23 * 3600_000)
  f.service.sweep(f.runtime.now())
  expect(f.lookup()).toEqual([
    { code: 'expired', at: f.at() },
    { code: 'delivery_unknown', at: unknown },
    { code: 'status_only', at: status }
  ])
})

it('records a missing explanation source only for an owned result', async () => {
  const f = fixture()
  f.service.report(f.actor, { ...f.caller, outcome: 'finished', text: 'Fixture result.' })
  const id = f.outbox.due(f.runtime.now())[0]!.id
  const claim = f.outbox.claim(id, f.runtime.now())
  expect(f.outbox.ack(id, claim!.chat, 'confirmed', ['result'])).toBe(true)
  await f.send('missing', 'explain this', { quotedMid: 'unrecognized' })
  await f.send('first', 'explain this', { quotedMid: 'result' })
  expect(f.lookup()).toEqual([])
  f.advance(1000)
  await f.send('again', 'explain this', { quotedMid: 'result' })
  expect(f.lookup()).toEqual([{ code: 'text_gone', at: f.at() }])
})
