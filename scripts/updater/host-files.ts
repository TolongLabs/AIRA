// The units, the launcher and the bridge (docs/trd/deployment.md#deploy, step 13). They are installed after the
// commit, so they are not in the journal: a failure restores them here and the new core stays.
import { spawn } from 'node:child_process'
import { chmod, lstat, readFile, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createSpawnRun, DOCKER_TIMEOUT_MS, execChecked, type RunFn, userManagerEnv } from './ops.js'
import { checkOwn, checkParents, errorMessage, quietRun, SafeError, writeAtomic } from './safe.js'

/** A failed install whose restore did not give back what was there. An owner must look. */
export class RestoreIncomplete extends SafeError {}

export interface HostFiles {
  /** Every path the install writes. */
  targets(): string[]
  /** Installs them all. On a failure it puts the previous files and units back, verifies that, then throws. */
  install(): Promise<void>
}

export interface HostFilesOptions {
  home: string
  repoDir: string
  /** The dashboard settings bundle built with the host tree. */
  bundle: string
  run?: RunFn
}

const ENABLED_UNITS = [
  'aira-directory.path',
  'aira-owner-api.socket',
  'aira-model-probe.socket',
  'aira-settings.socket'
]
/** Running processes of installed files. A restart makes them run the files that are on disk now. */
const RUNNING_UNITS = ['aira-settings.service', 'aira-owner-api.service']
const DIRECTORY_SERVICE = 'aira-directory.service'
export const UNITS = [...ENABLED_UNITS, ...RUNNING_UNITS, DIRECTORY_SERVICE]
const CLI_TIMEOUT_MS = 120_000

const INSTALL_CLI = `
import sys
sys.path.insert(0, sys.argv[1] + "/deploy")
from cli.launcher import install_runtime
install_runtime(sys.argv[1])
`

function installList(options: HostFilesOptions): { source: string; target: string; mode: number }[] {
  const lib = join(options.home, '.local', 'lib', 'aira')
  const units = join(options.home, '.config', 'systemd', 'user')
  const file = (name: string, dir: string, mode = 0o644) => ({
    source: join(options.repoDir, 'deploy', 'host', name),
    target: join(dir, name),
    mode
  })
  return [
    file('sync-directory.py', lib),
    file('aira-directory.service', units),
    file('aira-directory.path', units),
    file('owner-api-bridge.sh', lib, 0o755),
    file('aira-owner-api.socket', units),
    file('aira-owner-api.service', units),
    file('model-probe.py', lib),
    file('aira-model-probe.socket', units),
    file('aira-model-probe@.service', units),
    { source: options.bundle, target: join(lib, 'dashboard-settings.mjs'), mode: 0o644 },
    file('aira-settings.socket', units),
    file('aira-settings.service', units)
  ]
}

