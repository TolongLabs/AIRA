// The findings of review 1 of the host deploy (docs/trd/deployment.md#switch and #guard-and-recovery).
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readJournal, type SwitchJournal, settle, writeJournal } from '../../scripts/updater/journal.js'
import {
  createFake,
  ENV_BEFORE,
  type Fake,
  PREVIOUS,
  PREVIOUS_IMAGE,
  TARGET,
  TARGET_IMAGE
} from '../support/host-fake.js'
import { tmpDir } from '../support/tmp.js'

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})
afterEach(() => vi.restoreAllMocks())

const running = (fake: Fake) => fake.world.cores.map((core) => `${core.imageId} ${core.status}`)
const count = (fake: Fake, label: string) => fake.calls.filter((call) => call === label).length
const never = Number.POSITIVE_INFINITY

/** The dead run's `create` and `start` that still land. */
async function startTarget(fake: Fake) {
  await fake.ops.create()
  await fake.ops.start(fake.world.cores[0]!.id)
}

/** Fails the inspection whenever `when` says so. */
function breakInspection(fake: Fake, when: () => boolean) {
  const real = fake.ops.containers
  fake.ops.containers = async (timeoutMs) => {
    if (when()) throw new Error('inspect timed out')
    return real(timeoutMs)
  }
}

const newRuns = (fake: Fake) => fake.world.cores.some((c) => c.imageId === TARGET_IMAGE && c.status === 'running')

describe('the commit point', () => {
  it('kills nothing when the inspection after a ready answer fails', async () => {
    const fake = createFake({ newReadyMs: 4000 })
    let ready = false
    const coreReady = fake.ops.coreReady
    fake.ops.coreReady = async (ms) => {
      const answer = await coreReady(ms)
      ready ||= answer && newRuns(fake)
      return answer
    }
    breakInspection(fake, () => ready)
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
    expect(count(fake, 'kill')).toBe(1)
  })

  it('commits a core it identified before the inspections began to fail', async () => {
    const fake = createFake({ newReadyMs: 3000 })
    let seen = 0
    const containers = fake.ops.containers
    fake.ops.containers = async (ms) => {
      if (newRuns(fake) && ++seen > 1) throw new Error('inspect timed out')
      return containers(ms)
    }
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
    expect(count(fake, 'kill')).toBe(1)
  })

  it('needs no inspection to commit the core it verified before the start', async () => {
    const fake = createFake()
    breakInspection(fake, () => newRuns(fake))
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
    expect(count(fake, 'kill')).toBe(1)
  })

  it('does not count the answer of a core with other mounts', async () => {
    const fake = createFake()
    const containers = fake.ops.containers
    fake.ops.containers = async (ms) =>
      (await containers(ms)).map((core) => (core.imageId === TARGET_IMAGE ? { ...core, mounts: ['/b>/data'] } : core))
    expect(await fake.run()).toMatchObject({ action: 'rolled_back' })
  })

  it('keeps a provisioned core whose inspection fails after it answers', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    let seen = 0
    const containers = fake.ops.containers
    fake.ops.containers = async (ms) => {
      if (newRuns(fake) && ++seen > 1) throw new Error('inspect timed out')
      return containers(ms)
    }
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
    expect(fake.calls).not.toContain('remove')
  })
})

