import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ModelRequest } from '../../src/models/types.js'
import { setSetting } from '../../src/settings/settings.js'
import { interruptRunningTurns } from '../../src/storage/recovery.js'
import {
  accessFlow,
  filesHolding,
  heldModel,
  PHONE,
  seconds,
  sleep,
  until
} from '../fixtures/whatsapp-runtime/access.js'
import { queueModel } from '../support/app.js'
import { holdAfter } from '../support/hold.js'

/** What link intake was allowed to do, turn by turn. */
const linkReads = vi.hoisted((): { media: boolean }[] => [])
vi.mock('../../src/media/turn-media.js', async (load) => {
  const real = await load<typeof import('../../src/media/turn-media.js')>()
  return {
    ...real,
    createTurnMedia: (options: Parameters<typeof real.createTurnMedia>[0]) => ({
      ...real.createTurnMedia(options),
      readLink: async (...[, , allow]: Parameters<ReturnType<typeof real.createTurnMedia>['readLink']>) => {
        linkReads.push({ media: allow.media })
        return { readings: [], unreadable: [], calls: [] }
      }
    })
  }
})

// Group mentions through the real core, runtime and gate over the stand-in bridge. Every id is invented.

const GROUP = '123456789012@g.us'
const ELSEWHERE = '1234567890123@g.us'
const OWN = '1234567890@s.whatsapp.net'
const MEMBER = PHONE
const SECOND = '123456@s.whatsapp.net'
const STRANGER = '12345678901234@s.whatsapp.net'
const MARKER = 'marker-61ac0f4e'
const ADD = 27
const REMOVE = 28

async function groupFlow(model = queueModel([{ text: 'reply one' }, { text: 'reply two' }])) {
  const f = await accessFlow(model)
  const members = (list: string[], name = 'Sample Group') => {
    // Renamed into place: the bridge can read it at any time.
    const path = join(f.control, 'group.json')
    writeFileSync(path + '.tmp', JSON.stringify({ name, participants: list }))
    renameSync(path + '.tmp', path)
  }
  members([OWN, MEMBER, SECOND])
  await f.link()
  const notice = (stub: number) =>
    f.emit(
      [
        {
          key: { remoteJid: GROUP, participant: SECOND, fromMe: false, id: randomUUID() },
          messageTimestamp: seconds(),
          messageStubType: stub,
          messageStubParameters: [JSON.stringify({ id: OWN })]
        }
      ],
      'append'
    )
  const inGroup = (content: unknown, sender = MEMBER, group = GROUP) => {
    const base = f.message('', { from: group })
    return { ...base, key: { ...base.key, participant: sender }, message: content }
  }
  const mention = (text: string, sender = MEMBER, group = GROUP, extra: object = {}) =>
    inGroup({ extendedTextMessage: { text, contextInfo: { mentionedJid: [OWN], ...extra } } }, sender, group)
  const chatter = (text: string) => inGroup({ conversation: text })
  const listed = async () => (await f.requests()).requests
  const waiting = () =>
    until(async () =>
      expect(
        (await listed()).filter((row) => row.state === 'requested' && row.identity.address === GROUP)
      ).toHaveLength(1)
    )
  /** A join, one message so that the connection has seen WhatsApp's time, and the owner's approval. */
  async function approved() {
    await notice(ADD)
    await f.emit([chatter('earlier chatter')])
    await waiting()
    return f.approve(GROUP)
  }
  const prompts = () => JSON.stringify(model.requests)
  const set = (key: string, value: unknown) =>
    setSetting(f.core().app.storage, {
      level: 'chat',
      scope: f.rows<{ chat_id: string }>("SELECT chat_id FROM chat WHERE type = 'group'")[0]!.chat_id,
      key,
      value,
      actor: 'site'
    })
  /** The turn request the runtime sent, again, with another sender and text, straight to the core. */
  const post = (sender: string, text: string, over: object = {}) =>
    fetch(f.core().gatewayUrl + '/v3/aira/access/turn', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + f.core().linkToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        ...f.asked.find((entry) => entry.path === 'turn')!.body,
        sender,
        text,
        mid: randomUUID(),
        ...over
      })
    })
  return { ...f, members, notice, inGroup, mention, chatter, listed, waiting, approved, prompts, set, post }
}

