// The CI host deploy (docs/trd/deployment.md#deploy): prepare on a copy while the core serves, then switch in one
// short step with one way back before the commit point and none after it.
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { createHostFiles } from './updater/host-files.js'
import { type Core, createHostOps, type HostOps, installDataRoot, WrongImage } from './updater/host-ops.js'
import { nextFiles } from './updater/install-files.js'
import {
  installFiles,
  type Journal,
  journalFiles,
  readJournal,
  removeJournal,
  restoreFiles,
  restorePrevious,
  runs,
  SETTLE_WINDOW_MS,
  settle,
  writeJournal
} from './updater/journal.js'
import { waitForDeployLock } from './updater/ops.js'
import { checkInstall, checkOwn, checkParents, errorMessage, SafeError } from './updater/safe.js'

export { applyHostConfigKeys, updateEnvContent, writeEnvFile, writeInstallEnv } from './updater/install-files.js'

const DEFAULT_IMAGE = 'ghcr.io/tolonglabs/aira'
const DEFAULT_WAIT_FOR_IDLE_MS = 120_000
const DEFAULT_HEALTH_TIMEOUT_MS = 60_000
const DEFAULT_POLL_MS = 2000
/** Upper bound for one ntfy post. The deploy must never hang on its alert. */
export const NTFY_TIMEOUT_MS = 10_000
/** How long a CI deploy waits for the timer path to finish before giving up. */
export const DEPLOY_LOCK_WAIT_MS = 10 * 60_000
/** From the kill to the new core's first ready answer. It leaves 5 of the port's 12 s for the previous version. */
export const SWITCH_READY_MS = 7000
/** A new version that takes longer than this in rehearsal could not switch inside the limit. */
export const SLOW_START_MS = 5000
export const FROZEN_BACKUP_MS = 5000
const REPAIR_BACKUP_MS = 120_000
/** The head is read while the core is frozen, so this read is short. */
const FROZEN_HEAD_MS = 3000
const WATCH_MS = 100
const STOPPED = ['exited', 'created', 'dead']

export interface DeployHostConfig {
  version: string
  /** The full commit this deploy was built from. It must still be the head of main. */
  commit: string
  /** The image index digest. Required unless the image is local. */
  digest?: string
  installDir: string
  waitForIdleMs: number
  healthTimeoutMs: number
  pollMs?: number
  lockWaitMs?: number
  guardWindowMs?: number
  /** The home folder the host files live under. Defaults to this user's. */
  home?: string
  /** The checkout that carries deploy/compose.yml and config.yml. Defaults to this one. */
  repoDir?: string
  /** An owner's repair of a stopped core. CI never sets it. */
  recover?: boolean
}

export type Action =
  | 'deployed'
  | 'deployed_host_files_failed'
  | 'deployed_site_failed'
  | 'recovered'
  | 'deferred'
  | 'failed'
  | 'rolled_back'
  | 'rollback_failed'

export interface DeployHostResult {
  action: Action
  reason?: string
  from: string | undefined
  to: string
}

interface Run {
  ops: HostOps
  config: DeployHostConfig
  from: string | undefined
}

export async function sendNtfy(
  ntfyUrl: string | undefined,
  message: string,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  if (!ntfyUrl) return
  await fetchFn(ntfyUrl, { method: 'POST', body: message, signal: AbortSignal.timeout(NTFY_TIMEOUT_MS) })
}

function say(line: string): void {
  process.stdout.write(`deploy: ${line}\n`)
}

async function step<T>(ops: HostOps, name: string, fn: () => Promise<T>): Promise<T> {
  const started = ops.now().getTime()
  const took = () => `${Math.max(0, Math.round((ops.now().getTime() - started) / 1000))}s`
  say(`${name} start`)
  try {
    const value = await fn()
    say(`${name} done ${took()}`)
    return value
  } catch (err) {
    say(`${name} failed ${took()}`)
    throw err
  }
}

/** Records the outcome, tells the owner and returns it. Neither can change what happened. */
async function end(run: Run, action: Action, reason?: string): Promise<DeployHostResult> {
  const { ops, config, from } = run
  const why = reason === undefined ? {} : { reason }
  await ops.record({ at: ops.now().toISOString(), from, to: config.version, outcome: action, ...why }).catch(() => {})
  await ops.alert(`Deploy of ${config.version} ${action}${reason ? `: ${reason}` : ''}`).catch(() => {})
  return { action, ...why, from, to: config.version }
}

