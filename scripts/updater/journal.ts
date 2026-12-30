// The deploy journal, and the one way back from a switch that was not committed. The rollback, the guard and the
// next deploy all use it (docs/trd/deployment.md#guard-and-recovery). It kills only a frozen core whose kill was
// already due, and a target that provably never opened its port.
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
  /** Exactly the install files, each once and in the order they are written. Names, never paths. */
  files: z.tuple([entry('compose.yml'), entry('config.yml'), entry('.env')])
}
const schema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...common,
    kind: z.literal('switch'),
    /** From `killing` on, a kill of the previous container may be outstanding, so it is never thawed. */
    phase: z.enum(['armed', 'switched', 'killing', 'committed']),
    previous: z.strictObject({ container: z.string().min(1), imageId: image, ref: z.string().min(1) })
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

export const runs = (core: Core) => core.status === 'running' || core.status === 'paused'

/**
 * One look at the service: thaw the recorded container, or finish its kill from the `killing` phase on, or start a core
 * when none runs. `followed` is the image the files were last brought in line with, so that they are written once.
 */
async function reconcile(ops: HostOps, installDir: string, journal: SwitchJournal, followed: string): Promise<string> {
  const cores = await ops.containers()
  const recorded = cores.find((core) => core.id === journal.previous.container)
  if (recorded?.status === 'paused') {
    // A kill that was sent may still land, so this core must never run again: kill it, and look again.
    if (journal.phase === 'killing') await ops.kill(recorded.id)
    else await ops.unpause(recorded.id)
    return followed
  }
  const running = cores.find(runs)
  // The files follow the core that runs. With none, the previous version is the one to start.
  const wanted = journal.phase === 'committed' ? followed : (running?.imageId ?? journal.previous.imageId)
  // A late kill would hit a restarted container, so the dead one is removed: a version then starts in a new one.
  if (!running && journal.phase === 'killing' && recorded) await ops.remove(recorded.id)
  if (wanted !== followed && wanted === journal.previous.imageId) await restorePrevious(ops, installDir, journal)
  else if (wanted !== followed && wanted === journal.targetImageId) {
    await installFiles(installDir, journal)
    await ops.tag(journal.targetImageId, ops.ref(journal.target))
  }
  if (!running) await ops.up()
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
 * Keeps reconciling for the whole window. True when the core that runs at the end has answered ready. A target that
 * ran for the whole window, never answered and never opened its port is replaced by the previous version.
 */
export async function settle(
  ops: HostOps,
  installDir: string,
  journal: SwitchJournal,
  windowMs: number
): Promise<boolean> {
  const deadline = ops.now().getTime() + windowMs
  let followed = ''
  let said = ''
  let first: string | undefined
  let looks = 0
  let steady = true
  const answered = new Set<string>()
  const life = (core: Core) => `${core.id} ${core.startedAt}`
  const running = async () => (await ops.containers()).find((core) => core.status === 'running')
  while (true) {
    try {
      followed = await reconcile(ops, installDir, journal, followed)
    } catch (err) {
      const message = errorMessage(err)
      if (message !== said) await ops.alert(`Recovery step failed: ${message}`).catch(() => {})
      said = message
    }
    const core = await running().catch(() => null)
    if (core !== null) {
      if (looks === 0) first = core && life(core)
      looks += 1
      if (!core || life(core) !== first) steady = false
      if (core && (await ops.coreReady(PROBE_TIMEOUT_MS).catch(() => false))) answered.add(life(core))
    }
    if (ops.now().getTime() >= deadline) break
    await ops.sleep(SETTLE_POLL_MS)
  }
  const core = await running().catch(() => undefined)
  if (!core) return false
  if (answered.has(life(core))) return true
  const hung =
    journal.phase !== 'committed' &&
    core.imageId === journal.targetImageId &&
    core.id !== journal.previous.container &&
    steady &&
    life(core) === first
  if (!hung || !(await neverListened(ops, core.id))) return false
  await ops.kill(core.id).catch(() => {})
  const dead = ops.now().getTime() + windowMs
  while ((await running().catch(() => core))?.id === core.id) {
    if (ops.now().getTime() >= dead) return false
    await ops.sleep(SETTLE_POLL_MS)
  }
  // The previous version is now the one to start and to judge. It is never killed.
  return settle(ops, installDir, journal, windowMs)
}
