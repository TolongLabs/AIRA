// The host deploy (docs/trd/deployment.md#deploy): prepare on a copy while the core serves, then switch in one
// short step with one way back before the commit point and none after it.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { createHostFiles, RestoreIncomplete } from './updater/host-files.js'
import { type Core, createHostOps, type HostOps, installDataRoot, WrongImage } from './updater/host-ops.js'
import { nextFiles, readOptional } from './updater/install-files.js'
import {
  type Expected,
  installFiles,
  type Journal,
  journalFiles,
  launch,
  mine,
  readJournal,
  recordLive,
  refuseForeign,
  removeJournal,
  restoreFiles,
  restorePrevious,
  revive,
  runs,
  SETTLE_WINDOW_MS,
  STOPPED,
  Superseded,
  type SwitchJournal,
  settle,
  writeJournal
} from './updater/journal.js'
import { waitForDeployLock } from './updater/ops.js'
import { checkInstall, checkOwn, checkParents, errorMessage, SafeError, writeAtomic } from './updater/safe.js'

export { applyHostConfigKeys, updateEnvContent, writeEnvFile, writeInstallEnv } from './updater/install-files.js'

const DEFAULT_IMAGE = 'ghcr.io/tolonglabs/aira'
const DEFAULT_WAIT_FOR_IDLE_MS = 120_000
const DEFAULT_HEALTH_TIMEOUT_MS = 60_000
const DEFAULT_POLL_MS = 2000
/** Upper bound for one alert line. The deploy must never hang on it. */
const ALERT_TIMEOUT_MS = 10_000
/** How long a deploy waits for the deploy lock before giving up. */
export const DEPLOY_LOCK_WAIT_MS = 10 * 60_000
/** How long the port may stay closed (docs/trd/deployment.md#outage-budget). */
export const OUTAGE_MS = 12_000
/** The fixed upper bound of the previous version's own start. */
export const PREVIOUS_START_MS = 5000
/** Giving the new version up: the look, its removal, and the create and start of the previous one. */
const WAY_BACK_MS = 1500
/** The kill, within the new version's share. */
const KILL_MS = 500
/** A `docker kill` that has not answered by then is ended; the container is watched either way. */
const KILL_COMMAND_MS = 2000
const MIN_KILL_MS = 500
/** From the kill to the new core's first ready answer. */
export const SWITCH_READY_MS = OUTAGE_MS - PREVIOUS_START_MS - WAY_BACK_MS
/** A new version that takes longer than this in rehearsal could not switch inside the limit. */
export const SLOW_START_MS = SWITCH_READY_MS - KILL_MS
export const FROZEN_BACKUP_MS = 5000
const REPAIR_BACKUP_MS = 120_000
/** The head is read while the core is frozen, so this read is short. */
const FROZEN_HEAD_MS = 3000
const WATCH_MS = 100
/** The last ready probe before a kill. It is part of the outage. */
const LAST_LOOK_MS = 500
/** The way back gives its commands at least this, also when the budget is spent. */
const WAY_BACK_LAUNCH_MS = 10_000

export interface DeployHostConfig {
  version: string
  /** The release's commit. Its public record must still name it. */
  commit: string
  /** The image that must be running, as the updater saw it. */
  from?: string
  /** Settle an open journal and complete a committed release. Deploys nothing. */
  finish?: boolean
  /** With `finish`: settle an open journal and install nothing. */
  settle?: boolean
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
  /** An owner's repair of a stopped core. The updater never sets it. */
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
  /** The image this run installs. */
  target?: string
}

export const outcomePath = (installDir: string) => join(installDir, 'deploy-outcome.json')

async function readOutcome(installDir: string): Promise<{ to?: string; imageId?: string } | undefined> {
  try {
    return JSON.parse((await readOptional(outcomePath(installDir))) ?? 'null') ?? undefined
  } catch {
    return undefined
  }
}

/**
 * What this run decided, written before its journal goes. A finishing run records only what completes the release, so
 * that it never replaces an earlier rollback with nothing.
 */
async function writeOutcome(run: Run, action: string, reason?: string): Promise<void> {
  const { config, target } = run
  if (config.finish && action !== 'committed' && !action.startsWith('deployed')) return
  const outcome = { schemaVersion: 1, to: config.version, imageId: target, action, reason }
  await writeAtomic(outcomePath(config.installDir), JSON.stringify(outcome), 0o600)
}

