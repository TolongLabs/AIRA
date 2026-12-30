// The new version on a private copy, while the running core serves (docs/trd/deployment.md#deploy, steps 5 and 6).
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { cp, lstat, mkdir, open, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRealOps, execChecked, installValue, type RunFn } from './ops.js'
import { SafeError, writeAtomic } from './safe.js'

export interface RehearsalInput {
  installDir: string
  dataRoot: string
  imageId: string
  files: Record<'compose.yml' | 'config.yml' | '.env', string>
}

export interface RehearsalTools {
  run: RunFn
  fetch: typeof fetch
  image: string
  repository: string
  siteTokenFile?: string
  timeoutMs: number
}

interface Service {
  [key: string]: unknown
  environment?: Record<string, string>
  volumes?: { type: string; source?: string; target: string; read_only?: boolean }[]
}

const BACKUP_TIMEOUT_MS = 120_000
const POLL_MS = 100
const STUB_WAIT_MS = 5000
/** Holds the run id. A folder with it is this tool's to remove, with the containers labelled with that id. */
const MARKER = '.aira-rehearsal'
const LABEL = 'aira.rehearsal.run'
/** In the container's own temporary folder. The real owner socket is not mounted. */
const STUB_SOCKET = '/tmp/owner-stub.sock'
/** Stands in for the owner service, for the owner checks. It reads nothing, changes nothing and sends nothing. */
const OWNER_STUB = `require('node:http').createServer((q, r) => {
  r.setHeader('content-type', 'application/json')
  if (q.method !== 'GET') return r.writeHead(405).end('{}')
  r.end(JSON.stringify({ markets: {}, services: {}, recent: [] }))
}).listen('${STUB_SOCKET}')`
/** Compose keys that would reach the host or another network. */
const HOST_REACH = ['container_name', 'network_mode', 'networks', 'devices', 'volumes_from', 'secrets', 'configs']

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder + sep)
const real = (path: string) => realpath(path).catch(() => resolve(path))

const folder = (installDir: string) => join(installDir, 'deploy-rehearsal')

/** No configured host path may be inside the rehearsal folder or hold it: the folder is removed. */
async function apart(installDir: string, paths: string[]): Promise<void> {
  const own = folder(await real(installDir))
  for (const path of paths) {
    const other = await real(path)
    if (inside(other, own) || inside(own, other)) throw new SafeError('A host path overlaps the rehearsal folder')
  }
}

/** The marker's text, empty when there is none. A link in its place is not followed. */
async function markerText(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined
    throw new SafeError('The rehearsal folder is not one of a rehearsal')
  })
  if (!file) return ''
  try {
    return await file.readFile('utf8')
  } finally {
    await file.close()
  }
}

/**
 * Removes what a rehearsal made: only containers and networks labelled with a run id that the marked folder holds, and
 * then the folder, scratch files included. A project that only has a similar name is not touched.
 */
export async function sweepRehearsal(run: RunFn, installDir: string, hostPaths: string[]): Promise<void> {
  const dir = folder(installDir)
  const info = await lstat(dir).catch(() => undefined)
  if (!info) return
  const unknown = () => new SafeError('The rehearsal folder is not one of a rehearsal')
  // A link would lead the reading of the marker and the removal somewhere else.
  if (!info.isDirectory() || info.uid !== process.getuid!()) throw unknown()
  await apart(installDir, hostPaths)
  const marker = await markerText(join(dir, MARKER))
  const id = /^([a-f0-9]{8})\n?$/.exec(marker)?.[1]
  // A run that died while it marked the folder leaves nothing but the marker, whole or not, and no container.
  if (!id) {
    const names = await readdir(dir)
    if (names.some((name) => name !== MARKER)) throw unknown()
    for (const name of names) await rm(join(dir, name), { force: true })
    return rmdir(dir)
  }
  const docker = (args: string[]) => execChecked(run, 'docker', args)
  const filter = `label=${LABEL}=${id}`
  const containers = (await docker(['ps', '-a', '-q', '--filter', filter])).split(/\s+/).filter(Boolean)
  if (containers.length) await docker(['rm', '-f', '-v', ...containers])
  const networks = (await docker(['network', 'ls', '-q', '--filter', filter])).split(/\s+/).filter(Boolean)
  if (networks.length) await docker(['network', 'rm', ...networks])
  // The marker goes last: what an interrupted removal leaves can still be removed.
  for (const name of await readdir(dir))
    if (name !== MARKER) await rm(join(dir, name), { recursive: true, force: true })
  await rm(join(dir, MARKER), { force: true })
  await rmdir(dir)
}

