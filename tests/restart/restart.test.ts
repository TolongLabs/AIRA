import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { type Dirent, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { scheduledTag } from '../../src/gateway/schedule.js'
import { openDatabase } from '../../src/storage/database.js'
import { dataPaths } from '../../src/storage/startup.js'
import { FakeGateway, type GatewayMessage } from '../harness/gateway.js'
import { tmpDir } from '../support/tmp.js'

// The Restart suite (docs/trd/storage.md#tests). It kills the core process at named points and at random
// moments during a scenario, restarts it, resends as the gateway does, and checks the invariants:
// no acknowledged write is missing, no reply is sent twice, no lease is stuck, and quick_check passes.
// The process is the real core: storage, turn pipeline and gateway endpoint, with a scripted runner in place of
// a model.

const CORE_PROCESS = join(import.meta.dirname, 'core-process.ts')
const CHATS = ['test-chat-a', 'test-chat-b'] as const
// The gateway sends the identical request up to six times with the same message id (spike S-3).
const GATEWAY_ATTEMPTS = 6

interface Core {
  proc: ChildProcess
  /** The gateway endpoint. */
  port: number
  /** The suite's control port: files, snapshots, queue state. */
  control: number
  exited: Promise<number | null>
  alive: boolean
}

const cores: Core[] = []

afterEach(() => {
  for (const core of cores.splice(0)) if (core.alive) core.proc.kill('SIGKILL')
})

function startCore(dataDir: string, crashAt?: string): Promise<Core> {
  const proc = spawn(process.execPath, ['--import', 'tsx', CORE_PROCESS, dataDir], {
    env: { ...process.env, CRASH_AT: crashAt ?? '', ACTIVE_CHATS: CHATS.join(',') },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stderr = ''
  proc.stderr?.on('data', (chunk) => {
    stderr += chunk
  })
  return new Promise((resolve, reject) => {
    const core: Core = {
      proc,
      port: 0,
      control: 0,
      alive: true,
      exited: new Promise((done) =>
        proc.on('exit', (code) => {
          core.alive = false
          done(code)
          reject(new Error(`the core exited before it was ready (code ${code}): ${stderr}`))
        })
      )
    }
    cores.push(core)
    let out = ''
    proc.stdout?.on('data', (chunk) => {
      out += chunk
      const ready = /READY (\d+) (\d+)/.exec(out)
      if (ready) {
        core.port = Number(ready[1])
        core.control = Number(ready[2])
        resolve(core)
      }
    })
  })
}

/** One gateway attempt for one message. Undefined when the connection was refused or dropped. */
async function attempt(core: Core, message: GatewayMessage): Promise<string | undefined> {
  if (!core.alive) return undefined
  const gateway = new FakeGateway({ baseUrl: `http://127.0.0.1:${core.port}`, attempts: 1 })
  const delivery = await gateway.send(message)
  return delivery.status === 'delivered' ? delivery.content : undefined
}

/** A call to the suite's control port. Undefined when the connection was refused or dropped. */
async function control<T>(core: Core, path: string, body: unknown = {}): Promise<T | undefined> {
  if (!core.alive) return undefined
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${core.control}${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000)
    })
  } catch {
    return undefined
  }
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`)
  return (await response.json()) as T
}

async function stop(core: Core): Promise<void> {
  core.proc.kill('SIGTERM')
  expect(await core.exited).toBe(0)
}

async function drain(core: Core): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const state = await control<{ openJobs: number }>(core, '/state')
    if (state?.openJobs === 0) return
    await sleep(10)
  }
  throw new Error('jobs did not drain')
}

interface Acks {
  /** Every reply the gateway received, by chat and message id. */
  replies: Map<string, { message: GatewayMessage; reply: string }>
  /** Every file write that was acknowledged: hash to content. */
  files: Map<string, string>
}

const newAcks = (): Acks => ({ replies: new Map(), files: new Map() })
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/** Opens the data volume after a clean stop and checks every invariant against what was acknowledged. */
function checkInvariants(dataDir: string, acks: Acks): void {
  const paths = dataPaths(dataDir)
  const storage = openDatabase(paths.database)
  try {
    // quick_check and foreign_key_check pass.
    expect(() => storage.check()).not.toThrow()
    const all = <T>(sql: string, ...args: unknown[]) => storage.read((db) => db.prepare(sql).all(...args) as T[])
    const count = (sql: string, ...args: unknown[]) =>
      storage.read(
        (db) =>
          db
            .prepare(sql)
            .pluck()
            .get(...args) as number
      )

    for (const { message, reply } of acks.replies.values()) {
      // No acknowledged write is missing: every reply the gateway received is the stored reply of a delivered turn.
      const [row] = all<{ state: string; turn_state: string; content: string; turn_id: string }>(
        `SELECT i.state, t.state AS turn_state, s.content, t.turn_id FROM inbound_message i
         JOIN chat c ON c.chat_id = i.chat_id
         JOIN turn t ON t.turn_id = i.turn_id
         JOIN session_message s ON s.turn_id = t.turn_id AND s.role = 'assistant'
         WHERE c.wa_id = ? AND i.mid = ?`,
        message.chat.waId,
        message.mid
      )
      expect(row, `the acknowledged reply for ${message.mid} is missing`).toMatchObject({
        state: 'answered',
        turn_state: 'delivered',
        content: reply
      })
      // The turn that answered saw the message's text, even when an earlier turn for it was interrupted.
      expect(reply).toContain(message.text)
      // No reply is sent twice: one message has exactly one stored reply, however often its turn ran.
      expect(
        count(
          `SELECT count(*) FROM session_message s JOIN chat c ON c.chat_id = s.chat_id
           WHERE c.wa_id = ? AND s.role = 'assistant' AND s.content LIKE ?`,
          message.chat.waId,
          `%${message.text} from %`
        )
      ).toBe(1)
      // The message's text is in the window once.
      expect(
        count(
          'SELECT count(*) FROM session_message s JOIN chat c ON c.chat_id = s.chat_id WHERE c.wa_id = ? AND s.mid = ?',
          message.chat.waId,
          message.mid
        )
      ).toBe(1)
      // The memory job committed with the reply.
      expect(count('SELECT count(*) FROM memory_job WHERE job_id = ?', `job-${row?.turn_id}`)).toBe(1)
    }
    // A reply never crosses into another chat.
    expect(
      count('SELECT count(*) FROM session_message s JOIN turn t ON t.turn_id = s.turn_id WHERE s.chat_id <> t.chat_id')
    ).toBe(0)

    // No work is stuck: no running turn, and every interrupted turn has its failure record.
    expect(count("SELECT count(*) FROM turn WHERE state = 'running'")).toBe(0)
    expect(
      count(
        `SELECT count(*) FROM turn t WHERE t.state = 'interrupted' AND NOT EXISTS
           (SELECT 1 FROM failure f WHERE f.turn_id = t.turn_id AND f.kind = 'turn_interrupted')`
      )
    ).toBe(0)
    // Every delivered turn has a full record.
    expect(
      count("SELECT count(*) FROM turn WHERE state = 'delivered' AND (returned_at IS NULL OR outcome IS NULL)")
    ).toBe(0)

    // No lease is stuck, every job is done, and each job's effect exists exactly once.
    expect(all("SELECT job_id, state FROM memory_job WHERE state <> 'done'")).toEqual([])
    expect(count('SELECT count(*) FROM memory_job WHERE lease_owner IS NOT NULL')).toBe(0)
    expect(
      all(
        `SELECT j.job_id, count(s.id) AS effects FROM memory_job j
         LEFT JOIN session_message s ON s.chat_id = 'job-effects' AND s.sender_id = j.job_id
         GROUP BY j.job_id HAVING effects <> 1`
      )
    ).toEqual([])

    // Every acknowledged file has its row and its bytes. No file is left without a row, and no temporary file.
    for (const [hash, content] of acks.files) {
      const [file] = all<{ path: string }>('SELECT path FROM file WHERE sha256 = ?', hash)
      expect(file, `the acknowledged file ${hash} has no row`).toBeDefined()
      expect(readFileSync(join(paths.files, file?.path ?? ''), 'utf8')).toBe(content)
    }
    const rows = new Set(all<{ path: string }>('SELECT path FROM file').map((file) => file.path))
    const onDisk = existsSync(paths.files)
      ? (readdirSync(paths.files, { recursive: true, withFileTypes: true }) as Dirent[])
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name).slice(paths.files.length + 1))
      : []
    expect(onDisk.filter((path) => !rows.has(path))).toEqual([])

    // No snapshot is half done. Every verified snapshot opens and passes integrity_check; nothing else is there.
    expect(count("SELECT count(*) FROM backup_run WHERE state = 'started'")).toBe(0)
    const verified = all<{ file: string }>("SELECT file FROM backup_run WHERE state = 'verified'").map(
      (run) => run.file
    )
    expect(readdirSync(paths.snapshots).sort()).toEqual([...verified].sort())
    for (const file of verified) {
      const copy = new Database(join(paths.snapshots, file), { readonly: true })
      try {
        expect(copy.pragma('integrity_check', { simple: true })).toBe('ok')
      } finally {
        copy.close()
      }
    }
  } finally {
    storage.close()
  }
}

/** Starts a clean core, waits for the queue to empty, repeats every answered message, stops, then checks. */
async function settleAndCheck(dataDir: string, acks: Acks): Promise<void> {
  const core = await startCore(dataDir)
  await drain(core)
  for (const { message, reply } of acks.replies.values()) {
    // A late duplicate from the gateway gets the stored reply and runs no turn.
    expect(await attempt(core, message)).toBe(reply)
  }
  await drain(core)
  await stop(core)
  checkInvariants(dataDir, acks)
}

const message = (n: number, chat: string = CHATS[0]): GatewayMessage => ({
  chat: { waId: chat, kind: 'group' },
  sender: 'test-member-1',
  mid: `mid-${n}`,
  text: `invented message for mid-${n}`
})

function turnStates(dataDir: string): string[] {
  const storage = openDatabase(dataPaths(dataDir).database)
  try {
    return storage.read((db) => db.prepare('SELECT state FROM turn ORDER BY received_at').pluck().all() as string[])
  } finally {
    storage.close()
  }
}

describe('restart: a kill at each named point', () => {
  // Each point is hit by one request. The kill is a SIGKILL: nothing in the process runs after it.
  const turnPoints: [point: string, turnsRun: number, why: string][] = [
    ['after-receive', 1, 'the message and its text are stored and no turn started'],
    ['after-open', 2, 'the turn was running'],
    ['before-close', 2, 'the model answered and the reply was not stored'],
    ['after-close', 1, 'the reply was stored and the response never left']
  ]

  it.each(turnPoints)(
    '%s: the resent message is answered once',
    async (point, turnsRun) => {
      const dataDir = tmpDir()
      const acks = newAcks()
      const doomed = await startCore(dataDir, `${point}:1`)
      expect(await attempt(doomed, message(1))).toBeUndefined()
      expect(await doomed.exited).toBeNull()

      // The gateway resends the identical request with the same message id.
      const core = await startCore(dataDir)
      const reply = await attempt(core, message(1))
      expect(reply).toMatch(/^reply to invented message for mid-1 from /)
      acks.replies.set('mid-1', { message: message(1), reply: reply ?? '' })
      await stop(core)

      // A reply stored before the kill is returned as it was. Any other kill means the turn ran again.
      const states = turnStates(dataDir)
      expect(states).toHaveLength(turnsRun)
      expect(states.filter((state) => state === 'delivered')).toHaveLength(1)
      expect(states.filter((state) => state === 'interrupted')).toHaveLength(turnsRun - 1)
      await settleAndCheck(dataDir, acks)
    },
    60_000
  )

  it('mid-job: the job runs again after the restart and its effect exists once', async () => {
    const dataDir = tmpDir()
    const acks = newAcks()
    const doomed = await startCore(dataDir, 'mid-job:1')
    const reply = await attempt(doomed, message(1))
    expect(reply).toBeDefined()
    acks.replies.set('mid-1', { message: message(1), reply: reply ?? '' })
    expect(await doomed.exited).toBeNull()
    await settleAndCheck(dataDir, acks)
  }, 60_000)

  it('mid-file: a file renamed into place with no row is swept, and the write succeeds when repeated', async () => {
    const dataDir = tmpDir()
    const acks = newAcks()
    const doomed = await startCore(dataDir, 'mid-file:1')
    expect(await control(doomed, '/file', { content: 'invented file' })).toBeUndefined()
    await doomed.exited
    const core = await startCore(dataDir)
    const stored = await control<{ sha256: string }>(core, '/file', { content: 'invented file' })
    expect(stored?.sha256).toBe(sha('invented file'))
    acks.files.set(sha('invented file'), 'invented file')
    await stop(core)
    await settleAndCheck(dataDir, acks)
  }, 60_000)

  it('mid-snapshot: an unfinished snapshot is failed and removed, and the next one is verified', async () => {
    const dataDir = tmpDir()
    const doomed = await startCore(dataDir, 'mid-snapshot:1')
    expect(await control(doomed, '/snapshot')).toBeUndefined()
    await doomed.exited
    const core = await startCore(dataDir)
    expect(await control<{ state: string }>(core, '/snapshot')).toMatchObject({ state: 'verified' })
    await stop(core)
    const storage = openDatabase(dataPaths(dataDir).database)
    try {
      expect(storage.read((db) => db.prepare('SELECT state FROM backup_run ORDER BY id').pluck().all())).toEqual([
        'failed',
        'verified'
      ])
    } finally {
      storage.close()
    }
    await settleAndCheck(dataDir, newAcks())
  }, 60_000)
})

// A small seeded generator, so a failing run can be repeated from its seed.
function generator(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('restart: a newer message answers one a crash left unanswered', () => {
  it('the later retry of the first message runs no turn and gets no second reply', async () => {
    const dataDir = tmpDir()
    // 1 and 2: a message is stored, its turn is running, and the core stops.
    const doomed = await startCore(dataDir, 'after-open:1')
    expect(await attempt(doomed, message(1))).toBeUndefined()
    await doomed.exited
    // 3: a newer message's turn claims both and answers.
    const core = await startCore(dataDir)
    expect(await attempt(core, message(2))).toMatch(/^reply to /)
    // 4: the gateway retries the first message.
    expect(await attempt(core, message(1))).toBe('NO_REPLY')
    await stop(core)
    expect(turnStates(dataDir)).toEqual(['interrupted', 'delivered'])
  }, 60_000)

  it.each([
    ['first', [1, 2], 3],
    ['newer', [2, 1], 2]
  ])(
    'a second crash in the claiming turn: the %s retry first, each message is answered once',
    async (_, order, turnsRun) => {
      const dataDir = tmpDir()
      for (const n of [1, 2]) {
        const doomed = await startCore(dataDir, 'after-open:1')
        expect(await attempt(doomed, message(n))).toBeUndefined()
        await doomed.exited
      }
      const core = await startCore(dataDir)
      const replies = new Map<number, string | undefined>()
      for (const n of order) replies.set(n, await attempt(core, message(n)))
      expect(replies.get(order[0]!)).toMatch(/^reply to /)
      if (order[0] === 1) expect(replies.get(2)).toMatch(/^reply to invented message for mid-2 /)
      else expect(replies.get(1)).toBe('NO_REPLY')
      await stop(core)
      expect(turnStates(dataDir)).toHaveLength(turnsRun + 1)
    },
    60_000
  )
})

const SEEDED_AT = '2026-11-17T00:00:00.000Z'
const FINDINGS = JSON.stringify({
  title: 'Test findings',
  question: 'What is known?',
  summary: 'A short summary.',
  keyFindings: [1, 2, 3].map((n) => ({ text: `Finding ${n}`, sources: [1] })),
  sections: [1, 2].map((n) => ({ heading: `Section ${n}`, body: 'Source text.', sources: [1] })),
  limitations: [],
  sources: [{ n: 1, title: 'Source', url: 'https://example.com/', domain: 'example.com', accessedAt: SEEDED_AT }]
})

/** Runs one statement on the data volume while no core has it open. */
function onDisk<T>(dataDir: string, work: (db: Database.Database) => T): T {
  const storage = openDatabase(dataPaths(dataDir).database)
  try {
    return storage.tx(work)
  } finally {
    storage.close()
  }
}

async function fire(core: Core, tag: string): Promise<string> {
  return (await new FakeGateway({ baseUrl: `http://127.0.0.1:${core.port}` }).fire(tag)).content
}

