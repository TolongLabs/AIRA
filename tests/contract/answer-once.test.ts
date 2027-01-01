import { describe, expect, it, vi } from 'vitest'
import { ModelError } from '../../src/models/types.js'
import { ensureSubject, getChat } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { interruptRunningTurns } from '../../src/storage/recovery.js'
import { closeTurnAsFailed, openTurn, receiveInbound } from '../../src/storage/turns.js'
import type { TurnServiceDeps } from '../../src/turn/pipeline.js'
import { claimPending, storeUserMessage } from '../../src/turn/window.js'
import type { GatewayMessage } from '../harness/gateway.js'
import { CHAT as APP_CHAT, msg, queueModel, startApp } from '../support/app.js'
import { runResult, startTestCore, type TestCore } from '../support/core.js'

// A turn that claimed an earlier unanswered message answers for it (docs/trd/reliability.md#repeat-requests).

const CHAT = 'test-chat-g1'
const FINDINGS = JSON.stringify({
  title: 'Test findings',
  question: 'What is known?',
  summary: 'A short summary.',
  keyFindings: [1, 2, 3].map((n) => ({ text: `Finding ${n}`, sources: [1] })),
  sections: [1, 2].map((n) => ({ heading: `Section ${n}`, body: 'Source text.', sources: [1] })),
  limitations: [],
  sources: [
    { n: 1, title: 'Source', url: 'https://example.com/', domain: 'example.com', accessedAt: '2026-11-17T00:00:00Z' }
  ]
})
const message = (mid: string): GatewayMessage => ({
  chat: { waId: CHAT, kind: 'group' },
  sender: 'test-member-alice',
  mid,
  text: `invented text ${mid}`
})

/** Leaves a message as a crash does: stored, claimed by its turn, unanswered. */
function store(core: Pick<TestCore, 'storage'>, chatId: string, mid: string, turnId: string): void {
  const chat = getChat(core.storage, chatId)!
  const senderId = ensureSubject(core.storage, 'test-member-alice')
  receiveInbound(core.storage, {
    chatId: chat.chatId,
    mid,
    senderId,
    onNew: (db) => void storeUserMessage(db, { chatId, senderId, content: `invented text ${mid}`, mid })
  })
  openTurn(core.storage, {
    turnId,
    chatId,
    senderId,
    kind: 'reply',
    mids: [mid],
    also: (db) => void claimPending(db, chatId, turnId, mid)
  })
}

function crashed(core: Pick<TestCore, 'storage'>, chatId: string, mid: string): void {
  store(core, chatId, mid, `turn-${mid}`)
  interruptRunningTurns(core.storage)
}

/** A core with `mid-1` left by a crash, and a runner that records what each turn was asked. */
async function setup(run?: (call: number) => Promise<void>, deps?: Partial<TurnServiceDeps>) {
  const asked: string[] = []
  const core = await startTestCore({
    runner: {
      async run({ messages }) {
        asked.push(JSON.stringify(messages.filter((entry) => entry.role === 'user')))
        await run?.(asked.length)
        return runResult(`reply ${asked.length}`)
      }
    },
    ...(deps ? { deps } : {})
  })
  const chatId = core.activate(CHAT)
  crashed(core, chatId, 'mid-1')
  const send = async (mid: string) => (await core.gateway.send(message(mid))).content
  return { core, chatId, asked, send }
}

/** The state of the turn that holds a message's window row: the turn that was given it to answer. */
const claimer = (core: Pick<TestCore, 'storage'>, mid: string) =>
  core.storage.read((db) =>
    db
      .prepare('SELECT t.state FROM session_message s JOIN turn t ON t.turn_id=s.turn_id WHERE s.mid=?')
      .pluck()
      .get(mid)
  )

/** A model call that stays open until `release` is called. */
function held() {
  let release = () => {}
  let started = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const entered = new Promise<void>((resolve) => {
    started = resolve
  })
  return {
    release: () => release(),
    entered,
    run: async (call: number) => {
      if (call !== 1) return
      started()
      await gate
    }
  }
}