/** Changes the resolved compose file so that nothing it can write or reach belongs to production. */
export function isolate(config: Record<string, unknown>, project: string, dir: string, imageId: string, runId: string) {
  const labels = { [LABEL]: runId }
  const service = (config['services'] as Record<string, Service>)['aira']!
  // The copies are the only host files the checks need. Every other mount is an empty folder.
  const volumes = (service.volumes ?? []).map((volume) => {
    if (volume.target === '/data') return { type: 'bind', source: join(dir, 'data'), target: volume.target }
    if (volume.target === '/app/config.yml')
      return { type: 'bind', source: join(dir, 'config.yml'), target: volume.target, read_only: true }
    return { ...volume, type: 'bind', source: join(dir, 'empty') }
  })
  for (const key of HOST_REACH) delete service[key]
  const { AIRA_OWNER_API_ORIGIN: _origin, ...environment } = service.environment ?? {}
  Object.assign(service, {
    image: imageId,
    labels: { ...(service['labels'] as Record<string, string> | undefined), ...labels },
    restart: 'no',
    environment: { ...environment, AIRA_STANDBY: '1', AIRA_OWNER_API_SOCKET: STUB_SOCKET },
    // No published number: Docker picks a free loopback port.
    ports: [9881, 9890].map((target) => ({ target, host_ip: '127.0.0.1', protocol: 'tcp' })),
    volumes
  })
  // Its own default network: the agents proxy finds the running core by name and must not find this one.
  return { name: project, services: { aira: service }, networks: { default: { labels } } }
}