describe('restart: a member turn after a crashed scheduled turn', () => {
  const due = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, '.000Z')
  const jobs: [name: string, tag: string, seed: (db: Database.Database) => void][] = [
    [
      'research',
      '[AIRA-SCHEDULED v1 kind=research id=res_restart]',
      (db) =>
        db
          .prepare(
            `INSERT INTO research_job (job_id, chat_id, requester_id, topic, wants_pdf, state, payload, run_after,
               findings, created_at, updated_at, ended_at)
             SELECT 'res_restart', chat_id, 's_member', 'A topic', 0, 'done', '{}', ?, ?, ?, ?, ?
             FROM chat WHERE wa_id = ?`
          )
          .run(SEEDED_AT, FINDINGS, SEEDED_AT, SEEDED_AT, SEEDED_AT, CHATS[0])
    ],
    [
      'reminder',
      scheduledTag('rem_restart', due),
      (db) =>
        db
          .prepare(
            `INSERT INTO reminder (reminder_id, chat_id, owner_id, target_id, text, due_at, state, created_at, updated_at)
             SELECT 'rem_restart', chat_id, 's_member', 's_member', 'Water the plant.', ?, 'active', ?, ?
             FROM chat WHERE wa_id = ?`
          )
          .run(due, SEEDED_AT, SEEDED_AT, CHATS[0])
    ],
    ['owner job', '[AIRA-SCHEDULED v1 kind=job id=restart-job]\nSay the daily line.', () => {}]
  ]

  it.each(jobs)(
    'the %s fired again still delivers',
    async (name, tag, seed) => {
      const dataDir = tmpDir()
      await stop(await startCore(dataDir))
      onDisk(dataDir, seed)
      const doomed = await startCore(dataDir, 'after-open:1')
      await expect(fire(doomed, tag)).rejects.toThrow()
      await doomed.exited
      const core = await startCore(dataDir)
      expect(await attempt(core, message(2))).toMatch(/^reply to /)
      expect(await fire(core, tag)).toMatch(/^reply to /)
      await stop(core)
      if (name !== 'research') return
      const job = onDisk(dataDir, (db) => db.prepare('SELECT delivered_at, offer FROM research_job').get())
      expect(job).toEqual({ delivered_at: expect.any(String), offer: 'open' })
    },
    60_000
  )
})