describe('the kill phase', () => {
  it('is written before the kill', async () => {
    const fake = createFake()
    let phase = ''
    fake.hooks.set('kill', () => {
      phase = fake.phase()
    })
    await fake.run()
    expect(phase).toBe('killing')
  })

  it('never thaws a core whose kill has not landed', async () => {
    const fake = createFake({ killMs: 10 * 60_000 })
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed', reason: 'kill_failed' })
    expect(count(fake, 'unpause')).toBe(0)
    expect(fake.phase()).toBe('killing')
    expect(fake.calls).not.toContain('disarm')
  })

  it('sends a kill that lands late again, then starts the previous version', async () => {
    const fake = createFake({ killMs: 12_000 })
    expect(await fake.run()).toMatchObject({ action: 'rolled_back', reason: 'kill_failed' })
    expect(count(fake, 'unpause')).toBe(0)
    expect(count(fake, 'kill')).toBe(2)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.file('.env')).toBe(ENV_BEFORE)
  })

  it.each([
    ['the deploy', false],
    ['the guard', true]
  ])('starts a version that no late kill reaches, after %s sent it again', async (_name, died) => {
    const fake = createFake({ killMs: 12_000 })
    if (died) {
      await fake.dieAt('kill')
      const journal = (await readJournal(fake.installDir)) as SwitchJournal
      // The first kill is still on its way.
      fake.after(12_000, () => {
        fake.world.cores = fake.world.cores.map((c) => (c.id === 'c1' ? { ...c, status: 'exited' } : c))
      })
      await settle(fake.ops, fake.installDir, journal, 20_000)
    } else await fake.run()
    fake.advance(60_000)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.world.cores[0]!.id).not.toBe('c1')
  })

  it('makes the guard kill again instead of thawing', async () => {
    const fake = createFake()
    await fake.dieAt('kill')
    const journal = (await readJournal(fake.installDir)) as SwitchJournal
    expect(await settle(fake.ops, fake.installDir, journal, 5000)).toBe(true)
    expect(count(fake, 'unpause')).toBe(0)
    expect(count(fake, 'kill')).toBe(2)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
  })

  it('leaves alone a core that someone else thawed', async () => {
    const fake = createFake()
    await fake.dieAt('kill')
    fake.world.cores[0]!.status = 'running'
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(count(fake, 'kill')).toBe(1)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.file('.env')).toBe(ENV_BEFORE)
  })
})

/** A deploy that dies at the new start, whose command still lands. */
async function diedWithCandidate(controls: Parameters<typeof createFake>[0]) {
  const fake = createFake(controls)
  await fake.dieAt(`start:${TARGET}`)
  await startTarget(fake)
  return fake
}

describe('recovery needs a ready answer', () => {
  it('replaces a candidate that hangs and whose log shows it never opened its port', async () => {
    const fake = await diedWithCandidate({ newReadyMs: never })
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.file('.env')).toBe(ENV_BEFORE)
    expect(fake.phase()).toBe('none')
  })

  it.each([
    ['logged that it accepts', { logs: '{"event":"core.accepting"}' }],
    ['logged that it was ready', { logs: '{"event":"core.ready"}' }],
    ['has no readable log', { logs: new Error('log driver') }]
  ])('kills no candidate that %s', async (_name, controls) => {
    const fake = await diedWithCandidate({ newReadyMs: never, ...controls })
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed', reason: 'recovery_failed' })
    expect(newRuns(fake)).toBe(true)
    expect(count(fake, 'kill')).toBe(1)
    expect(fake.phase()).not.toBe('none')
  })

  it('never kills a previous version that does not answer', async () => {
    const fake = createFake({ previousReadyMs: never, newReadyMs: never })
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    const kills = count(fake, 'kill')
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(count(fake, 'kill')).toBe(kills)
    expect(fake.phase()).not.toBe('none')
  })

  it('keeps a provisioned core that never answers, and its journal', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0, newReadyMs: never })
    await fake.dieAt(`start:${TARGET}`)
    fake.tags.set(fake.ops.ref(TARGET), TARGET_IMAGE)
    await startTarget(fake)
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(newRuns(fake)).toBe(true)
  })
})