/** Returns how long the new version took to its first ready answer. Removes all it made, pass or fail. */
export async function rehearse(tools: RehearsalTools, input: RehearsalInput): Promise<number> {
  const id = randomBytes(4).toString('hex')
  const install = createHash('sha256').update(input.installDir).digest('hex').slice(0, 10)
  // A name of this run alone, so that no other project can be taken for it.
  const project = `aira-rehearsal-${install}-${id}`
  // On every call: a COMPOSE_PROJECT_NAME of the install would otherwise win over the file, and `up` would then
  // replace the running core.
  const run: RunFn = (command, args, env, options) =>
    tools.run(command, args, { ...env, COMPOSE_PROJECT_NAME: project }, options)
  const dir = folder(input.installDir)
  const composeFile = join(dir, 'compose.json')
  const docker = (args: string[], timeoutMs?: number) => execChecked(run, 'docker', args, undefined, timeoutMs)
  const sweep = () => sweepRehearsal(run, input.installDir, [input.dataRoot])

  /** The planned compose file, resolved. Its scratch files hold secrets, so they stay in the marked folder. */
  async function plan(): Promise<Record<string, unknown>> {
    const env = join(dir, 'next.env')
    const next = join(dir, 'next.yml')
    await writeAtomic(env, input.files['.env'], 0o600)
    await writeAtomic(next, input.files['compose.yml'], 0o600)
    const args = ['compose', '-f', next, '--project-directory', input.installDir, '--env-file', env]
    return JSON.parse(await docker([...args, 'config', '--format', 'json'])) as Record<string, unknown>
  }

  async function prepare(): Promise<void> {
    await mkdir(dir, { mode: 0o700 })
    await writeFile(join(dir, MARKER), `${id}\n`, { mode: 0o600, flag: 'wx' })
    const config = await plan()
    const service = (config['services'] as Record<string, Service>)['aira']!
    const binds = (service.volumes ?? []).flatMap((volume) => (volume.type === 'bind' ? [volume.source!] : []))
    await apart(input.installDir, [input.dataRoot, ...binds])
    for (const name of ['data', 'empty']) await mkdir(join(dir, name), { mode: 0o700 })
    const snapshot = fileURLToPath(new URL('./offline-snapshot.py', import.meta.url))
    const copy = [snapshot, input.dataRoot, join(dir, 'data', 'aira.db')]
    await execChecked(run, 'python3', copy, undefined, BACKUP_TIMEOUT_MS)
    // The packs, and the gateway token: a core with `requireToken: on` does not start without it.
    await mkdir(join(dir, 'data', 'agents'), { mode: 0o700 })
    for (const name of ['characters', 'agents/gateway.token'])
      await cp(join(input.dataRoot, name), join(dir, 'data', name), { recursive: true }).catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err
        }
      )
    await writeAtomic(join(dir, 'config.yml'), input.files['config.yml'], 0o644)
    // Beside compose.json, Compose loads this file by itself. It holds only what the owner console check reads.
    const entry = installValue(input.files['.env'], 'AIRA_DASHBOARD_ENTRY')
    await writeAtomic(join(dir, '.env'), entry ? `AIRA_DASHBOARD_ENTRY=${entry}\n` : '', 0o600)
    const isolated = isolate(config, project, dir, input.imageId, id)
    await writeAtomic(composeFile, JSON.stringify(isolated), 0o600)
  }

  async function check(): Promise<number> {
    const compose = ['compose', '-f', composeFile]
    const started = Date.now()
    await docker([...compose, 'create', '--pull', 'never', '--no-recreate', 'aira'])
    const id = (await docker([...compose, 'ps', '-a', '-q', 'aira'])).trim()
    // Before the start: what Docker resolved, not what the file asked for.
    const mounts = JSON.parse(await docker(['inspect', '--format', '{{json .Mounts}}', id])) as {
      Type: string
      Source: string
    }[]
    const own = [dir, await real(dir)]
    if (mounts.some((mount) => mount.Type === 'bind' && !own.some((path) => inside(mount.Source, path))))
      throw new SafeError('The rehearsal container mounts a folder of the host')
    await docker(['start', id])
    const url = async (port: number) => `http://${(await docker(['port', id, `${port}/tcp`])).split('\n')[0]!.trim()}`
    const core = await url(9881)
    const ready = async () => {
      const response = await tools.fetch(`${core}/health`, { signal: AbortSignal.timeout(1000) })
      const health = (await response.json()) as { status?: unknown; standby?: unknown }
      return health.status === 'ready' && health.standby === true
    }
    while (!(await ready().catch(() => false))) {
      // It never restarts, so a core that exited will not become ready.
      const exited = (await docker(['inspect', '--format', '{{.State.Status}}', id])).trim() === 'exited'
      if (exited || Date.now() - started >= tools.timeoutMs) throw new SafeError('The new version never became ready')
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }
    const readyMs = Date.now() - started
    const ops = createRealOps({
      ...tools,
      run,
      composeFile,
      service: 'aira',
      coreUrl: core,
      siteUrl: await url(9890),
      recordFile: join(dir, 'unused')
    })
    const site = async () => {
      if (!(await ops.healthy())) throw new SafeError('The new site is not healthy')
    }
    // With the dashboard entry the core asks the owner service about every token, so the stand-in must answer first.
    // The classic entry must answer without it.
    const dashboard = installValue(input.files['.env'], 'AIRA_DASHBOARD_ENTRY') === 'dashboard'
    if (!dashboard) await site()
    await docker(['exec', '-d', id, 'node', '-e', OWNER_STUB])
    const stubbed = Date.now() + STUB_WAIT_MS
    while (!(await ops.ownerConsole!().catch(() => false))) {
      if (Date.now() >= stubbed) throw new SafeError('The new owner console check failed')
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }
    if (dashboard) await site()
    if (!(await ops.syntheticTurn())) throw new SafeError('The new synthetic turn failed')
    return readyMs
  }

  await sweep()
  try {
    await prepare()
    return await check()
  } finally {
    await sweep()
  }
}
