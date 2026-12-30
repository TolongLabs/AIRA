// The findings of review 3 of the host deploy: which containers the script may act on, when a new core is final, and
// the outage limit (docs/trd/deployment.md#identity, #switch and #guard-and-recovery).
import { writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PREVIOUS_START_MS } from '../../scripts/deploy-host.js'
import type { Core } from '../../scripts/updater/host-ops.js'
import { installFiles, readJournal, type SwitchJournal, settle, writeJournal } from '../../scripts/updater/journal.js'
import { createFake, type Fake, PREVIOUS, PREVIOUS_IMAGE, TARGET, TARGET_IMAGE } from '../support/host-fake.js'

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})
afterEach(() => vi.restoreAllMocks())

const never = Number.POSITIVE_INFINITY
const count = (fake: Fake, label: string) => fake.calls.filter((call) => call === label).length
const find = (fake: Fake, image: string) => fake.world.cores.find((core) => core.imageId === image)

/** A container this deploy did not make. */
const alien = (status = 'running'): Core => ({
  id: 'alien',
  status,
  startedAt: 'a',
  imageId: TARGET_IMAGE,
  dataRoot: '/srv/data',
  mounts: ['/srv/data>/data'],
  ports: ['p']
})

/** The port answers ready whenever `when` says so, whoever holds it. */
function answers(fake: Fake, when: () => boolean) {
  const real = fake.ops.coreReady
  fake.ops.coreReady = async (ms) => when() || real(ms)
}

/** A deploy that dies at the new start, whose command still lands. */
async function diedWithCandidate(controls: Parameters<typeof createFake>[0]) {
  const fake = createFake(controls)
  await fake.dieAt(`start:${TARGET}`)
  await fake.ops.start(fake.world.cores[0]!.id)
  return fake
}

const journalOf = async (fake: Fake) => (await readJournal(fake.installDir)) as SwitchJournal

describe('the first ready answer is final', () => {
  it.each(['restarting', 'exited'])('removes no core that answered once and then is %s', async (status) => {
    const fake = await diedWithCandidate({ newReadyMs: 1000 })
    const id = find(fake, TARGET_IMAGE)!.id
    let answered = false
    const coreReady = fake.ops.coreReady
    fake.ops.coreReady = async (ms) => {
      const answer = await coreReady(ms)
      if (answer && !answered) {
        answered = true
        fake.after(400, () => {
          find(fake, TARGET_IMAGE)!.status = status
        })
      }
      return answer
    }
    await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)
    expect(fake.world.cores.map((core) => core.id)).toEqual([id])
    expect(fake.calls).not.toContain(`create:${PREVIOUS}`)
    expect(fake.file('.env')).toContain(TARGET)
    expect(await journalOf(fake)).toMatchObject({ phase: 'committed', live: id })
  })

  it('writes the commit to the journal before recovery does anything else', async () => {
    const fake = await diedWithCandidate({ newReadyMs: 1000 })
    let phase = ''
    fake.hooks.set('installed', () => {
      phase ||= fake.phase()
    })
    await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)
    expect(phase).toBe('committed')
  })

  it('counts a restarting core as one that may run', async () => {
    const fake = await diedWithCandidate({ newReadyMs: never })
    find(fake, TARGET_IMAGE)!.status = 'restarting'
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(find(fake, TARGET_IMAGE)).toBeDefined()
    expect(fake.calls).not.toContain(`create:${PREVIOUS}`)
  })
})

