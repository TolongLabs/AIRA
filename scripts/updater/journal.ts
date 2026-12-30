// The deploy journal, and the one way back from a switch that was not committed. The rollback, the guard and the
// next deploy all use it (docs/trd/deployment.md#guard-and-recovery). It acts only on the containers that the journal
// records. It kills only a frozen core whose kill was already due, and a target that provably never opened its port.
// Every start of a core goes through launch().
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Core, HostOps } from './host-ops.js'
import { INSTALL_FILES, type InstallName, readOptional, updateEnvContent } from './install-files.js'
import { installValue } from './ops.js'
import { errorMessage, SafeError, writeAtomic } from './safe.js'

/** How long the guard and the next deploy keep looking: a Docker command already sent can still land. */
export const SETTLE_WINDOW_MS = 120_000
const SETTLE_POLL_MS = 500
/** A ready probe of a core that may be hung. */
const PROBE_TIMEOUT_MS = 1000
/** A command of launch() is never given less than this, so that a budget that just ran out still ends it. */
const MIN_COMMAND_MS = 500
/** The bound of one launch in recovery, which has no outage budget left to keep. */
const RECOVERY_LAUNCH_MS = 30_000
/** What a core writes before it opens its port, and after (src/index.ts). */
const PORT_EVENTS = ['core.accepting', 'core.ready']
/** The only lines of an owner-edited .env that go back. */
const SELECTION = ['AIRA_IMAGE', 'AIRA_VERSION']

export const sha256 = (data: string) => createHash('sha256').update(data).digest('hex')

const saved = z
  .strictObject({ data: z.string(), sha256: z.string(), mode: z.int().min(0).max(0o777) })
  .refine((file) => sha256(file.data) === file.sha256)
const image = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const entry = <Name extends InstallName>(name: Name) =>
  z.strictObject({ name: z.literal(name), before: saved.nullable(), after: saved })
const common = {
  schemaVersion: z.literal(1),
  id: z.uuid(),
  target: z.string().regex(/^[\w][\w.+-]{0,127}$/),
  targetImageId: image,
  /** Every container this deploy created, written before its start. No other new container is ever acted on. */
  created: z.array(z.string().min(1)).default([]),
  /** The first container that answered ready. No step replaces it. */
  live: z.string().min(1).optional(),
  /** Exactly the install files, each once and in the order they are written. Names, never paths. */
  files: z.tuple([entry('compose.yml'), entry('config.yml'), entry('.env')])
}
const schema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...common,
    kind: z.literal('switch'),
    /** From `killing` on, a kill of the previous container may be outstanding, so it is never thawed. */
    phase: z.enum(['armed', 'switched', 'killing', 'committed']),
    /** The running container as it was. Only a container that matches it may start as the previous version. */
    previous: z.strictObject({
      container: z.string().min(1),
      imageId: image,
      ref: z.string().min(1),
      mounts: z.array(z.string()),
      ports: z.array(z.string())
    }),
    /** A target that recovery decided to kill. It is never thawed. */
    condemned: z.string().min(1).optional()
  }),
  /** A first provisioning has nothing to go back to. */
  z.strictObject({ ...common, kind: z.literal('provision'), phase: z.enum(['armed', 'switched', 'committed']) })
])

export type Journal = z.infer<typeof schema>
export type SwitchJournal = Extract<Journal, { kind: 'switch' }>
type JournalFile = Journal['files'][number]

const journalPath = (installDir: string) => join(installDir, 'deploy-journal.json')

export async function journalFiles(
  installDir: string,
  next: Record<InstallName, { before: string | undefined; after: string }>
): Promise<Journal['files']> {
  const files: JournalFile[] = []
  for (const name of INSTALL_FILES) {
    const { before, after } = next[name]
    const info = before === undefined ? undefined : await lstat(join(installDir, name))
    // The container reads config.yml as another user, so an existing mode is kept.
    const mode = name === '.env' ? 0o600 : info ? info.mode & 0o777 : 0o644
    const file = (data: string) => ({ data, sha256: sha256(data), mode })
    files.push({ name, before: before === undefined ? null : file(before), after: file(after) })
  }
  return files as Journal['files']
}

