// What the journal on disk names when a core has answered (docs/trd/deployment.md#guard-and-recovery). Every path that
// accepts a ready core saves it first, and a save that failed is made again.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  installFiles,
  type Journal,
  readJournal,
  type SwitchJournal,
  settle,
  writeJournal
} from '../../scripts/updater/journal.js'
import { createFake, type Fake, PREVIOUS_IMAGE, TARGET, TARGET_IMAGE } from '../support/host-fake.js'

const disk = vi.hoisted(() => ({ removed: [] as string[], failures: 0 }))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  return {
    ...real,
    rm: async (path: string, options?: object) => {
      if (path.endsWith('deploy-journal.json')) disk.removed.push(readFileSync(path, 'utf8'))
      return real.rm(path, options)
    },
    rename: async (from: string, to: string) => {
      if (to.endsWith('deploy-journal.json') && disk.failures-- > 0) throw new Error('EIO')
      return real.rename(from, to)
    }
  }
})

beforeEach(() => {
  disk.removed = []
  disk.failures = 0
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})
afterEach(() => vi.restoreAllMocks())

const live = async (fake: Fake) => (await readJournal(fake.installDir))?.live

/** A committed deploy whose journal names a container that is gone. Its replacement runs and is ready. */
async function replaced(kind: Journal['kind']) {
  const fake = createFake(kind === 'switch' ? { newReadyMs: 1000 } : { state: 'absent', dbBytes: 0 })
  await fake.dieAt(`start:${TARGET}`)
  const [core] = fake.world.cores
  await fake.ops.start(core!.id)
  fake.advance(2000)
  const journal = (await readJournal(fake.installDir))!
  const committed = { phase: 'committed', live: 'gone', liveImage: TARGET_IMAGE, restarted: 'gone' } as const
  await writeJournal(fake.installDir, { ...journal, ...committed })
  await installFiles(fake.installDir, journal)
  return { fake, id: core!.id }
}

/** The files select another image, so the journal stays open and can be read afterwards. */
function staysOpen(fake: Fake) {
  const { installed } = fake.ops
  fake.ops.installed = async () => ({ ...(await installed()), imageId: 'other' })
}

describe('the journal names the core that answered', () => {
  it('after a rollback, before it is removed', async () => {
    const fake = createFake({ newReadyMs: Number.POSITIVE_INFINITY })
    expect(await fake.run()).toMatchObject({ action: 'rolled_back' })
    const [core] = fake.world.cores
    expect(core!.imageId).toBe(PREVIOUS_IMAGE)
    expect(JSON.parse(disk.removed.at(-1)!)).toMatchObject({ live: core!.id, liveImage: PREVIOUS_IMAGE })
  })

  it('when the clean-up of a provisioning finds that a late start landed', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    await fake.dieAt(`start:${TARGET}`)
    const { id } = fake.world.cores[0]!
    const { containers } = fake.ops
    let looks = 0
    fake.ops.containers = async (ms) => {
      // The first looks of the recovery see it created. It runs from the look of the clean-up on.
      if (++looks === 3) {
        await fake.ops.start(id)
        fake.advance(2000)
      }
      return containers(ms)
    }
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(await live(fake)).toBe(id)
  })

  it.each(['switch', 'provision'] as const)('although the first saves failed, in a %s', async (kind) => {
    const { fake, id } = await replaced(kind)
    staysOpen(fake)
    disk.failures = 2
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(await live(fake)).toBe(id)
  })

  it('although the save of the first answer failed', async () => {
    const fake = createFake({ newReadyMs: 1000 })
    await fake.dieAt(`start:${TARGET}`)
    const { id } = fake.world.cores[0]!
    await fake.ops.start(id)
    const journal = (await readJournal(fake.installDir)) as SwitchJournal
    disk.failures = 2
    await settle(fake.ops, fake.installDir, journal, 5000)
    expect(await live(fake)).toBe(id)
  })
})

describe('a core that answered while its save failed', () => {
  it('is named before the recovery of a provisioning gives up', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    await fake.dieAt(`start:${TARGET}`)
    const { id } = fake.world.cores[0]!
    await fake.ops.start(id)
    disk.failures = 1
    const { containers } = fake.ops
    let exited = false
    fake.ops.containers = async (ms) => {
      if (!exited && disk.failures < 1) {
        exited = true
        fake.world.cores[0]!.status = 'exited'
      }
      return containers(ms)
    }
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(await live(fake)).toBe(id)
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(fake.world.cores).toMatchObject([{ id, status: 'running' }])
  })

  it('is named before a first provisioning gives up', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0, newReadyMs: 21_000 })
    vi.mocked(process.stdout.write).mockImplementation((line) => {
      // Too late for the start step, in time for the look before the removal, whose save fails.
      if (String(line).startsWith('deploy: start done')) {
        fake.advance(5000)
        disk.failures = 1
      }
      return true
    })
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    const [core] = fake.world.cores
    expect(await live(fake)).toBe(core!.id)
    core!.status = 'exited'
    vi.mocked(process.stdout.write).mockImplementation(() => true)
    fake.controls.newReadyMs = 1000
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(fake.world.cores).toMatchObject([{ id: core!.id, status: 'running' }])
  })

  // Four faults (issue 653): the journal names a gone container, the save fails once, the core exits before another
  // answer, and Docker cannot create.
  it.each(['switch', 'provision'] as const)('is restarted, never removed, in a %s', async (kind) => {
    const { fake, id } = await replaced(kind)
    disk.failures = 1
    const { containers } = fake.ops
    let exited = false
    fake.ops.containers = async (ms) => {
      if (!exited && disk.failures < 1) {
        exited = true
        fake.world.cores[0]!.status = 'exited'
      }
      return containers(ms)
    }
    fake.ops.create = async () => {
      throw new Error('compose failed')
    }
    const result = await fake.run()
    expect(exited).toBe(true)
    expect(fake.world.cores).toMatchObject([{ id, status: 'running' }])
    expect(result).toMatchObject({ action: 'recovered' })
    expect(JSON.parse(disk.removed.at(-1)!)).toMatchObject({ live: id })
  })
})

describe('the progress lines after a first answer', () => {
  it.each(['switch', 'provision'] as const)('come after its save, in a %s', async (kind) => {
    const fake = createFake(kind === 'switch' ? {} : { state: 'absent', dbBytes: 0 })
    const seen: { line: string; live: string | undefined }[] = []
    vi.mocked(process.stdout.write).mockImplementation((line) => {
      const journal = fake.file('deploy-journal.json')
      seen.push({ line: String(line), live: journal && JSON.parse(journal).live })
      return true
    })
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
    const [core] = fake.world.cores
    const after = seen.filter(({ line }) => /^deploy: (start done|committed)/.test(line))
    expect(after.map(({ live }) => live)).toEqual([core!.id, core!.id])
  })
})

describe('a deploy that dies as soon as its start step is done', () => {
  it.each(['switch', 'provision'] as const)('left a committed journal, in a %s', async (kind) => {
    const fake = createFake(kind === 'switch' ? {} : { state: 'absent', dbBytes: 0 })
    let left: string | undefined
    vi.mocked(process.stdout.write).mockImplementation((line) => {
      if (String(line).startsWith('deploy: start done')) left = fake.file('deploy-journal.json')
      return true
    })
    await fake.run()
    writeFileSync(join(fake.installDir, 'deploy-journal.json'), left!, { mode: 0o600 })
    // The next deploy closes it and goes on with its own version.
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
  })
})