describe('a container the deploy did not make', () => {
  /** The owner, or another tool, puts a container in place just as the old core is killed. */
  async function intruded(ready: boolean) {
    const fake = createFake()
    const kill = fake.ops.kill
    let there = false
    fake.ops.kill = async (id, ms) => {
      await kill(id, ms)
      fake.world.cores = [...fake.world.cores, alien()]
      there = true
    }
    answers(fake, () => ready && there)
    return { fake, result: await fake.run() }
  }

  it.each([
    ['answers ready', true],
    ['does not answer', false]
  ])('is neither success nor removed when it %s', async (_name, ready) => {
    const { fake, result } = await intruded(ready)
    expect(result).toMatchObject({ action: 'rollback_failed' })
    expect(fake.world.cores.map((core) => core.id)).toContain('alien')
    expect(fake.phase()).not.toBe('none')
  })

  it.each(['running', 'paused'])('is left as it is by recovery when %s', async (status) => {
    const fake = createFake()
    await fake.dieAt('kill')
    fake.world.cores = [alien(status)]
    answers(fake, () => true)
    expect(await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)).toBe(false)
    expect(fake.world.cores).toEqual([alien(status)])
    expect(fake.calls).not.toContain('unpause')
    expect(fake.phase()).toBe('killing')
  })

  it('blocks a provisioning from being adopted or removed', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    await fake.dieAt(`start:${TARGET}`)
    fake.world.cores = [alien()]
    answers(fake, () => true)
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(fake.world.cores).toEqual([alien()])
  })

  it('takes no answer on the port for a previous version that never started', async () => {
    const fake = createFake({ newReadyMs: never })
    let taken = false
    const start = fake.ops.start
    fake.ops.start = async (id, ms) => {
      if (find(fake, PREVIOUS_IMAGE)?.id !== id) return start(id, ms)
      // Another listener has the port, so this start fails each time.
      taken = true
      throw new Error('port is already allocated')
    }
    answers(fake, () => taken)
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(fake.phase()).toBe('killing')
  })
})

describe('the look before the kill', () => {
  it.each([
    ['was thawed by someone else', (core: Core) => ({ ...core, status: 'running' })],
    ['was restarted', (core: Core) => ({ ...core, startedAt: 'later' })]
  ])('defers when the core %s during the head read', async (_name, change) => {
    const fake = createFake()
    let heads = 0
    let paused = false
    fake.hooks.set('pause', () => {
      paused = true
    })
    const current = fake.ops.targetCurrent
    fake.ops.targetCurrent = async (commit, ms) => {
      const answer = await current(commit, ms)
      // The second read of the frozen core is the last one before the kill.
      if (paused && ++heads === 2) fake.world.cores = fake.world.cores.map(change)
      return answer
    }
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'container_changed' })
    expect(fake.calls).not.toContain('kill')
    expect(fake.phase()).toBe('none')
  })
})

describe('a hung target and failed looks', () => {
  it('judges nothing within a window of a look that failed', async () => {
    const fake = await diedWithCandidate({ newReadyMs: never })
    const start = fake.now()
    let looks = 0
    let failedAt = 0
    const containers = fake.ops.containers
    // The first listing of each pass fails and the second succeeds, up to the fourth second.
    fake.ops.containers = async (ms) => {
      if (fake.now() < start + 4000 && looks++ % 2 === 0) {
        failedAt = fake.now()
        throw new Error('inspect timed out')
      }
      return containers(ms)
    }
    let killedAt = 0
    fake.hooks.set('kill', () => {
      killedAt = fake.now()
    })
    await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)
    expect(killedAt - failedAt).toBeGreaterThanOrEqual(5000)
  })
})

describe('the head of main before each start', () => {
  it('starts no stale image on a retry', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    let failed = false
    const current = fake.ops.targetCurrent
    fake.ops.targetCurrent = async (commit, ms) => (await current(commit, ms)) && !failed
    fake.hooks.set(`start:${TARGET}`, () => {
      fake.hooks.delete(`start:${TARGET}`)
      failed = true
      throw new Error('port is still held')
    })
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'superseded' })
    expect(count(fake, `start:${TARGET}`)).toBe(1)
    expect(fake.world.cores).toEqual([])
  })
})