export async function writeJournal(installDir: string, journal: Journal): Promise<void> {
  await writeAtomic(journalPath(installDir), JSON.stringify(journal), 0o600)
}

export async function removeJournal(installDir: string): Promise<void> {
  await rm(journalPath(installDir), { force: true })
}

/** Undefined when no deploy was interrupted. Throws on a journal that cannot be trusted. It holds .env. */
export async function readJournal(installDir: string): Promise<Journal | undefined> {
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(journalPath(installDir), constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new SafeError('The deploy journal is a link or cannot be opened')
  }
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid!() || info.mode & 0o077)
      throw new SafeError('The deploy journal is not a private file of this user')
    let value: unknown
    try {
      value = JSON.parse(await file.readFile('utf8'))
    } catch {
      // The parser's message quotes the content.
      throw new SafeError('The deploy journal is not valid JSON')
    }
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new SafeError('The deploy journal is incomplete or names something unexpected')
    return parsed.data
  } finally {
    await file.close()
  }
}

/** Writes the new install files, each only over the content the plan was made from. */
export async function installFiles(installDir: string, journal: Journal): Promise<void> {
  for (const { name, before, after } of journal.files) {
    const path = join(installDir, name)
    const current = await readOptional(path)
    if (current === after.data) continue
    if (current !== before?.data) throw new SafeError(`${name} changed during the deploy`)
    await writeAtomic(path, after.data, after.mode)
  }
}

/** Puts the originals back. Returns the names of files an owner edited since, which keep the owner's content. */
export async function restoreFiles(installDir: string, journal: Journal): Promise<string[]> {
  const edited: string[] = []
  for (const { name, before, after } of journal.files) {
    const path = join(installDir, name)
    const current = await readOptional(path)
    if (current === before?.data) continue
    if (current === after.data) {
      if (before) await writeAtomic(path, before.data, before.mode)
      else await rm(path, { force: true })
      continue
    }
    edited.push(name)
    if (name !== '.env' || current === undefined) continue
    const original = before?.data ?? ''
    const kept = current.split('\n').filter((line) => !SELECTION.some((key) => line.startsWith(`${key}=`)))
    const back: Record<string, string> = {}
    for (const key of SELECTION) {
      const value = installValue(original, key)
      if (value !== undefined) back[key] = value
    }
    await writeAtomic(path, updateEnvContent(kept.join('\n'), back), 0o600)
  }
  return edited
}

/** The originals, and the previous image under the name the original files select. */
export async function restorePrevious(ops: HostOps, installDir: string, journal: Journal): Promise<void> {
  const edited = await restoreFiles(installDir, journal)
  if (edited.length) await ops.alert(`Kept the later edits to ${edited.join(', ')}`)
  if (journal.kind === 'switch') await ops.tag(journal.previous.imageId, journal.previous.ref)
}

export const STOPPED = ['exited', 'created', 'dead']
/** Only a stopped one is known not to run. `restarting` is unresolved. */
export const runs = (core: Core) => !STOPPED.includes(core.status)

/** The previous container, or one this deploy recorded. */
export const mine = (journal: Journal, core: Core) =>
  (journal.kind === 'switch' && core.id === journal.previous.container) || journal.created.includes(core.id)

/** Not recorded, and it runs or has run. One that was only created holds nothing: an interrupted create leaves it. */
export const foreign = (journal: Journal, core: Core) => !mine(journal, core) && core.status !== 'created'

const UNKNOWN = 'An unknown container is there'
export function refuseForeign(journal: Journal, cores: Core[]): void {
  if (cores.some((core) => foreign(journal, core))) throw new SafeError(UNKNOWN)
}

/** What a container must have been created from before it may start. */
export type Expected = Pick<Core, 'imageId' | 'mounts' | 'ports'>

/** The head of main moved between the create and the start. */
export class Superseded extends SafeError {}

const same = (a: string[], b: string[]) => a.join('\n') === b.join('\n')

/**
 * Create, look, start (docs/trd/deployment.md#create-look-start). Every command is awaited and nothing is retried
 * beside the caller. A container that does not match is removed and never started. Its id is written to the journal
 * before its start. A start that failed is not repeated on the same container: Docker would then run it without its
 * port. `started` is false when no start succeeded by the deadline; the id is then the only one a late start can still
 * reach. `current` is asked before each start.
 */
