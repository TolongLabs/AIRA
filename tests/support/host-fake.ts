// A host in memory: containers, image tags and a clock. The install folder and the journal are real files.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type DeployHostConfig, runDeployHost } from '../../scripts/deploy-host.js'
import type { Core, HostOps, HostRecord } from '../../scripts/updater/host-ops.js'
import { installValue } from '../../scripts/updater/ops.js'
import { tmpDir } from './tmp.js'

export const COMMIT = 'a'.repeat(40)
export const DIGEST = `sha256:${'b'.repeat(64)}`
export const PREVIOUS = 'sha-0000001'
export const TARGET = 'sha-1234567'
export const PREVIOUS_IMAGE = `sha256:${'1'.repeat(64)}`
export const TARGET_IMAGE = `sha256:${'2'.repeat(64)}`
export const IMAGE = 'ghcr.io/tolonglabs/aira'
export const DATA_ROOT = '/srv/data'
const MB = 1024 * 1024
export const MOUNTS = [`${DATA_ROOT}>/data`]

export const ENV_BEFORE = `LLM_API_KEY=fixture-secret\nAIRA_IMAGE=${IMAGE}\nAIRA_VERSION=${PREVIOUS}\n`
const CONFIG_BEFORE = 'storage:\n  criticalFreeMb: 100\n'
const COMPOSE_BEFORE = 'services:\n  aira:\n    image: fixture\n'

export interface Controls {
  /** `absent` means no container. */
  state: 'running' | 'exited' | 'paused' | 'restarting' | 'absent'
  /** The database size. Zero means none. */
  dbBytes: number
  freeBytes: number
  /** The running container differs from what the installed files resolve to. */
  drift: boolean
  /** Queues: the last value repeats. */
  photo: boolean[]
  target: boolean[]
  turns: (number | undefined)[]
  work: (number | Error)[]
  backup: boolean[]
  staged: string
  rehearsalMs: number | Error
  /** How long after its start each version answers. Infinity is never. */
  newReadyMs: number
  previousReadyMs: number
  /** How long a kill takes to stop the container, and whether its CLI ever answers. */
  killMs: number
  killAnswers: boolean
  site: boolean
  hostFiles: boolean
  /** Mounts of a container created from the target image, when they differ from the files. */
  createdMounts?: string[]
  /** What `docker logs` of a container gives. Unset: a ready line once it answers, else nothing. */
  logs?: string | Error
  /** Call labels that throw, each time they are made. */
  throws: string[]
}

const queue =
  <T>(items: T[]) =>
  () =>
    items.length > 1 ? items.shift()! : items[0]!