describe('the outage limit', () => {
  it('holds when slow probes and a slow way back spend all of their shares', async () => {
    const fake = createFake({ newReadyMs: never, previousReadyMs: PREVIOUS_START_MS, rehearsalMs: 4000 })
    // Every probe of a new core that does not answer takes 99 ms, when it is given that long.
    const coreReady = fake.ops.coreReady
    fake.ops.coreReady = async (ms) => {
      if (find(fake, TARGET_IMAGE)) fake.advance(Math.min(99, ms))
      return coreReady(ms)
    }
    let killedAt = 0
    let startedAt = 0
    fake.hooks.set('kill', () => {
      killedAt = fake.now()
    })
    // The review's 1498 ms of way back, of which the last probe takes 99.
    fake.hooks.set('remove', () => {
      if (find(fake, TARGET_IMAGE)) fake.advance(1399)
    })
    fake.hooks.set(`start:${PREVIOUS}`, () => {
      startedAt = fake.now()
    })
    expect(await fake.run()).toMatchObject({ action: 'rolled_back' })
    expect(startedAt + PREVIOUS_START_MS - killedAt).toBeLessThanOrEqual(12_000)
  })
})

describe('provisioning', () => {
  it('refuses a data folder that Compose resolves to one with a database', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    fake.ops.databaseBytes = async (root) => (root === '/srv/data' ? 4096 : 0)
    expect(await fake.run()).toMatchObject({ action: 'failed', reason: 'unsafe_install' })
    expect(fake.calls).not.toContain(`create:${TARGET}`)
    expect(fake.file('.env')).toBeUndefined()
  })

  it('starts no image other than the staged one', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    const installed = fake.ops.installed
    fake.ops.installed = async () => ({ ...(await installed()), imageId: PREVIOUS_IMAGE })
    expect(await fake.run()).toMatchObject({ action: 'failed', reason: 'provision_failed' })
    expect(fake.calls).not.toContain(`create:${TARGET}`)
  })
})

describe('the storage path', () => {
  it.each([
    ['another folder', '/data/current'],
    ['a relative one', 'data']
  ])('refuses %s before anything stops', async (_name, path) => {
    const fake = createFake()
    writeFileSync(`${fake.installDir}/config.yml`, `storage:\n  path: '${path}'\n`)
    expect(await fake.run()).toMatchObject({ action: 'failed', reason: 'unsafe_install' })
    expect(fake.calls).not.toContain('stage')
    expect(fake.calls).not.toContain('pause')
  })

  it('takes the default, however it is written', async () => {
    const fake = createFake()
    writeFileSync(`${fake.installDir}/config.yml`, "storage:\n  path: '/data/'\n")
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
  })
})

describe('a start after a failed one', () => {
  /** Docker 29: a second start of a container whose first start found the port taken runs it without the port. */
  function docker29(fake: Fake, failures: number) {
    const tainted = new Set<string>()
    const start = fake.ops.start
    fake.ops.start = async (id, ms) => {
      if (find(fake, TARGET_IMAGE)?.id === id && failures > 0) {
        failures -= 1
        tainted.add(id)
        throw new Error('port is already allocated')
      }
      await start(id, ms)
      const core = fake.world.cores.find((item) => item.id === id)!
      if (tainted.has(id)) core.unbound = true
    }
    const coreReady = fake.ops.coreReady
    fake.ops.coreReady = async (ms) => !fake.world.cores.some((core) => core.unbound) && coreReady(ms)
    return tainted
  }

  it('is made on a fresh container, which holds the port', async () => {
    const fake = createFake()
    const tainted = docker29(fake, 1)
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
    expect(tainted.has(find(fake, TARGET_IMAGE)!.id)).toBe(false)
    expect(find(fake, TARGET_IMAGE)!.unbound).toBeUndefined()
  })

  it('never takes another listener for a core that holds no port', async () => {
    const fake = createFake()
    const start = fake.ops.start
    fake.ops.start = async (id, ms) => {
      await start(id, ms)
      for (const core of fake.world.cores) core.unbound = true
    }
    answers(fake, () => true)
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
  })
})