describe('a message another turn claimed', () => {
  it('delivered: the repeat gets no reply and runs no turn', async () => {
    const { asked, send } = await setup()
    expect(await send('mid-2')).toBe('reply 1')
    expect(asked[0]).toContain('invented text mid-1')
    expect(await send('mid-1')).toBe('NO_REPLY')
    expect(asked).toHaveLength(1)
  })

  it('long after: the repeat still gets no reply once the window rows are pruned', async () => {
    const { core, asked, send } = await setup()
    await send('mid-2')
    core.storage.tx((db) => db.prepare('DELETE FROM session_message').run())
    expect(await send('mid-1')).toBe('NO_REPLY')
    expect(asked).toHaveLength(1)
  })

  it('running: the repeat waits for the claiming turn', async () => {
    const model = held()
    const { asked, send } = await setup(model.run)
    const newer = send('mid-2')
    await model.entered
    const repeat = send('mid-1')
    await new Promise((resolve) => setTimeout(resolve, 100))
    model.release()
    expect(await newer).toBe('reply 1')
    expect(await repeat).toBe('NO_REPLY')
    expect(asked).toHaveLength(1)
  })

  it('cancelled: the repeat runs and answers the message', async () => {
    const model = held()
    const { core, chatId, send } = await setup(model.run)
    const newer = send('mid-2')
    await model.entered
    core.turns.cancel(chatId)
    model.release()
    expect(await newer).toBe('NO_REPLY')
    expect(await send('mid-1')).toBe('reply 2')
    expect(claimer(core, 'mid-1')).toBe('delivered')
  })

  it('failed with the error line: the repeat runs and answers the message', async () => {
    const { core, send } = await setup(async (call) => {
      if (call === 1) throw new Error('invented fault')
    })
    const line = await send('mid-2')
    expect(line).not.toBe('NO_REPLY')
    expect(await send('mid-1')).toBe('reply 2')
    expect(claimer(core, 'mid-1')).toBe('delivered')
  })

  it('rejected with no reply: both repeats run and see their own text', async () => {
    const { core, chatId, send } = await setup()
    store(core, chatId, 'mid-2', 'turn-mid-2')
    closeTurnAsFailed(core.storage, { turnId: 'turn-mid-2', closeInbound: false })
    expect(await send('mid-1')).toBe('reply 1')
    expect(claimer(core, 'mid-1')).toBe('delivered')
    expect(await send('mid-2')).toBe('reply 2')
    expect(claimer(core, 'mid-2')).toBe('delivered')
  })

  it('same batch: a repeat that joins behind a newer message answers both once', async () => {
    const { asked, send } = await setup()
    const newer = send('mid-2')
    await new Promise((resolve) => setTimeout(resolve, 5))
    const repeat = send('mid-1')
    expect([await newer, await repeat]).toEqual(['NO_REPLY', 'reply 1'])
    expect(asked[0]).toContain('invented text mid-1')
    expect(asked[0]).toContain('invented text mid-2')
    expect(await send('mid-2')).toBe('NO_REPLY')
    expect(asked).toHaveLength(1)
  })

  it('a reply written by code after a failed model call does not answer it: the repeat runs', async () => {
    const model = queueModel([new ModelError('transient', 'invented outage'), new ModelError('transient', 'again')])
    const { app, gateway } = await startApp(model, {
      reportRenderer: async () => ({ pdf: Buffer.from('%PDF-test'), pages: 1 }),
      config: (config) => {
        config.llm.maxRetries = 0
      }
    })
    const chat = app.storage.read((db) => db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(APP_CHAT))
    const member = ensureSubject(app.storage, 'test-member-alice')
    const at = new Date().toISOString()
    app.storage.tx((db) =>
      db
        .prepare(
          `INSERT INTO research_job (job_id, chat_id, requester_id, topic, wants_pdf, state, payload, run_after,
             findings, offer, offer_expires_at, delivered_at, created_at, updated_at, ended_at)
           VALUES ('res_t', ?, ?, 'A topic', 0, 'done', '{}', ?, ?, 'open', ?, ?, ?, ?, ?)`
        )
        .run(chat, member, at, FINDINGS, new Date(Date.now() + 600_000).toISOString(), at, at, at, at)
    )
    crashed(app, chat as string, 'mid-1')
    const handover = (await gateway.send(msg('mid-2', 'yes'))).content
    expect(model.requests.length).toBeGreaterThan(0)
    expect(handover).toContain('MEDIA:')
    expect(
      app.storage.read((db) => db.prepare("SELECT state FROM inbound_message WHERE mid='mid-1'").pluck().get())
    ).toBe('received')
  })

  it('a reply written by code does not answer it: the repeat runs', async () => {
    const model = queueModel([{ text: 'model reply' }])
    const { app, gateway } = await startApp(model)
    const chat = app.storage.read((db) => db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(APP_CHAT))
    crashed(app, chat as string, 'mid-1')
    expect((await gateway.send(msg('mid-2', '/help'))).content).not.toBe('NO_REPLY')
    expect(model.requests).toHaveLength(0)
    expect((await gateway.send(msg('mid-1', 'invented text mid-1'))).content).toContain('Model reply')
    const answeredBy = app.storage.read((db) =>
      db
        .prepare(
          `SELECT r.content FROM session_message s JOIN session_message r ON r.turn_id=s.turn_id AND r.role='assistant'
           WHERE s.mid='mid-1'`
        )
        .pluck()
        .get()
    )
    expect(answeredBy).toContain('Model reply')
  })
})

