// The findings of review 1 of the host deploy (docs/trd/deployment.md#switch and #guard-and-recovery).
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readJournal, type SwitchJournal, settle } from '../../scripts/updater/journal.js'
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
    const fake = createFake({ newReadyMs: 6900 })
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

  it('kills no new core it cannot inspect', async () => {
    const fake = createFake()
    breakInspection(fake, () => newRuns(fake))
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(count(fake, 'kill')).toBe(1)
    expect(newRuns(fake)).toBe(true)
    expect(fake.phase()).not.toBe('none')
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
  await fake.dieAt(`up:${TARGET}`)
  await fake.ops.up()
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
    await fake.dieAt(`up:${TARGET}`)
    fake.tags.set(fake.ops.ref(TARGET), TARGET_IMAGE)
    await fake.ops.up()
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
    fake.hooks.set(`up:${TARGET}`, () => {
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
    expect(fake.calls.filter((call) => call.startsWith('up:') || call === 'kill')).toEqual([])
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