/** Records the outcome durably, then removes the journal. */
async function close(run: Run, action: string, reason?: string): Promise<void> {
  await writeOutcome(run, action, reason)
  await removeJournal(run.config.installDir)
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

/** Writes what the run collected. An alert that fails or hangs changes nothing. */
async function notify(ops: HostOps, messages: string[]): Promise<void> {
  const send = async (message: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<void>((done) => {
      timer = setTimeout(done, ALERT_TIMEOUT_MS)
    })
    await Promise.race([ops.alert(message).catch(() => {}), late])
    clearTimeout(timer)
  }
  await Promise.all(messages.map(send))
}

/** Records the outcome and returns it. No record can change what happened. */
async function end(run: Run, action: Action, reason?: string): Promise<DeployHostResult> {
  const { ops, config, from } = run
  const why = reason === undefined ? {} : { reason }
  // `recovered` says nothing about the attempt, and a failed way back keeps its journal.
  if (action !== 'recovered' && action !== 'rollback_failed')
    await writeOutcome(run, action, reason).catch(() => ops.alert('The outcome could not be recorded'))
  await ops.record({ at: ops.now().toISOString(), from, to: config.version, outcome: action, ...why }).catch(() => {})
  await ops.alert(`Deploy of ${config.version} ${action}${reason ? `: ${reason}` : ''}`)
  return { action, ...why, from, to: config.version }
}

const versionOf = (ref: string) => ref.slice(ref.lastIndexOf(':') + 1)

/** True as soon as test answers true, until the deadline. An error counts as false. */
async function until(ops: HostOps, deadline: number, test: (leftMs: number) => Promise<boolean>): Promise<boolean> {
  while (true) {
    const left = deadline - ops.now().getTime()
    if (await test(Math.max(1, left)).catch(() => false)) return true
    const rest = deadline - ops.now().getTime()
    if (rest <= 0) return false
    await ops.sleep(Math.min(WATCH_MS, rest))
    if (ops.now().getTime() >= deadline) return false
  }
}

/**
 * The port answers ready and it is this container that answers: it is running after the answer. When that cannot be
 * read, a start that Docker confirmed stands for it.
 */
async function answersAs(ops: HostOps, id: string, started: boolean, timeoutMs: number): Promise<boolean> {
  if (!(await ops.coreReady(Math.min(timeoutMs, 1000)).catch(() => false))) return false
  const cores = await ops.containers(Math.min(timeoutMs, 2000)).catch(() => undefined)
  return cores ? cores.some((core) => core.id === id && core.status === 'running' && !core.unbound) : started
}

const readyFrom = (ops: HostOps, id: string, started: boolean, deadline: number) =>
  until(ops, deadline, (left) => answersAs(ops, id, started, left))

/** Sends the kill, ends the command at the deadline, and watches the container until it no longer runs. */
async function killAndWatch(run: Run, id: string, deadline: number): Promise<boolean> {
  const { ops } = run
  say('kill sent')
  const left = Math.max(MIN_KILL_MS, deadline - ops.now().getTime())
  await ops.kill(id, Math.min(left, KILL_COMMAND_MS)).catch(() => {})
  return until(ops, deadline, async (left) => {
    const cores = await ops.containers(Math.min(left, 2000))
    return !cores.some((core) => core.id === id && runs(core))
  })
}

/** The one of these recorded containers that runs and answers ready. */
async function serving(ops: HostOps, cores: Core[]): Promise<Core | undefined> {
  const core = cores.find((item) => item.status === 'running')
  return core && (await answersAs(ops, core.id, true, LAST_LOOK_MS)) ? core : undefined
}

/** Removes exactly these containers and confirms that they are gone. */
async function removeExactly(ops: HostOps, ids: string[]): Promise<void> {
  if (!ids.length) return
  for (const id of ids) await ops.remove(id)
  if ((await ops.containers()).some((core) => ids.includes(core.id))) throw new SafeError('A container is still there')
}

/** Steps 13 and 14, for a core that is live. Nothing here stops it. Without `prune` every image stays. */
async function afterCommit(run: Run, keep: string | undefined, prune = true): Promise<DeployHostResult> {
  const { ops, config } = run
  try {
    await step(ops, 'host-files', () => ops.hostFiles.install())
  } catch (err) {
    await ops.alert(`Host files were not installed: ${errorMessage(err)}`)
    return end(run, 'deployed_host_files_failed', err instanceof RestoreIncomplete ? 'restore_incomplete' : undefined)
  }
  const site = await until(ops, ops.now().getTime() + config.healthTimeoutMs, () => ops.siteReady())
  if (!site) return end(run, 'deployed_site_failed')
  if (prune)
    await ops.pruneImages(config.version, keep).catch((err) => ops.alert(`Image prune failed: ${errorMessage(err)}`))
  return end(run, 'deployed')
}

/** One write names the new core and commits. */
async function markCommitted(run: Run, journal: Journal, live: string): Promise<void> {
  const committed: Journal = { ...journal, phase: 'committed', live, liveImage: journal.targetImageId }
  await writeJournal(run.config.installDir, committed)
}

/** The first ready answer of the new core `live` makes it final. From here nothing kills it. */
async function commit(run: Run, journal: Journal, live: string, disarm: () => Promise<void>, keep?: string) {
  const { ops, config } = run
  await markCommitted(run, journal, live).catch(() => ops.alert('The deploy journal could not be marked committed'))
  say('committed')
  try {
    await close(run, 'committed')
  } catch {
    return end(run, 'failed', 'journal_open')
  }
  await disarm().catch(() => {})
  return afterCommit(run, keep)
}

/** Commits before the step that started the new core prints. commit() makes a failed write again. */
async function answered(run: Run, journal: Journal, id: string): Promise<string> {
  await markCommitted(run, journal, id).catch(() => {})
  return id
}

/** The one container is the one the deploy first saw, in the same life, in this state. */
async function unchanged(run: Run, core: Core, status: 'running' | 'paused' | 'stopped'): Promise<boolean> {
  const cores = await run.ops.containers()
  const [now] = cores
  if (cores.length !== 1 || now!.id !== core.id || now!.startedAt !== core.startedAt) return false
  return status === 'stopped' ? STOPPED.includes(now!.status) : now!.status === status
}

type Frozen =
  'frozen' | 'busy' | 'backup_failed' | 'open_work_unknown' | 'superseded' | 'container_changed' | 'photo_route_active'

/** The journal or the guard must stay: the core may still be paused, or a pause may still land. */
class LeaveToGuard extends Error {
  constructor(readonly reason: 'pause_failed' | 'thaw_failed') {
    super(reason)
  }
}

/** Step 9. Anything but `frozen` leaves the core thawed. */
async function freeze(run: Run, core: Core): Promise<Frozen> {
  const { ops, config } = run
  // A listing that fails here must not escape with the journal written and the guard armed.
  const same = await unchanged(run, core, config.recover ? 'stopped' : 'running').catch(() => false)
  if (!same) return 'container_changed'
  const backUp = async (limit: number): Promise<Frozen> => {
    try {
      await step(ops, 'backup', () => ops.backup(core.dataRoot, limit))
    } catch {
      return 'backup_failed'
    }
    // The last network read before the switch.
    return (await ops.targetCurrent(config.commit, FROZEN_HEAD_MS)) ? 'frozen' : 'superseded'
  }
  // A stopped core holds no work and needs no pause.
  if (config.recover) return backUp(REPAIR_BACKUP_MS)
  // Read again: the helper that holds messages may have stopped since the deploy started.
  if (await ops.photoRouteActive(core.dataRoot)) return 'photo_route_active'
  await step(ops, 'pause', () => ops.pause(core.id)).catch(() => {
    throw new LeaveToGuard('pause_failed')
  })
  let verdict: Frozen
  try {
    if ((await ops.openWork(core.dataRoot)) > 0) verdict = 'busy'
    else verdict = await backUp(FROZEN_BACKUP_MS)
  } catch {
    verdict = 'open_work_unknown'
  }
  if (verdict !== 'frozen')
    await ops.unpause(core.id).catch(() => {
      throw new LeaveToGuard('thaw_failed')
    })
  return verdict
}

/**
 * Step 11's way back, and the only one: before the commit point. A new core is given up only after a listing that
 * succeeded and a ready probe that failed. The frozen core is killed again if its kill has not landed, and is never
 * thawed. One that runs unpaused was thawed by someone else.
 */
async function rollback(
  run: Run,
  reason: string,
  journal: SwitchJournal,
  deadline: number,
  disarm: () => Promise<void>,
  keep: string
): Promise<DeployHostResult> {
  const { ops, config } = run
  const { container, ref: _ref, ...previous } = journal.previous
  try {
    const cores = await ops.containers()
    // Before anything changes: an unknown container is neither success nor something to remove.
    refuseForeign(journal, cores)
    const targets = cores.filter((core) => core.id !== container)
    const live = await serving(
      ops,
      targets.filter((core) => mine(journal, core))
    )
    if (live) return commit(run, journal, live.id, disarm, keep)
    await removeExactly(
      ops,
      targets.map((core) => core.id)
    )
    const old = cores.find((core) => core.id === container)
    if (old?.status === 'paused' && !(await killAndWatch(run, container, deadline)))
      return end(run, 'rollback_failed', reason)
    await restorePrevious(ops, config.installDir, journal)
    // A previous version that is merely slow is left to finish: killing it would leave nothing at all.
    const back = async () => {
      let made = { id: container, started: false }
      if (old?.status !== 'running' && old?.status !== 'restarting') {
        const floor = ops.now().getTime() + WAY_BACK_LAUNCH_MS
        made = await launch(ops, config.installDir, journal, previous, Math.max(deadline, floor))
      }
      if (!(await readyFrom(ops, made.id, made.started, deadline))) return false
      // A death before the journal is gone must find this version, not start another.
      await recordLive(config.installDir, journal, { id: made.id, imageId: previous.imageId }).catch(() =>
        ops.alert('The deploy journal could not name the previous version')
      )
      return true
    }
    if (!(await step(ops, 'rollback', back))) return end(run, 'rollback_failed', reason)
  } catch (err) {
    await ops.alert(`Rollback step failed: ${errorMessage(err)}`)
    return end(run, 'rollback_failed', reason)
  }
  await close(run, 'rolled_back', reason)
  await disarm().catch(() => {})
  return end(run, 'rolled_back', reason)
}

/** Steps 7 to 12. */
async function switchCore(run: Run, core: Core, journal: SwitchJournal, keep: string): Promise<DeployHostResult> {
  const { ops, config } = run
  const { installDir, recover } = config
  let guard: Awaited<ReturnType<HostOps['armGuard']>> | undefined
  const disarm = async () => guard?.disarm()
  // Nothing was stopped: take the journal back and let the guard go.
  const giveUp = async (action: Action, reason: string) => {
    await close(run, action, reason)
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
      // A backup that failed or was late once would do so again, with the core frozen each time.
      const final: Frozen[] = ['superseded', 'container_changed', 'backup_failed', 'photo_route_active']
      if (final.includes(verdict)) return giveUp('deferred', verdict)
      why = verdict
    }
    if (ops.now().getTime() >= deadline) return giveUp('deferred', why)
    await ops.sleep(config.pollMs ?? DEFAULT_POLL_MS)
  }

  const switched: SwitchJournal = { ...journal, phase: 'switched' }
  // Only before the `killing` phase: no kill has been sent.
  const abandon = async (action: Action, reason: string) => {
    try {
      await restorePrevious(ops, installDir, journal)
      await ops.unpause(core.id)
    } catch (err) {
      // The journal and the guard stay, and finish this.
      await ops.alert(`The core may still be paused: ${errorMessage(err)}`)
      return end(run, 'failed', reason)
    }
    return giveUp(action, reason)
  }
  let planned: Expected | undefined
  try {
    planned = await step(ops, 'files', async () => {
      await installFiles(installDir, journal)
      await ops.tag(journal.targetImageId, ops.ref(journal.target))
      await writeJournal(installDir, switched)
      const next = await ops.installed()
      const good = next.imageId === journal.targetImageId && next.mounts.includes(`${core.dataRoot}>/data`)
      return good ? next : undefined
    })
  } catch {
    return abandon('failed', 'files_failed')
  }
  if (!planned) return abandon('deferred', 'install_drift')
  if (!(await unchanged(run, core, recover ? 'stopped' : 'paused'))) return abandon('deferred', 'container_changed')
  const current = (timeoutMs = FROZEN_HEAD_MS) => ops.targetCurrent(config.commit, Math.min(timeoutMs, FROZEN_HEAD_MS))
  // Before every start of the new version. The switch has just read the head, so its first start needs no second read.
  let asked = recover ? 1 : 0
  const fresh = async (timeoutMs: number) => asked++ === 0 || current(timeoutMs)
  const killing: SwitchJournal = { ...switched, phase: 'killing' }
  if (!recover) {
    // The last step before the kill.
    if (!(await current())) return abandon('deferred', 'superseded')
    try {
      await writeJournal(installDir, killing)
    } catch {
      return abandon('failed', 'files_failed')
    }
    // Again after the network read: someone may have thawed or restarted the core meanwhile.
    if (!(await unchanged(run, core, 'paused').catch(() => false))) {
      await writeJournal(installDir, switched)
      return abandon('deferred', 'container_changed')
    }
  }
  const killedAt = ops.now().getTime()
  // The repair starts from a service that is already down, so its way back gets a budget of its own.
  const back = (reason: string) => {
    const deadline = (recover ? ops.now().getTime() : killedAt) + config.healthTimeoutMs
    return rollback(run, reason, recover ? switched : killing, deadline, disarm, keep)
  }
  // A kill that takes longer than the new start may take is sent again by the way back.
  if (!recover && !(await killAndWatch(run, core.id, killedAt + SWITCH_READY_MS))) return back('kill_failed')
  const window = recover ? killedAt + config.healthTimeoutMs : killedAt + SWITCH_READY_MS
  let live: string | undefined
  const next = recover ? switched : killing
  try {
    live = await step(ops, 'start', async () => {
      const made = await launch(ops, installDir, next, planned, window, fresh)
      return made.started && (await readyFrom(ops, made.id, true, window)) ? answered(run, next, made.id) : undefined
    })
  } catch (err) {
    if (err instanceof Superseded) return back('superseded')
    await ops.alert(`Start failed: ${errorMessage(err)}`)
  }
  if (live) return commit(run, next, live, disarm, keep)
  return back('unhealthy')
}