describe('restart: a kill during a turn that code started', () => {
  it('a media notice is asked for again, and no member turn settles it', async () => {
    const dataDir = tmpDir()
    await stop(await startCore(dataDir))
    const doomed = await startCore(dataDir, 'after-open:1')
    expect(await control(doomed, '/notice')).toBeUndefined()
    await doomed.exited
    const core = await startCore(dataDir)
    expect(await attempt(core, message(2))).toMatch(/^reply to invented message for mid-2 /)
    const again = await control<{ text: string | null }>(core, '/notice')
    expect(again?.text).toContain('invented link')
    await stop(core)
  }, 60_000)

  it('a portable reminder is not answered by a member turn and does not fire twice', async () => {
    const dataDir = tmpDir()
    const dueAt = new Date(Date.now() - 60_000).toISOString()
    await stop(await startCore(dataDir))
    onDisk(dataDir, (db) =>
      db
        .prepare(
          `INSERT INTO reminder (reminder_id, chat_id, owner_id, target_id, text, due_at, state, created_at, updated_at,
             standalone_route_id, standalone_profile)
           SELECT 'rem_portable', chat_id, 's_member', 's_member', 'Water the plant.', ?, 'active', ?, ?, 'test-route',
             'fixture' FROM chat WHERE wa_id = ?`
        )
        .run(dueAt, SEEDED_AT, SEEDED_AT, CHATS[0])
    )
    const doomed = await startCore(dataDir, 'after-open:1')
    expect(await control(doomed, '/portable', { dueAt })).toBeUndefined()
    await doomed.exited
    const core = await startCore(dataDir)
    expect(await attempt(core, message(2))).toMatch(/^reply to invented message for mid-2 /)
    expect(await control(core, '/portable', { dueAt })).toEqual({ content: '' })
    await stop(core)
    const rows = onDisk(dataDir, (db) =>
      db.prepare("SELECT state FROM inbound_message WHERE mid LIKE 'portable-reminder-%'").pluck().all()
    )
    expect(rows).toEqual(['received'])
  }, 60_000)
})

