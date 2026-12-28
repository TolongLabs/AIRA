import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createAgents } from '../../src/agents/service.js'
import type { Actor, AgentMoment, Delivery } from '../../src/agents/types.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

// UAT #11-#22 (spec-public.md): owner = synthetic owner, Ali = synthetic peer.
// Real product logic through createAgents (service / ingress / outbox / membership /
// spool / gateway-shaped poll+claim+ack). Only the explain model is stubbed; the
// WhatsApp transport is the poll -> claim -> ack loop a real adapter drives.

const OWNER_WA = 'owner-synthetic@lid'
const PEER_WA = 'peer-synthetic@lid'
const BOT_WA = 'bot-synthetic@lid'
const GROUP_WA = 'group-synthetic@g.us'
const OWNER_CLIENT = 'owner-session-1'
const PEER_CLIENT = 'peer-session-1'
const HOUR = 3600_000

const LINES: Record<AgentMoment, string[]> = {
  finished: ['{session} has finished.'],
  question: ['{session} needs you.'],
  failed: ['{session} stopped.'],
  confirm: ['Is this the right session?'],
  saved: ['Saved for {session}.'],
  pickedUp: ['{session} has your message.'],
  expired: ['{session} never picked up your message.'],
  groupNext: ['I will post the next result here.'],
  notOwner: ['Only its owner can instruct {session}.'],
  file: ['Here is the file from {session}.'],
  connect: ['Someone wants to connect an agent to you.'],
  connected: ['You are connected.'],
  cancelled: ['All right, I dropped it.'],
  notAllowed: ['I cannot connect agents for you yet.'],
  gone: ['I no longer have that.'],
  trouble: ['That did not go through.']
}

type Sent = { delivery: Delivery; nativeId: string }

