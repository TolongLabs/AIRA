import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { mkdir, open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { commandName, SafeError } from './safe.js'

export const DOCKER_TIMEOUT_MS = 90_000
export const KILL_GRACE_MS = 5_000
export const SYNTHETIC_TURN_TIMEOUT_MS = 60_000
/** Upper bound for one health or release fetch. Polling loops must never hang past their deadline. */
export const HEALTH_FETCH_TIMEOUT_MS = 10_000

export interface RunOptions {
  timeoutMs?: number
  killGraceMs?: number
  signal?: AbortSignal
}

export interface RealOpsOptions {
  image: string
  repository: string
  composeFile: string
  service: string
  coreUrl: string

  /** The site API base URL. When set, healthy() also requires the site to be ready. */
  siteUrl?: string
  siteTokenFile?: string
  recordFile: string
  run?: (
    command: string,
    args: string[],
    env?: Record<string, string>,
    options?: RunOptions
  ) => Promise<{ code: number; stdout: string; stderr: string }>
  fetch?: typeof fetch
}

export type RunFn = NonNullable<RealOpsOptions['run']>
export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface DeployRecord {
  at: string
  from: string | undefined
  to: string
  outcome: 'deployed' | 'rolled_back' | 'rollback_failed' | 'skipped_manual' | 'failed_before_start'
  reason?: string
}

/** What a deploy asks of the core and of the images. */
export interface CoreOps {
  /** How many turns are in flight, from the core's health endpoint. Undefined when the core does not answer. */
  activeTurns(): Promise<number | undefined>
  /** True when the health endpoint reports ready. */
  healthy(): Promise<boolean>
  ownerConsole(): Promise<boolean>
  /** Sends one synthetic turn through the endpoint. True for status 200 with non-empty content. */
  syntheticTurn(): Promise<boolean>
  /** Removes every image older than the one before `current`. */
  pruneImages(current: string, previous: string | undefined): Promise<void>
  record(entry: DeployRecord): Promise<void>
  alert(message: string): Promise<void>
  sleep(ms: number): Promise<void>
  now(): Date
}

interface HealthBody {
  status?: unknown
  activeTurns?: unknown
}

/** What docker, git and compose.yml interpolation may take from this process. A runner's other variables would win
 * over the install's .env. */
const COMMAND_ENV = [
  'PATH',
  'HOME',
  'XDG_RUNTIME_DIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'AIRA_PORT'
]

export function commandEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of COMMAND_ENV) if (source[key] !== undefined) env[key] = source[key]
  return env
}

