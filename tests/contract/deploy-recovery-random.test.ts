// Recovery under random faults (docs/trd/deployment.md#guard-and-recovery). Each seed is one host that loses commands,
// ports, listings, journal saves, cores and whole recovery runs in a random order. Every run is a whole deploy, so it
// recovers as the next deploy does. The rules hold for every order. A failure names its seed:
// AIRA_RECOVERY_FROM=<seed> AIRA_RECOVERY_RUNS=1 repeats it, and more runs try more of them.
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostOps } from '../../scripts/updater/host-ops.js'
import { installFiles, type Journal, readJournal, writeJournal } from '../../scripts/updater/journal.js'
import { createFake, type Fake, PREVIOUS_IMAGE, TARGET, TARGET_IMAGE } from '../support/host-fake.js'

const disk = vi.hoisted(() => ({ removed: [] as string[], fails: (): boolean => false }))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  return {
    ...real,
    rm: async (path: string, options?: object) => {
      // An install folder without an open journal has nothing to keep.
      if (path.endsWith('deploy-journal.json'))
        try {
          disk.removed.push(readFileSync(path, 'utf8'))
        } catch {}
      return real.rm(path, options)
    },
    rename: async (from: string, to: string) => {
      if (to.endsWith('deploy-journal.json') && disk.fails()) throw new Error('EIO')
      return real.rename(from, to)
    }
  }
})

beforeEach(() => {
  disk.removed = []
  disk.fails = () => false
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})
afterEach(() => vi.restoreAllMocks())

const FROM = Number(process.env.AIRA_RECOVERY_FROM ?? 1)
const SEEDS = Array.from({ length: Number(process.env.AIRA_RECOVERY_RUNS ?? 25) }, (_, at) => FROM + at)