describe('group mentions end to end', () => {
  it('stays silent until approved, answers one mention once, and nothing after removal', async () => {
    const f = await groupFlow()
    await f.notice(ADD)
    await f.notice(ADD)
    await f.emit([f.chatter(MARKER), f.mention(MARKER), f.chatter(`@1234567890 ${MARKER}`)])
    await f.waiting()
    await sleep(300)
    expect(await f.listed()).toEqual([
      expect.objectContaining({ kind: 'group', identity: { name: 'Sample Group', address: GROUP, verified: true } })
    ])
    for (const table of ['chat', 'identity', 'session_message', 'inbound_message', 'turn', 'standalone_delivery'])
      expect(f.rows(`SELECT * FROM ${table}`), table).toEqual([])

    await f.approve(GROUP)
    await sleep(300)
    expect(f.sent()).toEqual([])
    expect(f.model.requests).toEqual([])

    const asked = f.mention('a real question', MEMBER, GROUP, {
      participant: SECOND,
      stanzaId: 'q',
      quotedMessage: { conversation: MARKER }
    })
    await f.emit([
      f.chatter(MARKER),
      f.mention(MARKER, STRANGER),
      f.mention(MARKER, MEMBER, ELSEWHERE),
      f.message(MARKER, { from: MEMBER }),
      f.inGroup({ imageMessage: { caption: MARKER, contextInfo: { mentionedJid: [OWN] } } }),
      asked
    ])
    await until(() => expect(f.sent()).toEqual([{ chatId: GROUP, message: 'Reply one' }]))
    await f.emit([asked])
    await sleep(500)
    expect(f.sent()).toHaveLength(1)
    expect(f.model.requests).toHaveLength(1)
    expect(f.prompts()).toContain('a real question')
    expect(f.prompts()).not.toContain(MARKER)
    expect(f.prompts()).not.toContain('earlier chatter')
    expect(JSON.stringify(f.asked)).not.toContain(MARKER)
    expect(f.rows('SELECT type FROM chat')).toEqual([{ type: 'group' }])
    expect(f.rows('SELECT * FROM group_context')).toEqual([])

    await f.notice(REMOVE)
    await until(async () => expect((await f.listed()).filter((row) => row.state === 'active')).toEqual([]))
    // The other group and the private message have requests of their own, and nothing more.
    expect((await f.listed()).map((row) => row.kind).sort()).toEqual(['dm', 'group', 'group'])
    await f.emit([f.mention(MARKER)])
    await sleep(500)
    expect(f.sent()).toHaveLength(1)

    // Added again: a new request, and no reply before a new approval.
    await f.notice(ADD)
    await f.waiting()
    await f.emit([f.mention(MARKER)])
    await sleep(500)
    expect(f.sent()).toHaveLength(1)
    expect(f.model.requests).toHaveLength(1)
    expect(filesHolding(MARKER, f.core().root, f.home)).toEqual([])
    const logged = f.core().logs.join('\n') + f.events.join('\n')
    for (const secret of [MARKER, GROUP, MEMBER, 'Sample Group', 'a real question'])
      expect(logged).not.toContain(secret)
  }, 60_000)

  it('lets a shared link download no media in a group, and keeps a private chat as it was', async () => {
    const f = await groupFlow()
    linkReads.length = 0
    await f.approved()
    await f.emit([f.mention('see https://example.invalid/post')])
    await until(() => expect(f.sent()).toHaveLength(1))
    await f.emit([f.message('hello', { from: SECOND })])
    await f.approve(SECOND)
    await f.emit([f.message('see https://example.invalid/post', { from: SECOND })])
    await until(() => expect(f.sent()).toHaveLength(2))
    expect(linkReads).toEqual([{ media: false }, { media: true }])
  }, 60_000)

  it('runs two turns for two senders that reach the core at once', async () => {
    const f = await groupFlow(queueModel([{ text: 'one' }, { text: 'two' }, { text: 'three' }]))
    await f.approved()
    await f.emit([f.mention('the first')])
    await until(() => expect(f.sent()).toHaveLength(1))
    // The runtime sends one turn of a group at a time; the core does not rely on that. A window of one message
    // has to be the message of its own turn.
    f.set('context.maxMessages', 1)
    await Promise.all([f.post(MEMBER, 'question one'), f.post(SECOND, 'question two')])
    expect(f.model.requests).toHaveLength(3)
    expect(f.rows('SELECT * FROM turn')).toHaveLength(3)
    const asked = f.model.requests.slice(1).map((request) => JSON.stringify(request))
    for (const text of ['question one', 'question two'])
      expect(
        asked.filter((each) => each.includes(text)),
        text
      ).toHaveLength(1)
  }, 60_000)

  it('gives two members two turns, without reminders and without one carrying the other', async () => {
    const f = await groupFlow()
    await f.approved()
    await f.emit([f.mention('question one'), f.mention('question two', SECOND)])
    await until(() => expect(f.sent()).toHaveLength(2))
    expect(f.rows('SELECT * FROM turn')).toHaveLength(2)
    const [first, second] = f.model.requests
    expect(JSON.stringify(first)).not.toContain('question two')
    for (const request of [first, second])
      expect((request as { tools?: { name: string }[] }).tools?.map((tool) => tool.name).join()).not.toMatch(/remind/)
  }, 60_000)

  it('ends a running turn when the account is removed, and sends nothing', async () => {
    const held = heldModel()
    const f = await groupFlow(held.model)
    await f.approved()
    await f.emit([f.mention('a slow question')])
    await until(() => expect(f.model.requests).toHaveLength(1))
    await f.notice(REMOVE)
    await until(() => expect(held.signals[0]?.aborted).toBe(true))
    held.release()
    await sleep(500)
    expect(f.sent()).toEqual([])
    expect(f.asked.filter((entry) => entry.path === 'claim')).toEqual([])
  }, 60_000)

  it('answers no member who has left, and fails an approval once the account is out', async () => {
    const f = await groupFlow()
    await f.notice(ADD)
    await f.emit([f.chatter('earlier chatter')])
    await f.waiting()
    f.members([MEMBER, SECOND])
    expect(await f.tryApprove()).toMatchObject({ status: 409, body: { error: 'membership_unverified' } })
    f.members([OWN, SECOND])
    await f.approve(GROUP)
    // The runtime reuses one answer for five seconds.
    await sleep(5100)
    await f.emit([f.mention('from a removed member')])
    await sleep(700)
    expect(f.model.requests).toEqual([])
    expect(f.sent()).toEqual([])
  }, 60_000)

  it('refuses a v2 turn that names the group', async () => {
    const f = await groupFlow()
    await f.approved()
    const core = f.core()
    const { generation } = await core.view()
    await core.owner('/unlink', { expectedGeneration: generation })
    await f.stop()
    core.advance(10_000)
    const hermes = await f.attachHermes()
    const turn = await hermes!.post('/v2/aira/turn', {
      schemaVersion: 2,
      profile: 'fixture',
      routeId: hermes!.routeId,
      platform: 'whatsapp',
      kind: 'group',
      chat: GROUP,
      sender: MEMBER,
      mid: randomUUID(),
      text: 'from the other route'
    })
    expect(turn).toMatchObject({ status: 409, body: { error: { code: 'managed_chat' } } })
    expect(f.model.requests).toEqual([])
  }, 60_000)

  it('leaves the message of an interrupted turn out of the next member’s turn', async () => {
    const f = await groupFlow()
    await f.approved()
    await f.emit([f.mention('question one')])
    await until(() => expect(f.sent()).toHaveLength(1))
    // As a restart in the middle of that turn leaves it.
    f.run("UPDATE turn SET state = 'interrupted'; DELETE FROM session_message WHERE role = 'assistant'")
    const [before] = f.rows("SELECT turn_id FROM session_message WHERE role = 'user'")
    await f.emit([f.mention('question two', SECOND)])
    await until(() => expect(f.sent()).toHaveLength(2))
    expect(JSON.stringify(f.model.requests[1])).not.toContain('question one')
    expect(f.rows("SELECT turn_id FROM session_message WHERE role = 'user' ORDER BY id")[0]).toEqual(before)
  }, 60_000)

  it('answers a sender the restriction knows by LID as the sender of the phone', async () => {
    const f = await groupFlow()
    await f.approved()
    f.run("INSERT INTO identity (wa_id, subject_id, created_at) VALUES ('12345678@lid', 's_lid', '2026-01-01')")
    f.set('allowedSenders', ['s_lid'])
    const base = f.mention('by either form')
    await f.emit([{ ...base, key: { ...base.key, participant: '12345678@lid', participantAlt: SECOND } }])
    await until(() => expect(f.sent()).toHaveLength(1))
    expect(f.rows('SELECT i.wa_id FROM turn t JOIN identity i ON i.subject_id = t.sender_id')).toContainEqual({
      wa_id: SECOND
    })
  }, 60_000)

  it('promises nothing a text route cannot deliver to a group command, with every feature on', async () => {
    const f = await groupFlow(queueModel([{ text: 'plain words' }]))
    await f.approved()
    for (const name of ['photos', 'reminders', 'reports', 'media', 'research', 'autofetch', 'voice', 'identify'])
      f.set(`features.${name}`, true)
    const replies: string[] = []
    for (const command of ['/list', '/help', '/doc', '/remind', '/pdf']) {
      const turns = f.rows('SELECT * FROM turn').length
      const before = f.sent().length
      await f.emit([f.mention(command)])
      await until(() => expect(f.rows("SELECT * FROM turn WHERE state <> 'running'")).toHaveLength(turns + 1))
      await sleep(400)
      replies.push(
        f
          .sent()
          .slice(before)
          .map((sent) => sent.message)
          .join('\n')
      )
    }
    const [list, help, ...rest] = replies
    expect(list!.split('Off Here')[0]).not.toMatch(
      /photo|remind|document|\/doc|\/pdf|sticker|picture|voice note|video/i
    )
    expect(help).not.toMatch(/\*\*\/(remind|reminders|cancel|doc|pdf|report|research|dev)\b/)
    expect(help).toContain('/list')
    expect(rest.join('\n')).not.toMatch(/\b(sent|set|saved|attached|scheduled|created)\b/i)
    expect(f.rows('SELECT * FROM reminder')).toEqual([])
    expect(f.rows("SELECT * FROM standalone_delivery WHERE kind <> 'text'")).toEqual([])
  }, 60_000)

  it('keeps a removal the core could not take across a replaced bridge', async () => {
    const f = await groupFlow()
    await f.approved()
    f.faults.offline = true
    await f.notice(REMOVE)
    // Long enough without the core that the bridge is stopped. The account is added again meanwhile, unseen.
    await until(() => expect(f.events).toContain('bridge.stopped'))
    rmSync(join(f.control, 'started.json'), { force: true })
    f.faults.offline = false
    await until(() => expect(f.bridgeStarted()).toBe(true))
    await f.online()
    await sleep(500)
    await f.emit([f.mention(MARKER)])
    await sleep(700)
    expect(f.model.requests).toEqual([])
    expect(f.sent()).toEqual([])
    expect((await f.listed()).filter((row) => row.state === 'active')).toEqual([])
  }, 60_000)

  it('refuses a removal it cannot apply, and applies it when it can', async () => {
    const f = await groupFlow()
    await f.approved()
    const key = join(f.core().root, 'standalone', 'access.key')
    renameSync(key, key + '.away')
    await f.notice(REMOVE)
    await until(() => expect(f.asked.filter((entry) => entry.path === 'report').length).toBeGreaterThan(2))
    await sleep(200)
    expect(f.asked.filter((entry) => entry.path === 'report').at(-2)!.answer).toBeUndefined()
    renameSync(key + '.away', key)
    await until(() => expect(f.rows('SELECT state FROM access_scope')).toEqual([{ state: 'revoked' }]))
  }, 60_000)
})