async function stage(run: Run): Promise<string | DeployHostResult> {
  const { ops, config } = run
  try {
    run.target = await step(ops, 'image', () => ops.stage(config.commit))
    return run.target
  } catch (err) {
    await ops.alert(errorMessage(err))
    return end(run, 'failed', err instanceof WrongImage ? 'wrong_image' : 'pull_failed')
  }
}

async function plan(run: Run, targetImageId: string) {
  const { ops, config } = run
  const next = await nextFiles(config.installDir, ops.selection(config.version), config.repoDir)
  return {
    schemaVersion: 1 as const,
    id: randomUUID(),
    phase: 'armed' as const,
    created: [] as string[],
    target: config.version,
    targetImageId,
    files: await journalFiles(config.installDir, next)
  }
}

/**
 * Gives up a provisioning: only after a listing that succeeded and, when it shows the new core, a ready probe that
 * failed. Returns the id of a core that answers, which stays.
 */
async function removeProvision(run: Run, journal: Journal): Promise<string | undefined> {
  const { ops, config } = run
  const cores = await ops.containers()
  refuseForeign(journal, cores)
  const live = await serving(
    ops,
    cores.filter((core) => mine(journal, core))
  )
  if (live) {
    await recordLive(config.installDir, journal, live)
    return live.id
  }
  await removeExactly(
    ops,
    cores.map((core) => core.id)
  )
  await restoreFiles(config.installDir, journal)
  await close(run, 'failed', 'provision_failed')
  return undefined
}