const versionOf = (ref: string) => ref.slice(ref.lastIndexOf(':') + 1)

/** True as soon as test answers true, until the deadline. An error counts as false. */
async function until(ops: HostOps, deadline: number, test: (leftMs: number) => Promise<boolean>): Promise<boolean> {
  while (true) {
    const left = deadline - ops.now().getTime()
    if (await test(Math.max(1, left)).catch(() => false)) return true
    if (ops.now().getTime() >= deadline) return false
    await ops.sleep(WATCH_MS)
  }
}

/**
 * Starts the version the files select and waits for the port: a ready answer from a container of that image. A start
 * that fails is tried again, because Docker may not have released the port yet.
 */
function startAndWait(ops: HostOps, imageId: string, deadline: number): Promise<boolean> {
  let failed = true
  return until(ops, deadline, async (left) => {
    if (failed) {
      failed = false
      // Not awaited: a slow answer must not lengthen the outage. Its own bound ends it by the deadline.
      ops.up(left).catch(() => {
        failed = true
      })
    }
    if (!(await ops.coreReady(Math.min(left, 1000)))) return false
    return (await ops.containers(left)).some((core) => core.status === 'running' && core.imageId === imageId)
  })
}

/** Kills without waiting for the answer, and watches the container until it no longer runs. */
function killAndWatch(run: Run, ids: string[]): Promise<boolean> {
  const { ops, config } = run
  for (const id of ids) ops.kill(id).catch(() => {})
  say('kill sent')
  return until(ops, ops.now().getTime() + config.healthTimeoutMs, async () => {
    const cores = await ops.containers(2000)
    return !cores.some((core) => ids.includes(core.id) && runs(core))
  })
}

/** Steps 13 and 14, for a core that is live. Nothing here stops it. */
async function afterCommit(run: Run, keep: string | undefined): Promise<DeployHostResult> {
  const { ops, config } = run
  try {
    await step(ops, 'host-files', () => ops.hostFiles.install())
  } catch (err) {
    await ops.alert(`Host files were not installed: ${errorMessage(err)}`).catch(() => {})
    return end(run, 'deployed_host_files_failed')
  }
  const site = await until(ops, ops.now().getTime() + config.healthTimeoutMs, () => ops.siteReady())
  if (!site) return end(run, 'deployed_site_failed')
  await ops.pruneImages(config.version, keep).catch((err) => ops.alert(`Image prune failed: ${errorMessage(err)}`))
  return end(run, 'deployed')
}

/** The first ready answer makes the new core live. From here nothing kills it. */
async function commit(run: Run, journal: Journal, disarm: () => Promise<void>, keep?: string) {
  const { ops, config } = run
  say('committed')
  await writeJournal(config.installDir, { ...journal, phase: 'committed' }).catch(() =>
    ops.alert('The deploy journal could not be marked committed')
  )
  try {
    await removeJournal(config.installDir)
  } catch {
    return end(run, 'failed', 'journal_open')
  }
  await disarm().catch(() => {})
  return afterCommit(run, keep)
}

/** The one container is the one the deploy first saw, in the same life, in this state. */
async function unchanged(run: Run, core: Core, status: 'running' | 'paused' | 'stopped'): Promise<boolean> {
  const cores = await run.ops.containers()
  const [now] = cores
  if (cores.length !== 1 || now!.id !== core.id || now!.startedAt !== core.startedAt) return false
  return status === 'stopped' ? STOPPED.includes(now!.status) : now!.status === status
}

type Frozen = 'frozen' | 'busy' | 'backup_failed' | 'open_work_unknown' | 'superseded' | 'container_changed'

/** The journal or the guard must stay: the core may still be paused, or a pause may still land. */
class LeaveToGuard extends Error {
  constructor(readonly reason: 'pause_failed' | 'thaw_failed') {
    super(reason)
  }
}