export async function launch(
  ops: HostOps,
  installDir: string,
  journal: Journal,
  want: Expected,
  deadline: number,
  current?: () => Promise<boolean>
): Promise<{ id: string; started: boolean }> {
  const left = () => Math.max(MIN_COMMAND_MS, deadline - ops.now().getTime())
  while (true) {
    const id = await create(ops, installDir, journal, want, left)
    if (current && !(await current())) {
      await ops.remove(id, left())
      throw new Superseded('The head of main moved')
    }
    try {
      await ops.start(id, left())
      return { id, started: true }
    } catch {
      // A start that failed may have landed. Then readiness judges it.
      const made = await ops.containers(left()).catch(() => undefined)
      const now = made?.find((item) => item.id === id)
      if (now && runs(now) && !now.unbound) return { id, started: false }
    }
    // Docker may not have released the port yet.
    const rest = deadline - ops.now().getTime()
    if (rest <= 0) return { id, started: false }
    await ops.sleep(Math.min(MIN_COMMAND_MS / 5, rest))
    await ops.remove(id, left())
  }
}

/** The first two steps: one new container that matches, recorded in the journal. */
async function create(
  ops: HostOps,
  installDir: string,
  journal: Journal,
  want: Expected,
  left: () => number
): Promise<string> {
  const cores = await ops.containers(left())
  refuseForeign(journal, cores)
  if (cores.some(runs)) throw new SafeError('A core already runs')
  for (const old of cores) await ops.remove(old.id, left())
  await ops.create(left())
  const made = await ops.containers(left())
  const [core] = made
  const good =
    made.length === 1 &&
    core!.status === 'created' &&
    core!.imageId === want.imageId &&
    same(core!.mounts, want.mounts) &&
    same(core!.ports, want.ports)
  if (!good) {
    for (const item of made) if (!runs(item)) await ops.remove(item.id, left())
    throw new SafeError('The created container does not match the files')
  }
  journal.created.push(core!.id)
  await writeJournal(installDir, journal)
  return core!.id
}

/**
 * One look at the service: thaw what may be thawed, finish a kill that is due, or start a core when none runs.
 * `followed` is the image the files were last brought in line with, so that they are written once.
 */
async function reconcile(ops: HostOps, installDir: string, journal: SwitchJournal, followed: string): Promise<string> {
  const { container, ref: _ref, ...previous } = journal.previous
  const cores = await ops.containers()
  const recorded = cores.find((core) => core.id === container)
  const held = cores.find((core) => core.status === 'paused' && core !== recorded && mine(journal, core))
  if (held) {
    // Paused for the judgment below. A condemned one has a kill on the way, so it must never run again.
    if (held.id === journal.condemned) await ops.kill(held.id)
    else await ops.unpause(held.id)
    return followed
  }
  if (recorded?.status === 'paused') {
    // A kill that was sent may still land, so this core must never run again: kill it, and look again.
    if (journal.phase === 'killing') await ops.kill(recorded.id)
    else await ops.unpause(recorded.id)
    return followed
  }
  refuseForeign(journal, cores)
  const running = cores.find(runs)
  const live = cores.find((core) => core.id === journal.live)
  // The files follow the core that runs, or the one that once answered. Else the previous version is to start.
  const wanted = journal.phase === 'committed' ? followed : ((running ?? live)?.imageId ?? previous.imageId)
  if (wanted !== followed && wanted === previous.imageId) await restorePrevious(ops, installDir, journal)
  else if (wanted !== followed && wanted === journal.targetImageId) {
    await installFiles(installDir, journal)
    await ops.tag(journal.targetImageId, ops.ref(journal.target))
  }
  if (!running) {
    // A core that answered once is started again, never replaced.
    if (live) await ops.start(live.id, RECOVERY_LAUNCH_MS)
    else {
      const want = journal.phase === 'committed' ? await ops.installed() : previous
      await launch(ops, installDir, journal, want, ops.now().getTime() + RECOVERY_LAUNCH_MS)
    }
  }
  return wanted
}

/** True only when the log was read and shows that the core never came as far as opening its port. */
async function neverListened(ops: HostOps, id: string): Promise<boolean> {
  try {
    const log = await ops.logs(id)
    return !PORT_EVENTS.some((event) => log.includes(event))
  } catch {
    return false
  }
}