function makeEnv() {
  let time = Date.UTC(2031, 3, 1, 1)
  const root = tmpDir('aira-groups-')
  const storage = tmpStorage({ dir: root })
  const logs: Record<string, unknown>[] = []
  const alerts: string[] = []
  const explainCalls: { request: string; text: string }[] = []

  const chat = (waId: string, type: 'dm' | 'group') => {
    const { chatId } = ensureChat(storage, { waId, type })
    setChatStatus(storage, { chatId, status: 'active', actor: 'fixture' })
    return chatId
  }
  const ownerDm = chat(OWNER_WA, 'dm')
  const peerDm = chat(PEER_WA, 'dm')
  const group = chat(GROUP_WA, 'group')
  const enabled = new Set([ownerDm, peerDm, group])

  const options = {
    selfIds: [BOT_WA],
    gatewayToken: 'synthetic-gateway-token-for-hmac-0123456789',
    settings: () => ({ muted: false as const }),
    lines: () => LINES,
    packId: () => 'example',
    outage: () => 'Synthetic outage line for this chat.',
    packsMissingLines: () => [],
    checkPack: () => {},
    explain: async ({ request, text }: { request: string; text: string }) => {
      explainCalls.push({ request, text })
      return 'Synthetic plain explanation.'
    },
    spendAllows: () => true
  }

  function build(enabledFlag: 'on' | 'off') {
    const runtime = {
      storage,
      root,
      now: () => new Date(time),
      diskOk: () => true,
      enabledHere: (id: string) => enabled.has(id),
      alert: (kind: string) => alerts.push(kind),
      log: (event: string, fields: Record<string, string | number | boolean>) => logs.push({ event, ...fields }),
      config: {
        enabled: enabledFlag,
        port: 9884,
        publicUrl: 'https://fixture.invalid',
        clientIpHeader: '',
        maxFileBytes: 5242880,
        explainPerDay: 20
      }
    }
    return createAgents(runtime, options)
  }

  let agents = build('on')
  const at = new Date(time).toISOString()
  storage.tx((db) => {
    for (const [subject, wa, dm] of [
      ['owner', OWNER_WA, ownerDm],
      ['peer', PEER_WA, peerDm]
    ] as const) {
      db.prepare('INSERT INTO identity (wa_id,subject_id,created_at) VALUES (?,?,?)').run(wa, subject, at)
      db.prepare("INSERT INTO agent_person VALUES (?,'allowed',?,'fixture',?)").run(subject, dm, at)
    }
    db.prepare("INSERT INTO agent_client VALUES ('app','registered','codex','[]',?,?)").run(at, at)
    db.prepare(
      "INSERT INTO agent_connection VALUES ('owner-conn','owner','app','test-box','codex',?,'active',NULL,?,?,NULL)"
    ).run('https://fixture.invalid/mcp', at, at)
    db.prepare(
      "INSERT INTO agent_connection VALUES ('peer-conn','peer','app','peer-box','claude-code',?,'active',NULL,?,?,NULL)"
    ).run('https://fixture.invalid/mcp', at, at)
  })

  const ownerMcp: Actor = { door: 'mcp', subjectId: 'owner', connectionId: 'owner-conn', app: 'codex' }
  const peerMcp: Actor = { door: 'mcp', subjectId: 'peer', connectionId: 'peer-conn', app: 'claude-code' }
  const ownerSession = agents.service.checkIn(ownerMcp, {
    clientSessionId: OWNER_CLIENT,
    name: 'game map',
    project: 'gameproj',
    state: 'working'
  }).session
  const peerSession = agents.service.checkIn(peerMcp, {
    clientSessionId: PEER_CLIENT,
    name: 'peer notes',
    project: 'peerproj',
    state: 'working'
  }).session

  const sent: Sent[] = []
  let midCounter = 0
  let nativeCounter = 0

  const env = {
    root,
    storage,
    logs,
    alerts,
    explainCalls,
    ownerDm,
    peerDm,
    group,
    ownerMcp,
    peerMcp,
    ownerSession,
    peerSession,
    ownerClient: OWNER_CLIENT,
    peerClient: PEER_CLIENT,
    get agents() {
      return agents
    },
    get service() {
      return agents.service
    },
    now: () => new Date(time),
    nowMs: () => time,
    advance: (ms: number) => {
      time += ms
    },
    one: (sql: string, ...args: string[]) =>
      storage.read((db) =>
        db
          .prepare(sql)
          .pluck()
          .get(...args)
      ) as unknown,
    rows: (sql: string, ...args: string[]) =>
      storage.read((db) => db.prepare(sql).all(...args)) as Record<string, unknown>[],
    refreshMembership: () => {
      expect(agents.membership.put(GROUP_WA, 'Build group', [{ id: BOT_WA }, { id: OWNER_WA }, { id: PEER_WA }])).toBe(
        true
      )
    },
    turnActor(subjectId: string, chatId: string, chatType: 'dm' | 'group'): Actor {
      return { door: 'turn', subjectId, chatId, chatType }
    },
    waActor(subjectId: string, chatId: string, chatType: 'dm' | 'group'): Actor {
      return { door: 'whatsapp', subjectId, chatId, chatType, provenance: 'authored', eventAtMs: time }
    },
    async ingress(input: {
      kind: 'dm' | 'group'
      chat: string
      sender: string
      text: string
      quotedMid?: string
      mentionsBot?: boolean
      provenance?: 'authored' | 'forwarded'
      mid?: string
    }) {
      const mid = input.mid ?? `synthetic-mid-${++midCounter}`
      return agents.service.ingress({
        kind: input.kind,
        chat: input.chat,
        sender: input.sender,
        mid,
        text: input.text,
        provenance: input.provenance ?? 'authored',
        quotedMid: input.quotedMid,
        mentionsBot: input.mentionsBot ?? false,
        eventAtMs: time
      })
    },
    /** Adapter loop: poll caps, claim due deliveries, ack confirmed with a synthetic native id. */
    deliver(): Sent[] {
      agents.service.poll({ send: true, mentions: true, groups: true, resolveLid: true })
      const fresh: Sent[] = []
      for (let round = 0; round < 50; round++) {
        const due = agents.outbox.due(new Date(time))
        if (!due.length) break
        let progressed = false
        for (const { id } of due) {
          const delivery = agents.outbox.claim(id, new Date(time))
          if (!delivery) continue
          progressed = true
          const nativeId = `native-${++nativeCounter}`
          expect(agents.outbox.ack(id, delivery.chat, 'confirmed', [nativeId])).toBe(true)
          const record = { delivery, nativeId }
          sent.push(record)
          fresh.push(record)
        }
        if (!progressed) break
      }
      return fresh
    },
    findSent(predicate: (s: Sent) => boolean): Sent {
      const hit = [...sent].reverse().find(predicate)
      if (!hit) throw new Error('expected a delivered message')
      return hit
    },
    restart(enabledFlag: 'on' | 'off' = 'on') {
      agents.service.shutdown()
      agents = build(enabledFlag)
      return agents
    },
    scanDisk(canary: string): string[] {
      const hits: string[] = []
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name)
          if (entry.isDirectory()) walk(path)
          else if (readFileSync(path).toString('latin1').includes(canary)) hits.push(path)
        }
      }
      walk(root)
      return hits
    }
  }
  return env
}

type Env = ReturnType<typeof makeEnv>

function thrownCode(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return undefined
}

async function rejectedCode(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return undefined
}

/** DM `/dev` list (creates the number/letter snapshot), then deliver the reply. */
async function dmList(env: Env) {
  expect(await env.ingress({ kind: 'dm', chat: OWNER_WA, sender: OWNER_WA, text: '/dev' })).toBe(true)
  return env.deliver()
}

async function groupDev(env: Env, senderWa: string) {
  env.refreshMembership()
  expect(await env.ingress({ kind: 'group', chat: GROUP_WA, sender: senderWa, text: '/dev' })).toBe(true)
  return env.deliver().filter((s) => s.delivery.chat === GROUP_WA)
}

