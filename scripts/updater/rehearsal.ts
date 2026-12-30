// The new version on a private copy, while the running core serves (docs/trd/deployment.md#deploy, steps 5 and 6).
import { createHash } from 'node:crypto'
import { cp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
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

/** Changes the resolved compose file so that nothing it can write or reach belongs to production. */
export function isolate(config: Record<string, unknown>, project: string, dir: string, imageId: string) {
  const service = (config['services'] as Record<string, Service>)['aira']!
  const volumes = (service.volumes ?? []).map((volume) => {
    if (volume.target === '/data') return { type: 'bind', source: join(dir, 'data'), target: volume.target }
    if (volume.target === '/app/config.yml') return { ...volume, source: join(dir, 'config.yml'), read_only: true }
    if (volume.read_only) return volume
    return { type: 'bind', source: join(dir, 'empty'), target: volume.target }
  })
  delete service['container_name']
  Object.assign(service, {
    image: imageId,
    restart: 'no',
    environment: { ...service.environment, AIRA_STANDBY: '1' },
    // No published number: Docker picks a free loopback port.
    ports: [9881, 9890].map((target) => ({ target, host_ip: '127.0.0.1', protocol: 'tcp' })),
    volumes
  })
  // Its own default network: the agents proxy finds the running core by name and must not find this one.
  return { name: project, services: { aira: service } }
}

/** Returns how long the new version took to its first ready answer. Removes all it made, pass or fail. */
export async function rehearse(tools: RehearsalTools, input: RehearsalInput): Promise<number> {
  const project = `aira-rehearsal-${createHash('sha256').update(input.installDir).digest('hex').slice(0, 10)}`
  // On every call: a COMPOSE_PROJECT_NAME of the install would otherwise win over the file, and `up` would then
  // replace the running core.
  const run: RunFn = (command, args, env, options) =>
    tools.run(command, args, { ...env, COMPOSE_PROJECT_NAME: project }, options)
  const dir = join(input.installDir, 'deploy-rehearsal')
  const composeFile = join(dir, 'compose.json')
  const docker = (args: string[], timeoutMs?: number) => execChecked(run, 'docker', args, undefined, timeoutMs)

  async function remove(): Promise<void> {
    const filter = `label=com.docker.compose.project=${project}`
    const ids = (await docker(['ps', '-a', '-q', '--filter', filter])).split(/\s+/).filter(Boolean)
    if (ids.length) await docker(['rm', '-f', '-v', ...ids])
    const networks = (await docker(['network', 'ls', '-q', '--filter', filter])).split(/\s+/).filter(Boolean)
    if (networks.length) await docker(['network', 'rm', ...networks])
    await rm(dir, { recursive: true, force: true })
  }

  async function prepare(): Promise<void> {
    for (const folder of [dir, join(dir, 'data'), join(dir, 'empty')]) await mkdir(folder, { mode: 0o700 })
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
    const env = join(dir, 'next.env')
    await writeAtomic(env, input.files['.env'], 0o600)
    // Beside compose.json, Compose loads this file by itself. It holds only what the owner console check reads.
    const entry = installValue(input.files['.env'], 'AIRA_DASHBOARD_ENTRY')
    await writeAtomic(join(dir, '.env'), entry ? `AIRA_DASHBOARD_ENTRY=${entry}\n` : '', 0o600)
    const next = join(dir, 'next.yml')
    await writeAtomic(next, input.files['compose.yml'], 0o600)
    const resolved = await docker([
      'compose',
      '-f',
      next,
      '--project-directory',
      input.installDir,
      '--env-file',
      env,
      'config',
      '--format',
      'json'
    ])
    const isolated = isolate(JSON.parse(resolved), project, dir, input.imageId)
    await writeAtomic(composeFile, JSON.stringify(isolated), 0o600)
  }

  async function check(): Promise<number> {
    const compose = ['compose', '-f', composeFile]
    const started = Date.now()
    await docker([...compose, 'up', '-d', '--pull', 'never', 'aira'])
    const id = (await docker([...compose, 'ps', '-a', '-q', 'aira'])).trim()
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
    if (!(await ops.healthy())) throw new SafeError('The new site is not healthy')
    const console = await ops.ownerConsole!().catch(() => false)
    if (!console) throw new SafeError('The new owner console check failed')
    if (!(await ops.syntheticTurn())) throw new SafeError('The new synthetic turn failed')
    return readyMs
  }

  await remove()
  try {
    await prepare()
    return await check()
  } finally {
    await remove()
  }
}