/** A systemd user call reaches this user's manager, whatever the caller's session bus is. */
export function userManagerEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { DBUS_SESSION_BUS_ADDRESS: _bus, ...env } = source
  return { ...env, XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}` }
}

/** Its own supervisor, because `timeout` does not end the whole group in every coreutils. */
const LIMIT = fileURLToPath(new URL('./limit.py', import.meta.url))

/**
 * `group` gives each command a process group of its own. At the limit the whole group gets SIGKILL, and limit.py holds
 * the limit also when this process has died.
 */
export function createSpawnRun(
  spawnFn: SpawnFn = spawn,
  options_: { group?: boolean; env?: NodeJS.ProcessEnv } = {}
): RunFn {
  return (command, args, env, options) =>
    new Promise((resolve) => {
      let child: ChildProcess
      const limit = options_.group ? options?.timeoutMs : undefined
      const [program, argv] =
        limit === undefined ? [command, args] : ['python3', ['-I', '-S', LIMIT, `${limit / 1000}`, command, ...args]]
      const base = options_.env ?? process.env
      try {
        child = spawnFn(program, argv, {
          env: env ? { ...base, ...env } : base,
          shell: false,
          detached: options_.group === true,
          stdio: ['ignore', 'pipe', 'pipe']
        })
      } catch (err) {
        resolve({ code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
        return
      }

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let settled = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      const graceMs = options?.killGraceMs ?? KILL_GRACE_MS

      const finish = (code: number, fallbackError?: string) => {
        if (settled) return
        settled = true
        if (killTimer !== undefined) clearTimeout(killTimer)
        options?.signal?.removeEventListener('abort', onAbort)
        const stdout = Buffer.concat(stdoutChunks).toString('utf8')
        const stderr = Buffer.concat(stderrChunks).toString('utf8')
        resolve({ code, stdout, stderr: stderr || fallbackError || '' })
      }

      const signalChild = (signal: NodeJS.Signals) => {
        if (!options_.group || !child.pid) return child.kill(signal)
        try {
          process.kill(-child.pid, signal)
        } catch {
          // The whole group has already ended.
        }
      }

      const onAbort = () => {
        if (settled) return
        // A group gets no grace: a member that ignores TERM would outlive its leader and the timer.
        if (options_.group) return void signalChild('SIGKILL')
        signalChild('SIGTERM')
        if (settled) return
        killTimer = setTimeout(() => {
          if (!settled) {
            signalChild('SIGKILL')
          }
        }, graceMs)
        killTimer.unref?.()
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      })

      child.once('error', (error: NodeJS.ErrnoException) => {
        finish(1, error.message)
      })

      child.once('close', (code, signal) => {
        const exitCode = typeof code === 'number' ? code : signal ? 1 : 0
        finish(exitCode, signal ? `killed by ${signal}` : undefined)
      })

      if (options?.signal) {
        if (options.signal.aborted) {
          onAbort()
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true })
        }
      }
    })
}

const defaultRun: RunFn = createSpawnRun()

export async function execChecked(
  run: RunFn,
  command: string,
  args: string[],
  env?: Record<string, string>,
  timeoutMs = DOCKER_TIMEOUT_MS,
  killGraceMs = KILL_GRACE_MS
): Promise<string> {
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let forceRejectTimer: ReturnType<typeof setTimeout> | undefined

  const duration = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`
  const timeoutError = () => new SafeError(`${commandName(command, args)} timed out after ${duration}`)

  const runPromise = run(command, args, env, { timeoutMs, killGraceMs, signal: controller.signal })

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
      // Fallback reject if an injected runner ignores signal and never settles.
      forceRejectTimer = setTimeout(() => {
        runPromise.catch(() => {})
        reject(timeoutError())
      }, killGraceMs + 100)
      forceRejectTimer.unref?.()
    }, timeoutMs)
  })

  try {
    let result: Awaited<ReturnType<RunFn>>
    try {
      result = await Promise.race([runPromise, timeoutPromise])
    } catch (err) {
      if (timedOut) {
        throw timeoutError()
      }
      throw err
    }
    if (timedOut) {
      throw timeoutError()
    }
    if (result.code !== 0) {
      throw new Error(result.stderr || `${command} exited with code ${result.code}`)
    }
    return result.stdout
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (forceRejectTimer !== undefined) clearTimeout(forceRejectTimer)
  }
}

