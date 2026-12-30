// A small process that outlives the deploy (docs/trd/deployment.md#guard-and-recovery). It waits on a pipe from the
// deploy. `done` means the journal is closed. A pipe that closes without it means the deploy ended first: the guard
// then takes the deploy lock, so it never acts beside another deploy, and settles the journal.
import { spawn } from 'node:child_process'
import type { Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHostOps } from './host-ops.js'
import { readJournal, SETTLE_WINDOW_MS, settle } from './journal.js'
import { waitForDeployLock } from './ops.js'
import { SafeError } from './safe.js'

export interface Guard {
  /** Tells the guard that the journal is closed, so it must do nothing. */
  disarm(): Promise<void>
}

export interface GuardArgs {
  installDir: string
  image: string
  repository: string
  journalId: string
}

/** Longer than a whole deploy, which holds the lock while it runs. */
const LOCK_WAIT_MS = 60 * 60_000
const READY_TIMEOUT_MS = 15_000
/** What docker needs to find its daemon and interpolate compose.yml. Nothing else, so no secret is inherited, and no
 * RUNNER_TRACKING_ID, so the CI runner does not reap the guard. */
const GUARD_ENV = [
  'PATH',
  'HOME',
  'XDG_RUNTIME_DIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'AIRA_PORT',
  'AIRA_CORE_URL',
  'AIRA_GUARD_WINDOW_MS'
]

/** Resolves once the guard has loaded and waits on its pipe. */
export async function spawnGuard(
  args: GuardArgs,
  source: NodeJS.ProcessEnv,
  command: [string, ...string[]] = [process.execPath, fileURLToPath(import.meta.url)]
): Promise<Guard> {
  const env: NodeJS.ProcessEnv = {}
  for (const key of GUARD_ENV) if (source[key] !== undefined) env[key] = source[key]
  const [program, ...rest] = command
  const child = spawn(program, [...rest, JSON.stringify(args)], {
    detached: true,
    env,
    stdio: ['pipe', 'pipe', 'ignore']
  })
  const closed = new Promise<void>((done) => child.once('close', () => done()))
  const stdin = child.stdin!
  const stdout = child.stdout!
  stdin.on('error', () => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((ready, fail) => {
      timer = setTimeout(() => fail(new SafeError('The guard did not start')), READY_TIMEOUT_MS)
      child.once('error', () => fail(new SafeError('The guard did not start')))
      child.once('close', () => fail(new SafeError('The guard ended at once')))
      stdout.once('data', () => ready())
    })
  } catch (err) {
    child.kill('SIGKILL')
    throw err
  } finally {
    clearTimeout(timer)
  }
  stdout.destroy()
  child.unref()
  ;(stdin as Socket).unref?.()
  return {
    async disarm() {
      child.ref()
      stdin.end('done\n')
      await closed
    }
  }
}

/** True when the deploy ended without closing the journal. */
function abandoned(input: NodeJS.ReadableStream): Promise<boolean> {
  return new Promise((done) => {
    let text = ''
    input.setEncoding('utf8')
    input.on('data', (chunk: string) => {
      text += chunk
    })
    input.on('end', () => done(!text.startsWith('done')))
    input.on('error', () => done(true))
  })
}

async function main(args: GuardArgs): Promise<void> {
  const wait = abandoned(process.stdin)
  process.stdout.on('error', () => {})
  process.stdout.write('ready\n')
  if (!(await wait)) return
  const hostFiles = { targets: () => [], install: async () => {} }
  const ops = await createHostOps({ ...args, hostFiles })
  const lock = await waitForDeployLock(ops, join(args.installDir, 'deploy.lock'), LOCK_WAIT_MS, 200)
  if (!lock) return
  try {
    const journal = await readJournal(args.installDir)
    // Another run closed it, or opened its own.
    if (journal?.id !== args.journalId || journal.kind !== 'switch') return
    await settle(ops, args.installDir, journal, Number(process.env['AIRA_GUARD_WINDOW_MS'] || SETTLE_WINDOW_MS))
  } finally {
    await lock.release()
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) await main(JSON.parse(process.argv[2]!) as GuardArgs)
