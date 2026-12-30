// The findings of review 3 of the host deploy: which containers the script may act on, when a new core is final, and
// the outage limit (docs/trd/deployment.md#identity, #switch and #guard-and-recovery).
import { writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PREVIOUS_START_MS } from '../../scripts/deploy-host.js'
import type { Core } from '../../scripts/updater/host-ops.js'
import { readJournal, type SwitchJournal, settle } from '../../scripts/updater/journal.js'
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
