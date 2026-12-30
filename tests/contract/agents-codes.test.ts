import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { createAgents } from '../../src/agents/service.js'
import { AGENT_MOMENTS, type AgentMoment, type InboundEvent } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

/** Seeded, so that a failure repeats. */
let seed = 646
const below = (n: number) => {
  seed = (seed * 48271) % 2147483647
  return seed % n
}
const pick = <T>(list: readonly T[]) => list[below(list.length)]!

// Every JavaScript white space, then what only Python calls white space.
const spaces = [
  ...'\t\n\v\f\r \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff',
  ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i)),
  ...'\x1c\x1d\x1e\x1f\x85'
]

function spelling() {
  const space = () => pick(spaces) + (below(4) ? '' : pick(spaces))
  const maybe = (text: () => string) => (below(3) ? '' : text())
  const style = (word: string) => {
    const mark = below(3) ? '' : pick(['*', '_', '~', '`', '```', '*_'])
    return mark + word + [...mark].reverse().join('')
  }
  const letters = (word: string) => [...word].map((c) => (below(2) ? c.toUpperCase() : c)).join('')
  const [word, code] = pick([
    ['link', '7K4P'],
    ['yes', 'ab2d'],
    ['no', '1234'],
    ['send', 'K7'],
    ['cancel', 'a2'],
    ['/dev', ''],
    ['/dev', 'data']
  ] as const)
  // Style marks belong to codes. A styled /dev is ordinary chat.
  const mark = word === '/dev' ? (text: string) => text : style
  const parts = [mark(letters(word))]
  if (code) parts.push(mark(word === '/dev' ? code : letters(code)))
  const address = mark(pick(['@fixture-bot', '@123', '@peer'])) + pick(['', ',', ':'])
  if (below(2)) parts.splice(below(parts.length + 1), 0, address)
  const body = parts.reduce((text, part) => (text ? text + space() + part : part), '')
  return maybe(space) + mark(body) + maybe(space)
}

/** Ordinary chat by construction, with the marks, paths and code words that come close to a command. */
function chatter() {
  const near = ['~/dev', '~/dev?', './dev', '_/dev_example', '*/dev*', '/dev/null', '/device', 'yes ab2d', 'send K7']
  const words = ['please', 'see', 'you', 'tomorrow', '*really*', '_now_', '@peer', 'a@b.example']
  // A word on each side, so that neither a path nor a code word stands alone or leads.
  return [pick(['see', 'so', '_hm_']), pick(near), pick(words), 'then'].join(pick(spaces))
}

function setup() {
  const f = agentFixture()
  // Over a thousand commits: this test is about what they hold, not how fast the disk takes them.
  f.storage.tx((db) => db).pragma('synchronous = OFF')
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
  const caps = { send: true, mentions: false, groups: true, resolveLid: false }
  function flush(mid: string) {
    for (const { id } of agents.service.poll(caps).deliveries) {
      const card = agents.outbox.claim(id, f.runtime.now())
      if (card) agents.outbox.ack(id, card.chat, 'confirmed', [mid])
    }
    f.advance(1000)
  }
  let seq = 0
  const send = async (event: Partial<InboundEvent> & { text: string }) =>
    (await agents.gateway('ingress', {
      kind: 'dm',
      chat: 'owner@lid',
      sender: 'owner@lid',
      provenance: 'authored',
      mid: 'input-' + ++seq,
      eventAtMs: +f.runtime.now(),
      mentionsBot: false,
      ...event
    })) as { accepted: boolean; ordinary?: true }
  agents.membership.put('fixture@g.us', 'Room', [{ id: 'owner@lid' }, { id: 'self@lid' }])
  const at = f.runtime.now().toISOString()
  f.storage.tx((db) => {
    db.prepare("INSERT INTO agent_share VALUES (?,?,'shared',?)").run(f.session, f.group, at)
    for (const chat of [f.dm, f.group]) {
      const add = db.prepare("INSERT INTO agent_native VALUES (?,?,?,NULL,?,'owner',?,NULL)")
      add.run(chat, 'card', f.session, 'saved', at)
      add.run(chat, 'notice', null, 'slash', at)
    }
  })
  agents.service.ask(f.actor, { ...f.caller, question: 'Tea or coffee?' })
  flush('asked')
  return { ...f, ...agents, send, flush }
}