export function createFake(overrides: Partial<Controls> = {}) {
  const controls: Controls = {
    state: 'running',
    dbBytes: 10 * MB,
    freeBytes: 10_000 * MB,
    drift: false,
    photo: [false],
    target: [true],
    turns: [0],
    work: [0],
    backup: [true],
    staged: TARGET_IMAGE,
    rehearsalMs: 900,
    newReadyMs: 1000,
    previousReadyMs: 1000,
    killMs: 0,
    killAnswers: true,
    site: true,
    hostFiles: true,
    throws: [],
    ...overrides
  }
  const next = {
    photo: queue([...controls.photo]),
    target: queue([...controls.target]),
    turns: queue([...controls.turns]),
    work: queue([...controls.work]),
    backup: queue([...controls.backup])
  }
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const timers: { at: number; run: () => void }[] = []
  const calls: string[] = []
  const records: HostRecord[] = []
  const alerts: string[] = []
  const hooks = new Map<string, () => void | Promise<void>>()
  const tags = new Map([[`${IMAGE}:${PREVIOUS}`, PREVIOUS_IMAGE]])

  const root = tmpDir('aira-host-')
  const repoDir = join(root, 'repo')
  mkdirSync(join(repoDir, 'deploy'), { recursive: true })
  writeFileSync(join(repoDir, 'deploy', 'compose.yml'), `${COMPOSE_BEFORE}    restart: unless-stopped\n`)
  writeFileSync(join(repoDir, 'config.yml'), `${CONFIG_BEFORE}added: true\n`)
  let installDir = join(root, 'install')
  mkdirSync(installDir, { mode: 0o700 })
  if (controls.state !== 'absent') {
    writeFileSync(join(installDir, '.env'), ENV_BEFORE, { mode: 0o600 })
    writeFileSync(join(installDir, 'config.yml'), CONFIG_BEFORE)
    writeFileSync(join(installDir, 'compose.yml'), COMPOSE_BEFORE)
  }

  let made = 0
  let deaths = 0
  const readyAt = new Map<string, number>()
  const world: { cores: Core[] } = { cores: [] }
  function make(imageId: string, status: string): Core {
    made += 1
    const id = `c${made}`
    const delay = imageId === PREVIOUS_IMAGE ? controls.previousReadyMs : controls.newReadyMs
    readyAt.set(id, clock + delay)
    return { id, status, startedAt: `t${made}`, imageId, dataRoot: DATA_ROOT, mounts: [...MOUNTS], ports: ['p'] }
  }
  if (controls.state !== 'absent') world.cores = [{ ...make(PREVIOUS_IMAGE, controls.state) }]
  if (controls.state !== 'absent') readyAt.set('c1', clock)

  async function call(label: string) {
    calls.push(label)
    await hooks.get(label)?.()
    if (controls.throws.includes(label)) throw new Error(`${label} failed`)
  }
  const find = (id: string) => world.cores.find((core) => core.id === id)
  const envFile = () => join(installDir, '.env')
  const env = () => (existsSync(envFile()) ? readFileSync(envFile(), 'utf8') : '')
  const selected = () => `${IMAGE}:${installValue(env(), 'AIRA_VERSION')}`
  const advance = (ms: number) => {
    clock += ms
    for (const timer of timers.splice(0)) {
      if (timer.at <= clock) timer.run()
      else timers.push(timer)
    }
  }
  const after = (ms: number, run: () => void) => {
    if (ms === 0) run()
    else timers.push({ at: clock + ms, run })
  }

  const ops: HostOps = {
    async targetCurrent() {
      await call('targetCurrent')
      return next.target()
    },
    async containers() {
      return world.cores.map((core) => ({ ...core }))
    },
    async installed() {
      await call('installed')
      const imageRef = selected()
      return { imageRef, imageId: tags.get(imageRef)!, mounts: controls.drift ? ['other'] : [...MOUNTS], ports: ['p'] }
    },
    ref: (version) => `${IMAGE}:${version}`,
    selection: (version) => ({ AIRA_IMAGE: IMAGE, AIRA_VERSION: version }),
    async stage() {
      await call('stage')
      return controls.staged
    },
    async tag(imageId, ref) {
      await call(`tag:${ref.split(':')[1]}`)
      tags.set(ref, imageId)
    },
    async databaseBytes() {
      return controls.dbBytes
    },
    async freeBytes() {
      return controls.freeBytes
    },
    async photoRouteActive() {
      return next.photo()
    },
    async rehearse() {
      await call('rehearse')
      if (controls.rehearsalMs instanceof Error) throw controls.rehearsalMs
      return controls.rehearsalMs
    },
    async armGuard() {
      await call('armGuard')
      return {
        async disarm() {
          await call('disarm')
        }
      }
    },
    async activeTurns() {
      await call('activeTurns')
      return next.turns()
    },
    async pause(id) {
      await call('pause')
      find(id)!.status = 'paused'
    },
    async unpause(id) {
      await call('unpause')
      const core = find(id)
      if (core?.status === 'paused') core.status = 'running'
    },
    async openWork() {
      await call('openWork')
      const work = next.work()
      if (work instanceof Error) throw work
      return work
    },
    async backup() {
      await call('backup')
      if (!next.backup()) throw new Error('backup failed')
    },
    async kill(id, limit) {
      await call('kill')
      after(controls.killMs, () => {
        const core = find(id)
        if (core) core.status = 'exited'
      })
      // A command without an answer is ended at its limit.
      if (!controls.killAnswers) {
        advance(limit!)
        throw new Error('docker kill timed out')
      }
    },
    async remove(id) {
      await call('remove')
      world.cores = world.cores.filter((core) => core.id !== id)
    },
    async create() {
      const ref = selected()
      await call(`create:${ref.split(':')[1]}`)
      const imageId = tags.get(ref)
      if (!imageId) throw new Error('no image')
      if (world.cores.some((core) => core.status === 'running' || core.status === 'paused'))
        throw new Error('a core runs')
      const mounts = imageId === TARGET_IMAGE && controls.createdMounts ? controls.createdMounts : undefined
      const made_ = make(imageId, 'created')
      world.cores = [mounts ? { ...made_, mounts } : made_]
    },
    async start(id) {
      const found = find(id)
      await call(`start:${found?.imageId === PREVIOUS_IMAGE ? PREVIOUS : TARGET}`)
      const core = find(id)
      if (!core) throw new Error('no such container')
      made += 1
      readyAt.set(id, clock + (core.imageId === PREVIOUS_IMAGE ? controls.previousReadyMs : controls.newReadyMs))
      Object.assign(core, { status: 'running', startedAt: `t${made}` })
    },
    async sweepRehearsal() {
      await call('sweep')
    },
    async coreReady() {
      const core = world.cores.find((item) => item.status === 'running')
      return core !== undefined && clock >= readyAt.get(core.id)!
    },
    async logs(id: string) {
      if (controls.logs instanceof Error) throw controls.logs
      return controls.logs ?? (clock >= readyAt.get(id)! ? '{"event":"core.ready"}' : '')
    },
    async siteReady() {
      await call('siteReady')
      return controls.site
    },
    hostFiles: {
      targets: () => [],
      async install() {
        await call('hostFiles')
        if (!controls.hostFiles) throw new Error('unit failed')
      }
    },
    async pruneImages(current, previous) {
      await call(`prune:${current}:${previous ?? 'none'}`)
    },
    async record(entry) {
      records.push(entry)
    },
    async alert(message) {
      alerts.push(message)
    },
    async sleep(ms) {
      advance(ms)
    },
    now: () => new Date(clock)
  }

  const config = (): DeployHostConfig => ({
    version: TARGET,
    commit: COMMIT,
    digest: DIGEST,
    installDir,
    repoDir,
    waitForIdleMs: 6000,
    healthTimeoutMs: 20_000,
    pollMs: 2000,
    lockWaitMs: 1000,
    guardWindowMs: 5000
  })
  const file = (name: string) => {
    const path = join(installDir, name)
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  }

  /** A run that died still holds the lock of the install folder, so the next one gets a copy. */
  function abandon() {
    deaths += 1
    const copy = join(root, `after-${deaths}`)
    cpSync(installDir, copy, { recursive: true })
    installDir = copy
  }

  return {
    ops,
    abandon,
    controls,
    calls,
    records,
    alerts,
    world,
    tags,
    hooks,
    after,
    advance,
    file,
    now: () => clock,
    get installDir() {
      return installDir
    },
    /** The journal's phase, or `none`. */
    phase: (): string => JSON.parse(file('deploy-journal.json') ?? '{"phase":"none"}').phase,
    run: (extra: Partial<DeployHostConfig> = {}, host: HostOps = ops) => runDeployHost(host, { ...config(), ...extra }),
    /**
     * Runs a deploy that dies when it makes this call: it never goes on. The install folder is then copied, because
     * the dead run still holds the lock of the old one.
     */
    async dieAt(label: string, extra: Partial<DeployHostConfig> = {}) {
      let reached = () => {}
      const dead = new Promise<void>((resolve) => {
        reached = resolve
      })
      // From the moment it dies, no call of this run does anything or returns.
      const life = { over: false }
      const never = () => new Promise<never>(() => {})
      const mortal = Object.fromEntries(
        Object.entries(ops).map(([name, value]) => [
          name,
          typeof value === 'function' && !['now', 'ref', 'selection'].includes(name)
            ? (...args: unknown[]) => (life.over ? never() : (value as (...a: unknown[]) => unknown)(...args))
            : value
        ])
      ) as unknown as HostOps
      hooks.set(label, () => {
        hooks.delete(label)
        life.over = true
        reached()
        return never()
      })
      const run = runDeployHost(mortal, { ...config(), ...extra })
      await Promise.race([
        dead,
        run.then((result) => Promise.reject(new Error(`never reached ${label}: ${JSON.stringify(result)}`)))
      ])
      abandon()
    }
  }
}

export type Fake = ReturnType<typeof createFake>