function random(seed: number) {
  let state = seed * 0x9e3779b1
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

/** A host whose commands fail while `on`. It checks the rules that hold at every step. */
function faulty(fake: Fake, chance: () => number) {
  let heard = false
  const faults = {
    on: true,
    held: false,
    broken: [] as string[],
    /** The image of the core that answered, once the journal names it. */
    live: undefined as string | undefined,
    /** The core that the run going on knows to have answered. */
    answered: undefined as { id: string; imageId: string | undefined } | undefined,
    saveFailed: false,
    /** Says what a run that starts now knows: what the journal names. */
    async next() {
      const journal = await readJournal(fake.installDir)
      faults.live = journal?.liveImage
      faults.answered = journal?.live ? { id: journal.live, imageId: journal.liveImage } : undefined
      faults.saveFailed = false
      // What a run that died had heard is not known to this one.
      heard = false
      if (journal?.restarted) restarted.add(journal.restarted)
      return journal
    }
  }
  const refused = new Set<string>()
  /** The cores that had their one restart. Only such a one may be removed after it answered. */
  const restarted = new Set<string>()
  const hit = (share: number) => faults.on && chance() < share
  const { start, create, containers, remove, sleep, coreReady } = fake.ops
  const get = (id: string) => fake.world.cores.find((core) => core.id === id)
  const exit = () => {
    for (const core of fake.world.cores) if (core.status === 'running') core.status = 'exited'
  }
  const land = async (id: string) => {
    if (!get(id)) return
    await start(id)
    // As on Docker 29: a container whose start failed once runs without its port.
    if (refused.has(id)) get(id)!.unbound = true
  }
  disk.fails = () => {
    if (!hit(0.15)) return false
    faults.saveFailed = true
    return true
  }
  fake.ops.start = async (id, ms) => {
    // Recovery names a container in the journal before it restarts it, also one that has not answered yet.
    if (JSON.parse(fake.file('deploy-journal.json') ?? '{}').restarted === id) restarted.add(id)
    if (refused.has(id)) faults.broken.push(`${id} was started again after a failed start`)
    if (faults.live && get(id)?.imageId !== faults.live) faults.broken.push(`${id} is not of the live image`)
    if ((faults.on && faults.held) || hit(0.2)) {
      fake.advance(2000)
      refused.add(id)
      throw new Error('port is already allocated')
    }
    if (hit(0.15)) {
      // The answer is lost, and the start lands at once or a little later.
      fake.after(chance() < 0.5 ? 0 : Math.ceil(chance() * 3000), () => void land(id))
      fake.advance(ms ?? 1000)
      throw new Error('docker start timed out')
    }
    await land(id)
  }
  fake.ops.create = async (ms) => {
    if (hit(0.15)) throw new Error('compose failed')
    await create(ms)
    if (hit(0.1)) throw new Error('compose timed out')
  }
  fake.ops.remove = async (id, ms) => {
    if (faults.answered?.id === id && !restarted.has(id) && !get(id)?.unbound)
      faults.broken.push(`${id} answered and was removed before its restart`)
    await remove(id, ms)
  }
  // An answer counts once the next listing shows whose it was.
  fake.ops.containers = async (ms) => {
    const answer = heard
    heard = false
    if (hit(0.08)) throw new Error('docker ps failed')
    // A core may exit at any time, also between an answer and the next look.
    if (hit(0.03)) exit()
    const cores = await containers(ms)
    const core = answer ? cores.find((item) => item.status === 'running' && !item.unbound) : undefined
    // Another image never takes the place of one that answered.
    if (core && (!faults.answered || faults.answered.imageId === core.imageId)) faults.answered = core
    return cores
  }
  fake.ops.sleep = async (ms) => {
    if (hit(0.04)) exit()
    await sleep(ms)
  }
  fake.ops.coreReady = async (ms) => (heard = !fake.world.cores.some((core) => core.unbound) && (await coreReady(ms)))
  // A run that closed a journal goes on to deploy. These tests are about recovery, so it ends at the pull.
  fake.ops.stage = async () => {
    throw new Error('no pull')
  }
  return faults
}

/** The host as a run sees it that dies at its `calls`-th command. */
function mortal(ops: HostOps, calls: number) {
  let left = calls
  let died = () => {}
  const death = new Promise<'died'>((resolve) => {
    died = () => resolve('died')
  })
  const wrapped = Object.fromEntries(
    Object.entries(ops).map(([name, value]) => [
      name,
      typeof value === 'function' && !['now', 'ref', 'selection'].includes(name)
        ? (...args: unknown[]) => {
            if (left-- > 0) return (value as (...given: unknown[]) => unknown)(...args)
            died()
            return new Promise<never>(() => {})
          }
        : value
    ])
  ) as unknown as HostOps
  return { ops: wrapped, death }
}

const up = (fake: Fake) => fake.world.cores.filter((core) => core.status === 'running')

function serves(fake: Fake, image: string | undefined) {
  expect(up(fake)).toHaveLength(1)
  expect(up(fake)[0]!.unbound).toBeUndefined()
  if (image) expect(up(fake)[0]!.imageId).toBe(image)
}

/** The journal on disk, or the one that was just closed, names the core that answered, unless a save failed. */
async function namesAnswered(fake: Fake, faults: ReturnType<typeof faulty>, closed: number) {
  const { answered, saveFailed } = faults
  if (saveFailed || !answered || up(fake)[0]?.id !== answered.id) return
  const open = await readJournal(fake.installDir)
  if (open) expect(open.live).toBe(answered.id)
  else if (disk.removed.length > closed) expect((JSON.parse(disk.removed.at(-1)!) as Journal).live).toBe(answered.id)
}

const lastClosed = () => JSON.parse(disk.removed.at(-1)!) as Journal
const TIMEOUT_MS = Math.max(120_000, SEEDS.length * 1500)

describe('recovery under random faults', () => {
  it(
    'keeps the rules of a switch',
    async () => {
      for (const seed of SEEDS) {
        const chance = random(seed)
        const fake = createFake({ newReadyMs: chance() * 2500 })
        disk.removed = []
        disk.fails = () => false
        await fake.dieAt(`start:${TARGET}`)
        // Committed under a container that is gone since: this one replaced it.
        const replaced = chance() < 0.4
        if (replaced || chance() < 0.7) await fake.ops.start(fake.world.cores[0]!.id)
        if (replaced) {
          const journal = (await readJournal(fake.installDir))!
          const gone = { phase: 'committed', live: 'gone', liveImage: TARGET_IMAGE, restarted: 'gone' } as const
          await writeJournal(fake.installDir, { ...journal, ...gone })
          await installFiles(fake.installDir, journal)
          fake.advance(2500)
        }
        const faults = faulty(fake, chance)
        try {
          for (let round = 0; round < 5 && (await faults.next()); round++) {
            faults.held = chance() < 0.3
            const closed = disk.removed.length
            const run = mortal(fake.ops, chance() < 0.4 ? Math.floor(chance() * 60) : Number.POSITIVE_INFINITY)
            if ((await Promise.race([fake.run({}, run.ops), run.death])) === 'died') fake.abandon()
            await namesAnswered(fake, faults, closed)
          }
          faults.on = false
          fake.advance(5000)
          for (let round = 0; round < 3 && (await faults.next()); round++) await fake.run()
          expect(await readJournal(fake.installDir)).toBeUndefined()

          // With the faults gone, the closed journal opened again ends with one core that serves, and names it.
          const closed = lastClosed()
          await writeJournal(fake.installDir, closed)
          await faults.next()
          await fake.run()
          expect(await readJournal(fake.installDir)).toBeUndefined()
          serves(fake, closed.liveImage)
          const journal = lastClosed()
          const [core] = up(fake)
          expect([journal.live, journal.liveImage]).toEqual([core!.id, core!.imageId])

          // It answered, so one exit is mended by its own restart, also while nothing can be created. Recovery does that
          // once for each container. After that, a fresh one of the same image takes its place.
          const once = journal.restarted !== core!.id
          core!.status = 'exited'
          if (once)
            fake.ops.create = async () => {
              throw new Error('compose failed')
            }
          await writeJournal(fake.installDir, journal)
          await faults.next()
          expect(await fake.run()).not.toMatchObject({ action: 'rollback_failed' })
          expect(await readJournal(fake.installDir)).toBeUndefined()
          serves(fake, journal.liveImage)
          expect(up(fake)[0]!.id === journal.live).toBe(once)
          expect(faults.broken).toEqual([])
        } catch (err) {
          throw new Error(`seed ${seed}: ${(err as Error).message}`, { cause: err })
        }
      }
    },
    TIMEOUT_MS
  )

  it(
    'keeps the rules of a first provisioning',
    async () => {
      for (const seed of SEEDS) {
        const chance = random(seed + 1_000_000)
        const fake = createFake({ state: 'absent', dbBytes: 0, newReadyMs: chance() * 2500 })
        disk.removed = []
        disk.fails = () => false
        await fake.dieAt(`start:${TARGET}`)
        await fake.ops.start(fake.world.cores[0]!.id)
        if (chance() < 0.3) {
          // Committed under a container that is gone since: this one replaced it, and its start had no answer.
          const journal = (await readJournal(fake.installDir))!
          await writeJournal(fake.installDir, { ...journal, phase: 'committed', live: 'gone', liveImage: TARGET_IMAGE })
          await installFiles(fake.installDir, journal)
          fake.advance(2500)
        }
        const faults = faulty(fake, chance)
        try {
          for (let round = 0; round < 6 && (await faults.next()); round++) {
            faults.held = chance() < 0.3
            const closed = disk.removed.length
            if (chance() < 0.5) await fake.run()
            else {
              // Dies at its next start, whose command may still land, or when it reads the files, often just after an
              // answer. A run that comes to neither just ends.
              const starting = chance() < 0.5
              const died = await fake.dieAt(starting ? `start:${TARGET}` : 'installed').then(
                () => true,
                () => false
              )
              fake.hooks.clear()
              const made = fake.world.cores.find((core) => core.status === 'created')
              if (died && starting && made && chance() < 0.6) await fake.ops.start(made.id).catch(() => {})
            }
            // Whoever answered is the one that the next run brings back.
            await namesAnswered(fake, faults, closed)
            if (chance() < 0.3) for (const core of up(fake)) core.status = 'exited'
          }
          faults.on = false
          fake.advance(5000)
          for (let round = 0; round < 3 && (await faults.next()); round++) await fake.run()
          expect(await readJournal(fake.installDir)).toBeUndefined()
          if (up(fake).length) serves(fake, undefined)
          expect(fake.world.cores.some((core) => core.imageId === PREVIOUS_IMAGE)).toBe(false)
          expect(faults.broken).toEqual([])
        } catch (err) {
          throw new Error(`seed ${seed}: ${(err as Error).message}`, { cause: err })
        }
      }
    },
    TIMEOUT_MS
  )
})
