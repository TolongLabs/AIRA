import { describe, expect, it } from 'vitest'
import { createAgents } from '../../src/agents/service.js'
import { AGENT_MOMENTS, type AgentMoment, type InboundEvent } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

// Acceptance replay for the new approvals flow (agents.md Commands/Gateway). Synthetic ids only.
// Cards go through gateway poll/claim/ack; replies through ingress; pickup through reserve/settle.

const lines = Object.fromEntries(AGENT_MOMENTS.map((m) => [m, [`${m} line for {session}.`]])) as Record<
  AgentMoment,
  string[]
>
type Ev = Partial<InboundEvent> & { mid: string; text: string; approvalOnly?: true }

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
  const siblingId = f.storage.tx((db) => {
    // The second session rides the fixture connection, like a real second run.
    return f.store.checkIn(db, 'machine', {
      clientSessionId: 'sibling-session-1',
      name: 'sibling run',
      project: 'sibling'
    }).id
  })
  const turn = { door: 'turn', subjectId: 'owner', chatId: f.dm, chatType: 'dm' } as const
  const gateway = created.gateway
  const caps = { send: true, mentions: false, groups: true, resolveLid: false }

  async function poll() {
    return (await gateway('poll', { capabilities: caps })) as {
      deliveries: { id: string }[]
      chats: { id: string; on: boolean; approval?: boolean }[]
    }
  }
  // Claim and confirm every due card, advancing past one second after each ack
  // so a later reply is unambiguously after the card was confirmed.
  async function deliverCards(prefix: string) {
    const { deliveries, chats } = await poll()
    const cards: { mid: string; text: string }[] = []
    for (const [index, due] of deliveries.entries()) {
      const delivery = (await gateway('claim', { id: due.id })) as { chat: string; text: string } | null
      expect(delivery).not.toBeNull()
      const mid = `${prefix}-card-${index + 1}`
      const body = { id: due.id, chat: delivery!.chat, outcome: 'confirmed', nativeIds: [mid] }
      const acked = (await gateway('ack', body)) as { accepted: boolean }
      expect(acked.accepted).toBe(true)
      f.advance(2000)
      cards.push({ mid, text: delivery!.text })
    }
    return { cards, approval: chats.find((c) => c.id === 'owner@lid')?.approval }
  }
  function prepare(session: string, instruction: string) {
    const result = f.storage.tx((db) => created.service.prepare(db, turn, { session, want: 'message', instruction }))
    expect(result.status).toBe('ready')
    if (result.status !== 'ready') throw new Error('missing draft')
    return result.draftId
  }
  function event(over: Ev): InboundEvent {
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
  async function pickup(session: string, clientSessionId: string, call: string) {
    const got = await created.service.reserve(
      f.actor,
      { session, clientSessionId, call, seconds: 0, resend: false },
      new AbortController().signal
    )
    created.service.settle(call, true)
    return got
  }
  const draftState = (draftId: string) => String(f.value('SELECT state FROM agent_draft WHERE draft_id=?', draftId))
  const messages = (session: string) =>
    Number(f.value('SELECT count(*) FROM agent_message WHERE session_id=?', session))
  const reason = (mid: string) =>
    f.value("SELECT reason FROM agent_outbox WHERE reply_to_mid=? AND moment='trouble'", mid)
  return { f, created, siblingId, deliverCards, poll, prepare, event, pickup, draftState, messages, reason }
}

