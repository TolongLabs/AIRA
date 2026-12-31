import { describe, expect, it } from 'vitest'
import { createAgents } from '../../src/agents/service.js'
import { type Actor, AGENT_MOMENTS, type AgentMoment, type Caller, type InboundEvent } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

// Independent replay tests (T1, wave 5). Synthetic ids only.
// SC6: a quoted reply to an agent message reaches the right session every time:
// 100 of 100 in the replay, with sessions alternating A, B, A, B ...
// Missing and stale quoted references must save nothing and answer `gone`.

const lines = Object.fromEntries(AGENT_MOMENTS.map((moment) => [moment, [`${moment} line for {session}.`]])) as Record<
  AgentMoment,
  string[]
>

function world() {
  const f = agentFixture()
  const created = createAgents(f.runtime, {
    selfIds: ['aira-bot'],
    gatewayToken: 'synthetic-gateway-key-for-tests',
    settings: () => ({ muted: false }),
    lines: () => lines,
    packId: () => 'example',
    outage: () => 'Outage line.',
    packsMissingLines: () => [],
    checkPack: () => {},
    spendAllows: () => true
  })
  const siblingId = f.storage.tx(
    (db) =>
      f.store.checkIn(db, 'machine', {
        clientSessionId: 'sibling-session-1',
        name: 'sibling run',
        project: 'sibling'
      }).id
  )
  const actor = f.actor
  const callers: Caller[] = [
    { session: f.session, clientSessionId: 'fixture-session' },
    { session: siblingId, clientSessionId: 'sibling-session-1' }
  ]
  let sequence = 0
  function drain(prefix: string): void {
    for (let guard = 0; guard < 200; guard++) {
      const due = created.outbox.due(f.runtime.now())
      if (!due.length) return
      for (const item of due) {
        const delivery = created.outbox.claim(item.id, f.runtime.now())
        if (delivery) created.outbox.ack(item.id, delivery.chat, 'confirmed', [`${prefix}-${++sequence}`])
      }
    }
    throw new Error('outbox did not drain')
  }
  function event(over: Partial<InboundEvent> & { mid: string; text: string }): InboundEvent {
    return {
      kind: 'dm',
      chat: 'owner@lid',
      sender: 'owner@lid',
      provenance: 'authored',
      mentionsBot: false,
      eventAtMs: f.runtime.now().getTime(),
      ...over
    }
  }
  const scalar = (sql: string, ...values: string[]) => f.value(sql, ...values)
  return { f, created, actor, callers, drain, event, scalar }
}