/** Step 9. Anything but `frozen` leaves the core thawed. */
async function freeze(run: Run, core: Core): Promise<Frozen> {
  const { ops, config } = run
  if (!(await unchanged(run, core, config.recover ? 'stopped' : 'running'))) return 'container_changed'
  const backUp = (limit: number) =>
    ops.backup(core.dataRoot, limit).then(
      (): Frozen => 'frozen',
      (): Frozen => 'backup_failed'
    )
  // A stopped core holds no work and needs no pause.
  if (config.recover) return step(ops, 'backup', () => backUp(REPAIR_BACKUP_MS))
  await step(ops, 'pause', () => ops.pause(core.id)).catch(() => {
    throw new LeaveToGuard('pause_failed')
  })
  let verdict: Frozen
  try {
    if ((await ops.openWork(core.dataRoot)) > 0) verdict = 'busy'
    else if (!(await ops.targetCurrent(config.commit, FROZEN_HEAD_MS))) verdict = 'superseded'
    else verdict = await step(ops, 'backup', () => backUp(FROZEN_BACKUP_MS))
  } catch {
    verdict = 'open_work_unknown'
  }
  if (verdict !== 'frozen')
    await ops.unpause(core.id).catch(() => {
      throw new LeaveToGuard('thaw_failed')
    })
  return verdict
}

/** Step 11's way back, and the only one: before the commit point, so the new core has answered nothing. */
async function rollback(
  run: Run,
  reason: string,
  journal: Journal,
  disarm: () => Promise<void>,
  stopNew: boolean
): Promise<DeployHostResult> {
  const { ops, config } = run
  const previous = journal.previous!
  try {
    if (stopNew) {
      const ids = (await ops.containers()).filter(runs).map((core) => core.id)
      if (!(await killAndWatch(run, ids))) return end(run, 'rollback_failed', reason)
    }
    await restorePrevious(ops, config.installDir, journal)
    if (!stopNew) await ops.unpause(previous.container)
    const deadline = ops.now().getTime() + config.healthTimeoutMs
    // A previous version that is merely slow is left to finish: killing it would leave nothing at all.
    if (!(await step(ops, 'rollback', () => startAndWait(ops, previous.imageId, deadline))))
      return end(run, 'rollback_failed', reason)
  } catch (err) {
    await ops.alert(`Rollback step failed: ${errorMessage(err)}`).catch(() => {})
    return end(run, 'rollback_failed', reason)
  }
  await removeJournal(config.installDir)
  await disarm().catch(() => {})
  return end(run, 'rolled_back', reason)
}

/** Steps 7 to 12. */
async function switchCore(run: Run, core: Core, journal: Journal, keep: string): Promise<DeployHostResult> {
  const { ops, config } = run
  const { installDir, recover } = config
  let guard: Awaited<ReturnType<HostOps['armGuard']>> | undefined
  const disarm = async () => guard?.disarm()
  // Nothing was stopped: take the journal back and let the guard go.
  const giveUp = async (action: Action, reason: string) => {
    await removeJournal(installDir)
    await disarm().catch(() => {})
    return end(run, action, reason)
  }

  const deadline = ops.now().getTime() + config.waitForIdleMs
  let why = 'idle_unknown'
  while (true) {
    const turns = recover ? 0 : await ops.activeTurns().catch(() => undefined)
    if (turns !== undefined) why = 'busy'
    if (turns === 0) {
      if (!(await ops.targetCurrent(config.commit))) return giveUp('deferred', 'superseded')
      if (!guard) {
        await writeJournal(installDir, journal)
        try {
          guard = await ops.armGuard(journal.id)
        } catch {
          return giveUp('failed', 'guard_failed')
        }
      }
      let verdict: Frozen
      try {
        verdict = await freeze(run, core)
      } catch (err) {
        if (!(err instanceof LeaveToGuard)) throw err
        return end(run, 'failed', err.reason)
      }
      if (verdict === 'frozen') break
      if (verdict === 'superseded' || verdict === 'container_changed') return giveUp('deferred', verdict)
      why = verdict
    }
    if (ops.now().getTime() >= deadline) return giveUp('deferred', why)
    await ops.sleep(config.pollMs ?? DEFAULT_POLL_MS)
  }

  const switched: Journal = { ...journal, phase: 'switched' }
  const abandon = async (action: Action, reason: string) => {
    try {
      await restorePrevious(ops, installDir, journal)
      await ops.unpause(core.id)
    } catch (err) {
      // The journal and the guard stay, and finish this.
      await ops.alert(`The core may still be paused: ${errorMessage(err)}`).catch(() => {})
      return end(run, 'failed', reason)
    }
    return giveUp(action, reason)
  }
  try {
    await step(ops, 'files', async () => {
      await installFiles(installDir, journal)
      await ops.tag(journal.targetImageId, ops.ref(journal.target))
      await writeJournal(installDir, switched)
    })
  } catch {
    return abandon('failed', 'files_failed')
  }
  // Checked last, so that nothing slow stands between the check and the kill.
  if (!(await unchanged(run, core, recover ? 'stopped' : 'paused'))) return abandon('deferred', 'container_changed')

  const killedAt = ops.now().getTime()
  if (!recover && !(await killAndWatch(run, [core.id]))) return rollback(run, 'kill_failed', switched, disarm, false)
  const limit = recover ? ops.now().getTime() + config.healthTimeoutMs : killedAt + SWITCH_READY_MS
  const ready = await step(ops, 'start', () => startAndWait(ops, journal.targetImageId, limit))
  if (!ready) return rollback(run, 'unhealthy', switched, disarm, true)
  return commit(run, switched, disarm, keep)
}