const seeds = (process.env['RESTART_SEEDS'] ?? '11,23,47').split(',').map(Number)
// One fewer than the gateway's attempts, so a message can always be answered before the gateway gives up.
const MAX_KILLS = GATEWAY_ATTEMPTS - 1

describe('restart: kills at random moments during a scenario', () => {
  it.each(seeds)(
    'seed %i keeps every invariant',
    async (seed) => {
      const random = generator(seed)
      const dataDir = tmpDir()
      const acks = newAcks()
      let kills = 0
      let core = await startCore(dataDir)

      // The killer: after a random short time, SIGKILL whatever the core is doing.
      const armKiller = (target: Core) => {
        if (kills >= MAX_KILLS) return
        const timer = setTimeout(
          () => {
            if (target.alive) {
              kills++
              target.proc.kill('SIGKILL')
            }
          },
          5 + random() * 150
        )
        void target.exited.then(() => clearTimeout(timer))
      }
      armKiller(core)

      const ensureCore = async () => {
        if (core.alive) return
        await core.exited
        core = await startCore(dataDir)
        armKiller(core)
      }

      const messages = Array.from({ length: 14 }, (_, n) => message(n, CHATS[n % 3 === 0 ? 1 : 0]))
      for (const [n, item] of messages.entries()) {
        const key = `${item.chat.waId}/${item.mid}`
        // The gateway: the identical request, up to six times, then it gives up and sends its own failure line.
        for (let tries = 1; tries <= GATEWAY_ATTEMPTS; tries++) {
          await ensureCore()
          const reply = await attempt(core, item)
          if (reply) {
            acks.replies.set(key, { message: item, reply })
            break
          }
          // A failed attempt means the core is going down. The real gateway waits seconds between attempts;
          // here it is enough to wait until the killed process is gone.
          await Promise.race([core.exited, sleep(2000)])
        }
        expect(acks.replies.has(key), `seed ${seed}: ${item.mid} got no reply`).toBe(true)

        if (n % 4 === 1) {
          await ensureCore()
          const content = `invented file ${seed}-${n}`
          if (await control(core, '/file', { content })) acks.files.set(sha(content), content)
        }
        if (n % 5 === 2) {
          await ensureCore()
          await control(core, '/snapshot')
        }
      }

      kills = MAX_KILLS
      if (core.alive) {
        core.proc.kill('SIGKILL')
        await core.exited
      }
      await settleAndCheck(dataDir, acks)
    },
    120_000
  )
})