/**
 * Keeps reconciling for the whole window. True when the core that runs at the end has answered ready, the last look at
 * the files succeeded and they select that core's image. The first ready answer of a recorded core is written to the
 * journal at once, and that core is never replaced. A target that ran for a whole window of successful looks,
 * never answered and never opened its port is replaced by the previous version.
 */
export async function settle(
  ops: HostOps,
  installDir: string,
  journal: SwitchJournal,
  windowMs: number
): Promise<boolean> {
  const start = ops.now().getTime()
  let followed = ''
  let said = ''
  let reconciled = false
  /** The one container, in one life, that every look since `since` saw running. */
  let streak: { life: string; since: number } | undefined
  const answered = new Set<string>()
  const life = (core: Core) => `${core.id} ${core.startedAt}`
  const running = async () => {
    const cores = await ops.containers()
    // Beside an unknown container, no answer on the port can be taken for one of ours.
    if (cores.some((core) => foreign(journal, core))) return undefined
    return cores.find((core) => core.status === 'running' && !core.unbound && mine(journal, core))
  }
  /** Whose answer it was: the same core in the same life, before and after. */
  const answers = async (core: Core) => {
    if (!(await ops.coreReady(PROBE_TIMEOUT_MS).catch(() => false))) return false
    const after = await running().catch(() => undefined)
    return after !== undefined && life(after) === life(core)
  }
  const commit = async (core: Core) => {
    journal.live = core.id
    // The files already follow a new core only when this look reconciled them.
    if (reconciled && core.imageId === journal.targetImageId && core.id !== journal.previous.container)
      journal.phase = 'committed'
    await writeJournal(installDir, journal).catch(() => ops.alert('The deploy journal could not be marked committed'))
  }
  while (true) {
    try {
      followed = await reconcile(ops, installDir, journal, followed)
      reconciled = true
    } catch (err) {
      reconciled = false
      streak = undefined
      const message = errorMessage(err)
      if (message !== said) await ops.alert(`Recovery step failed: ${message}`).catch(() => {})
      said = message
    }
    const core = await running().catch(() => undefined)
    if (!core) streak = undefined
    else {
      if (streak?.life !== life(core)) streak = { life: life(core), since: ops.now().getTime() }
      if (await answers(core)) {
        answered.add(life(core))
        if (!journal.live) await commit(core)
      }
    }
    const now = ops.now().getTime()
    // A window that a failed look cut short starts again, but not for ever.
    const whole = !streak || now - streak.since >= windowMs || now - start >= 2 * windowMs
    if (now - start >= windowMs && whole) break
    await ops.sleep(SETTLE_POLL_MS)
  }
  const core = await running().catch(() => undefined)
  if (!core) return false
  if (answered.has(life(core)))
    return (
      reconciled &&
      (await ops.installed().then(
        (files) => files.imageId === core.imageId,
        () => false
      ))
    )
  const hung =
    !journal.live &&
    journal.phase !== 'committed' &&
    core.imageId === journal.targetImageId &&
    core.id !== journal.previous.container &&
    streak?.life === life(core) &&
    ops.now().getTime() - streak.since >= windowMs
  if (!hung) return false
  // Paused first, so that it cannot open its port between the reading of its log and its kill.
  if (
    !(await ops.pause(core.id).then(
      () => true,
      () => false
    ))
  )
    return false
  const condemned: SwitchJournal = { ...journal, condemned: core.id }
  if (
    !(await neverListened(ops, core.id)) ||
    !(await writeJournal(installDir, condemned).then(
      () => true,
      () => false
    ))
  ) {
    await ops.unpause(core.id).catch(() => {})
    return false
  }
  await ops.kill(core.id).catch(() => {})
  const dead = ops.now().getTime() + windowMs
  while (true) {
    const cores = await ops.containers().catch(() => undefined)
    if (cores && !cores.some((item) => item.id === core.id && runs(item))) break
    if (ops.now().getTime() >= dead) return false
    await ops.sleep(SETTLE_POLL_MS)
  }
  // The previous version is now the one to start and to judge. It is never killed.
  return settle(ops, installDir, condemned, windowMs)
}
