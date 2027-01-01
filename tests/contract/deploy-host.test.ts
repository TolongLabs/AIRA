// The host deploy against a host in memory, by the numbered steps of docs/trd/deployment.md#deploy.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FROZEN_BACKUP_MS,
  parseArgs,
  SLOW_START_MS,
  SWITCH_READY_MS,
  updateEnvContent,
  writeInstallEnv
} from '../../scripts/deploy-host.js'
import { type Journal, readJournal, type SwitchJournal, settle, writeJournal } from '../../scripts/updater/journal.js'
import {
  COMMIT,
  createFake,
  DIGEST,
  ENV_BEFORE,
  type Fake,
  PREVIOUS,
  PREVIOUS_IMAGE,
  TARGET,
  TARGET_IMAGE
} from '../support/host-fake.js'
import { tmpDir } from '../support/tmp.js'

const MB = 1024 * 1024
const ROLLBACK_TAG = `rollback-${'1'.repeat(16)}`
/** Nothing that changes what runs or what the next start selects. */
const CHANGES = /^(pause|kill|remove|create:|start:|tag:sha-)/

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
})
afterEach(() => vi.restoreAllMocks())

const changes = (fake: Fake) => fake.calls.filter((call) => CHANGES.test(call))
const running = (fake: Fake) => fake.world.cores.map((core) => `${core.imageId} ${core.status}`)

function untouched(fake: Fake) {
  expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
  expect(fake.file('.env')).toBe(ENV_BEFORE)
  expect(fake.phase()).toBe('none')
}

/** The previous version runs, its files are back and the deploy left no journal. */
function restored(fake: Fake) {
  untouched(fake)
  expect(fake.file('config.yml')).not.toContain('added')
  expect(fake.file('compose.yml')).not.toContain('unless-stopped')
}

/** The dead run's `create` and `start` that still land. */
async function startTarget(fake: Fake) {
  await fake.ops.start(fake.world.cores[0]!.id)
}

async function guard(fake: Fake, windowMs = 5000): Promise<boolean> {
  const journal = (await readJournal(fake.installDir)) as SwitchJournal
  return settle(fake.ops, fake.installDir, journal, windowMs)
}

describe('a deploy', () => {
  it('prepares, freezes, switches, commits and finishes in the order of the contract', async () => {
    const fake = createFake()
    const phases: string[] = []
    for (const call of ['armGuard', 'pause', `tag:${TARGET}`, 'kill', `start:${TARGET}`, 'hostFiles'])
      fake.hooks.set(call, () => {
        phases.push(`${call}=${fake.phase()}`)
      })

    expect(await fake.run()).toEqual({ action: 'deployed', from: PREVIOUS, to: TARGET })
    expect(fake.calls).toEqual([
      'targetCurrent',
      'installed',
      'stage',
      'installed',
      `tag:${ROLLBACK_TAG}`,
      'sweep',
      'rehearse',
      'activeTurns',
      'targetCurrent',
      'armGuard',
      'pause',
      'openWork',
      'backup',
      'targetCurrent',
      `tag:${TARGET}`,
      'installed',
      'targetCurrent',
      'kill',
      'remove',
      `create:${TARGET}`,
      `start:${TARGET}`,
      'disarm',
      'hostFiles',
      'siteReady',
      `prune:${TARGET}:${ROLLBACK_TAG}`
    ])
    expect(phases).toEqual([
      'armGuard=armed',
      'pause=armed',
      `tag:${TARGET}=armed`,
      'kill=killing',
      `start:${TARGET}=killing`,
      'hostFiles=none'
    ])
    expect(running(fake)).toEqual([`${TARGET_IMAGE} running`])
    expect(fake.file('.env')).toContain(`AIRA_VERSION=${TARGET}`)
    expect(fake.file('.env')).toContain('LLM_API_KEY=fixture-secret')
    expect(fake.file('config.yml')).toContain('added: true')
    expect(fake.records).toMatchObject([{ outcome: 'deployed', from: PREVIOUS, to: TARGET }])
    expect(fake.alerts.join()).not.toContain('fixture-secret')
  })

  it('keeps a private journal', async () => {
    const fake = createFake()
    await fake.dieAt('kill')
    expect(statSync(join(fake.installDir, 'deploy-journal.json')).mode & 0o777).toBe(0o600)
    expect(fake.phase()).toBe('killing')
  })

  it('only finishes the host files when the version already runs as installed', async () => {
    const fake = createFake()
    await fake.run()
    fake.calls.length = 0
    expect((await fake.run()).action).toBe('deployed')
    expect(changes(fake)).toEqual([])
    expect(fake.calls).toContain('hostFiles')
  })
})