async function stage(run: Run): Promise<string | DeployHostResult> {
  const { ops, config } = run
  try {
    return await step(ops, 'pull', () => ops.stage(config.version, config.digest, config.commit))
  } catch (err) {
    await ops.alert(errorMessage(err)).catch(() => {})
    return end(run, 'failed', err instanceof WrongImage ? 'wrong_image' : 'pull_failed')
  }
}

async function plan(run: Run, targetImageId: string, previous?: Journal['previous']): Promise<Journal> {
  const { ops, config } = run
  const next = await nextFiles(config.installDir, ops.selection(config.version), config.repoDir)
  return {
    schemaVersion: 1,
    id: randomUUID(),
    phase: 'armed',
    target: config.version,
    targetImageId,
    ...(previous ? { previous } : {}),
    files: await journalFiles(config.installDir, next)
  }
}

/** Removes a never-ready provisioning and puts the install back. */
async function removeProvision(run: Run, journal: Journal): Promise<void> {
  const { ops, config } = run
  for (const core of await ops.containers()) if (core.imageId === journal.targetImageId) await ops.remove(core.id)
  await restoreFiles(config.installDir, journal)
  await removeJournal(config.installDir)
}

/** No container and no database: nothing to protect. */
async function provision(run: Run): Promise<DeployHostResult> {
  const { ops, config } = run
  const imageId = await stage(run)
  if (typeof imageId !== 'string') return imageId
  if (!(await ops.targetCurrent(config.commit))) return end(run, 'deferred', 'superseded')
  const journal = await plan(run, imageId)
  if ((await ops.containers()).length) return end(run, 'deferred', 'container_changed')
  await writeJournal(config.installDir, journal)
  let ready = false
  try {
    await installFiles(config.installDir, journal)
    await ops.tag(imageId, ops.ref(config.version))
    await writeJournal(config.installDir, { ...journal, phase: 'switched' })
    const deadline = ops.now().getTime() + config.healthTimeoutMs
    ready = await step(ops, 'start', () => startAndWait(ops, imageId, deadline))
  } catch (err) {
    await ops.alert(`Provisioning failed: ${errorMessage(err)}`).catch(() => {})
  }
  if (ready) return commit(run, journal, async () => {})
  await removeProvision(run, journal)
  return end(run, 'failed', 'provision_failed')
}

/** An earlier run left a journal. Undefined when this run may go on to deploy. */
async function recoverEarlier(run: Run, journal: Journal): Promise<DeployHostResult | undefined> {
  const { ops, config } = run
  if (journal.phase === 'committed') {
    await removeJournal(config.installDir)
    return undefined
  }
  if (journal.previous) {
    run.from = versionOf(journal.previous.ref)
    const window = config.guardWindowMs ?? SETTLE_WINDOW_MS
    if (!(await step(ops, 'recovery', () => settle(ops, config.installDir, journal, window))))
      return end(run, 'rollback_failed', 'recovery_failed')
    await removeJournal(config.installDir)
    return end(run, 'recovered')
  }
  const adopted = (await ops.containers()).some(
    (core) => core.status === 'running' && core.imageId === journal.targetImageId
  )
  if (adopted) await removeJournal(config.installDir)
  else await removeProvision(run, journal)
  return end(run, 'recovered')
}