describe('agents approvals replay', () => {
  it('approvals: two drafts, clarify, quoted send, rejections, cancel, answer', async () => {
    const w = world()
    const { f } = w

    // Ordinary short chat with no draft open: released, and no agent turn recorded.
    const ordinary = await w.created.service.ingress(
      w.event({ mid: 'ordinary-1', text: 'just thinking aloud', approvalOnly: true })
    )
    expect(ordinary).not.toBe(true)
    expect(Number(f.value("SELECT count(*) FROM turn WHERE source='agents'"))).toBe(0)
    expect(Number(f.value('SELECT count(*) FROM agent_outbox'))).toBe(0)

    // Two sessions, two drafts, both confirm cards confirmed through the gateway.
    const alphaDraft = w.prepare('fixture run', 'alpha instruction')
    const betaDraft = w.prepare('sibling run', 'beta instruction')
    expect(w.draftState(alphaDraft)).toBe('open')
    expect(w.draftState(betaDraft)).toBe('open')
    const first = await w.deliverCards('confirm')
    expect(first.approval).toBe(true)
    const alphaCard = first.cards.find((c) => c.text.includes('alpha instruction'))?.mid
    const betaCard = first.cards.find((c) => c.text.includes('beta instruction'))?.mid
    expect(alphaCard).toBeTruthy()
    expect(betaCard).toBeTruthy()
    // Unquoted approval-looking reply with two drafts open: ask which, send nothing.
    const ambiguous = await w.created.service.ingress(
      w.event({ mid: 'ambig-1', text: 'YeS Please!', approvalOnly: true })
    )
    expect(ambiguous).toBe(true)
    expect(w.messages(f.session)).toBe(0)
    expect(w.messages(w.siblingId)).toBe(0)
    expect(w.reason('ambig-1')).toBe('choose_draft')
    // Quote the alpha card with "1"; the same mid twice concurrently sends once, to alpha only.
    const approveAlpha = w.event({ mid: 'approve-alpha-1', text: '1', quotedMid: alphaCard })
    await Promise.all([w.created.service.ingress(approveAlpha), w.created.service.ingress(approveAlpha)])
    expect(w.draftState(alphaDraft)).toBe('confirmed')
    expect(w.draftState(betaDraft)).toBe('open')
    expect(w.messages(f.session)).toBe(1)
    expect(w.messages(w.siblingId)).toBe(0)
    const alphaPickup = await w.pickup(f.session, 'fixture-session', 'call-alpha-1')
    expect(alphaPickup.map((m) => [m.kind, m.text])).toEqual([['instruction', 'alpha instruction']])
    expect(await w.pickup(f.session, 'fixture-session', 'call-alpha-2')).toEqual([])
    expect(await w.pickup(w.siblingId, 'sibling-session-1', 'call-beta-0')).toEqual([])
    // Stale card: quoting the consumed alpha card again sends nothing more.
    await w.created.service.ingress(w.event({ mid: 'stale-alpha-1', text: '1', quotedMid: alphaCard }))
    expect(w.messages(f.session)).toBe(1)
    expect(w.messages(w.siblingId)).toBe(0)
    expect(w.draftState(betaDraft)).toBe('open')
    // Forwarded reply to the beta card is refused and leaves the draft open.
    await w.created.service.ingress(
      w.event({ mid: 'fwd-beta-1', text: '1', quotedMid: betaCard, provenance: 'forwarded' })
    )
    expect(w.draftState(betaDraft)).toBe('open')
    expect(w.messages(w.siblingId)).toBe(0)
    expect(w.reason('fwd-beta-1')).toBe('type')
    // The wrong person quoting the beta card is refused outright.
    const wrongPerson = await w.created.service.ingress(
      w.event({ mid: 'peer-beta-1', text: '1', quotedMid: betaCard, sender: 'peer@lid' })
    )
    expect(wrongPerson).not.toBe(true)
    expect(w.draftState(betaDraft)).toBe('open')
    expect(w.messages(w.siblingId)).toBe(0)
    // Cancel the remaining draft with a quoted "NO thanks!".
    await w.created.service.ingress(w.event({ mid: 'cancel-beta-1', text: 'NO thanks!', quotedMid: betaCard }))
    expect(w.draftState(betaDraft)).toBe('cancelled')
    expect(w.messages(w.siblingId)).toBe(0)
    expect(await w.pickup(w.siblingId, 'sibling-session-1', 'call-beta-1')).toEqual([])
    // No draft open any more: poll no longer flags approval for this DM.
    const after = await w.poll()
    expect(after.chats.find((c) => c.id === 'owner@lid')?.approval).not.toBe(true)
    // Ordinary quoted answer: a reply to an agent question still reaches its session.
    const asked = w.created.service.ask(f.actor, {
      session: w.siblingId,
      clientSessionId: 'sibling-session-1',
      question: 'which column?'
    })
    expect(asked.delivery).toBe('dm')
    const extra = w.prepare('fixture run', 'a competing draft')
    const drained = await w.deliverCards('drain')
    const questionCard = drained.cards.find((c) => c.text.includes('which column?'))?.mid
    expect(questionCard).toBeTruthy()
    await w.created.service.ingress(w.event({ mid: 'plain', text: 'yes', approvalOnly: true }))
    expect(w.reason('plain')).toBe('choose_draft')
    await w.created.service.ingress(w.event({ mid: 'answer-beta-1', text: 'yes', quotedMid: questionCard }))
    expect(w.draftState(extra)).toBe('open')
    if (!('question_id' in asked)) throw new Error('missing question')
    const askedId = asked.question_id
    expect(String(f.value('SELECT state FROM agent_message WHERE message_id=?', askedId))).toBe('answered')
    const answerPickup = await w.pickup(w.siblingId, 'sibling-session-1', 'call-beta-2')
    expect(answerPickup.map((m) => [m.kind, m.text])).toEqual([['answer', 'yes']])
  })
})
