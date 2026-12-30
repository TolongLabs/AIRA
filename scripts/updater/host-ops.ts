// Every effect of a CI deploy on the host. The timer updater keeps its own, smaller interface (update.ts).
import { spawn } from 'node:child_process'
import { readFile, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Guard, spawnGuard } from './guard.js'
import type { HostFiles } from './host-files.js'
import { readOptional } from './install-files.js'
import {
  commandEnv,
  createRealOps,
  createSpawnRun,
  execChecked,
  installValue,
  pullWithRetries,
  type RealOpsOptions,
  resolveCoreUrl,
  resolveSiteUrl
} from './ops.js'
import { type RehearsalInput, rehearse, sweepRehearsal } from './rehearsal.js'
import { quietRun, SafeError } from './safe.js'
import type { DeployRecord, UpdaterOps } from './update.js'

// docs/trd/deployment.md#corrected-gateway-helper-evidence. Only a corrected helper writes this file, and it rewrites
// it every 5 seconds, so a stopped or rolled back helper soon stops counting.
async function holdingHelperLive(folder: string): Promise<boolean> {
  try {
    const path = join(folder, 'gateway-helper.json')
    const age = Date.now() - (await stat(path)).mtimeMs
    if (age > 20_000 || age < -5_000) return false
    const beat = JSON.parse(await readFile(path, 'utf8'))
    const route = JSON.parse(await readFile(join(folder, 'route.json'), 'utf8'))
    // Route and profile together, as the core's own authority check compares them.
    const same = (key: 'routeId' | 'profile') => typeof route[key] === 'string' && beat[key] === route[key]
    return beat.schemaVersion === 1 && same('routeId') && same('profile')
  } catch {
    return false
  }
}

/** A container of the service, as `docker inspect` shows it. */
export interface Core {
  id: string
  status: string
  startedAt: string
  imageId: string
  dataRoot: string
  /** Bind mounts and published ports, to compare with the installed files. */
  mounts: string[]
  ports: string[]
  /** It runs without a port that it was created to publish. */
  unbound?: true
}

/** What the installed Compose files resolve to. */
export type Installed = Pick<Core, 'imageId' | 'mounts' | 'ports'> & { imageRef: string }

export type HostRecord = Omit<DeployRecord, 'outcome'> & { outcome: string }

type SharedOps = Pick<UpdaterOps, 'activeTurns' | 'pruneImages' | 'alert' | 'sleep' | 'now'>

/** The staged image was not built from the commit being deployed. */
export class WrongImage extends SafeError {}

export interface HostOps extends SharedOps {
  /** True only when the head of main is exactly this commit. */
  targetCurrent(commit: string, timeoutMs?: number): Promise<boolean>
  containers(timeoutMs?: number): Promise<Core[]>
  installed(): Promise<Installed>
  /** The name a version is selected by. */
  ref(version: string): string
  /** The .env keys that select a version. */
  selection(version: string): Record<string, string>
  /** Pulls by digest and requires the image built from the commit. Moves no tag. Returns the image id. */
  stage(version: string, digest: string | undefined, commit: string): Promise<string>
  tag(imageId: string, ref: string): Promise<void>
  /** Zero when the data folder holds no database. */
  databaseBytes(dataRoot: string): Promise<number>
  freeBytes(path: string): Promise<number>
  photoRouteActive(dataRoot: string): Promise<boolean>
  /** Runs the new version on a private copy. Returns the time to its first ready answer. */
  rehearse(input: RehearsalInput): Promise<number>
  armGuard(journalId: string): Promise<Guard>
  pause(id: string): Promise<void>
  /** Succeeds when the container is not paused. */
  unpause(id: string): Promise<void>
  openWork(dataRoot: string): Promise<number>
  /** A verified backup into the data folder. */
  backup(dataRoot: string, timeoutMs: number): Promise<void>
  /** Everything the container wrote to its standard output. Throws when that cannot be known to be all of it. */
  logs(id: string): Promise<string>
  /** SIGKILL. The caller then watches the container: the daemon can act after the command ends. */
  kill(id: string, timeoutMs?: number): Promise<void>
  remove(id: string, timeoutMs?: number): Promise<void>
  /** Creates the service from the installed files and starts nothing. */
  create(timeoutMs?: number): Promise<void>
  start(id: string, timeoutMs?: number): Promise<void>
  /** Removes what dead rehearsals left. Refuses when a host path overlaps the rehearsal folder. */
  sweepRehearsal(installDir: string, hostPaths: string[]): Promise<void>
  /** The core's own health on the public port: ready and not in standby. The site is not asked. */
  coreReady(timeoutMs: number): Promise<boolean>
  /** Site health and the owner console. */
  siteReady(): Promise<boolean>
  hostFiles: HostFiles
  record(entry: HostRecord): Promise<void>
}