describe('deferrals leave the core serving', () => {
  it.each([
    ['superseded', { target: [false] }],
    ['superseded', { target: [true, false] }],
    ['superseded', { target: [true, true, false] }],
    ['install_drift', { drift: true }],
    ['photo_route_active', { photo: [true] }],
    // The corrected helper was live at the first look and gone before the freeze.
    ['photo_route_active', { photo: [false, true] }],
    // 2 x 10 MB of database and 2 x 100 MB of the installed stop threshold.
    ['low_disk', { freeBytes: 219 * MB }],
    ['slow_start', { rehearsalMs: SLOW_START_MS + 1 }],
    ['busy', { turns: [1] }],
    ['busy', { work: [1] }],
    ['idle_unknown', { turns: [undefined] }],
    ['backup_failed', { backup: [false] }],
    ['open_work_unknown', { work: [new Error('database is malformed')] }],
    ['previous_image_missing', { throws: [`tag:${ROLLBACK_TAG}`] }]
  ])('%s (%o)', async (reason, controls) => {
    const fake = createFake(controls)
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason })
    untouched(fake)
    expect(fake.calls).not.toContain('kill')
    expect(fake.records).toMatchObject([{ outcome: 'deferred', reason }])
  })

  it('takes exactly the room of step 4', async () => {
    expect((await createFake({ freeBytes: 220 * MB }).run()).action).toBe('deployed')
  })

  it.each(['exited', 'paused', 'restarting'] as const)('a %s service is left as it is', async (state) => {
    const fake = createFake({ state })
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'service_not_running' })
    expect(changes(fake)).toEqual([])
  })

  it('no container beside a database is not first provisioning', async () => {
    const fake = createFake({ state: 'absent' })
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'service_not_running' })
    expect(changes(fake)).toEqual([])
  })

  it.each([
    ['work that appears between idle and the pause', { work: [1, 0] }],
    ['turns in flight', { turns: [2, 1, 0] }]
  ])('%s thaws and tries again', async (_name, controls) => {
    const fake = createFake(controls)
    expect((await fake.run()).action).toBe('deployed')
    expect(fake.calls.filter((call) => call === 'armGuard')).toHaveLength(1)
    expect(fake.calls.filter((call) => call === 'kill')).toHaveLength(1)
  })

  it('a container that was replaced before the pause is not touched', async () => {
    const fake = createFake()
    fake.hooks.set('armGuard', () => {
      fake.world.cores[0]!.startedAt = 'later'
    })
    expect(await fake.run()).toMatchObject({ reason: 'container_changed' })
    expect(fake.calls).not.toContain('pause')
  })

  it('a core thawed by someone before the kill is not killed', async () => {
    const fake = createFake()
    fake.hooks.set(`tag:${TARGET}`, () => {
      fake.world.cores[0]!.status = 'running'
    })
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'container_changed' })
    expect(fake.calls).not.toContain('kill')
    restored(fake)
  })
})