describe('a repeat of a group message that a crash left', () => {
  type Flow = Awaited<ReturnType<typeof groupFlow>>
  /** The turn request the runtime sent for the nth mention, again, as a repeat of it. */
  const repeat = async (f: Flow, n = 0, over: object = {}) => {
    const { body } = f.asked.filter((entry) => entry.path === 'turn')[n]!
    const response = await fetch(f.core().gatewayUrl + '/v3/aira/access/turn', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + f.core().linkToken, 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, ...over })
    })
    return (await response.json()) as { disposition: string; deliveries: unknown[] }
  }
  const silent = { disposition: 'no_reply', deliveries: [] }

  /** A mention whose turn the core stopped in, as recovery leaves it after the restart. */
  async function interrupted() {
    const held = heldModel([{ text: 'late reply' }, { text: 'reply after restart' }])
    const f = await groupFlow(held.model)
    await f.approved()
    await f.emit([f.mention('question one')])
    await until(() => expect(f.model.requests).toHaveLength(1))
    interruptRunningTurns(f.core().app.storage)
    held.release()
    await sleep(300)
    await f.restartCore()
    // The new core's clock starts at the real time, behind the one that stamped the message.
    const { sentAt } = f.asked.find((entry) => entry.path === 'turn')!.body as { sentAt: number }
    f.core().skipTo(sentAt * 1000)
    expect(f.sent()).toEqual([])
    return f
  }

  it('runs and answers once when the turn was interrupted', async () => {
    const f = await interrupted()
    const marks = f.rows('SELECT * FROM access_seen')
    expect((await repeat(f)).deliveries).toHaveLength(1)
    expect(f.model.requests).toHaveLength(2)
    expect(JSON.stringify(f.model.requests[1])).toContain('question one')
    expect(await repeat(f)).toMatchObject(silent)
    expect(f.model.requests).toHaveLength(2)
    expect(f.rows('SELECT * FROM access_seen')).toEqual(marks)
  }, 60_000)

  it('runs and answers once when the message never got a turn', async () => {
    const f = await interrupted()
    // A stop right after admission leaves the mark alone.
    f.run('DELETE FROM session_message; DELETE FROM inbound_message')
    expect((await repeat(f)).deliveries).toHaveLength(1)
    expect(JSON.stringify(f.model.requests[1])).toContain('question one')
    expect(await repeat(f)).toMatchObject(silent)
  }, 60_000)

  it('stays refused for another sender, and once the message is too old', async () => {
    const f = await interrupted()
    expect(await repeat(f, 0, { sender: SECOND })).toMatchObject(silent)
    f.core().skipTo(Date.now() + 11 * 60_000)
    expect(await repeat(f)).toMatchObject(silent)
    expect(f.model.requests).toHaveLength(1)
  }, 60_000)

  it('does not do again what a lost turn committed', async () => {
    const held = holdAfter(
      queueModel([
        { toolCalls: [{ id: 'word-call', name: 'lingo_note', args: { word: 'teh', meaning: 'tea' } }] },
        { text: 'never sent' }
      ]),
      1
    )
    const f = await groupFlow(held.model)
    await f.approved()
    await f.emit([f.mention('teh means tea')])
    await held.entered
    interruptRunningTurns(f.core().app.storage)
    held.release()
    await sleep(300)
    await f.restartCore()
    const { sentAt } = f.asked.find((entry) => entry.path === 'turn')!.body as { sentAt: number }
    f.core().skipTo(sentAt * 1000)
    const calls = f.model.requests.length
    expect((await repeat(f)).deliveries).toHaveLength(1)
    // The message is plain text, so the model answers it, told what already ran.
    expect(f.model.requests).toHaveLength(calls + 1)
    const last = f.model.requests.at(-1) as ModelRequest
    expect(JSON.stringify(last.messages)).toContain('already_done')
    expect(f.rows('SELECT * FROM receipt')).toHaveLength(1)
    expect(await repeat(f)).toMatchObject(silent)
  }, 60_000)

  it('stays refused while the message runs or waits', async () => {
    const held = heldModel([{ text: 'reply one' }, { text: 'reply two' }])
    const f = await groupFlow(held.model)
    await f.approved()
    await f.emit([f.mention('question one')])
    await until(() => expect(f.model.requests).toHaveLength(1))
    expect(await repeat(f)).toMatchObject(silent)
    const first = f.asked.find((entry) => entry.path === 'turn')!.body
    // A second message waits behind the first, asked for directly: the runtime holds one turn of a chat at a time.
    const waiting = { ...first, mid: randomUUID(), text: 'question two' }
    const queued = repeat(f, 0, waiting)
    await sleep(200)
    expect(await repeat(f, 0, waiting)).toMatchObject(silent)
    held.release()
    expect((await queued).deliveries).toHaveLength(1)
    expect(await repeat(f, 0, waiting)).toMatchObject(silent)
    expect(f.model.requests).toHaveLength(2)
  }, 60_000)

  it('stays refused for a message that was dropped from the queue', async () => {
    const held = heldModel()
    const f = await groupFlow(held.model)
    await f.approved()
    await f.emit([f.mention('question one')])
    await until(() => expect(f.model.requests).toHaveLength(1))
    const first = f.asked.find((entry) => entry.path === 'turn')!.body
    const waiting = { ...first, mid: randomUUID(), text: 'question two' }
    const queued = repeat(f, 0, waiting)
    await sleep(200)
    const chat = f.rows<{ chat_id: string }>("SELECT chat_id FROM chat WHERE type = 'group'")[0]!.chat_id
    f.core().app.turns.cancel(chat)
    expect(await queued).toMatchObject(silent)
    held.release()
    await sleep(200)
    expect(await repeat(f, 0, waiting)).toMatchObject(silent)
    expect(f.model.requests).toHaveLength(1)
  }, 60_000)
})