describe('a start without a clear answer', () => {
  /** The daemon starts the container and the answer is lost. Listings then fail for `blindMs`. */
  function lost(fake: Fake, blindMs: number) {
    let from = Number.POSITIVE_INFINITY
    const start = fake.ops.start
    fake.ops.start = async (id, ms) => {
      await start(id, ms)
      if (from === Number.POSITIVE_INFINITY && find(fake, TARGET_IMAGE)?.id === id) {
        from = fake.now()
        throw new Error('docker start timed out')
      }
    }
    const containers = fake.ops.containers
    fake.ops.containers = async (ms) => {
      if (fake.now() >= from && fake.now() < from + blindMs) {
        fake.advance(100)
        throw new Error('inspect timed out')
      }
      return containers(ms)
    }
  }

  it.each([
    ['the next listing works', 0],
    ['the listings fail for a while', 800]
  ])('keeps a container that runs and gives it its window when %s', async (_name, blindMs) => {
    const fake = createFake({ newReadyMs: 3000, rehearsalMs: 900 })
    lost(fake, blindMs)
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
    expect(count(fake, `create:${TARGET}`)).toBe(1)
  })

  it('removes nothing while no listing succeeds', async () => {
    const fake = createFake({ newReadyMs: 1000 })
    lost(fake, 4000)
    let blindRemoves = 0
    let startedAt = 0
    fake.hooks.set(`start:${TARGET}`, () => {
      startedAt = fake.now()
    })
    fake.hooks.set('remove', () => {
      if (startedAt && fake.now() < startedAt + 4000) blindRemoves++
    })
    await fake.run()
    expect(blindRemoves).toBe(0)
  })
})

describe('retries of the public start', () => {
  const portHeld = (fake: Fake, times: number, then: () => void = () => {}) => {
    const start = fake.ops.start
    fake.ops.start = async (id, ms) => {
      if (find(fake, TARGET_IMAGE)?.id !== id || times-- <= 0) return start(id, ms)
      then()
      throw new Error('port is already allocated')
    }
  }

  it('reads the head of main again in the first switch too', async () => {
    const fake = createFake()
    let moved = false
    const current = fake.ops.targetCurrent
    fake.ops.targetCurrent = async (commit, ms) => (await current(commit, ms)) && !moved
    let starts = 0
    portHeld(fake, 1, () => {
      moved = true
    })
    fake.hooks.set(`start:${TARGET}`, () => {
      starts++
    })
    expect(await fake.run()).toMatchObject({ action: 'rolled_back', reason: 'superseded' })
    expect(starts).toBe(0)
  })

  it('begins none after the deadline', async () => {
    const fake = createFake()
    let killedAt = 0
    const attempts: number[] = []
    fake.hooks.set('kill', () => {
      killedAt = fake.now()
    })
    portHeld(fake, 999, () => attempts.push(fake.now() - killedAt))
    // A slow removal and create.
    fake.hooks.set('remove', () => fake.advance(350))
    expect(await fake.run()).toMatchObject({ action: 'rolled_back' })
    expect(Math.max(...attempts)).toBeLessThanOrEqual(5500)
  })

  it('removes no unrelated container that appears during the create', async () => {
    const fake = createFake()
    const create = fake.ops.create
    fake.ops.create = async (ms) => {
      await create(ms)
      if (find(fake, TARGET_IMAGE)) fake.world.cores = [...fake.world.cores, alien('exited')]
      fake.ops.create = create
    }
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(fake.world.cores.map((core) => core.id)).toContain('alien')
  })
})