describe('failures before the kill', () => {
  it.each([
    ['rehearsal_failed', { rehearsalMs: new Error('probe') }, []],
    ['guard_failed', { throws: ['armGuard'] }, []],
    ['pull_failed', { throws: ['stage'] }, []]
  ])('%s changes nothing', async (reason, controls, expected) => {
    const fake = createFake(controls)
    expect(await fake.run()).toMatchObject({ action: 'failed', reason })
    expect(changes(fake)).toEqual(expected)
    untouched(fake)
  })

  it('a container that cannot be read before the pause defers and lets the guard go', async () => {
    const fake = createFake()
    const read = fake.ops.containers
    fake.ops.containers = async (limit) => {
      if (fake.calls.includes('armGuard')) throw new Error('docker is not answering')
      return read(limit)
    }
    expect(await fake.run()).toMatchObject({ action: 'deferred', reason: 'container_changed' })
    expect(fake.calls).toContain('disarm')
    expect(fake.calls).not.toContain('pause')
    expect(fake.phase()).toBe('none')
  })

  it('a version tag that fails thaws the core and puts the files back', async () => {
    const fake = createFake({ throws: [`tag:${TARGET}`] })
    expect(await fake.run()).toMatchObject({ action: 'failed', reason: 'files_failed' })
    expect(fake.calls).not.toContain('kill')
    restored(fake)
  })

  it('never overwrites an install file that was edited after the plan', async () => {
    const fake = createFake()
    fake.hooks.set('pause', () => writeFileSync(join(fake.installDir, 'config.yml'), 'owner: edit\n'))
    expect(await fake.run()).toMatchObject({ reason: 'files_failed' })
    expect(fake.file('config.yml')).toBe('owner: edit\n')
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
  })

  it.each([
    ['pause_failed', 'pause'],
    ['thaw_failed', 'unpause']
  ])('%s keeps the journal and the guard', async (reason, call) => {
    const fake = createFake({ throws: [call], ...(call === 'unpause' ? { work: [1] } : {}) })
    expect(await fake.run()).toMatchObject({ action: 'failed', reason })
    expect(fake.phase()).toBe('armed')
    expect(fake.calls).not.toContain('disarm')
    expect(fake.calls).not.toContain('kill')
  })

  it.each(['.env', 'compose.yml', 'config.yml', 'deploy-journal.json', 'deploys.jsonl'])(
    'refuses a linked %s',
    async (name) => {
      const fake = createFake()
      const path = join(fake.installDir, name)
      writeFileSync(path, 'x')
      const real = `${path}.real`
      writeFileSync(real, 'x')
      rmSync(path)
      symlinkSync(real, path)
      expect(await fake.run()).toMatchObject({ action: 'failed', reason: 'unsafe_install' })
      expect(changes(fake)).toEqual([])
    }
  )

  it('refuses a linked folder above a host file', async () => {
    const fake = createFake()
    const home = tmpDir()
    mkdirSync(join(home, 'real'))
    symlinkSync(join(home, 'real'), join(home, '.local'))
    fake.ops.hostFiles.targets = () => [join(home, '.local', 'bin', 'aira')]
    expect(await fake.run({ home })).toMatchObject({ reason: 'unsafe_install' })
  })
})