/** No container and no database: nothing to protect. */
async function provision(run: Run): Promise<DeployHostResult> {
  const { ops, config } = run
  const imageId = await stage(run)
  if (typeof imageId !== 'string') return imageId
  if (!(await ops.targetCurrent(config.commit))) return end(run, 'deferred', 'superseded')
  const journal: Journal = { ...(await plan(run, imageId)), kind: 'provision' }
  if ((await ops.containers()).length) return end(run, 'deferred', 'container_changed')
  await writeJournal(config.installDir, journal)
  let live: string | undefined
  let stale = false
  let unsafe = false
  const switched: Journal = { ...journal, phase: 'switched' }
  try {
    await installFiles(config.installDir, journal)
    await ops.tag(imageId, ops.ref(config.version))
    await writeJournal(config.installDir, switched)
    const planned = await ops.installed()
    if (planned.imageId !== imageId) throw new SafeError('The files do not select the staged image')
    // What Compose resolves, which the .env line alone may not say: a database there is not ours to start over.
    const root = planned.mounts.find((mount) => mount.endsWith('>/data'))?.slice(0, -'>/data'.length)
    if (!root || (await ops.databaseBytes(root)) !== 0) {
      unsafe = true
      throw new SafeError('The data folder of compose.yml is not the empty one that was checked')
    }
    const deadline = ops.now().getTime() + config.healthTimeoutMs
    live = await step(ops, 'start', async () => {
      const current = (timeoutMs: number) => ops.targetCurrent(config.commit, Math.min(timeoutMs, FROZEN_HEAD_MS))
      const made = await launch(ops, config.installDir, switched, planned, deadline, current)
      return (await readyFrom(ops, made.id, made.started, deadline)) ? answered(run, switched, made.id) : undefined
    })
  } catch (err) {
    stale = err instanceof Superseded
    if (!stale) await ops.alert(`Provisioning failed: ${errorMessage(err)}`)
  }
  if (live) return commit(run, switched, live, async () => {})
  try {
    const kept = await removeProvision(run, switched)
    if (kept) return commit(run, switched, kept, async () => {})
  } catch (err) {
    // A core may have answered while its save failed. The next run must not remove it.
    if (switched.live) await writeJournal(config.installDir, switched).catch(() => {})
    await ops.alert(`The failed provisioning was not removed: ${errorMessage(err)}`)
    return end(run, 'rollback_failed', 'provision_failed')
  }
  if (unsafe) return end(run, 'failed', 'unsafe_install')
  return stale ? end(run, 'deferred', 'superseded') : end(run, 'failed', 'provision_failed')
}