async function shareOwnerSession(env: Env) {
  env.refreshMembership()
  await dmList(env)
  expect(await env.ingress({ kind: 'dm', chat: OWNER_WA, sender: OWNER_WA, text: '/dev share 1 to A' })).toBe(true)
  const reply = env.deliver().at(-1)
  expect(reply?.delivery.text).toContain('*Session Shared*')
  expect(env.one('SELECT count(*) FROM agent_share WHERE session_id=?', env.ownerSession)).toBe(1)
  return reply!
}

/** Prepare a draft through the turn door and confirm it with `send K7` from the same chat/person. */
async function prepareAndConfirm(
  env: Env,
  input: {
    actor: Actor
    chatWa: string
    senderWa: string
    kind: 'dm' | 'group'
    session: string
    want: 'message' | 'file' | 'next_result_here'
    fileTo?: 'dm' | 'here'
    instruction?: string
  }
) {
  const prepared = env.storage.tx((db) =>
    env.service.prepare(db, input.actor, {
      session: input.session,
      want: input.want,
      fileTo: input.fileTo,
      instruction: input.instruction
    })
  )
  expect(prepared.status).toBe('ready')
  env.advance(2000)
  env.deliver()
  const confirm = env.findSent((s) => /Reply `send [A-Z]\d` To Confirm/.test(s.delivery.text))
  const code = /send ([A-Z]\d)/.exec(confirm.delivery.text)?.[1]
  expect(code).toBeTruthy()
  expect(
    await env.ingress({
      kind: input.kind,
      chat: input.chatWa,
      sender: input.senderWa,
      text: `send ${code}`
    })
  ).toBe(true)
  env.advance(1000)
  const after = env.deliver()
  return { prepared, confirm, code: code!, after }
}