describe('the switch', () => {
  it('ends a docker kill that does not answer, and still makes the window', async () => {
    const fake = createFake({ killAnswers: false, killMs: 300 })
    const before = fake.now()
    expect((await fake.run()).action).toBe('deployed')
    expect(fake.now() - before).toBeLessThan(SWITCH_READY_MS)
  })

  it('starts again while the port is not yet free', async () => {
    const fake = createFake()
    let tries = 0
    fake.hooks.set(`start:${TARGET}`, () => {
      if (++tries < 3) throw new Error('port is already allocated')
    })
    expect((await fake.run()).action).toBe('deployed')
    expect(tries).toBe(3)
  })

  it('commits at the first ready answer and kills nothing after it, whatever fails', async () => {
    const fake = createFake({ site: false })
    expect(await fake.run()).toMatchObject({ action: 'deployed_site_failed' })
    expect(fake.calls.filter((call) => call === 'kill')).toHaveLength(1)
    expect(running(fake)).toEqual([`${TARGET_IMAGE} running`])
    expect(fake.phase()).toBe('none')
  })

  it('keeps the new core when the host files fail', async () => {
    const fake = createFake({ hostFiles: false })
    expect(await fake.run()).toMatchObject({ action: 'deployed_host_files_failed' })
    expect(running(fake)).toEqual([`${TARGET_IMAGE} running`])
    expect(fake.file('.env')).toContain(TARGET)
  })

  it('takes back a new version that is not ready in time, with time left for the previous one', async () => {
    const fake = createFake({ newReadyMs: Number.POSITIVE_INFINITY, previousReadyMs: 3000 })
    let killed = 0
    let started = 0
    fake.hooks.set('kill', () => {
      killed ||= fake.now()
    })
    fake.hooks.set(`start:${PREVIOUS}`, () => {
      started = fake.now()
    })
    expect(await fake.run()).toMatchObject({ action: 'rolled_back', reason: 'unhealthy' })
    expect(started - killed).toBeGreaterThanOrEqual(SWITCH_READY_MS)
    expect(started + 3000 - killed).toBeLessThanOrEqual(12_000)
    restored(fake)
    expect(fake.tags.get(fake.ops.ref(PREVIOUS))).toBe(PREVIOUS_IMAGE)
  })

  it('rolls back when the version tag was rebuilt over the running image', async () => {
    const fake = createFake({ newReadyMs: Number.POSITIVE_INFINITY })
    writeFileSync(join(fake.installDir, '.env'), ENV_BEFORE)
    expect((await fake.run({ version: PREVIOUS })).action).toBe('rolled_back')
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
  })

  it('leaves a slow previous version running and keeps the journal for the guard', async () => {
    const fake = createFake({ newReadyMs: Number.POSITIVE_INFINITY, previousReadyMs: 60_000 })
    expect(await fake.run()).toMatchObject({ action: 'rollback_failed' })
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.phase()).toBe('killing')
    expect(fake.calls).not.toContain('disarm')
  })

  it("keeps the owner's later edit and takes back only the two version lines of .env", async () => {
    const fake = createFake({ newReadyMs: Number.POSITIVE_INFINITY })
    fake.hooks.set(`start:${TARGET}`, () => {
      writeFileSync(join(fake.installDir, '.env'), `${fake.file('.env')}ADDED=1\n`)
      writeFileSync(join(fake.installDir, 'config.yml'), 'owner: edit\n')
    })
    expect((await fake.run()).action).toBe('rolled_back')
    expect(fake.file('config.yml')).toBe('owner: edit\n')
    expect(fake.file('.env')).toContain('ADDED=1')
    expect(fake.file('.env')).toContain(`AIRA_VERSION=${PREVIOUS}`)
    expect(fake.file('.env')).not.toContain(TARGET)
  })

  it('gives the frozen backup its own short bound', () => {
    expect(FROZEN_BACKUP_MS).toBe(5000)
    expect(SWITCH_READY_MS).toBeLessThanOrEqual(7000)
  })
})