describe('quoted reply replay', () => {
  it('routes 100 of 100 quoted replies to the alternating session that sent the card', async () => {
    const w = world()
    const mismatches: string[] = []
    let correct = 0
    for (let i = 0; i < 100; i++) {
      // One hour per replay step keeps every report inside the hourly card caps
      // (6 finished per session, 30 cards per person) at a synthetic clock.
      w.f.advance(3_606_000)
      const expected = w.callers[i % 2]!
      const other = w.callers[(i + 1) % 2]!
      const nativeMid = `wamid-${i}`
      const result = Math.floor(i / 2) % 2 === 0 ? 'finished' : 'failed'
      w.created.service.report(w.actor, {
        ...expected,
        outcome: result,
        text: `replay result ${i}`
      })
      const due = w.created.outbox.due(w.f.runtime.now())
      if (due.length !== 1) {
        mismatches.push(`${i}: expected one due card, saw ${due.length}`)
        w.drain(`cleanup-${i}`)
        continue
      }
      const delivery = w.created.outbox.claim(due[0]!.id, w.f.runtime.now())
      if (!delivery || !w.created.outbox.ack(due[0]!.id, delivery.chat, 'confirmed', [nativeMid])) {
        mismatches.push(`${i}: card could not be claimed and acknowledged`)
        continue
      }
      expect(w.created.outbox.quoted('owner@lid', nativeMid, 'irrelevant-for-known-ids')).toBe('agent')

      const accepted = await w.created.service.ingress(
        w.event({ mid: `in-${i}`, text: `instruction ${i}`, quotedMid: nativeMid })
      )
      const routedTo = String(w.scalar('SELECT session_id FROM agent_message WHERE origin_mid=?', `in-${i}`))
      const kind = String(w.scalar('SELECT kind FROM agent_message WHERE origin_mid=?', `in-${i}`))
      // Pickup proves the handoff side too: only the expected session can collect it.
      const wrongPickup = await w.created.service.reserve(
        w.actor,
        { ...other, call: `wrong-${i}`, seconds: 0, resend: false },
        new AbortController().signal
      )
      const rightPickup = await w.created.service.reserve(
        w.actor,
        { ...expected, call: `right-${i}`, seconds: 0, resend: false },
        new AbortController().signal
      )
      w.created.service.settle(`right-${i}`, true)
      const handed = rightPickup.map((m) => m.text)
      if (
        accepted === true &&
        routedTo === expected.session &&
        kind === 'instruction' &&
        wrongPickup.length === 0 &&
        handed.length === 1 &&
        handed[0] === `instruction ${i}`
      ) {
        correct++
      } else {
        mismatches.push(
          `${i}: accepted=${String(accepted)} routedTo=${routedTo} expected=${expected.session} kind=${kind} wrongPickup=${wrongPickup.length} handed=${JSON.stringify(handed)}`
        )
      }
      w.drain(`drain-${i}`)
    }
    expect(mismatches, mismatches.join('\n')).toEqual([])
    expect(correct).toBe(100)
    expect(Number(w.scalar('SELECT count(*) FROM agent_native'))).toBeGreaterThanOrEqual(100)
    // Hundreds of synced commits: under a second alone, over 20 s when the disk is busy.
  }, 60_000)

  it('a missing quoted id saves nothing, answers gone, and never reaches a session', async () => {
    const w = world()
    const before = Number(w.scalar('SELECT count(*) FROM agent_message'))
    const accepted = await w.created.service.ingress(
      w.event({ mid: 'ghost-1', text: 'is anyone there?', quotedMid: 'wamid-ghost' })
    )
    expect(accepted).toBe(true)
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(before)
    expect(String(w.scalar('SELECT moment FROM agent_outbox ORDER BY rowid DESC LIMIT 1'))).toBe('gone')
    const handed = await w.created.service.reserve(
      w.actor,
      { ...w.callers[0]!, call: 'ghost-check', seconds: 0, resend: false },
      new AbortController().signal
    )
    expect(handed).toEqual([])
  })

  it('a quoted id from another chat is missing in this chat', async () => {
    const w = world()
    w.created.service.report(w.actor, { ...w.callers[0]!, outcome: 'finished', text: 'dm result' })
    const due = w.created.outbox.due(w.f.runtime.now())
    const delivery = w.created.outbox.claim(due[0]!.id, w.f.runtime.now())!
    w.created.outbox.ack(due[0]!.id, delivery.chat, 'confirmed', ['wamid-dm-only'])
    // Same native id quoted from the peer DM and from a group: neither is that card's chat.
    await w.created.service.ingress(
      w.event({
        mid: 'peer-quote-1',
        text: 'cross chat quote',
        chat: 'peer@lid',
        sender: 'peer@lid',
        quotedMid: 'wamid-dm-only'
      })
    )
    await w.created.service.ingress(
      w.event({
        mid: 'group-quote-1',
        text: 'cross chat quote',
        kind: 'group',
        chat: 'fixture@g.us',
        sender: 'owner@lid',
        quotedMid: 'wamid-dm-only'
      })
    )
    expect(Number(w.scalar("SELECT count(*) FROM agent_message WHERE kind IN ('instruction','answer')"))).toBe(0)
    expect(w.created.outbox.quoted('peer@lid', 'wamid-dm-only', 'x')).toBe('other')
    expect(w.created.outbox.quoted('owner@lid', 'wamid-dm-only', 'x')).toBe('agent')
  })

  it('a stale quote after the session is forgotten answers gone and saves nothing', async () => {
    const w = world()
    const caller = w.callers[1]!
    w.created.service.report(w.actor, { ...caller, outcome: 'finished', text: 'result before forget' })
    const due = w.created.outbox.due(w.f.runtime.now())
    const delivery = w.created.outbox.claim(due[0]!.id, w.f.runtime.now())!
    w.created.outbox.ack(due[0]!.id, delivery.chat, 'confirmed', ['wamid-stale-1'])
    w.f.endAccess({ session: caller.session }, 'user')
    // The native id is remembered (session now null) so a late quote is still known agent text.
    expect(w.scalar('SELECT session_id FROM agent_native WHERE native_mid=?', 'wamid-stale-1')).toBeNull()
    const messages = Number(w.scalar('SELECT count(*) FROM agent_message'))
    await w.created.service.ingress(w.event({ mid: 'stale-1', text: 'late instruction', quotedMid: 'wamid-stale-1' }))
    expect(Number(w.scalar('SELECT count(*) FROM agent_message'))).toBe(messages)
    expect(String(w.scalar('SELECT moment FROM agent_outbox ORDER BY rowid DESC LIMIT 1'))).toBe('gone')
  })

  it('a reply to a closed question becomes a new instruction, not an answer', async () => {
    const w = world()
    const asked = w.created.service.ask(w.actor, {
      ...w.callers[0]!,
      question: 'which port should I use?'
    })
    expect(asked.delivery).toBe('dm')
    const due = w.created.outbox.due(w.f.runtime.now())
    const delivery = w.created.outbox.claim(due[0]!.id, w.f.runtime.now())!
    w.created.outbox.ack(due[0]!.id, delivery.chat, 'confirmed', ['wamid-question-1'])
    // Finishing closes the open question.
    w.created.service.report(w.actor, { ...w.callers[0]!, outcome: 'finished', text: 'finished it' })
    w.drain('after-finish')
    await w.created.service.ingress(
      w.event({ mid: 'late-answer-1', text: 'use the second port', quotedMid: 'wamid-question-1' })
    )
    const row = w.f.storage.read(
      (db) =>
        db.prepare("SELECT kind,question_id FROM agent_message WHERE origin_mid='late-answer-1'").get() as
          { kind: string; question_id: string | null } | undefined
    )
    expect(row?.kind).toBe('instruction')
    expect(row?.question_id).toBeNull()
  })

  it('stale and swapped handles cannot collect replayed messages', async () => {
    const w = world()
    w.created.service.report(w.actor, { ...w.callers[0]!, outcome: 'finished', text: 'result' })
    const due = w.created.outbox.due(w.f.runtime.now())
    const delivery = w.created.outbox.claim(due[0]!.id, w.f.runtime.now())!
    w.created.outbox.ack(due[0]!.id, delivery.chat, 'confirmed', ['wamid-handle-1'])
    await w.created.service.ingress(w.event({ mid: 'handle-1', text: 'collect me', quotedMid: 'wamid-handle-1' }))
    const signal = () => new AbortController().signal
    await expect(
      w.created.service.reserve(
        w.actor,
        { session: 'ses_stale000000', clientSessionId: 'fixture-session', call: 'stale', seconds: 0, resend: false },
        signal()
      )
    ).rejects.toMatchObject({ code: 'unknown_session' })
    await expect(
      w.created.service.reserve(
        w.actor,
        { ...w.callers[1]!, clientSessionId: 'fixture-session', call: 'swapped', seconds: 0, resend: false },
        signal()
      )
    ).rejects.toMatchObject({ code: 'session_mismatch' })
    const peerActor: Actor = { door: 'mcp', connectionId: 'machine', subjectId: 'peer', app: 'codex' }
    await expect(
      w.created.service.reserve(peerActor, { ...w.callers[0]!, call: 'peer', seconds: 0, resend: false }, signal())
    ).rejects.toMatchObject({ code: 'unknown_session' })
    // None of the failed collections consumed the waiting message.
    expect(
      Number(
        w.scalar("SELECT count(*) FROM agent_message WHERE state='waiting' AND session_id=?", w.callers[0]!.session)
      )
    ).toBe(1)
    w.drain('handle-drain')
  })
})