const row = (core: Pick<TestCore, 'storage'>, mid: string) =>
  core.storage.read((db) => db.prepare('SELECT state FROM inbound_message WHERE mid=?').pluck().get(mid))

describe('a crashed command that another message follows', () => {
  async function app(text: string) {
    const model = queueModel([{ text: 'model reply' }])
    const started = await startApp(model)
    const chat = started.app.storage.read((db) =>
      db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(APP_CHAT)
    ) as string
    const send = async (mid: string, words: string, sender?: string) =>
      (await started.gateway.send(msg(mid, words, sender))).content
    const senderId = ensureSubject(started.app.storage, 'test-member-alice')
    receiveInbound(started.app.storage, {
      chatId: chat,
      mid: 'mid-1',
      senderId,
      onNew: (db) => void storeUserMessage(db, { chatId: chat, senderId, content: text, mid: 'mid-1' })
    })
    openTurn(started.app.storage, {
      turnId: 'turn-mid-1',
      chatId: chat,
      senderId,
      kind: 'reply',
      mids: ['mid-1'],
      also: (db) => void claimPending(db, chat, 'turn-mid-1', 'mid-1')
    })
    interruptRunningTurns(started.app.storage)
    return { ...started, model, send }
  }

  it('runs when it is repeated', async () => {
    const { app: core, model, send } = await app('/help')
    expect(await send('mid-2', 'invented words', 'test-member-bob')).toContain('Model reply')
    expect(model.requests).toHaveLength(1)
    // The newer turn did not claim the command.
    expect(claimer(core, 'mid-1')).toBe('interrupted')
    expect(row(core, 'mid-1')).toBe('received')
    expect(await send('mid-1', '/help')).toContain('Commands You Can Use Here')
  })

  it('runs when its repeat waits behind the newer message', async () => {
    const { send } = await app('/help')
    const newer = send('mid-2', 'invented words', 'test-member-bob')
    await new Promise((resolve) => setTimeout(resolve, 5))
    const repeated = send('mid-1', '/help')
    expect(await newer).toContain('Model reply')
    expect(await repeated).toContain('Commands You Can Use Here')
  })
})

describe('a small window', () => {
  it.each([1, 2])('still holds the repeated command (context.maxMessages: %i)', async (max) => {
    const model = queueModel([{ text: 'model reply' }])
    const { app, gateway } = await startApp(model)
    const chat = app.storage.read((db) =>
      db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(APP_CHAT)
    ) as string
    setSetting(app.storage, { level: 'chat', scope: chat, key: 'context.maxMessages', value: max, actor: 'test' })
    const senderId = ensureSubject(app.storage, 'test-member-alice')
    receiveInbound(app.storage, {
      chatId: chat,
      mid: 'mid-1',
      senderId,
      onNew: (db) => void storeUserMessage(db, { chatId: chat, senderId, content: '/help', mid: 'mid-1' })
    })
    await gateway.send(msg('mid-2', 'invented words', 'test-member-bob'))
    expect((await gateway.send(msg('mid-1', '/help'))).content).toContain('Commands You Can Use Here')
    expect(model.requests).toHaveLength(1)
  })
})

describe('a command-shaped message left open for longer than ten minutes', () => {
  it('is claimed and seen by a newer turn', async () => {
    const model = queueModel([{ text: 'model reply' }])
    const { app, gateway } = await startApp(model)
    const chat = app.storage.read((db) => db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(APP_CHAT))
    crashed(app, chat as string, 'mid-1')
    app.storage.tx((db) =>
      db
        .prepare("UPDATE session_message SET content='look in /etc please', created_at=? WHERE mid='mid-1'")
        .run(new Date(Date.now() - 11 * 60_000).toISOString())
    )
    await gateway.send(msg('mid-2', 'invented words', 'test-member-bob'))
    expect(JSON.stringify(model.requests[0]!.messages)).toContain('/etc')
    expect(claimer(app, 'mid-1')).toBe('delivered')
    expect(row(app, 'mid-1')).toBe('dropped')
  })
})