export interface HostOpsOptions extends Pick<RealOpsOptions, 'image' | 'repository' | 'run' | 'fetch'> {
  installDir: string
  hostFiles: HostFiles
  siteTokenFile?: string
  env?: NodeJS.ProcessEnv
  rehearsalTimeoutMs?: number
}

const LS_REMOTE_TIMEOUT_MS = 30_000
const INSPECT_TIMEOUT_MS = 10_000
const SWEEP_TIMEOUT_MS = 2000
const LIFECYCLE_TIMEOUT_MS = 30_000
/** Docker rotates the log at 10 MB (deploy/compose.yml). Under this, nothing can have rotated away. */
const WHOLE_LOG_BYTES = 1024 * 1024
const script = (name: string) => fileURLToPath(new URL(name, import.meta.url))

interface Inspected {
  Id: string
  Image: string
  State: { Status: string; StartedAt: string }
  Mounts: { Type: string; Source: string; Destination: string }[]
  HostConfig: { PortBindings: Record<string, { HostIp: string; HostPort: string }[] | null> }
  NetworkSettings?: { Ports: Record<string, unknown[] | null> | null }
}

const unbound = (item: Inspected) =>
  item.State.Status === 'running' &&
  Object.keys(item.HostConfig.PortBindings ?? {}).some((port) => !item.NetworkSettings?.Ports?.[port]?.length)