/** A dead provisioning's core is adopted once it answers. One that never answers is left, not killed. */
async function recoverProvision(run: Run, journal: Journal): Promise<DeployHostResult> {
  const { ops, config } = run
  const running = async () => {
    const cores = await ops.containers()
    refuseForeign(journal, cores)
    return cores.find((core) => core.status === 'running' && mine(journal, core))
  }
  const failed = async () => {
    // A core may have answered while its save failed. The next run must not remove it.
    if (journal.live) await writeJournal(config.installDir, journal).catch(() => {})
    return end(run, 'rollback_failed', 'recovery_failed')
  }
  try {
    // A core that answered once is brought back, never removed for another image.
    const cores = await ops.containers()
    refuseForeign(journal, cores)
    // A run that died before it saved a replacement left it recorded: one that runs is the live core now.
    const up = cores.find((core) => runs(core) && !core.unbound && mine(journal, core))
    // A save that fails here is made again at its answer below.
    if (journal.live && up) await recordLive(config.installDir, journal, up).catch(() => {})
    if (journal.live && !cores.some(runs)) await revive(ops, config.installDir, journal, cores, undefined)
    if (journal.live || (await running())) {
      const deadline = ops.now().getTime() + (config.guardWindowMs ?? SETTLE_WINDOW_MS)
      const ready = async () => {
        const core = await running()
        if (!core || !(await answersAs(ops, core.id, false, 1000))) return false
        await recordLive(config.installDir, journal, core)
        return (await ops.installed()).imageId === journal.targetImageId
      }
      if (!(await step(ops, 'recovery', () => until(ops, deadline, ready)))) return failed()
      await closeRecovered(run, journal)
    } else if (await removeProvision(run, journal)) return failed()
  } catch (err) {
    await ops.alert(`Recovery step failed: ${errorMessage(err)}`)
    return failed()
  }
  return end(run, 'recovered')
}