describe('a deploy that dies, the guard and the next deploy', () => {
  // Every point between the first journal write and the commit.
  it.each([
    ['armed, before the pause', 'armGuard'],
    ['armed, at the pause', 'pause'],
    ['armed, core paused', 'openWork'],
    ['armed, at the backup', 'backup'],
    ['files written', `tag:${TARGET}`],
    ['switched, at the kill', 'kill'],
    ['switched, before the new start', `start:${TARGET}`]
  ])('%s: the guard leaves the previous version running', async (_name, call) => {
    const fake = createFake()
    await fake.dieAt(call)
    // The command that was outstanding has not landed; for the kill it lands below.
    expect(await guard(fake)).toBe(true)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.file('.env')).toBe(ENV_BEFORE)
    // A kill that was due is sent once more; nothing else is ever killed.
    expect(fake.calls.filter((entry) => entry === 'kill').length).toBeLessThanOrEqual(2)

    const next = await fake.run()
    expect(next).toMatchObject({ action: 'recovered', from: PREVIOUS })
    restored(fake)
  })

  it.each([
    ['pause', 'paused'],
    ['kill', 'exited']
  ])('a %s that lands late still ends with the core running', async (call, status) => {
    const fake = createFake()
    await fake.dieAt(call)
    fake.after(3000, () => {
      fake.world.cores[0]!.status = status
    })
    expect(await guard(fake)).toBe(true)
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
    expect(fake.file('.env')).toBe(ENV_BEFORE)
  })

  it('the next deploy does the same alone, and only reports it', async () => {
    const fake = createFake()
    await fake.dieAt('kill')
    fake.world.cores[0]!.status = 'exited'
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(fake.calls.filter((call) => call === 'stage')).toHaveLength(1)
    restored(fake)
  })

  it('never kills a new core that runs, and lets the files select it', async () => {
    const fake = createFake({ newReadyMs: 3000 })
    await fake.dieAt(`start:${TARGET}`)
    await startTarget(fake)
    expect(await guard(fake)).toBe(true)
    expect(running(fake)).toEqual([`${TARGET_IMAGE} running`])
    expect(fake.file('.env')).toContain(TARGET)
    expect(fake.calls.filter((call) => call === 'kill')).toHaveLength(1)
  })

  it('a committed journal is only closed, and the deploy goes on', async () => {
    const fake = createFake()
    await fake.dieAt('kill')
    const journal = (await readJournal(fake.installDir)) as Journal
    await writeJournal(fake.installDir, { ...journal, phase: 'committed' })
    fake.world.cores[0]!.status = 'running'
    writeFileSync(join(fake.installDir, '.env'), ENV_BEFORE)
    writeFileSync(join(fake.installDir, 'config.yml'), journal.files[1].before!.data)
    writeFileSync(join(fake.installDir, 'compose.yml'), journal.files[0].before!.data)
    expect((await fake.run()).action).toBe('deployed')
  })

  it.each([
    ['is not JSON', () => '{'],
    ['lacks a file', (journal: Journal) => JSON.stringify({ ...journal, files: journal.files.slice(1) })],
    ['lacks a field', (journal: Journal) => JSON.stringify({ ...journal, targetImageId: undefined })],
    ['names another file', (journal: Journal) => JSON.stringify(journal).replace('"config.yml"', '"../x"')],
    ['has a wrong hash', (journal: Journal) => JSON.stringify(journal).replace('AIRA_VERSION', 'AIRA_VERSIOM')]
  ])('stops on a journal that %s, without quoting it', async (_name, spoil) => {
    const fake = createFake()
    await fake.dieAt('kill')
    const path = join(fake.installDir, 'deploy-journal.json')
    writeFileSync(path, spoil((await readJournal(fake.installDir)) as Journal))
    expect(await fake.run()).toMatchObject({ action: 'failed', reason: 'journal_unreadable' })
    expect(fake.alerts.join()).not.toContain('fixture-secret')
    expect(fake.calls.filter((call) => call === 'kill')).toHaveLength(1)
  })

  it.each([
    ['others can read', (path: string) => chmodSync(path, 0o644)],
    [
      'is a link',
      (path: string) => {
        renameSync(path, `${path}.real`)
        symlinkSync(`${path}.real`, path)
      }
    ]
  ])('refuses a journal that %s', async (_name, spoil) => {
    const fake = createFake()
    await fake.dieAt('kill')
    spoil(join(fake.installDir, 'deploy-journal.json'))
    await expect(readJournal(fake.installDir)).rejects.toThrow()
  })

  it('does nothing for a stale run', async () => {
    const fake = createFake()
    await fake.dieAt('kill')
    fake.ops.targetCurrent = async () => false
    expect(await fake.run()).toMatchObject({ reason: 'superseded' })
    expect(fake.phase()).toBe('killing')
  })
})

describe('--recover', () => {
  it.each(['running', 'restarting', 'paused'] as const)('refuses a %s core', async (state) => {
    const fake = createFake({ state })
    expect(await fake.run({ recover: true })).toMatchObject({ reason: 'service_not_stopped' })
    expect(changes(fake)).toEqual([])
  })

  it('refuses a core it cannot read', async () => {
    const fake = createFake()
    fake.ops.containers = async () => {
      throw new Error('docker is away')
    }
    expect(await fake.run({ recover: true })).toMatchObject({ action: 'deferred', reason: 'service_not_stopped' })
    expect(changes(fake)).toEqual([])
  })

  it('deploys over a stopped core without pausing or killing', async () => {
    const fake = createFake({ state: 'exited' })
    expect((await fake.run({ recover: true })).action).toBe('deployed')
    expect(fake.calls).not.toContain('pause')
    expect(fake.calls).not.toContain('kill')
    expect(running(fake)).toEqual([`${TARGET_IMAGE} running`])
  })

  it('starts the previous version when the new one fails', async () => {
    const fake = createFake({ state: 'exited', newReadyMs: Number.POSITIVE_INFINITY })
    expect((await fake.run({ recover: true })).action).toBe('rolled_back')
    expect(running(fake)).toEqual([`${PREVIOUS_IMAGE} running`])
  })
})