describe('a cancellation whose write fails', () => {
  it('still settles the waiting message and stops the running turn', async () => {
    let signal: AbortSignal | undefined
    const core = await startTestCore({
      runner: {
        async run(input) {
          signal = input.signal
          await new Promise((resolve) => input.signal.addEventListener('abort', resolve))
          return runResult('late')
        }
      }
    })
    const chatId = core.activate(CHAT)
    const ask = (mid: string) =>
      core.turns.handle({
        type: 'turn',
        marker: { platform: 'whatsapp', kind: 'group', chat: CHAT, sender: 'test-member-alice', mid },
        text: 'invented words',
        earlier: '',
        attachments: [],
        stream: false,
        includeUsage: false,
        grantEpoch: 1
      })
    const running = ask('mid-1')
    await vi.waitFor(() => expect(signal).toBeDefined())
    const waiting = ask('mid-2')
    const tx = vi.spyOn(core.storage, 'tx').mockImplementationOnce(() => {
      throw new Error('invented disk fault')
    })
    core.turns.cancel(chatId)
    tx.mockRestore()
    expect((await waiting).content).toBe('')
    expect(signal!.aborted).toBe(true)
    await running
  })
})

describe('a repeat that waits behind the turn that answers it', () => {
  it('gets the empty reply at once, with no failed turn', async () => {
    const { app, gateway, logs } = await startApp(queueModel([{ text: 'model reply' }]))
    const chat = app.storage.read((db) => db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(APP_CHAT))
    crashed(app, chat as string, 'mid-1')
    // Command-shaped, so that it runs alone and the repeat waits for its own turn.
    const newer = gateway.send(msg('mid-2', '/nosuch words', 'test-member-bob'))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect((await gateway.send(msg('mid-1', 'invented text mid-1'))).content).toBe('NO_REPLY')
    expect((await newer).content).toContain('Model reply')
    expect(JSON.stringify(logs)).not.toContain('turn.storage_failed')
  })
})

describe('old rows that no turn claimed', () => {
  it('stay within context.maxMessages', async () => {
    const model = queueModel([{ text: 'model reply' }])
    const { app, gateway } = await startApp(model)
    const chat = app.storage.read((db) =>
      db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(APP_CHAT)
    ) as string
    setSetting(app.storage, { level: 'chat', scope: chat, key: 'context.maxMessages', value: 5, actor: 'test' })
    const senderId = ensureSubject(app.storage, 'test-member-alice')
    app.storage.tx((db) => {
      for (let n = 0; n < 300; n++)
        storeUserMessage(db, { chatId: chat, senderId, content: `old row ${n}.`, mid: `old-${n}` })
    })
    await gateway.send(msg('mid-1', 'invented words'))
    expect(JSON.stringify(model.requests[0]!.messages).match(/old row/g)!.length).toBeLessThan(5)
  })
})

describe('a chat with its context off, or no history', () => {
  const cases = [
    ['two crashed questions', 2, ''],
    ['four crashed questions', 4, ''],
    ['one crashed question and earlier gateway text', 1, 'text sent before them']
  ] as const
  const settings = [
    ['features.context', false],
    ['context.maxMessages', 0]
  ] as const

  it.each(settings.flatMap(([key, value]) => cases.map((each) => [key, ...each, value] as const)))(
    '%s: reads every message it settles (%s)',
    async (key, _, left, earlier, value) => {
      let asked = ''
      const core = await startTestCore({
        runner: {
          async run({ messages }) {
            asked = JSON.stringify(messages)
            return runResult('reply')
          }
        }
      })
      const chatId = core.activate(CHAT)
      setSetting(core.storage, { level: 'chat', scope: chatId, key, value, actor: 'test' })
      const mids = Array.from({ length: left }, (_, n) => `mid-crashed-${n}`)
      for (const mid of mids) crashed(core, chatId, mid)
      await core.turns.handle({
        type: 'turn',
        marker: { platform: 'whatsapp', kind: 'group', chat: CHAT, sender: 'test-member-alice', mid: 'mid-new' },
        text: 'invented words',
        earlier,
        attachments: [],
        stream: false,
        includeUsage: false
      })
      for (const mid of mids) {
        expect(asked).toContain(`invented text ${mid}`)
        expect(row(core, mid)).toBe('dropped')
      }
      expect(asked).toContain(earlier)
    }
  )
})