describe('notifications', () => {
  it('sends none between the kill and a serving core', async () => {
    const fake = createFake({ newReadyMs: never })
    let killedAt = 0
    let servingAt = 0
    const sentAt: number[] = []
    fake.hooks.set('kill', () => {
      killedAt ||= fake.now()
    })
    fake.hooks.set(`start:${TARGET}`, () => {
      writeFileSync(join(fake.installDir, 'config.yml'), 'owner: edit\n')
    })
    const coreReady = fake.ops.coreReady
    fake.ops.coreReady = async (ms) => {
      const answer = await coreReady(ms)
      if (answer && killedAt) servingAt ||= fake.now()
      return answer
    }
    // A notification that takes 9.5 s and then fails.
    fake.ops.alert = async () => {
      sentAt.push(fake.now())
      fake.advance(9500)
      throw new Error('ntfy is away')
    }
    expect(await fake.run()).toMatchObject({ action: 'rolled_back' })
    expect(sentAt.length).toBeGreaterThan(0)
    expect(Math.min(...sentAt)).toBeGreaterThanOrEqual(servingAt)
    expect(servingAt - killedAt).toBeLessThanOrEqual(12_000)
  })
})

describe('drift and the head of main', () => {
  it('defers when the installed files change during the pull', async () => {
    const fake = createFake()
    fake.hooks.set('stage', () => {
      fake.controls.drift = true
    })
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'install_drift' })
    expect(fake.calls).not.toContain('pause')
  })

  it('takes back files that resolve to another data folder', async () => {
    const fake = createFake()
    fake.hooks.set(`tag:${TARGET}`, () => {
      fake.controls.drift = true
    })
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'install_drift' })
    expect(fake.calls).not.toContain('kill')
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.file('.env')).toBe(ENV_BEFORE)
  })

  it.each([
    ['', {}],
    [' in the repair', { state: 'exited' as const }]
  ])('reads the head after the backup%s', async (_name, controls) => {
    const fake = createFake(controls)
    let moved = false
    fake.hooks.set('backup', () => {
      moved = true
    })
    fake.ops.targetCurrent = async () => !moved
    const recover = fake.controls.state === 'exited'
    expect(await fake.run({ recover })).toMatchObject({ action: 'deferred', reason: 'superseded' })
    expect(fake.calls.filter((call) => call.startsWith('start:') || call === 'kill')).toEqual([])
  })

  it('reads the head before the start in provisioning', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    let moved = false
    fake.hooks.set(`tag:${TARGET}`, () => {
      moved = true
    })
    fake.ops.targetCurrent = async () => !moved
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'superseded' })
    expect(fake.world.cores).toEqual([])
    expect(fake.file('.env')).toBeUndefined()
  })
})