describe('first provisioning', () => {
  const empty = { state: 'absent' as const, dbBytes: 0 }

  it('installs the files, starts the version and checks it', async () => {
    const fake = createFake(empty)
    expect(await fake.run()).toEqual({ action: 'deployed', from: undefined, to: TARGET })
    expect(running(fake)).toEqual([`${TARGET_IMAGE} running`])
    expect(fake.calls).not.toContain('kill')
    expect(fake.phase()).toBe('none')
  })

  it('removes a start that never answered, and the files', async () => {
    const fake = createFake({ ...empty, newReadyMs: Number.POSITIVE_INFINITY })
    expect(await fake.run()).toMatchObject({ action: 'failed', reason: 'provision_failed' })
    expect(fake.world.cores).toEqual([])
    expect(fake.file('.env')).toBeUndefined()
    expect(fake.phase()).toBe('none')
  })

  it('adopts the running container of a run that died, and never kills it', async () => {
    const fake = createFake(empty)
    await fake.dieAt(`start:${TARGET}`)
    fake.tags.set(fake.ops.ref(TARGET), TARGET_IMAGE)
    await startTarget(fake)
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(running(fake)).toEqual([`${TARGET_IMAGE} running`])
    expect(changes(fake).filter((call) => call === 'kill' || call === 'remove')).toEqual([])
  })

  it('cleans up a run that died before its start', async () => {
    const fake = createFake(empty)
    await fake.dieAt(`start:${TARGET}`)
    expect(await fake.run()).toMatchObject({ action: 'recovered' })
    expect(fake.file('.env')).toBeUndefined()
    expect((await fake.run()).action).toBe('deployed')
  })
})

describe('arguments', () => {
  const base = ['--release', '/tmp/r.json', '--image-id', 'i', '--from', 'f', '--record-url', 'http://r']

  it('reads what the updater passes, and the owner flags', () => {
    expect(parseArgs([...base, '--install', '/srv/aira', '--recover', '--accept-photo-loss'])).toEqual({
      release: '/tmp/r.json',
      imageId: 'i',
      from: 'f',
      recordUrl: 'http://r',
      install: '/srv/aira',
      finish: false,
      recover: true,
      settle: false,
      acceptPhotoLoss: true
    })
    expect(parseArgs(base)).toMatchObject({ recover: false, acceptPhotoLoss: false })
    expect(parseArgs(['--finish', '--install', '/srv/aira'])).toMatchObject({ finish: true, release: '' })
    expect(parseArgs(['--finish', '--settle'])).toMatchObject({ finish: true, settle: true })
  })

  it.each(['--release', '--image-id', '--from', '--record-url'])('requires %s', (name) => {
    const at = base.indexOf(name)
    expect(() => parseArgs([...base.slice(0, at), ...base.slice(at + 2)])).toThrow(`${name} is required`)
  })
})

describe('writeInstallEnv', () => {
  it('updates AIRA_IMAGE and AIRA_VERSION while keeping every other line', async () => {
    const dir = tmpDir()
    const envFile = join(dir, '.env')
    writeFileSync(
      envFile,
      [
        '# Secrets',
        'LLM_API_KEY=sk-test-0000',
        '',
        'AIRA_PORT=9881',
        'AIRA_IMAGE=aira-local',
        'AIRA_VERSION=old-tag',
        'SITE_TOKEN=tok-0000'
      ].join('\n') + '\n',
      'utf8'
    )

    await writeInstallEnv(envFile, 'ghcr.io/tolonglabs/aira', 'sha-1234567')

    const saved = readFileSync(envFile, 'utf8')
    expect(saved).toBe(
      [
        '# Secrets',
        'LLM_API_KEY=sk-test-0000',
        '',
        'AIRA_PORT=9881',
        'AIRA_IMAGE=ghcr.io/tolonglabs/aira',
        'AIRA_VERSION=sha-1234567',
        'SITE_TOKEN=tok-0000'
      ].join('\n') + '\n'
    )
  })

  it('appends AIRA_IMAGE and AIRA_VERSION when missing from .env', () => {
    const updated = updateEnvContent('LLM_API_KEY=sk-test-0000\n', {
      AIRA_IMAGE: 'ghcr.io/tolonglabs/aira',
      AIRA_VERSION: 'sha-1234567'
    })
    expect(updated).toBe(
      ['LLM_API_KEY=sk-test-0000', 'AIRA_IMAGE=ghcr.io/tolonglabs/aira', 'AIRA_VERSION=sha-1234567'].join('\n') + '\n'
    )
  })
})