describe('a restart that fails', () => {
  /** The first start of each listed container finds the port taken. A second one would run it without the port. */
  function failing(fake: Fake, id: () => string) {
    const starts: string[] = []
    const start = fake.ops.start
    fake.ops.start = async (target, ms) => {
      starts.push(target)
      if (target === id() && starts.filter((item) => item === target).length === 1) throw new Error('port is taken')
      return start(target, ms)
    }
    return starts
  }

  it('is not repeated: recovery makes a fresh container of the same image', async () => {
    const fake = await diedWithCandidate({ newReadyMs: 1000 })
    const journal = await journalOf(fake)
    await settle(fake.ops, fake.installDir, journal, 5000)
    const id = find(fake, TARGET_IMAGE)!.id
    find(fake, TARGET_IMAGE)!.status = 'exited'
    const starts = failing(fake, () => id)
    expect(await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)).toBe(true)
    expect(starts.filter((item) => item === id)).toHaveLength(1)
    expect(fake.world.cores).toHaveLength(1)
    expect(find(fake, TARGET_IMAGE)!.id).not.toBe(id)
    expect(find(fake, TARGET_IMAGE)!.status).toBe('running')
  })

  it('is not repeated by the recovery of a first provisioning', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    await fake.dieAt(`start:${TARGET}`)
    const journal = (await readJournal(fake.installDir))!
    const id = find(fake, TARGET_IMAGE)!.id
    await writeJournal(fake.installDir, { ...journal, live: id, liveImage: TARGET_IMAGE })
    find(fake, TARGET_IMAGE)!.status = 'exited'
    const starts = failing(fake, () => id)
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(starts.filter((item) => item === id)).toHaveLength(1)
    expect(find(fake, TARGET_IMAGE)!.id).not.toBe(id)
    expect(find(fake, TARGET_IMAGE)!.status).toBe('running')
  })
})

/** A provisioning whose run died at its start, with its container. */
async function provisioned() {
  const fake = createFake({ state: 'absent', dbBytes: 0 })
  await fake.dieAt(`start:${TARGET}`)
  return fake
}

/**
 * Records every start. While `held` the port is taken. As on Docker 29, a second start of a container whose start
 * failed runs it without its port.
 */
function portOf(fake: Fake) {
  const port = { held: false, starts: [] as string[] }
  const failed = new Set<string>()
  const start = fake.ops.start
  fake.ops.start = async (id, ms) => {
    port.starts.push(id)
    if (port.held) {
      // A slow refusal, so that a whole window holds few attempts.
      fake.advance(2000)
      failed.add(id)
      throw new Error('port is already allocated')
    }
    await start(id, ms)
    if (failed.has(id)) fake.world.cores.find((core) => core.id === id)!.unbound = true
  }
  const coreReady = fake.ops.coreReady
  fake.ops.coreReady = async (ms) => !fake.world.cores.some((core) => core.unbound) && coreReady(ms)
  return port
}

const twice = (starts: string[]) => starts.filter((id, at) => starts.indexOf(id) !== at)
const serves = (fake: Fake) =>
  expect(fake.world.cores.map((core) => [core.imageId, core.status, core.unbound])).toEqual([
    [TARGET_IMAGE, 'running', undefined]
  ])

/** The journal of a core that answered once, and whose container has exited. */
async function committedThenExited(fake: Fake) {
  const journal = (await readJournal(fake.installDir))!
  const id = find(fake, TARGET_IMAGE)!.id
  await writeJournal(fake.installDir, { ...journal, live: id, liveImage: TARGET_IMAGE })
  find(fake, TARGET_IMAGE)!.status = 'exited'
  return id
}

describe('a port that stays taken through a whole revival', () => {
  it('leaves no failed container to be started again by the guard or the next run', async () => {
    const fake = await diedWithCandidate({ newReadyMs: 1000 })
    await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)
    const live = find(fake, TARGET_IMAGE)!.id
    find(fake, TARGET_IMAGE)!.status = 'exited'
    const port = portOf(fake)
    port.held = true
    expect(await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)).toBe(false)
    expect((await journalOf(fake)).live).toBe(live)
    port.held = false
    expect(await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)).toBe(true)
    expect(twice(port.starts)).toEqual([])
    serves(fake)
  })

  it('does the same in the recovery of a first provisioning', async () => {
    const fake = await provisioned()
    const live = await committedThenExited(fake)
    const port = portOf(fake)
    port.held = true
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect((await readJournal(fake.installDir))!.live).toBe(live)
    port.held = false
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(twice(port.starts)).toEqual([])
    serves(fake)
  })
})