describe('agents groups replay (UAT 11-22)', () => {
  it("UAT 11/13/15: sharing shows name+state only; Ali sees only Ali's shared sessions, with no hints about others", async () => {
    const env = makeEnv()
    env.refreshMembership()

    // Ali before any sharing: same empty words as any stranger, no session/machine/project facts.
    const aliEmpty = await groupDev(env, PEER_WA)
    expect(aliEmpty.at(-1)?.delivery.text).toContain('*No Sessions Shared Here*')
    expect(env.service.lookup(env.turnActor('peer', env.group, 'group'), 'sessions')).toEqual([])
    expect(env.service.lookup(env.turnActor('peer', env.group, 'group'), 'problem')).toEqual({
      code: 'ask_in_dm'
    })
    expect(env.service.factsLine(env.turnActor('peer', env.group, 'group'), true)).toContain('shares 0 sessions here')
    expect(env.service.factsLine(env.turnActor('peer', env.group, 'group'), true)).not.toContain('game map')

    // Owner shares session 1 to group A from the DM.
    const shareReply = await shareOwnerSession(env)
    expect(shareReply.delivery.text).toContain('Group: Build group')
    expect(shareReply.delivery.text).toContain('They See: Name And State')

    // Group /dev for the owner: name + state only. No machine, app, project or peer session.
    const ownerGroup = await groupDev(env, OWNER_WA)
    const ownerText = ownerGroup.at(-1)?.delivery.text ?? ''
    expect(ownerText).toContain('*Your Sessions Here*')
    expect(ownerText).toContain('*game map*')
    expect(ownerText).not.toContain('test-box')
    expect(ownerText).not.toContain('gameproj')
    expect(ownerText).not.toContain('Codex')
    expect(ownerText).not.toContain('peer notes')

    // Turn-door lookup in the group is likewise name+state only, with no other keys.
    const rows = env.service.lookup(env.turnActor('owner', env.group, 'group'), 'sessions') as Record<string, unknown>[]
    expect(rows).toHaveLength(1)
    expect(Object.keys(rows[0]!).sort()).toEqual(['name', 'state'])
    expect(rows[0]).toMatchObject({ name: 'game map' })

    // Ali shares Ali's own session, then Ali's group list shows only Ali's.
    expect(await env.ingress({ kind: 'dm', chat: PEER_WA, sender: PEER_WA, text: '/dev' })).toBe(true)
    env.deliver()
    expect(await env.ingress({ kind: 'dm', chat: PEER_WA, sender: PEER_WA, text: '/dev share 1 to A' })).toBe(true)
    env.deliver()
    const aliGroup = await groupDev(env, PEER_WA)
    const aliText = aliGroup.at(-1)?.delivery.text ?? ''
    expect(aliText).toContain('*peer notes*')
    expect(aliText).not.toContain('game map')
    expect(aliText).not.toContain('peer-box')
    expect(aliText).not.toContain('peerproj')
    // The owner still sees only the owner's shared session.
    const ownerAgain = (await groupDev(env, OWNER_WA)).at(-1)?.delivery.text ?? ''
    expect(ownerAgain).toContain('*game map*')
    expect(ownerAgain).not.toContain('peer notes')
  })

  it('UAT 12: moving the session to another project removes the share and its armed group post', async () => {
    const env = makeEnv()
    await shareOwnerSession(env)
    env.refreshMembership()
    await prepareAndConfirm(env, {
      actor: env.turnActor('owner', env.group, 'group'),
      chatWa: GROUP_WA,
      senderWa: OWNER_WA,
      kind: 'group',
      session: 'game map',
      want: 'next_result_here'
    })
    expect(
      env.one("SELECT count(*) FROM agent_group_post WHERE session_id=? AND state='armed'", env.ownerSession)
    ).toBe(1)

    env.service.checkIn(env.ownerMcp, {
      clientSessionId: env.ownerClient,
      name: 'game map',
      project: 'otherproj',
      state: 'working'
    })

    expect(env.one('SELECT count(*) FROM agent_share WHERE session_id=?', env.ownerSession)).toBe(0)
    expect(
      env.one("SELECT count(*) FROM agent_group_post WHERE session_id=? AND state='armed'", env.ownerSession)
    ).toBe(0)
    const listed = (await groupDev(env, OWNER_WA)).at(-1)?.delivery.text ?? ''
    expect(listed).toContain('*No Sessions Shared Here*')
    expect(env.service.lookup(env.turnActor('owner', env.group, 'group'), 'sessions')).toEqual([])
  })

  it("UAT 14: Ali cannot instruct the owner's session by plain words, prepare, or a quoted reply (silent unmentioned, notOwner when mentioned); nothing is saved", async () => {
    const env = makeEnv()
    await shareOwnerSession(env)

    // Plain-words path: the code boundary the model may call refuses, resolving only Ali's shared names.
    expect(
      thrownCode(() =>
        env.storage.tx((db) =>
          env.service.prepare(db, env.turnActor('peer', env.group, 'group'), {
            session: 'game map',
            want: 'message',
            instruction: 'delete the old levels'
          })
        )
      )
    ).toBe('not_shared_here')
    expect(env.one('SELECT count(*) FROM agent_message WHERE session_id=?', env.ownerSession)).toBe(0)
    expect(env.one('SELECT count(*) FROM agent_draft WHERE session_id=?', env.ownerSession)).toBe(0)

    // A group result card for the owner, quoted by Ali in the group.
    env.refreshMembership()
    await prepareAndConfirm(env, {
      actor: env.turnActor('owner', env.group, 'group'),
      chatWa: GROUP_WA,
      senderWa: OWNER_WA,
      kind: 'group',
      session: 'game map',
      want: 'next_result_here'
    })
    env.service.report(env.ownerMcp, {
      session: env.ownerSession,
      clientSessionId: env.ownerClient,
      outcome: 'finished',
      text: 'Group result for the owner.'
    })
    env.refreshMembership()
    env.deliver()
    const groupCard = env.findSent(
      (s) => s.delivery.chat === GROUP_WA && s.delivery.text.includes('Group result for the owner.')
    )

    // Unmentioned quoted reply from Ali: silent, nothing queued, nothing saved for the session.
    await env.ingress({
      kind: 'group',
      chat: GROUP_WA,
      sender: PEER_WA,
      text: 'AIRA, tell game map to delete the old levels',
      quotedMid: groupCard.nativeId,
      mentionsBot: false
    })
    expect(env.deliver().filter((s) => s.delivery.chat === GROUP_WA)).toEqual([])
    expect(
      env.one("SELECT count(*) FROM agent_message WHERE session_id=? AND kind='instruction'", env.ownerSession)
    ).toBe(0)

    // Mentioning AIRA gets the in-character refusal, still saving nothing.
    expect(
      await env.ingress({
        kind: 'group',
        chat: GROUP_WA,
        sender: PEER_WA,
        text: 'tell game map to delete the old levels',
        quotedMid: groupCard.nativeId,
        mentionsBot: true
      })
    ).toBe(true)
    env.refreshMembership()
    const refusal = env.deliver().find((s) => s.delivery.chat === GROUP_WA)
    expect(refusal?.delivery.text).toContain('Only its owner can instruct game map.')
    await env.ingress({
      kind: 'group',
      chat: GROUP_WA,
      sender: PEER_WA,
      text: 'another reply',
      quotedMid: groupCard.nativeId,
      mentionsBot: true
    })
    env.advance(11_000)
    const stale = env.deliver().find((s) => s.delivery.chat === GROUP_WA)
    expect(stale?.delivery.text).toContain('Only its owner can instruct this session.')
    expect(stale?.delivery.text).not.toContain('game map')
    expect(
      env.one("SELECT count(*) FROM agent_message WHERE session_id=? AND kind='instruction'", env.ownerSession)
    ).toBe(0)
  })

  it('UAT 16: nothing posts to the group before card + send K7; then one mentioned post, and the next result stays in DM', async () => {
    const env = makeEnv()
    await shareOwnerSession(env)
    env.refreshMembership()

    // Drafting (the "update us here" intent) creates only a confirm card; no armed post exists yet.
    const prepared = env.storage.tx((db) =>
      env.service.prepare(db, env.turnActor('owner', env.group, 'group'), {
        session: 'game map',
        want: 'next_result_here'
      })
    )
    expect(prepared.status).toBe('ready')
    expect(
      env.one("SELECT count(*) FROM agent_group_post WHERE session_id=? AND state='armed'", env.ownerSession)
    ).toBe(0)
    env.advance(2000)
    env.deliver()
    const confirmCard = env.findSent((s) => /Reply `send [A-Z]\d` To Confirm/.test(s.delivery.text))
    expect(confirmCard.delivery.text).toContain('Its Next Result Will Be Posted In: Build group')
    // A result arriving before confirmation must not post to the group.
    env.service.report(env.ownerMcp, {
      session: env.ownerSession,
      clientSessionId: env.ownerClient,
      outcome: 'finished',
      text: 'First result before confirmation.'
    })
    env.refreshMembership()
    env.deliver()
    expect(env.findSent((s) => s.delivery.text.includes('First result before confirmation.')).delivery.chat).toBe(
      OWNER_WA
    )
    expect(
      env.rows(
        "SELECT delivery_id FROM agent_outbox o JOIN chat c USING(chat_id) WHERE c.wa_id=? AND o.moment='finished'",
        GROUP_WA
      )
    ).toEqual([])

    // Confirm: groupNext card in the group, post armed exactly once.
    const code = /send ([A-Z]\d)/.exec(confirmCard.delivery.text)?.[1]
    expect(await env.ingress({ kind: 'group', chat: GROUP_WA, sender: OWNER_WA, text: `send ${code}` })).toBe(true)
    env.deliver()
    expect(
      env.findSent((s) => s.delivery.chat === GROUP_WA && s.delivery.text.includes('Next Result Posts Here'))
    ).toBeTruthy()
    expect(
      env.one("SELECT count(*) FROM agent_group_post WHERE session_id=? AND state='armed'", env.ownerSession)
    ).toBe(1)

    // The next result posts once to the group, with a native mention of the owner and no machine/project.
    env.service.report(env.ownerMcp, {
      session: env.ownerSession,
      clientSessionId: env.ownerClient,
      outcome: 'finished',
      text: 'The posted result text.'
    })
    env.refreshMembership()
    const posted = env.deliver()
    const groupPost = posted.find(
      (s) => s.delivery.chat === GROUP_WA && s.delivery.text.includes('The posted result text.')
    )
    expect(groupPost).toBeTruthy()
    expect(groupPost!.delivery.text.startsWith('@You ')).toBe(true)
    expect(groupPost!.delivery.mentions).toEqual([OWNER_WA])
    expect(groupPost!.delivery.text).toContain('> The posted result text.')
    expect(groupPost!.delivery.text).not.toContain('test-box')
    expect(groupPost!.delivery.text).not.toContain('gameproj')
    expect(env.one('SELECT state FROM agent_group_post WHERE session_id=?', env.ownerSession)).toBe('used')

    // The following result stays in the DM only.
    env.service.report(env.ownerMcp, {
      session: env.ownerSession,
      clientSessionId: env.ownerClient,
      outcome: 'finished',
      text: 'A later result stays home.'
    })
    env.refreshMembership()
    const later = env.deliver()
    expect(
      later.filter((s) => s.delivery.chat === GROUP_WA && s.delivery.text.includes('A later result stays home.'))
    ).toEqual([])
    expect(later.find((s) => s.delivery.text.includes('A later result stays home.'))?.delivery.chat).toBe(OWNER_WA)
  })

  it('UAT 17: a file asked for in the group is confirmed naming the group, travels as one document, and a wrong-length upload is refused', async () => {
    const env = makeEnv()
    await shareOwnerSession(env)
    env.refreshMembership()

    const { confirm } = await prepareAndConfirm(env, {
      actor: env.turnActor('owner', env.group, 'group'),
      chatWa: GROUP_WA,
      senderWa: OWNER_WA,
      kind: 'group',
      session: 'game map',
      want: 'file',
      fileTo: 'here',
      instruction: 'Make an HTML proposal and send it here'
    })
    expect(confirm.delivery.text).toContain('File Will Be Posted In: Build group')

    const fileRow = env.rows('SELECT file_id FROM agent_file WHERE target_chat_id=?', env.group)[0] as {
      file_id: string
    }
    expect(fileRow.file_id).toBeTruthy()

    // The agent picks up the instruction carrying the file request, then uploads.
    const call = 'call-file-1'
    const handed = await env.service.reserve(
      env.ownerMcp,
      { session: env.ownerSession, clientSessionId: env.ownerClient, call, seconds: 0, resend: false },
      new AbortController().signal
    )
    expect(handed).toHaveLength(1)
    expect(handed[0]).toMatchObject({ kind: 'instruction', text: 'Make an HTML proposal and send it here' })
    expect(handed[0]!.file_request?.id).toBe(fileRow.file_id)
    env.service.settle(call, true)

    const body = Buffer.from('<html><body>Synthetic proposal</body></html>')
    const started = env.service.startFile(env.ownerMcp, {
      session: env.ownerSession,
      clientSessionId: env.ownerClient,
      requestId: fileRow.file_id,
      filename: 'proposal.html',
      bytes: body.length
    })
    // A mismatched Content-Length is refused and the request survives for one correct retry.
    expect(
      await rejectedCode(() =>
        env.service.storeFile(
          started.token,
          body.length + 5,
          (async function* () {
            yield body
          })()
        )
      )
    ).toBe('file_refused')
    const retried = env.service.startFile(env.ownerMcp, {
      session: env.ownerSession,
      clientSessionId: env.ownerClient,
      requestId: fileRow.file_id,
      filename: 'proposal.html',
      bytes: body.length
    })
    await env.service.storeFile(
      retried.token,
      body.length,
      (async function* () {
        yield body
      })()
    )

    env.refreshMembership()
    const delivered = env.deliver()
    const fileSent = delivered.find((s) => s.delivery.file)
    expect(fileSent).toBeTruthy()
    expect(fileSent!.delivery.chat).toBe(GROUP_WA)
    expect(fileSent!.delivery.text).toContain('File Ready')
    expect(fileSent!.delivery.file?.name).toBe('proposal.html')
    expect(fileSent!.delivery.file?.mime).toBe('text/html')
    expect(Buffer.from(fileSent!.delivery.file!.base64, 'base64').equals(body)).toBe(true)
    expect(env.one('SELECT state FROM agent_file WHERE file_id=?', fileRow.file_id)).toBe('sent')
  })

  it('UAT 18: "explain this" answers once, in character, in the DM only; the second request is gone', async () => {
    const env = makeEnv()
    await shareOwnerSession(env)
    env.refreshMembership()
    await prepareAndConfirm(env, {
      actor: env.turnActor('owner', env.group, 'group'),
      chatWa: GROUP_WA,
      senderWa: OWNER_WA,
      kind: 'group',
      session: 'game map',
      want: 'next_result_here'
    })
    env.service.report(env.ownerMcp, {
      session: env.ownerSession,
      clientSessionId: env.ownerClient,
      outcome: 'finished',
      text: 'Explainable result text.'
    })
    env.refreshMembership()
    env.deliver()
    const groupCard = env.findSent(
      (s) => s.delivery.chat === GROUP_WA && s.delivery.text.includes('Explainable result text.')
    )

    expect(
      await env.ingress({
        kind: 'group',
        chat: GROUP_WA,
        sender: OWNER_WA,
        text: 'explain this more simply',
        quotedMid: groupCard.nativeId,
        mentionsBot: true
      })
    ).toBe(true)
    expect(env.explainCalls).toHaveLength(1)
    expect(env.explainCalls[0]).toMatchObject({ text: 'Explainable result text.', request: 'more simply' })
    const explained = env.deliver()
    const dmExplanation = explained.find(
      (s) => s.delivery.chat === OWNER_WA && s.delivery.text.includes('Synthetic plain explanation.')
    )
    expect(dmExplanation).toBeTruthy()
    expect(
      explained.filter((s) => s.delivery.chat === GROUP_WA && s.delivery.text.includes('Synthetic plain explanation.'))
    ).toEqual([])

    // Second time: the text was taken atomically, so gone -- and no second model call.
    expect(
      await env.ingress({
        kind: 'group',
        chat: GROUP_WA,
        sender: OWNER_WA,
        text: 'explain this more simply',
        quotedMid: groupCard.nativeId,
        mentionsBot: true
      })
    ).toBe(true)
    expect(env.explainCalls).toHaveLength(1)
    env.refreshMembership()
    const gone = env
      .deliver()
      .find((s) => s.delivery.chat === OWNER_WA && s.delivery.text.includes('I no longer have that.'))
    expect(gone).toBeTruthy()
  })

  it('UAT 19: /dev data, /dev forget and /dev disconnect match the tables and end agent access', async () => {
    const env = makeEnv()
    await dmList(env)
    await prepareAndConfirm(env, {
      actor: env.turnActor('owner', env.ownerDm, 'dm'),
      chatWa: OWNER_WA,
      senderWa: OWNER_WA,
      kind: 'dm',
      session: 'game map',
      want: 'message',
      instruction: 'Waiting instruction for data.'
    })
    expect(env.one("SELECT count(*) FROM agent_message WHERE session_id=? AND state='waiting'", env.ownerSession)).toBe(
      1
    )

    expect(await env.ingress({ kind: 'dm', chat: OWNER_WA, sender: OWNER_WA, text: '/dev data' })).toBe(true)
    const data = env.deliver().at(-1)?.delivery.text ?? ''
    expect(data).toContain('*What I Store*')
    expect(data).toContain('test-box')
    expect(data).toContain('Kept: Name, Project, State')
    expect(data).toContain('Waiting Messages: 1')
    expect(data).toContain('Agent Texts: Deleted Within 24 Hours')

    expect(await env.ingress({ kind: 'dm', chat: OWNER_WA, sender: OWNER_WA, text: '/dev forget 1' })).toBe(true)
    const forget = env.deliver().at(-1)?.delivery.text ?? ''
    expect(forget).toContain('*Session Forgotten*')
    expect(forget).toContain('Waiting Messages: 1 Deleted')
    expect(forget).toContain('Backups: May Keep Its Name Until They Expire')
    expect(env.one('SELECT count(*) FROM agent_session WHERE session_id=?', env.ownerSession)).toBe(0)
    expect(
      thrownCode(() =>
        env.service.report(env.ownerMcp, {
          session: env.ownerSession,
          clientSessionId: env.ownerClient,
          outcome: 'finished',
          text: 'Should not be accepted.'
        })
      )
    ).toBe('unknown_session')

    // A fresh check-in re-creates the session (same client id), then disconnect ends the machine.
    env.service.checkIn(env.ownerMcp, {
      clientSessionId: env.ownerClient,
      name: 'game map',
      project: 'gameproj',
      state: 'working'
    })
    await dmList(env)
    await prepareAndConfirm(env, {
      actor: env.turnActor('owner', env.ownerDm, 'dm'),
      chatWa: OWNER_WA,
      senderWa: OWNER_WA,
      kind: 'dm',
      session: 'game map',
      want: 'message',
      instruction: 'Waiting instruction for disconnect.'
    })
    expect(await env.ingress({ kind: 'dm', chat: OWNER_WA, sender: OWNER_WA, text: '/dev disconnect test-box' })).toBe(
      true
    )
    const disconnected = env.deliver().at(-1)?.delivery.text ?? ''
    expect(disconnected).toContain('*Machine Disconnected*')
    expect(disconnected).toContain('Sessions Removed: 1')
    expect(disconnected).toContain('Waiting Messages: 1 Deleted')
    expect(env.one("SELECT state FROM agent_connection WHERE connection_id='owner-conn'")).toBe('ended')
    expect(() =>
      env.service.checkIn(env.ownerMcp, {
        clientSessionId: env.ownerClient,
        name: 'game map',
        project: 'gameproj',
        state: 'working'
      })
    ).toThrowError()
    expect(() =>
      env.service.report(env.ownerMcp, {
        session: env.ownerSession,
        clientSessionId: env.ownerClient,
        outcome: 'finished',
        text: 'After disconnect.'
      })
    ).toThrowError()
  })

  it('UAT 20: a native permission approval cannot be given through AIRA; owner messages cannot change permission rules', async () => {
    const env = makeEnv()
    // The service surface handed to every door has no permission-answering operation.
    const surface = Object.keys(env.service)
    expect(surface.sort()).toEqual(
      [
        'ask',
        'checkIn',
        'factsLine',
        'ingress',
        'inspect',
        'lookup',
        'poll',
        'prepare',
        'report',
        'reserve',
        'settle',
        'shutdown',
        'startFile',
        'storeFile',
        'sweep'
      ].sort()
    )

    // Even explicit owner wording is handed over as an ordinary instruction: it does not
    // change the session's state, and the agent keeps its own (native) permission rules.
    await prepareAndConfirm(env, {
      actor: env.turnActor('owner', env.ownerDm, 'dm'),
      chatWa: OWNER_WA,
      senderWa: OWNER_WA,
      kind: 'dm',
      session: 'game map',
      want: 'message',
      instruction: 'Approve the native permission prompt for running the tests.'
    })
    const call = 'call-permission-1'
    const handed = await env.service.reserve(
      env.ownerMcp,
      { session: env.ownerSession, clientSessionId: env.ownerClient, call, seconds: 0, resend: false },
      new AbortController().signal
    )
    expect(handed).toHaveLength(1)
    expect(handed[0]?.text).toBe('Approve the native permission prompt for running the tests.')
    expect(handed[0]).not.toHaveProperty('permission')
    env.service.settle(call, true)
    expect(env.one('SELECT state FROM agent_session WHERE session_id=?', env.ownerSession)).not.toBe('approved')
  })

  it('UAT 21: restart returns a reserved message to waiting without loss; a stopped install reports the per-chat outage line', async () => {
    const env = makeEnv()
    await prepareAndConfirm(env, {
      actor: env.turnActor('owner', env.ownerDm, 'dm'),
      chatWa: OWNER_WA,
      senderWa: OWNER_WA,
      kind: 'dm',
      session: 'game map',
      want: 'message',
      instruction: 'Survive the restart.'
    })
    const waitingId = env.one(
      "SELECT message_id FROM agent_message WHERE session_id=? AND state='waiting'",
      env.ownerSession
    ) as string
    expect(waitingId).toBeTruthy()

    // An open wait is ended by shutdown; then a fresh instance recovers the reservation below.
    const controller = new AbortController()
    const openWait = env.service.reserve(
      env.peerMcp,
      { session: env.peerSession, clientSessionId: env.peerClient, call: 'call-wait-1', seconds: 110, resend: false },
      controller.signal
    )
    const call = 'call-restart-1'
    const first = await env.service.reserve(
      env.ownerMcp,
      { session: env.ownerSession, clientSessionId: env.ownerClient, call, seconds: 0, resend: false },
      new AbortController().signal
    )
    expect(first.map((m) => m.id)).toEqual([waitingId])

    env.restart('on')
    await expect(openWait).resolves.toEqual([])
    expect(env.one('SELECT state FROM agent_message WHERE message_id=?', waitingId)).toBe('waiting')

    const secondCall = 'call-restart-2'
    const second = await env.service.reserve(
      env.ownerMcp,
      { session: env.ownerSession, clientSessionId: env.ownerClient, call: secondCall, seconds: 0, resend: false },
      new AbortController().signal
    )
    expect(second).toEqual(first)
    env.service.settle(secondCall, true)
    expect(env.one('SELECT state FROM agent_message WHERE message_id=?', waitingId)).toBe('picked_up')

    // Stopped (agents off): poll still reports the marked chats with their own outage line,
    // and ingress accepts nothing.
    const disabled = env.restart('off')
    const poll = disabled.service.poll({ send: false, mentions: false, groups: false, resolveLid: false })
    const ownerChat = poll.chats.find((c) => c.id === OWNER_WA)
    expect(ownerChat).toMatchObject({ on: false, outage: 'Synthetic outage line for this chat.' })
    expect(poll.deliveries).toEqual([])
    expect(
      await disabled.service.ingress({
        kind: 'dm',
        chat: OWNER_WA,
        sender: OWNER_WA,
        mid: 'synthetic-while-off',
        text: '/dev',
        provenance: 'authored',
        mentionsBot: false,
        eventAtMs: env.nowMs()
      })
    ).toBe(false)
  })

  it('UAT 22 + clock expiry: canaries live only in the spool, never in the database or logs, and are gone after the deadline / next start', async () => {
    const env = makeEnv()
    const reportCanary = 'CANARY-REPORT-7f3a'
    const questionCanary = 'CANARY-QUESTION-91bc'
    const instructionCanary = 'CANARY-INSTRUCTION-42de'

    env.service.report(env.ownerMcp, {
      session: env.ownerSession,
      clientSessionId: env.ownerClient,
      outcome: 'finished',
      text: `Report ${reportCanary} done.`
    })
    env.service.ask(env.ownerMcp, {
      session: env.ownerSession,
      clientSessionId: env.ownerClient,
      question: `Question ${questionCanary}?`
    })
    env.deliver()
    const reportCard = env.findSent((s) => s.delivery.text.includes(reportCanary))

    // The owner's quoted instruction is a waiting message with its own canary.
    expect(
      await env.ingress({
        kind: 'dm',
        chat: OWNER_WA,
        sender: OWNER_WA,
        text: `Now do ${instructionCanary} please`,
        quotedMid: reportCard.nativeId
      })
    ).toBe(true)
    env.deliver()

    // While texts are live they may exist only under agents/text, nowhere else on disk or in logs.
    for (const canary of [reportCanary, questionCanary, instructionCanary]) {
      const hits = env.scanDisk(canary)
      expect(hits.length).toBeGreaterThan(0)
      expect(hits.every((p) => p.includes(join('agents', 'text')))).toBe(true)
      expect(JSON.stringify(env.logs)).not.toContain(canary)
    }

    // Clock: past the 23h50m text deadline and the 23h waiting expiry, a sweep told by the
    // (advanced) clock expires the waiting instruction and purges every spool text.
    env.advance(25 * HOUR)
    env.service.sweep(env.now())
    expect(env.one("SELECT state FROM agent_message WHERE kind='instruction' AND session_id=?", env.ownerSession)).toBe(
      'expired'
    )
    for (const canary of [reportCanary, questionCanary, instructionCanary]) {
      expect(env.scanDisk(canary)).toEqual([])
    }
    expect(JSON.stringify(env.logs)).not.toContain(reportCanary)

    // And if the core was down across the deadline, the scrub happens at the next start.
    const env2 = makeEnv()
    env2.service.report(env2.ownerMcp, {
      session: env2.ownerSession,
      clientSessionId: env2.ownerClient,
      outcome: 'finished',
      text: `Report ${reportCanary} again.`
    })
    env2.deliver()
    expect(env2.scanDisk(reportCanary).length).toBeGreaterThan(0)
    env2.advance(25 * HOUR)
    env2.restart('on')
    expect(env2.scanDisk(reportCanary)).toEqual([])
  })
})