export async function verifyOwnerConsole(
  site: string,
  fetcher: typeof fetch,
  tokenFile = join(homedir(), '.hermes', 'brain', '.site-token'),
  dashboardEntry = false
) {
  const base = site.replace(/\/+$/, '')
  const load = (path: string, headers: Record<string, string> = {}) =>
    fetcher(base + path, { headers, signal: AbortSignal.timeout(HEALTH_FETCH_TIMEOUT_MS), redirect: 'error' })
  const entry = await fetcher(base + '/app/', {
    redirect: 'manual',
    signal: AbortSignal.timeout(HEALTH_FETCH_TIMEOUT_MS)
  })
  if (dashboardEntry && (entry.status !== 302 || entry.headers.get('location') !== '/overview')) return false
  const page = dashboardEntry ? await load('/overview') : entry
  if (!page.ok) return false
  const asset = (await page.text()).match(/<script\b[^>]*\bsrc=["'](\/app\/assets\/[\w.-]+\.js)["']/i)?.[1]
  if (!asset) return false
  const module = await load(asset)
  if (!module.ok || !/javascript/.test(module.headers.get('content-type') ?? '')) return false
  const token = (await readFile(tokenFile, 'utf8')).trim()
  if (!token) return false
  const headers = { 'X-TolongAI-Token': token }
  const chats = await load(dashboardEntry ? '/owner-api/core/chats' : '/api/chats', headers)
  if (!chats.ok || !Array.isArray(((await chats.json()) as { chats?: unknown }).chats)) return false
  const dash = await load('/owner-api/dashboard', headers)
  if (!dash.ok) return false
  const data = (await dash.json()) as { services?: unknown; recent?: unknown }
  return typeof data.services === 'object' && data.services !== null && Array.isArray(data.recent)
}

export function createRealOps(options: RealOpsOptions): CoreOps {
  const run = options.run ?? defaultRun
  const fetchFn = options.fetch ?? fetch
  const baseUrl = options.coreUrl.replace(/\/+$/, '')
  const siteUrl = options.siteUrl

  const readHealth = async (): Promise<HealthBody | undefined> => {
    try {
      const res = await fetchFn(`${baseUrl}/health`, { signal: AbortSignal.timeout(HEALTH_FETCH_TIMEOUT_MS) })
      if (!res.ok) return undefined
      const data = (await res.json()) as unknown
      return typeof data === 'object' && data !== null ? (data as HealthBody) : undefined
    } catch {
      return undefined
    }
  }

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  return {
    async activeTurns(): Promise<number | undefined> {
      const health = await readHealth()
      return typeof health?.activeTurns === 'number' ? health.activeTurns : undefined
    },

    async healthy(): Promise<boolean> {
      const health = await readHealth()
      if (health?.status !== 'ready') return false
      if (siteUrl === undefined || siteUrl === '') return true
      try {
        const url = siteUrl.replace(/\/+$/, '') + '/api/health'
        const probe = (headers?: Record<string, string>) =>
          fetchFn(url, { headers, redirect: 'error', signal: AbortSignal.timeout(HEALTH_FETCH_TIMEOUT_MS) })
        let res = await probe()
        if (res.status === 401) {
          const token = (
            await readFile(options.siteTokenFile ?? join(homedir(), '.hermes', 'brain', '.site-token'), 'utf8')
          ).trim()
          if (!token) return false
          res = await probe({ 'X-TolongAI-Token': token })
        }
        if (!res.ok) return false
        const data = (await res.json()) as unknown
        return typeof data === 'object' && data !== null && (data as { status?: unknown }).status === 'ready'
      } catch {
        return false
      }
    },

    async ownerConsole(): Promise<boolean> {
      if (!siteUrl) return true
      const installEnv = await readFile(join(dirname(options.composeFile), '.env'), 'utf8').catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return ''
          throw error
        }
      )
      return verifyOwnerConsole(
        siteUrl,
        fetchFn,
        options.siteTokenFile,
        installValue(installEnv, 'AIRA_DASHBOARD_ENTRY') === 'dashboard'
      )
    },

    async syntheticTurn(): Promise<boolean> {
      try {
        // A router or auxiliary canned answer cannot satisfy the check. The image must record
        // delivery from the normal model turn branch in an isolated fixture.
        const out = await execChecked(
          run,
          'docker',
          [
            'compose',
            '-f',
            options.composeFile,
            'exec',
            '-T',
            options.service,
            'node',
            'dist/scripts/deploy-turn-probe.js'
          ],
          undefined,
          SYNTHETIC_TURN_TIMEOUT_MS
        )
        return out.trim().split('\n').at(-1) === 'deploy-turn-ok'
      } catch {
        return false
      }
    },

    async pruneImages(current: string, previous: string | undefined): Promise<void> {
      const stdout = await execChecked(run, 'docker', ['images', options.image, '--format', '{{.Tag}}'])
      const keep = new Set([current, 'stable'])
      if (previous !== undefined) keep.add(previous)
      const tags = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((tag) => tag.length > 0 && tag !== '<none>' && !keep.has(tag))
      for (const tag of tags) {
        await execChecked(run, 'docker', ['rmi', `${options.image}:${tag}`])
      }
    },

    async record(entry: DeployRecord): Promise<void> {
      await mkdir(dirname(options.recordFile), { recursive: true })
      const file = await openOwn(options.recordFile, constants.O_WRONLY | constants.O_APPEND)
      try {
        await file.appendFile(JSON.stringify(entry) + '\n', 'utf8')
      } finally {
        await file.close()
      }
    },

    async alert(message: string): Promise<void> {
      process.stderr.write(`ALERT: ${message}\n`)
    },

    sleep,

    now(): Date {
      return new Date()
    }
  }
}