describe('a replacement that starts after its command timed out', () => {
  /** The replacement's start gives no answer within the whole launch window, and lands afterwards. */
  function landsLate(fake: Fake) {
    const { start, containers } = fake.ops
    let blindUntil = 0
    fake.ops.start = async (id, ms) => {
      fake.ops.start = start
      await start(id, ms)
      fake.advance(ms!)
      // No look tells more until just after the window.
      blindUntil = fake.now() + 1
      throw new Error('docker start timed out')
    }
    fake.ops.containers = async (ms) => {
      if (fake.now() < blindUntil) {
        fake.advance(1)
        throw new Error('docker ps timed out')
      }
      return containers(ms)
    }
  }
  /** It answered, then exits while nothing can be created: only its own restart helps. */
  function exits(fake: Fake) {
    const core = find(fake, TARGET_IMAGE)!
    core.status = 'exited'
    fake.ops.create = async () => {
      throw new Error('compose failed')
    }
    return core.id
  }

  it('is the live core once it answers', async () => {
    const fake = await diedWithCandidate({ newReadyMs: 1000 })
    await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)
    const journal = await journalOf(fake)
    await writeJournal(fake.installDir, { ...journal, restarted: journal.live! })
    find(fake, TARGET_IMAGE)!.status = 'exited'
    landsLate(fake)
    expect(await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)).toBe(true)
    const id = find(fake, TARGET_IMAGE)!.id
    expect(id).not.toBe(journal.live)
    expect((await journalOf(fake)).live).toBe(id)
    expect(exits(fake)).toBe(id)
    expect(await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)).toBe(true)
    expect(find(fake, TARGET_IMAGE)).toMatchObject({ id, status: 'running' })
  })

  it('is so in the recovery of a first provisioning', async () => {
    const fake = await provisioned()
    const live = await committedThenExited(fake)
    const journal = (await readJournal(fake.installDir))!
    await writeJournal(fake.installDir, { ...journal, restarted: live })
    landsLate(fake)
    // The files cannot be read, so the journal stays after the answer.
    const installed = fake.ops.installed
    let ready = false
    const coreReady = fake.ops.coreReady
    fake.ops.coreReady = async (ms) => (ready = await coreReady(ms))
    fake.ops.installed = async () => {
      const files = await installed()
      return ready ? { ...files, imageId: 'other' } : files
    }
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    const id = find(fake, TARGET_IMAGE)!.id
    expect(id).not.toBe(live)
    expect((await readJournal(fake.installDir))!.live).toBe(id)
    fake.ops.installed = installed
    expect(exits(fake)).toBe(id)
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(find(fake, TARGET_IMAGE)).toMatchObject({ id, status: 'running' })
  })

  it.each(['switch', 'provision'] as const)(
    'is saved before the next run reads anything else, in a %s',
    async (kind) => {
      const fake = kind === 'switch' ? await diedWithCandidate({ newReadyMs: 1000 }) : await provisioned()
      if (kind === 'provision') await fake.ops.start(fake.world.cores[0]!.id)
      fake.advance(2000)
      // Committed under a container that is gone since. Its replacement runs.
      const journal = (await readJournal(fake.installDir))!
      const committed = { phase: 'committed', live: 'gone', liveImage: TARGET_IMAGE, restarted: 'gone' } as const
      await writeJournal(fake.installDir, { ...journal, ...committed })
      await installFiles(fake.installDir, journal)
      const { id } = find(fake, TARGET_IMAGE)!
      await fake.dieAt('installed')
      expect((await readJournal(fake.installDir))!.live).toBe(id)
      expect(exits(fake)).toBe(id)
      expect(await fake.run()).toMatchObject({ action: 'recovered' })
      expect(find(fake, TARGET_IMAGE)).toMatchObject({ id, status: 'running' })
    }
  )
})