/** A core answers ready and the files select its image: there is nothing left to reconcile. */
async function selected(ops: HostOps, installDir: string, journal: Journal): Promise<boolean> {
  try {
    const cores = await ops.containers()
    refuseForeign(journal, cores)
    const running = cores.filter((core) => core.status === 'running')
    const [core] = running
    if (running.length !== 1 || !mine(journal, core!) || !(await answersAs(ops, core!.id, false, 1000))) return false
    await recordLive(installDir, journal, core!)
    return (await ops.installed()).imageId === core!.imageId
  } catch {
    return false
  }
}

/** A recovery that ends on the journal's own target committed it. One that ends elsewhere records nothing. */
async function closeRecovered(run: Run, journal: Journal): Promise<void> {
  run.target = journal.targetImageId
  if (journal.live && journal.liveImage === journal.targetImageId) {
    await writeOutcome({ ...run, config: { ...run.config, version: journal.target } }, 'committed')
  }
  await removeJournal(run.config.installDir)
}

/** An earlier run left a journal. Undefined when this run may go on to deploy. */
async function recoverEarlier(run: Run, journal: Journal): Promise<DeployHostResult | undefined> {
  const { ops, config } = run
  if (journal.phase === 'committed' && (await selected(ops, config.installDir, journal))) {
    await closeRecovered(run, journal)
    return undefined
  }
  if (journal.kind === 'provision') return recoverProvision(run, journal)
  run.from = versionOf(journal.previous.ref)
  const window = config.guardWindowMs ?? SETTLE_WINDOW_MS
  if (!(await step(ops, 'recovery', () => settle(ops, config.installDir, journal, window))))
    return end(run, 'rollback_failed', 'recovery_failed')
  await closeRecovered(run, journal)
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

/** What the installed files resolve to, when that is exactly what the running core was created from. */
async function matching(ops: HostOps, core: Core) {
  const installed = await ops.installed().catch(() => undefined)
  const same = (a: string[], b: string[]) => a.join('\n') === b.join('\n')
  const equal =
    installed?.imageId === core.imageId && same(installed.mounts, core.mounts) && same(installed.ports, core.ports)
  return equal ? installed : undefined
}

/** The core always reads /data: a database anywhere else would leave the checks on the wrong file. */
function defaultStorage(config: string | undefined): boolean {
  try {
    const path = (parse(config ?? '') as { storage?: { path?: unknown } } | null)?.storage?.path
    return path === undefined || (typeof path === 'string' && posix.resolve('/app', path) === '/data')
  } catch {
    return false
  }
}

async function unsafeStorage(run: Run): Promise<DeployHostResult> {
  await run.ops.alert('Unsafe install: storage.path in config.yml is not /data')
  return end(run, 'failed', 'unsafe_install')
}

/** Steps 2 to 6. Nothing here changes production. */
async function deploy(run: Run): Promise<DeployHostResult> {
  const { ops, config } = run
  const cores = await ops.containers().catch(() => undefined)
  // A core that cannot be read is in no state a deploy may act on.
  if (!cores) return end(run, 'deferred', config.recover ? 'service_not_stopped' : 'service_not_running')
  const [core] = cores
  // The updater saw a running core: without exactly that one there is nothing to replace, and nothing to provision.
  if (config.from && (cores.length !== 1 || (!config.recover && core!.status !== 'running')))
    return end(run, 'deferred', config.recover ? 'service_not_stopped' : 'service_not_running')
  // The data folder is the running container's own mount source. Only without a container is it read from .env.
  const dataRoot = core ? core.dataRoot : await installDataRoot(config.installDir)
  try {
    await checkOwn(dataRoot, 'folder')
    await checkOwn(join(dataRoot, 'deploy-recovery'), 'folder')
  } catch (err) {
    await ops.alert(`Unsafe install: ${errorMessage(err)}`)
    return end(run, 'failed', 'unsafe_install')
  }
  if (!defaultStorage(await readOptional(join(config.installDir, 'config.yml')))) return unsafeStorage(run)
  if (!core) {
    const empty = (await ops.databaseBytes(dataRoot)) === 0
    return empty ? provision(run) : end(run, 'deferred', 'service_not_running')
  }
  if (config.recover && (cores.length !== 1 || !STOPPED.includes(core.status)))
    return end(run, 'deferred', 'service_not_stopped')
  if (!config.recover && (cores.length !== 1 || core.status !== 'running'))
    return end(run, 'deferred', 'service_not_running')
  if (config.from && core.imageId !== config.from) return end(run, 'deferred', 'image_changed')
  const installed = await matching(ops, core)
  if (!installed) return end(run, 'deferred', 'install_drift')
  run.from = versionOf(installed.imageRef)
  if (await ops.photoRouteActive(core.dataRoot)) return end(run, 'deferred', 'photo_route_active')

  const imageId = await stage(run)
  if (typeof imageId !== 'string') return imageId
  const previous = {
    container: core.id,
    imageId: core.imageId,
    ref: installed.imageRef,
    mounts: core.mounts,
    ports: core.ports
  }
  const journal: SwitchJournal = { ...(await plan(run, imageId)), kind: 'switch', previous }
  if (!defaultStorage(journal.files[1].after.data)) return unsafeStorage(run)
  // Again, after the plan was made from the files: they may have changed during the pull.
  if (!(await matching(ops, core))) return end(run, 'deferred', 'install_drift')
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
  // What a dead rehearsal left takes disk, so it goes before the disk check.
  try {
    const sources = core.mounts.map((mount) => mount.slice(0, mount.lastIndexOf('>')))
    await ops.sweepRehearsal(config.installDir, [core.dataRoot, ...sources])
  } catch (err) {
    await ops.alert(`Rehearsal cleanup failed: ${errorMessage(err)}`)
    return end(run, 'failed', 'rehearsal_failed')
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
    await ops.alert(`Rehearsal failed: ${errorMessage(err)}`)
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
}

/** `--finish`: settle an open journal, then steps 13 and 14 for the committed release that runs. */
async function finish(run: Run): Promise<DeployHostResult> {
  const { ops, config } = run
  let journal: Journal | undefined
  try {
    journal = await readJournal(config.installDir)
  } catch (err) {
    await ops.alert(`Deploys are stopped until an owner looks: ${errorMessage(err)}`)
    return end(run, 'failed', 'journal_unreadable')
  }
  if (journal) {
    const settled = await recoverEarlier(run, journal)
    if (settled?.action === 'rollback_failed') return settled
  }
  // Another release's image may settle the journal. It never installs this release's host files.
  if (config.settle) return end(run, 'recovered')
  const committed = await readOutcome(config.installDir)
  const cores = await ops.containers()
  const live = cores.length === 1 && cores[0]!.status === 'running' && cores[0]!.imageId === committed?.imageId
  if (!live) return end(run, 'recovered')
  const done: Run = { ...run, target: committed!.imageId!, config: { ...config, version: committed!.to ?? 'unknown' } }
  return afterCommit(done, undefined, false)
}

async function deployLocked(run: Run): Promise<DeployHostResult> {
  const { ops, config } = run
  if (config.finish) return finish(run)
  // First of all: a stale run touches nothing, not even an earlier run's journal.
  if (!(await ops.targetCurrent(config.commit))) return end(run, 'deferred', 'superseded')
  let journal: Journal | undefined
  try {
    journal = await readJournal(config.installDir)
  } catch (err) {
    await ops.alert(`Deploys are stopped until an owner looks: ${errorMessage(err)}`)
    return end(run, 'failed', 'journal_unreadable')
  }
  return (journal && (await recoverEarlier(run, journal))) || deploy(run)
}

/** Runs the host deploy transaction under the deploy lock. Notifications go out after it, once the lock is free. */
export async function runDeployHost(host: HostOps, config: DeployHostConfig): Promise<DeployHostResult> {
  const messages: string[] = []
  const ops: HostOps = {
    ...host,
    async alert(message) {
      messages.push(message)
    }
  }
  const run: Run = { ops, config, from: undefined }
  try {
    // Before the lock, the .env read and any record: each of them would follow a planted link.
    try {
      await checkWritten(run)
    } catch (err) {
      await ops.alert(`Unsafe install: ${errorMessage(err)}`)
      return { action: 'failed', reason: 'unsafe_install', from: undefined, to: config.version }
    }
    const lock = await step(ops, 'lock', () =>
      waitForDeployLock(ops, join(config.installDir, 'deploy.lock'), config.lockWaitMs ?? DEPLOY_LOCK_WAIT_MS)
    )
    if (!lock) return await end(run, 'failed', 'locked')
    try {
      return await deployLocked(run)
    } finally {
      await lock.release().catch(() => {})
    }
  } finally {
    await notify(host, messages)
  }
}

export function expandHome(input: string): string {
  if (input === '~') return homedir()
  if (input.startsWith('~/')) return join(homedir(), input.slice(2))
  return input
}

export interface DeployHostArgs {
  install: string
  finish: boolean
  recover: boolean
  settle: boolean
  acceptPhotoLoss: boolean
  /** The record file, as the updater verified it. Empty with --finish. */
  release: string
  imageId: string
  from: string
  recordUrl: string
}

export function parseArgs(argv: string[]): DeployHostArgs {
  const values: Record<string, string> = {}
  const flags = new Set<string>()
  for (let i = 0; i < argv.length; i += 1) {
    const match = /^--(release|image-id|from|record-url|install)(?:=(.*))?$/.exec(argv[i] ?? '')
    if (/^--(finish|recover|settle|accept-photo-loss)$/.test(argv[i] ?? '')) flags.add(argv[i]!)
    if (!match) continue
    values[match[1]!] = match[2] ?? argv[i + 1] ?? ''
    if (match[2] === undefined) i += 1
  }
  const finish = flags.has('--finish')
  if (!finish)
    for (const name of ['release', 'image-id', 'from', 'record-url'])
      if (!values[name]) throw new SafeError(`--${name} is required`)
  return {
    install: resolve(expandHome(values['install'] || '~/aira')),
    finish,
    recover: flags.has('--recover'),
    settle: flags.has('--settle'),
    acceptPhotoLoss: flags.has('--accept-photo-loss'),
    release: values['release'] ?? '',
    imageId: values['image-id'] ?? '',
    from: values['from'] ?? '',
    recordUrl: values['record-url'] ?? ''
  }
}

/** What the rehearsal harness changes. Nothing of it is read from the environment. */
export interface Overrides {
  image?: string
  repository?: string
  waitForIdleMs?: number
  healthTimeoutMs?: number
  guardWindowMs?: number
}

export async function main(args: DeployHostArgs, overrides: Overrides = {}): Promise<never> {
  // The updater may die: a broken output pipe never stops a switch.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})
  const repoDir = fileURLToPath(new URL('..', import.meta.url))
  const refuse = (reason: string): never => {
    process.stdout.write(`${JSON.stringify({ action: 'failed', reason })}\n`)
    process.exit(1)
  }
  // Before createHostOps, which reads .env.
  try {
    await checkInstall(args.install)
  } catch (err) {
    say(`Unsafe install: ${errorMessage(err)}`)
    refuse('unsafe_install')
  }
  let release: { version: string; commit: string } = { version: 'unknown', commit: '' }
  let record = ''
  if (!args.finish) {
    record = await readFile(args.release, 'utf8')
    const { tag, commit } = JSON.parse(record) as { tag?: unknown; commit?: unknown }
    if (typeof tag !== 'string' || typeof commit !== 'string') refuse('invalid_release')
    release = { version: tag as string, commit: commit as string }
  }
  const ops = await createHostOps({
    image: overrides.image ?? DEFAULT_IMAGE,
    repository: overrides.repository ?? 'TolongLabs/AIRA',
    installDir: args.install,
    hostFiles: createHostFiles({ home: homedir(), repoDir, bundle: join(repoDir, 'dashboard-settings.mjs') }),
    ...(args.finish ? {} : { imageId: args.imageId, release: { url: args.recordUrl, record } }),
    acceptPhotoLoss: args.acceptPhotoLoss,
    ...(overrides.guardWindowMs ? { guardWindowMs: overrides.guardWindowMs } : {})
  })
  const result = await runDeployHost(ops, {
    ...release,
    ...(args.from ? { from: args.from } : {}),
    finish: args.finish,
    settle: args.settle,
    recover: args.recover,
    installDir: args.install,
    waitForIdleMs: overrides.waitForIdleMs ?? DEFAULT_WAIT_FOR_IDLE_MS,
    healthTimeoutMs: overrides.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
    guardWindowMs: overrides.guardWindowMs ?? SETTLE_WINDOW_MS
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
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