/** The journal of a deploy (journal.ts). */
export const journalPath = (installDir: string) => join(installDir, 'deploy-journal.json')

export function installValue(text: string, key: string): string | undefined {
  const line = text.split(/\r?\n/).find((candidate) => candidate.startsWith(`${key}=`))
  if (!line) return undefined
  let value = line.slice(key.length + 1).trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
  else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1)
  return value === '' ? undefined : value
}

export async function resolveCoreUrl(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env.AIRA_CORE_URL?.trim()) return env.AIRA_CORE_URL.trim()
  const text = await readFile(join(dir, '.env'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  return 'http://127.0.0.1:' + (env.AIRA_PORT || installValue(text, 'AIRA_PORT') || '9881')
}

/** The private site listener on the host, including its published port. */
export async function resolveSiteUrl(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const fromEnv = env['AIRA_SITE_URL']
  if (fromEnv && fromEnv.trim() !== '') return fromEnv.trim()
  let text = ''
  try {
    text = await readFile(join(dir, '.env'), 'utf8')
  } catch {
    text = ''
  }
  const bind = env['AIRA_SITE_BIND'] || installValue(text, 'AIRA_SITE_BIND') || '127.0.0.1'
  const port = env['AIRA_SITE_PORT'] || installValue(text, 'AIRA_SITE_PORT') || '9890'
  return `http://${bind}:${port}`
}

export interface DeployLock {
  release(): Promise<void>
}

/** Creates or opens a file of this user. Never through a link. */
async function openOwn(path: string, flags: number) {
  const file = await open(path, flags | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  const info = await file.stat()
  if (info.isFile() && info.uid === process.getuid!()) return file
  await file.close()
  throw new SafeError('Not a file of this user')
}

/**
 * The lock belongs to the open file, which flock receives as descriptor 3. Linux releases it when this process closes
 * the file or ends, even if a deployment is interrupted.
 */
export async function acquireDeployLock(lockPath: string): Promise<DeployLock | undefined> {
  await mkdir(dirname(lockPath), { recursive: true })
  const file = await openOwn(lockPath, constants.O_RDWR).catch(() => {
    throw new Error('Deploy lock unavailable')
  })
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn('flock', ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', file.fd] })
    child.once('error', reject)
    child.once('close', resolve)
  }).catch(() => null)
  if (code === 0) return { release: () => file.close() }
  await file.close()
  if (code === 1) return undefined
  throw new Error('Deploy lock unavailable')
}

/** Waits up to timeoutMs for the host deploy lock. Returns undefined when the wait runs out. */
export async function waitForDeployLock(
  ops: { now(): Date; sleep(ms: number): Promise<void> },
  lockPath: string,
  timeoutMs: number,
  pollMs = 5000
): Promise<DeployLock | undefined> {
  const deadline = ops.now().getTime() + timeoutMs
  while (true) {
    const lock = await acquireDeployLock(lockPath)
    if (lock) return lock
    if (ops.now().getTime() >= deadline) return undefined
    await ops.sleep(pollMs)
  }
}