export async function createHostOps(options: HostOpsOptions): Promise<HostOps> {
  const fetchFn = options.fetch ?? fetch
  const env = options.env ?? process.env
  // In a group of its own, so that a command at its limit is ended with every process it started.
  const run = quietRun(options.run ?? createSpawnRun(spawn, { group: true, env: commandEnv(env) }))
  const { installDir, image } = options
  const composeFile = join(installDir, 'compose.yml')
  const envFile = join(installDir, '.env')
  const coreUrl = await resolveCoreUrl(installDir, env)
  const siteUrl = await resolveSiteUrl(installDir, env)
  const real = createRealOps({
    ...options,
    run,
    composeFile,
    service: 'aira',
    coreUrl,
    siteUrl,
    recordFile: env['AIRA_DEPLOY_LOG'] || join(installDir, 'deploys.jsonl')
  })

  const docker = (args: string[], timeoutMs?: number) =>
    execChecked(run, 'docker', args, undefined, timeoutMs, timeoutMs === undefined ? undefined : 0)
  const compose = (args: string[], timeoutMs?: number) => docker(['compose', '-f', composeFile, ...args], timeoutMs)
  const imageId = async (ref: string) => (await docker(['image', 'inspect', '--format', '{{.Id}}', ref])).trim()
  const python = (name: string, args: string[], timeoutMs: number) =>
    execChecked(run, 'python3', [script(name), ...args], undefined, timeoutMs, 0)
  const port = (ip: string, published: string | number, target: string | number) => `${ip}:${published}>${target}`
  const status = async (id: string) =>
    (await docker(['inspect', '--format', '{{.State.Status}}', id], INSPECT_TIMEOUT_MS)).trim()

  return {
    activeTurns: () => real.activeTurns(),
    pruneImages: (current, previous) => real.pruneImages(current, previous),
    alert: (message) => real.alert(message),
    sleep: (ms) => real.sleep(ms),
    now: () => real.now(),
    record: (entry) => real.record(entry as DeployRecord),
    hostFiles: options.hostFiles,
    ref: (version) => `${image}:${version}`,
    selection: (version) => ({ AIRA_IMAGE: image, AIRA_VERSION: version }),

    async targetCurrent(commit, timeoutMs = LS_REMOTE_TIMEOUT_MS) {
      if (!/^[a-f0-9]{40}$/.test(commit)) return false
      try {
        const out = await execChecked(
          run,
          'git',
          ['ls-remote', `https://github.com/${options.repository}.git`, 'refs/heads/main'],
          { GIT_TERMINAL_PROMPT: '0' },
          timeoutMs
        )
        return out.trim().split(/\s+/)[0] === commit
      } catch {
        return false
      }
    },

    async containers(timeoutMs = INSPECT_TIMEOUT_MS) {
      // By label, because Compose refuses to list without its files.
      const filters = ['service=aira', `project.working_dir=${installDir}`, 'oneoff=False'].flatMap((label) => [
        '--filter',
        `label=com.docker.compose.${label}`
      ])
      const ids = (await docker(['ps', '-a', '-q', '--no-trunc', ...filters], timeoutMs)).split(/\s+/).filter(Boolean)
      if (!ids.length) return []
      const found = JSON.parse(await docker(['inspect', ...ids], timeoutMs)) as Inspected[]
      return found.map((item) => ({
        id: item.Id,
        status: item.State.Status,
        startedAt: item.State.StartedAt,
        imageId: item.Image,
        dataRoot: item.Mounts.find((mount) => mount.Destination === '/data')?.Source ?? '',
        mounts: item.Mounts.filter((mount) => mount.Type === 'bind')
          .map((mount) => `${mount.Source}>${mount.Destination}`)
          .sort(),
        ports: Object.entries(item.HostConfig.PortBindings ?? {})
          .flatMap(([target, list]) => (list ?? []).map((to) => port(to.HostIp, to.HostPort, parseInt(target, 10))))
          .sort(),
        ...(unbound(item) ? { unbound: true as const } : {})
      }))
    },

    async installed() {
      const config = JSON.parse(await compose(['config', '--format', 'json'])) as {
        services: {
          aira: {
            image: string
            volumes?: { type: string; source: string; target: string }[]
            ports?: { host_ip?: string; published: string; target: number }[]
          }
        }
      }
      const service = config.services.aira
      return {
        imageRef: service.image,
        imageId: await imageId(service.image),
        mounts: (service.volumes ?? [])
          .filter((volume) => volume.type === 'bind')
          .map((volume) => `${volume.source}>${volume.target}`)
          .sort(),
        ports: (service.ports ?? []).map((item) => port(item.host_ip ?? '', item.published, item.target)).sort()
      }
    },

    async stage(version, digest, commit) {
      let ref = `${image}:${version}`
      // A locally built image has no registry to pull from.
      if (image.includes('/')) {
        if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new SafeError('An image digest is required')
        ref = `${image}@${digest}`
        await pullWithRetries(run, ref)
      }
      const config = await docker(['image', 'inspect', '--format', '{{json .Config.Env}}', ref])
      if (!(JSON.parse(config) as string[] | null)?.includes(`AIRA_BUILD_SHA=${commit}`))
        throw new WrongImage('The image was not built from this commit')
      return imageId(ref)
    },

    async tag(id, ref) {
      await docker(['image', 'tag', id, ref])
    },

    async databaseBytes(dataRoot) {
      let total = 0
      for (const name of ['aira.db', 'aira.db-wal'])
        total += await stat(join(dataRoot, name)).then(
          (info) => info.size,
          (err: NodeJS.ErrnoException) => {
            if (err.code === 'ENOENT') return 0
            throw err
          }
        )
      return total
    },

    async freeBytes(path) {
      const info = await statfs(path)
      return info.bavail * info.bsize
    },

    // The same test as legacyPhoto.selected() (src/gateway/legacy-photo-authority.ts): the marker exists. A marker
    // that cannot be read counts as there. It does not block while a helper that holds messages is live for its
    // route. The owner may accept the loss in the install's .env.
    async photoRouteActive(dataRoot) {
      // What cannot be read counts as on: a deploy then defers, and never stops with its guard armed.
      try {
        const accepted = installValue((await readOptional(envFile)) ?? '', 'AIRA_DEPLOY_ACCEPT_PHOTO_LOSS') === '1'
        if (accepted) return false
        const folder = join(dataRoot, 'legacy-photo')
        const present = await stat(join(folder, 'route.json')).then(
          () => true,
          (err: NodeJS.ErrnoException) => err.code !== 'ENOENT'
        )
        return present && !(await holdingHelperLive(folder))
      } catch {
        return true
      }
    },

    rehearse: (input) =>
      rehearse(
        {
          run,
          fetch: fetchFn,
          image,
          repository: options.repository,
          timeoutMs: options.rehearsalTimeoutMs ?? 60_000,
          ...(options.siteTokenFile ? { siteTokenFile: options.siteTokenFile } : {})
        },
        input
      ),

    armGuard: (journalId) => spawnGuard({ installDir, image, repository: options.repository, journalId }, env),

    async pause(id) {
      await docker(['pause', id], INSPECT_TIMEOUT_MS)
    },

    async unpause(id) {
      try {
        await docker(['unpause', id], INSPECT_TIMEOUT_MS)
      } catch (err) {
        if ((await status(id)) === 'paused') throw err
      }
    },

    async openWork(dataRoot) {
      const out = (await python('./open-work.py', [dataRoot], 4000)).trim()
      if (!/^\d+$/.test(out)) throw new SafeError('Unreadable open work')
      return Number(out)
    },

    async backup(dataRoot, timeoutMs) {
      try {
        await python('./offline-snapshot.py', [dataRoot], timeoutMs)
      } catch (err) {
        // A killed process cannot remove its own partial file.
        await python('./offline-snapshot.py', ['--sweep', dataRoot], SWEEP_TIMEOUT_MS).catch(() => {})
        throw err
      }
    },

    async logs(id) {
      const out = await docker(['logs', id], INSPECT_TIMEOUT_MS)
      if (Buffer.byteLength(out) >= WHOLE_LOG_BYTES) throw new SafeError('The container log may not be whole')
      return out
    },

    async kill(id, timeoutMs = LIFECYCLE_TIMEOUT_MS) {
      await docker(['kill', '--signal', 'SIGKILL', id], timeoutMs)
    },

    async remove(id, timeoutMs = LIFECYCLE_TIMEOUT_MS) {
      await docker(['rm', '-f', id], timeoutMs)
    },

    async create(timeoutMs = LIFECYCLE_TIMEOUT_MS) {
      await compose(['create', '--pull', 'never', '--no-recreate', 'aira'], timeoutMs)
    },

    async start(id, timeoutMs = LIFECYCLE_TIMEOUT_MS) {
      await docker(['start', id], timeoutMs)
    },

    sweepRehearsal: (installDir, hostPaths) => sweepRehearsal(run, installDir, hostPaths),

    async coreReady(timeoutMs) {
      const response = await fetchFn(`${coreUrl.replace(/\/+$/, '')}/health`, {
        signal: AbortSignal.timeout(Math.max(1, timeoutMs))
      })
      if (!response.ok) return false
      const health = (await response.json()) as { status?: unknown; standby?: unknown } | null
      return health?.status === 'ready' && health.standby !== true
    },

    async siteReady() {
      return (await real.healthy()) && Boolean(await real.ownerConsole?.())
    }
  }
}

/** The host folder of /data when no container shows it. */
export async function installDataRoot(installDir: string): Promise<string> {
  const text = (await readOptional(join(installDir, '.env'))) ?? ''
  const value = installValue(text, 'AIRA_DATA_DIR') ?? './data'
  return value.startsWith('/') ? value : join(installDir, value)
}