/** The free room step 4 asks for: two database copies and twice the core's own stop threshold. */
async function room(run: Run, dataRoot: string, journal: Journal): Promise<boolean> {
  const { ops, config } = run
  const threshold = (text: string | undefined) =>
    Number((parse(text ?? '') as { storage?: { criticalFreeMb?: number } } | null)?.storage?.criticalFreeMb ?? 512)
  const [, file] = journal.files
  const stopMb = Math.max(threshold(file.before?.data), threshold(file.after.data))
  const needed = 2 * (await ops.databaseBytes(dataRoot)) + 2 * stopMb * 1024 * 1024
  return Math.min(await ops.freeBytes(dataRoot), await ops.freeBytes(config.installDir)) >= needed
}

/** Steps 2 to 6. Nothing here changes production. */
async function deploy(run: Run): Promise<DeployHostResult> {
  const { ops, config } = run
  const cores = await ops.containers().catch(() => undefined)
  // A core that cannot be read is in no state a deploy may act on.
  if (!cores) return end(run, 'deferred', config.recover ? 'service_not_stopped' : 'service_not_running')
  const [core] = cores
  if (!core) {
    const empty = (await ops.databaseBytes(await installDataRoot(config.installDir))) === 0
    return empty ? provision(run) : end(run, 'deferred', 'service_not_running')
  }
  if (config.recover && (cores.length !== 1 || !STOPPED.includes(core.status)))
    return end(run, 'deferred', 'service_not_stopped')
  if (!config.recover && (cores.length !== 1 || core.status !== 'running'))
    return end(run, 'deferred', 'service_not_running')
  const installed = await ops.installed().catch(() => undefined)
  const same = (a: string[], b: string[]) => a.join('\n') === b.join('\n')
  if (installed?.imageId !== core.imageId || !same(installed.mounts, core.mounts) || !same(installed.ports, core.ports))
    return end(run, 'deferred', 'install_drift')
  run.from = versionOf(installed.imageRef)
  if (await ops.photoRouteActive(core.dataRoot)) return end(run, 'deferred', 'photo_route_active')

  const imageId = await stage(run)
  if (typeof imageId !== 'string') return imageId
  const previous = { container: core.id, imageId: core.imageId, ref: installed.imageRef }
  const journal = await plan(run, imageId, previous)
  const nothingToSwitch =
    imageId === core.imageId && journal.files.every((file) => file.before?.data === file.after.data)
  if (!config.recover && nothingToSwitch && (await ops.coreReady(10_000).catch(() => false)))
    return afterCommit(run, undefined)
  const keep = `rollback-${core.imageId.slice(7, 23)}`
  try {
    await ops.tag(core.imageId, ops.ref(keep))
  } catch {
    return end(run, 'deferred', 'previous_image_missing')
  }
  if (!(await room(run, core.dataRoot, journal))) return end(run, 'deferred', 'low_disk')
  const [compose, yaml, env] = journal.files.map((file) => file.after.data) as [string, string, string]
  let readyMs: number
  try {
    readyMs = await step(ops, 'rehearsal', () =>
      ops.rehearse({
        installDir: config.installDir,
        dataRoot: core.dataRoot,
        imageId,
        files: { 'compose.yml': compose, 'config.yml': yaml, '.env': env }
      })
    )
  } catch (err) {
    await ops.alert(`Rehearsal failed: ${errorMessage(err)}`).catch(() => {})
    return end(run, 'failed', 'rehearsal_failed')
  }
  say(`the new version was ready in ${readyMs} ms`)
  if (readyMs > SLOW_START_MS) return end(run, 'deferred', 'slow_start')
  return switchCore(run, core, journal, keep)
}

/** Step 1's second half: nothing a deploy writes may be a link or another user's. */
async function checkWritten(run: Run): Promise<void> {
  const { ops, config } = run
  await checkInstall(config.installDir)
  for (const target of ops.hostFiles.targets()) {
    await checkParents(target, config.home ?? homedir())
    await checkOwn(target, 'file')
  }
  // From .env, because this check asks Docker nothing. The drift check holds it equal to the core's mount.
  const dataRoot = await installDataRoot(config.installDir)
  await checkOwn(dataRoot, 'folder')
  await checkOwn(join(dataRoot, 'deploy-recovery'), 'folder')
}