it('keeps every spelling of a command or code from chat, drafts and agents', async () => {
  const rows = Array.from({ length: 110 }, () => {
    const group = !below(2)
    return { text: spelling(), group, proven: !below(2) }
  })
  // The spellings the second and third reviews found, kept whatever the seed draws.
  for (const text of ['@fixture-bot\x85link 7K4P', 'send\u00a0K7', 'send K7'])
    rows.push({ text, group: text.startsWith('@'), proven: true })
  const helper = JSON.parse(
    execFileSync('python3', ['-B', '-m', 'tests.support.agent_codes'], { input: JSON.stringify(rows) }).toString()
  ) as { released: boolean; text: string }[]
  const offers = setup()
  const plain = Array.from({ length: 60 }, () => ({ text: chatter(), group: !below(2), proven: !below(2) }))
  plain.push(...['~/dev', '~/dev?', '_/dev_example'].map((text) => ({ text, group: false, proven: false })))
  const chat = setup()
  await chat.send({ text: 'Water', approvalOnly: true })
  const held = plain.length
  const free = JSON.parse(
    execFileSync('python3', ['-B', '-m', 'tests.support.agent_codes'], { input: JSON.stringify(plain) }).toString()
  ) as { released: boolean }[]
  expect(free.length).toBe(held)
  for (const [i, { text }] of plain.entries()) {
    expect([text, free[i]!.released]).toEqual([text, true])
    expect([text, (await chat.send({ text, approvalOnly: true })).ordinary]).toEqual([text, true])
  }
  const edits = setup()
  await edits.send({ text: 'Water', approvalOnly: true })
  edits.flush('offer')
  // Its random code can be one that a spelling below names, which would rightly send or cancel this draft.
  edits.storage.tx((db) => db.exec("UPDATE agent_draft SET confirm_code = 'Z9'"))
  const drafts = (f: ReturnType<typeof setup>) => f.value('SELECT group_concat(draft_id||state) FROM agent_draft')
  const before = drafts(edits)
  const leaks: string[] = []
  for (const [i, { text, group }] of rows.entries()) {
    const leak = (path: string) => leaks.push(`${path} ${group ? 'group' : 'dm'} ${JSON.stringify(text)}`)
    if (helper[i]!.released) leak('helper notice reply')
    const where = group ? { kind: 'group' as const, chat: 'fixture@g.us' } : {}
    // An older helper sends the raw text, a newer one what it proved the person wrote.
    for (const sent of new Set([text, helper[i]!.text].filter(Boolean))) {
      for (const approvalOnly of [undefined, true] as const) {
        const answer = await offers.send({ text: sent, ...(approvalOnly ? { approvalOnly } : where) })
        if (answer.ordinary) leak('offered answer released')
      }
      for (const quotedMid of ['card', 'notice']) await offers.send({ ...where, text: sent, quotedMid })
      await edits.send({ text: 'edit: ' + sent, quotedMid: 'offer' })
      await edits.send({ text: sent, approvalOnly: true })
      if (offers.value('SELECT count(*) FROM agent_draft')) leak('draft')
      if (offers.value("SELECT count(*) FROM agent_message WHERE kind<>'question'")) leak('agent')
      if (drafts(edits) !== before) leak('edit')
      if (edits.value("SELECT count(*) FROM agent_message WHERE kind<>'question'")) leak('agent after edit')
      if (leaks.length) break
    }
    if (leaks.length > 8) break
    if (leaks.length) continue
    for (const f of [offers, edits])
      f.storage.tx((db) => db.exec("DELETE FROM agent_outbox WHERE class='reply'; DELETE FROM agent_event"))
  }
  expect(leaks).toEqual([])
}, 10_000)