/**
 * What a death can leave between two journal writes of a revival: the old live id is gone or stopped, and the
 * replacement is in one of these states.
 */
const LEFT: [string, (fake: Fake, replacement: Core) => Core[]][] = [
  ['nothing', () => []],
  ['a created container that was never recorded', (_fake, core) => [{ ...core, id: 'unrecorded', status: 'created' }]],
  ['a recorded container that was never started', (_fake, core) => [{ ...core, status: 'created' }]],
  ['a recorded container whose start failed', (_fake, core) => [{ ...core, status: 'exited' }]],
  ['a recorded container that runs', (_fake, core) => [{ ...core, status: 'running' }]]
]

describe.each(LEFT)('a death that leaves %s', (name, leave) => {
  async function left(fake: Fake) {
    const replacement = find(fake, TARGET_IMAGE)!
    const journal = (await readJournal(fake.installDir))!
    await writeJournal(fake.installDir, { ...journal, live: 'gone', liveImage: TARGET_IMAGE, restarted: 'gone' })
    fake.world.cores = leave(fake, replacement)
    const port = portOf(fake)
    return { port, running: name.endsWith('runs') ? replacement.id : undefined }
  }
  const only = (fake: Fake, port: { starts: string[] }, running: string | undefined) => {
    serves(fake)
    // Only a fresh container is started, and one that runs is kept.
    if (running) expect([port.starts, find(fake, TARGET_IMAGE)!.id]).toEqual([[], running])
    else expect(port.starts).toEqual([find(fake, TARGET_IMAGE)!.id])
  }

  it('is recovered by the switch', async () => {
    const fake = await diedWithCandidate({ newReadyMs: 1000 })
    await fake.ops.start(find(fake, TARGET_IMAGE)!.id)
    await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)
    const { port, running } = await left(fake)
    expect(await settle(fake.ops, fake.installDir, await journalOf(fake), 5000)).toBe(true)
    only(fake, port, running)
  })

  it('is recovered by a first provisioning', async () => {
    const fake = await provisioned()
    if (name.endsWith('runs')) await fake.ops.start(find(fake, TARGET_IMAGE)!.id)
    const { port, running } = await left(fake)
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    only(fake, port, running)
  })
})

describe('a restart that was recorded and not begun', () => {
  it('starts that container never, and a fresh one once', async () => {
    const fake = await provisioned()
    const id = await committedThenExited(fake)
    const journal = (await readJournal(fake.installDir))!
    await writeJournal(fake.installDir, { ...journal, restarted: id })
    const port = portOf(fake)
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(port.starts).not.toContain(id)
    serves(fake)
  })
})

describe('the head lookup of a retry', () => {
  it('is not begun after the deadline and gets no more than the time left', async () => {
    const fake = createFake()
    let killedAt = 0
    fake.hooks.set('kill', () => {
      killedAt = fake.now()
    })
    const lookups: [number, number][] = []
    const current = fake.ops.targetCurrent
    fake.ops.targetCurrent = async (commit, ms) => {
      if (killedAt && find(fake, TARGET_IMAGE)) lookups.push([fake.now() - killedAt, ms!])
      return current(commit, ms)
    }
    const start = fake.ops.start
    fake.ops.start = async (id, ms) => {
      if (find(fake, TARGET_IMAGE)?.id !== id) return start(id, ms)
      throw new Error('port is already allocated')
    }
    fake.hooks.set('remove', () => fake.advance(350))
    await fake.run()
    expect(lookups.length).toBeGreaterThan(0)
    for (const [at, ms] of lookups) expect(at + ms).toBeLessThanOrEqual(5500)
  })
})
