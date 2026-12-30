// Recovery under random faults (docs/trd/deployment.md#guard-and-recovery). Each seed is one host that loses commands,
// ports, listings and whole recovery runs in a random order. The rules hold for every order. A failure names its seed:
// AIRA_RECOVERY_FROM=<seed> AIRA_RECOVERY_RUNS=1 repeats it, and more runs try more of them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostOps } from '../../scripts/updater/host-ops.js'
import { installFiles, readJournal, type SwitchJournal, settle, writeJournal } from '../../scripts/updater/journal.js'
import { createFake, type Fake, PREVIOUS_IMAGE, TARGET, TARGET_IMAGE } from '../support/host-fake.js'

beforeEach(() => {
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
  const faults = { on: true, held: false, broken: [] as string[], live: undefined as string | undefined }
  const refused = new Set<string>()
  const hit = (share: number) => faults.on && chance() < share
  const { start, create, containers, sleep, coreReady } = fake.ops
  const get = (id: string) => fake.world.cores.find((core) => core.id === id)
  const land = async (id: string) => {
    if (!get(id)) return
    await start(id)
    // As on Docker 29: a container whose start failed once runs without its port.
    if (refused.has(id)) get(id)!.unbound = true
  }
  fake.ops.start = async (id, ms) => {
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
  fake.ops.containers = async (ms) => {
    if (hit(0.08)) throw new Error('docker ps failed')
    return containers(ms)
  }
  fake.ops.sleep = async (ms) => {
    const up = fake.world.cores.find((core) => core.status === 'running')
    if (up && hit(0.04)) up.status = 'exited'
    await sleep(ms)
  }
  fake.ops.coreReady = async (ms) => !fake.world.cores.some((core) => core.unbound) && coreReady(ms)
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

describe('recovery under random faults', () => {
  it('keeps the rules of a switch', async () => {
    for (const seed of SEEDS) {
      const chance = random(seed)
      const fake = createFake({ newReadyMs: chance() * 2500 })
      await fake.dieAt(`start:${TARGET}`)
      if (chance() < 0.7) await fake.ops.start(fake.world.cores[0]!.id)
      const faults = faulty(fake, chance)
      const journal = async () => (await readJournal(fake.installDir)) as SwitchJournal
      try {
        for (let round = 0; round < 5; round++) {
          faults.held = chance() < 0.3
          const run = mortal(fake.ops, chance() < 0.4 ? Math.floor(chance() * 60) : Number.POSITIVE_INFINITY)
          const result = await Promise.race([settle(run.ops, fake.installDir, await journal(), 5000), run.death])
          const now = await journal()
          faults.live = now.liveImage
          // The core whose answer ended the run is the one that the next run brings back.
          if (result === true) expect([now.live, now.liveImage]).toEqual([up(fake)[0]?.id, up(fake)[0]?.imageId])
        }
        faults.on = false
        fake.advance(5000)
        const back = [1, 2, 3].map(() => async () => settle(fake.ops, fake.installDir, await journal(), 5000))
        let done = false
        for (const again of back) done ||= await again()
        expect(done).toBe(true)
        serves(fake, faults.live)
        // It answered, so one exit is mended by its own restart, also while nothing can be created. Recovery does that
        // once for each container.
        const id = up(fake)[0]!.id
        if ((await journal()).restarted === id) continue
        up(fake)[0]!.status = 'exited'
        fake.ops.create = async () => {
          throw new Error('compose failed')
        }
        expect(await settle(fake.ops, fake.installDir, await journal(), 5000)).toBe(true)
        expect(up(fake).map((core) => core.id)).toEqual([id])
        expect(faults.broken).toEqual([])
      } catch (err) {
        throw new Error(`seed ${seed}: ${(err as Error).message}`, { cause: err })
      }
    }
  }, 120_000)

  it('keeps the rules of a first provisioning', async () => {
    for (const seed of SEEDS) {
      const chance = random(seed + 1_000_000)
      const fake = createFake({ state: 'absent', dbBytes: 0, newReadyMs: chance() * 2500 })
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
      // An answer counts once the next listing shows whose it was.
      let answered: string | undefined
      let heard = false
      const { coreReady, containers } = fake.ops
      fake.ops.coreReady = async (ms) => (heard = await coreReady(ms))
      fake.ops.containers = async (ms) => {
        const answer = heard
        heard = false
        const cores = await containers(ms)
        if (answer) answered = cores.find((core) => core.status === 'running')?.id
        return cores
      }
      try {
        for (let round = 0; round < 6 && (await readJournal(fake.installDir)); round++) {
          faults.held = chance() < 0.3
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
          const now = await readJournal(fake.installDir)
          faults.live = now?.liveImage
          // Whoever answered is the one that the next run brings back.
          if (now && answered && up(fake)[0]?.id === answered) expect(now.live).toBe(answered)
          if (chance() < 0.3) for (const core of up(fake)) core.status = 'exited'
        }
        faults.on = false
        fake.advance(5000)
        for (let round = 0; round < 3 && (await readJournal(fake.installDir)); round++) await fake.run()
        expect(await readJournal(fake.installDir)).toBeUndefined()
        if (up(fake).length) serves(fake, undefined)
        expect(fake.world.cores.some((core) => core.imageId === PREVIOUS_IMAGE)).toBe(false)
        expect(faults.broken).toEqual([])
      } catch (err) {
        throw new Error(`seed ${seed}: ${(err as Error).message}`, { cause: err })
      }
    }
  }, 120_000)
})