describe('the journal kind', () => {
  it.each([
    ['a switch without its previous version', (j: Record<string, unknown>) => ({ ...j, previous: undefined })],
    ['a provisioning with one', (j: Record<string, unknown>) => ({ ...j, kind: 'provision' })],
    ['no kind', (j: Record<string, unknown>) => ({ ...j, kind: undefined })]
  ])('stops on %s', async (_name, spoil) => {
    const fake = createFake()
    await fake.dieAt('kill')
    const path = join(fake.installDir, 'deploy-journal.json')
    writeFileSync(path, JSON.stringify(spoil(JSON.parse(readFileSync(path, 'utf8')))))
    expect(await fake.run()).toMatchObject({ action: 'failed', reason: 'journal_unreadable' })
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} paused`])
  })
})

describe('links and backups', () => {
  it.each(['deploys.jsonl', 'deploy.lock'])('writes nothing through a linked %s', async (name) => {
    const fake = createFake()
    const real = join(tmpDir(), 'other')
    writeFileSync(real, 'x')
    symlinkSync(real, join(fake.installDir, name))
    expect(await fake.run()).toMatchObject({ action: 'failed', reason: 'unsafe_install' })
    expect(fake.records).toEqual([])
    expect(fake.calls).toEqual([])
  })

  it('defers at the first failed frozen backup', async () => {
    const fake = createFake({ backup: [false, true] })
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'backup_failed' })
    expect(count(fake, 'pause')).toBe(1)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.phase()).toBe('none')
    expect(fake.records).toMatchObject([{ from: PREVIOUS }])
  })
})

// Review 2.
describe('create, look, start', () => {
  it('starts no container that differs from the files, and puts the previous version back', async () => {
    const fake = createFake({ createdMounts: ['/elsewhere>/data'] })
    expect(await fake.run()).toMatchObject({ action: 'rolled_back' })
    expect(fake.calls).not.toContain(`start:${TARGET}`)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
  })

  it('leaves nothing outstanding that can replace the restored core', async () => {
    const fake = createFake()
    let late = ''
    // The start command hangs to its limit and fails; the daemon acts on it much later.
    const start = fake.ops.start
    fake.ops.start = async (id, limit) => {
      if (late || fake.world.cores[0]!.imageId !== TARGET_IMAGE) return start(id, limit)
      late = id
      fake.advance(limit ?? 5000)
      fake.after(20_000, () => {
        const core = fake.world.cores.find((item) => item.id === id)
        if (core) core.status = 'running'
      })
      throw new Error('docker start timed out')
    }
    expect(await fake.run()).toMatchObject({ action: 'rolled_back' })
    fake.advance(60_000)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.world.cores[0]!.id).not.toBe(late)
  })

  it('removes no candidate and keeps the journal when the last look fails', async () => {
    const fake = createFake({ newReadyMs: 6000 })
    let failed = false
    breakInspection(fake, () => {
      const over = !failed && newRuns(fake) && fake.now() >= killedAt + 5500
      failed ||= over
      return over
    })
    let killedAt = never
    fake.hooks.set('kill', () => {
      killedAt = fake.now()
    })
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(newRuns(fake)).toBe(true)
    expect(count(fake, 'kill')).toBe(1)
    expect(fake.calls.filter((call) => call === 'remove')).toHaveLength(1)
    expect(fake.phase()).toBe('killing')
  })
})

describe('a ready answer from somewhere else', () => {
  it.each([
    ['the switch', {}],
    ['provisioning', { state: 'absent' as const, dbBytes: 0 }]
  ])('commits no container that never started, in %s', async (_name, controls) => {
    const fake = createFake(controls)
    // Another process holds the port: our start fails, and the port answers ready.
    const start = fake.ops.start
    const coreReady = fake.ops.coreReady
    let held = false
    fake.ops.start = async (id, limit) => {
      if (fake.world.cores[0]!.imageId !== TARGET_IMAGE) return start(id, limit)
      held = true
      throw new Error('port is already allocated')
    }
    fake.ops.coreReady = async (ms) => (held && fake.world.cores[0]?.status === 'created') || coreReady(ms)
    expect((await fake.run()).action).not.toBe('deployed')
    expect(newRuns(fake)).toBe(false)
    expect(fake.records.map((record) => record.outcome)).not.toContain('deployed')
  })
})

describe('the outage budget', () => {
  it('leaves the previous version its start inside 12 seconds', async () => {
    const fake = createFake({ newReadyMs: never, previousReadyMs: 5000 })
    let killedAt = 0
    let servingAt = 0
    fake.hooks.set('kill', () => {
      killedAt ||= fake.now()
    })
    const coreReady = fake.ops.coreReady
    fake.ops.coreReady = async (ms) => {
      const answer = await coreReady(ms)
      // The last look at a hung core takes its whole limit.
      if (!answer && ms === 500) fake.advance(ms)
      if (answer && killedAt) servingAt ||= fake.now()
      return answer
    }
    expect(await fake.run()).toMatchObject({ action: 'rolled_back' })
    expect(servingAt - killedAt).toBeLessThanOrEqual(12_000)
  })

  it.each([
    ['the tag step', `tag:${TARGET}`, {}],
    ['the create in the repair', `create:${TARGET}`, { state: 'exited' as const }],
    ['the create in provisioning', `create:${TARGET}`, { state: 'absent' as const, dbBytes: 0 }]
  ])('starts nothing when main moves during %s', async (_name, at, controls) => {
    const fake = createFake(controls)
    let moved = false
    fake.hooks.set(at, () => {
      moved = true
    })
    fake.ops.targetCurrent = async () => !moved
    const recover = fake.controls.state === 'exited'
    expect(await fake.run({ recover })).toMatchObject({ reason: 'superseded' })
    expect(fake.calls).not.toContain(`start:${TARGET}`)
    expect(fake.calls).not.toContain('kill')
  })
})

describe('a hung target in recovery', () => {
  it('is paused before its log is read, and killed while paused', async () => {
    const fake = await diedWithCandidate({ newReadyMs: never })
    let seen = ''
    const logs = fake.ops.logs
    fake.ops.logs = async (id) => {
      seen = fake.world.cores.find((core) => core.id === id)!.status
      return logs(id)
    }
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(seen).toBe('paused')
  })

  it('is thawed and kept when its log shows that it opened the port', async () => {
    const fake = await diedWithCandidate({ newReadyMs: never, logs: '{"event":"core.accepting"}' })
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(newRuns(fake)).toBe(true)
  })

  it('starts its window again after a failed look', async () => {
    const fake = await diedWithCandidate({ newReadyMs: never })
    const start = fake.now()
    // Every look from the second to the fourth second fails.
    let failedAt = 0
    breakInspection(fake, () => {
      const failing = fake.now() > start + 1000 && fake.now() < start + 4000
      if (failing) failedAt = fake.now()
      return failing
    })
    let killedAt = 0
    fake.hooks.set('kill', () => {
      killedAt = fake.now()
    })
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(killedAt - failedAt).toBeGreaterThanOrEqual(5000)
  })

  it('is not judged while looks keep failing', async () => {
    const fake = await diedWithCandidate({ newReadyMs: never })
    let looks = 0
    breakInspection(fake, () => ++looks % 8 === 0)
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(count(fake, 'kill')).toBe(1)
  })

  it('is never thawed once condemned, also by the next run', async () => {
    const fake = await diedWithCandidate({ newReadyMs: never })
    await fake.dieAt('kill')
    const thawed = count(fake, 'unpause')
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(count(fake, 'unpause')).toBe(thawed)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
  })

  it('is thawed by the next run when the judgment died before it condemned it', async () => {
    const fake = await diedWithCandidate({ newReadyMs: never, logs: '{"event":"core.accepting"}' })
    fake.world.cores[0]!.status = 'paused'
    await fake.run()
    expect(running(fake)).toEqual([`${TARGET_IMAGE} running`])
  })
})

describe('closing the journal', () => {
  it('waits for files that select the image that answers', async () => {
    const fake = createFake()
    await fake.dieAt(`tag:${TARGET}`)
    // The kill has not landed, the old core answers, and the files cannot be put back.
    fake.world.cores[0]!.status = 'running'
    fake.ops.tag = async () => {
      throw new Error('tag failed')
    }
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(fake.phase()).not.toBe('none')
  })
})

describe('a committed journal', () => {
  it('is kept when the files select another image than the one that answers', async () => {
    const fake = createFake()
    await fake.dieAt(`create:${TARGET}`)
    const journal = (await readJournal(fake.installDir)) as SwitchJournal
    await writeJournal(fake.installDir, { ...journal, phase: 'committed' })
    fake.world.cores = []
    await startTarget(fake)
    fake.tags.set(fake.ops.ref(TARGET), PREVIOUS_IMAGE)
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(fake.phase()).toBe('committed')
  })
})

describe('leftovers of a rehearsal', () => {
  it('are removed before the disk check', async () => {
    const fake = createFake()
    const free = fake.ops.freeBytes
    fake.ops.freeBytes = async (path) => {
      expect(fake.calls).toContain('sweep')
      return free(path)
    }
    expect(await fake.run()).toMatchObject({ action: 'deployed' })
  })
})