async function deployLocked(run: Run): Promise<DeployHostResult> {
  const { ops, config } = run
  // First of all: a stale run touches nothing, not even an earlier run's journal.
  if (!(await ops.targetCurrent(config.commit))) return end(run, 'deferred', 'superseded')
  try {
    await checkWritten(run)
  } catch (err) {
    await ops.alert(`Unsafe install: ${errorMessage(err)}`).catch(() => {})
    return end(run, 'failed', 'unsafe_install')
  }
  let journal: Journal | undefined
  try {
    journal = await readJournal(config.installDir)
  } catch (err) {
    await ops.alert(`Deploys are stopped until an owner looks: ${errorMessage(err)}`).catch(() => {})
    return end(run, 'failed', 'journal_unreadable')
  }
  return (journal && (await recoverEarlier(run, journal))) || deploy(run)
}

/** Runs the host deploy transaction under the deploy lock. */
export async function runDeployHost(ops: HostOps, config: DeployHostConfig): Promise<DeployHostResult> {
  const run: Run = { ops, config, from: undefined }
  const lock = await step(ops, 'lock', () =>
    waitForDeployLock(ops, join(config.installDir, 'deploy.lock'), config.lockWaitMs ?? DEPLOY_LOCK_WAIT_MS)
  )
  if (!lock) return end(run, 'failed', 'locked')
  try {
    return await deployLocked(run)
  } finally {
    await lock.release().catch(() => {})
  }
}

export function expandHome(input: string): string {
  if (input === '~') return homedir()
  if (input.startsWith('~/')) return join(homedir(), input.slice(2))
  return input
}

export interface DeployHostArgs {
  version: string
  install: string
  commit: string
  digest?: string
  settingsBundle: string
  recover: boolean
}

export function parseArgs(argv: string[]): DeployHostArgs {
  const values: Record<string, string> = {}
  let recover = false
  for (let i = 0; i < argv.length; i += 1) {
    const match = /^--(version|install|commit|digest|settings-bundle)(?:=(.*))?$/.exec(argv[i] ?? '')
    if (argv[i] === '--recover') recover = true
    if (!match) continue
    values[match[1]!] = match[2] ?? argv[i + 1] ?? ''
    if (match[2] === undefined) i += 1
  }
  for (const name of ['version', 'commit', 'settings-bundle'])
    if (!values[name]) throw new SafeError(`--${name} is required`)
  return {
    version: values['version']!,
    commit: values['commit']!,
    ...(values['digest'] ? { digest: values['digest'] } : {}),
    settingsBundle: resolve(values['settings-bundle']!),
    install: resolve(expandHome(values['install'] || '~/aira')),
    recover
  }
}

async function main(args: DeployHostArgs): Promise<never> {
  const env = process.env
  const ntfyUrl = env['AIRA_NTFY_URL'] || undefined
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  const base = await createHostOps({
    image: env['AIRA_IMAGE'] || DEFAULT_IMAGE,
    repository: env['AIRA_REPOSITORY'] || 'TolongLabs/AIRA',
    installDir: args.install,
    hostFiles: createHostFiles({ home: homedir(), repoDir, bundle: args.settingsBundle })
  })
  const ops: HostOps = {
    ...base,
    async alert(message) {
      await base.alert(message)
      await sendNtfy(ntfyUrl, message)
    }
  }
  const result = await runDeployHost(ops, {
    version: args.version,
    commit: args.commit,
    ...(args.digest ? { digest: args.digest } : {}),
    recover: args.recover,
    installDir: args.install,
    waitForIdleMs: Number(env['AIRA_WAIT_FOR_IDLE_MS'] || DEFAULT_WAIT_FOR_IDLE_MS),
    healthTimeoutMs: Number(env['AIRA_HEALTH_TIMEOUT_MS'] || DEFAULT_HEALTH_TIMEOUT_MS),
    guardWindowMs: Number(env['AIRA_GUARD_WINDOW_MS'] || SETTLE_WINDOW_MS)
  })
  process.stdout.write(JSON.stringify(result) + '\n')
  process.exit(result.action === 'deployed' ? 0 : 1)
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  try {
    await main(parseArgs(process.argv.slice(2)))
  } catch (err) {
    // An uncaught error would print its message and stack.
    say(`failed: ${errorMessage(err)}`)
    process.exit(1)
  }
}