export function createHostFiles(options: HostFilesOptions): HostFiles {
  const raw = options.run ?? createSpawnRun(spawn, { env: userManagerEnv(process.env) })
  const run = quietRun(raw)
  const launcher = join(options.home, '.local', 'bin', 'aira')
  const targets = () => [...installList(options).map((item) => item.target), launcher]

  async function systemctl(...args: string[]): Promise<void> {
    await execChecked(run, 'systemctl', ['--user', ...args])
  }

  async function query(verb: string, unit: string): Promise<string> {
    // The raw runner: stderr is only matched here, never passed on.
    const result = await raw('systemctl', ['--user', verb, unit], undefined, {
      signal: AbortSignal.timeout(DOCKER_TIMEOUT_MS)
    })
    const word = result.stdout.trim()
    // An unreadable state must not be taken for "off", or a restore would disable a unit that was on.
    if (!word && result.code !== 0 && !/not.?found|no such file/i.test(result.stderr))
      throw new SafeError(`systemctl ${verb} failed (exit ${result.code})`)
    return word
  }

  async function capture() {
    const files: { path: string; before?: { data: Buffer; mode: number } }[] = []
    for (const path of targets()) {
      await checkParents(path, options.home)
      await checkOwn(path, 'file')
      const info = await lstat(path).catch(() => undefined)
      files.push({ path, ...(info ? { before: { data: await readFile(path), mode: info.mode & 0o7777 } } : {}) })
    }
    const units: { name: string; enabled: string; active: boolean }[] = []
    for (const name of UNITS)
      units.push({
        name,
        enabled: await query('is-enabled', name),
        active: (await query('is-active', name)) === 'active'
      })
    return { files, units }
  }

  /** Every step is tried, so that one refused command leaves no other file or unit as the new version set it. */
  async function restore({ files, units }: Awaited<ReturnType<typeof capture>>): Promise<void> {
    const errors: string[] = []
    const attempt = (fn: () => Promise<unknown>) => fn().catch((err) => errors.push(errorMessage(err)))
    // Stop and disable while the unit files still exist. A unit that was never installed refuses, which is fine.
    for (const unit of units) {
      // Also a runtime enablement: the install added a persistent one, which wins until it is taken away.
      if (ENABLED_UNITS.includes(unit.name) && unit.enabled !== 'enabled')
        await systemctl('disable', unit.name).catch(() => {})
      if (!unit.active) await systemctl('stop', unit.name).catch(() => {})
    }
    for (const { path, before } of files)
      await attempt(async () => {
        if (!before) return rm(path, { force: true })
        await writeAtomic(path, before.data, before.mode)
        await chmod(path, before.mode)
      })
    await attempt(() => systemctl('daemon-reload'))
    // A refused enable or start is judged by the read-back. A refused restart is not: the unit stays active with
    // the new files loaded.
    for (const unit of units) {
      if (unit.enabled === 'enabled') await systemctl('enable', unit.name).catch(() => {})
      if (unit.enabled === 'enabled-runtime') await systemctl('enable', '--runtime', unit.name).catch(() => {})
      if (!unit.active) continue
      if (RUNNING_UNITS.includes(unit.name)) await attempt(() => systemctl('restart', unit.name))
      else await systemctl('start', unit.name).catch(() => {})
    }
    // The read-back is the test: a refused stop of a unit that never existed is no fault.
    const differs = await verify({ files, units }).catch(() => ['the state cannot be read'])
    if (errors.length || differs.length)
      throw new RestoreIncomplete(`Host files not fully restored: ${[...errors, ...differs].join('; ')}`)
  }

  /** The files and units that are not as they were. A unit its socket started again is not one. */
  async function verify(before: Awaited<ReturnType<typeof capture>>): Promise<string[]> {
    const after = await capture()
    const differs: string[] = []
    before.files.forEach(({ path, before: was }, at) => {
      const now = after.files[at]!.before
      if (was ? !now || !was.data.equals(now.data) || was.mode !== now.mode : now) differs.push(basename(path))
    })
    before.units.forEach((was, at) => {
      const now = after.units[at]!
      const stillOn = ENABLED_UNITS.includes(was.name) && !was.active && now.active
      const stopped = was.name !== DIRECTORY_SERVICE && was.active && !now.active
      if (was.enabled !== now.enabled || stillOn || stopped) differs.push(was.name)
    })
    return differs
  }

  async function apply(): Promise<void> {
    for (const item of installList(options)) await writeAtomic(item.target, await readFile(item.source), item.mode)
    await systemctl('daemon-reload')
    await systemctl('enable', '--now', ...ENABLED_UNITS)
    for (const unit of RUNNING_UNITS) await systemctl('try-restart', unit)
    await systemctl('start', DIRECTORY_SERVICE)
    const args = ['-I', '-B', '-c', INSTALL_CLI, options.repoDir]
    await execChecked(run, 'python3', args, { HOME: options.home }, CLI_TIMEOUT_MS)
  }

  return {
    targets,
    async install() {
      const before = await capture()
      try {
        await apply()
      } catch (err) {
        await restore(before)
        throw err
      }
    }
  }
}