describe('a command that committed before its turn was lost', () => {
  it.each([false, true])('does not run again (another message in between: %s)', async (between) => {
    const { app, gateway } = await startApp(queueModel([{ text: 'model reply' }]))
    const muted = () =>
      app.storage.read((db) => db.prepare("SELECT value FROM setting WHERE key='muted'").pluck().get())
    const first = (await gateway.send(msg('mid-1', '/mute'))).content
    expect(muted()).toContain('by')
    // As a stop between the command's commit and the close of its turn leaves it.
    app.storage.tx((db) => {
      db.prepare("DELETE FROM session_message WHERE role='assistant'").run()
      db.prepare("UPDATE turn SET state='interrupted'").run()
      db.prepare("UPDATE inbound_message SET state='received', closed_at=NULL").run()
    })
    await gateway.send(msg('mid-2', '/unmute'))
    const after = muted()
    if (between) await gateway.send(msg('mid-3', 'invented words', 'test-member-bob'))
    expect((await gateway.send(msg('mid-1', '/mute'))).content).toBe(first)
    expect(muted()).toBe(after)
    expect(
      app.storage.read((db) => db.prepare("SELECT count(*) FROM receipt WHERE kind='mute.on'").pluck().get())
    ).toBe(1)
  })
})

describe('the identity line that code writes', () => {
  it('does not answer an earlier message: its repeat runs', async () => {
    const flagged = { text: 'I am an AI language model.' }
    const { app, gateway } = await startApp(queueModel([flagged, flagged, { text: 'model reply' }]))
    const chat = app.storage.read((db) => db.prepare('SELECT chat_id FROM chat WHERE wa_id=?').pluck().get(APP_CHAT))
    crashed(app, chat as string, 'mid-1')
    expect((await gateway.send(msg('mid-2', 'what are you?'))).content).toContain('fictional character')
    expect(row(app, 'mid-1')).toBe('received')
    expect((await gateway.send(msg('mid-1', 'invented text mid-1'))).content).toContain('Model reply')
  })
})

describe('a confirmation handed to Agents', () => {
  /** A turn that claimed `mid-1` and its own `mid-2`, and handed a confirmation to Agents. */
  async function handedOver() {
    const core = await startTestCore()
    const chatId = core.activate(CHAT)
    crashed(core, chatId, 'mid-1')
    store(core, chatId, 'mid-2', 'turn-mid-2')
    core.storage.tx((db) => db.prepare("UPDATE turn SET source='agents' WHERE turn_id='turn-mid-2'").run())
    return { core, chatId }
  }

  it.each([true, false])('has answered both when the turn closes as failed (closeInbound: %s)', async (close) => {
    const { core } = await handedOver()
    closeTurnAsFailed(core.storage, { turnId: 'turn-mid-2', closeInbound: close })
    expect([row(core, 'mid-1'), row(core, 'mid-2')]).toEqual(['dropped', 'dropped'])
  })

  it('has answered both after a restart, and settles no code row and no other chat', async () => {
    const { core, chatId } = await handedOver()
    const other = core.activate('test-chat-g2')
    store(core, other, 'mid-other', 'turn-other')
    const senderId = ensureSubject(core.storage, 'test-member-alice')
    for (const [mid, chat, sender, content] of [
      ['job-1', chatId, 'routine', 'invented job'],
      ['sched-1', chatId, senderId, '[AIRA-SCHEDULED v1 kind=reminder id=rem_1]\ninvented reminder']
    ] as const) {
      receiveInbound(core.storage, { chatId: chat, mid, senderId: sender })
      core.storage.tx((db) => {
        storeUserMessage(db, { chatId: chat, senderId: sender, content, mid })
        db.prepare("UPDATE session_message SET turn_id='turn-mid-2' WHERE mid=?").run(mid)
      })
    }
    interruptRunningTurns(core.storage)
    expect(['mid-1', 'mid-2', 'job-1', 'sched-1', 'mid-other'].map((mid) => row(core, mid))).toEqual([
      'dropped',
      'dropped',
      'received',
      'received',
      'received'
    ])
  })
})