describe('a release on the host', () => {
  const outcome = (dir: string) => JSON.parse(readFileSync(join(dir, 'deploy-outcome.json'), 'utf8'))

  it('defers when another image runs than the updater saw, and stages nothing', async () => {
    const fake = createFake()
    const result = await fake.run({ from: TARGET_IMAGE })
    expect(result).toMatchObject({ action: 'deferred', reason: 'image_changed' })
    expect(fake.calls).not.toContain('stage')
  })

  it.each([
    ['service_not_running', 'absent', 0],
    ['service_not_running', 'exited', 10]
  ] as const)('provisions nothing when the core the updater saw is gone: %s, %s', async (reason, state, dbBytes) => {
    const fake = createFake({ state, dbBytes })
    const result = await fake.run({ from: PREVIOUS_IMAGE })
    expect(result).toMatchObject({ action: 'deferred', reason })
    expect(fake.calls.filter((call) => /^(stage|create|start)/.test(call))).toEqual([])
  })

  it('provisions nothing on a repair either when the core the updater saw is gone', async () => {
    const fake = createFake({ state: 'absent', dbBytes: 0 })
    const result = await fake.run({ from: PREVIOUS_IMAGE, recover: true })
    expect(result).toMatchObject({ action: 'deferred', reason: 'service_not_stopped' })
    expect(fake.calls.filter((call) => /^(stage|create|start)/.test(call))).toEqual([])
  })

  it.each([
    ['deployed', {}],
    ['rolled_back', { newReadyMs: Number.POSITIVE_INFINITY }],
    ['deferred', { turns: [1] }]
  ])('records the outcome of a run that ends as %s', async (action, controls) => {
    const fake = createFake(controls)
    await fake.run()
    expect(outcome(fake.installDir)).toMatchObject({ action, to: TARGET })
  })

  it('has the outcome on disk when the journal is gone and nothing else has happened', async () => {
    const fake = createFake()
    let seen: unknown
    fake.ops.hostFiles.install = async () => {
      seen = existsSync(join(fake.installDir, 'deploy-journal.json')) ? 'journal' : outcome(fake.installDir)
    }
    await fake.run()
    expect(seen).toMatchObject({ action: 'committed', imageId: TARGET_IMAGE })
  })

  it('finishes a committed release without a stage, a switch or a prune', async () => {
    const fake = createFake({ hostFiles: false })
    expect((await fake.run()).action).toBe('deployed_host_files_failed')
    const before = fake.calls.length
    fake.ops.hostFiles.install = async () => {}
    const result = await fake.run({ finish: true })
    expect(result).toMatchObject({ action: 'deployed', to: TARGET })
    const calls = fake.calls.slice(before)
    expect(calls.filter((call) => /^(stage|kill|create|start|prune|targetCurrent)/.test(call))).toEqual([])
    expect(outcome(fake.installDir)).toMatchObject({ action: 'deployed' })
  })

  it('settles only, and leaves the host work to the release, when asked', async () => {
    const fake = createFake()
    fake.ops.hostFiles.install = async () => {
      throw new Error('disk full')
    }
    await fake.run()
    let installed = 0
    fake.ops.hostFiles.install = async () => {
      installed += 1
    }
    expect((await fake.run({ finish: true, settle: true })).action).toBe('recovered')
    expect(installed).toBe(0)
    expect(outcome(fake.installDir)).toMatchObject({ action: 'deployed_host_files_failed' })
  })

  it('keeps the recorded rollback when a finish has nothing to do', async () => {
    const fake = createFake({ newReadyMs: Number.POSITIVE_INFINITY })
    await fake.run()
    const result = await fake.run({ finish: true })
    expect(result.action).toBe('recovered')
    expect(outcome(fake.installDir)).toMatchObject({ action: 'rolled_back' })
  })
})
