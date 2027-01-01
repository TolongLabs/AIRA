import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHostFiles, RestoreIncomplete } from '../../scripts/updater/host-files.js'
import { createSpawnRun, type RunFn } from '../../scripts/updater/ops.js'
import { tmpDir } from '../support/tmp.js'

const repoDir = fileURLToPath(new URL('../..', import.meta.url))
const OFF = { enabled: 'disabled', active: false }

afterEach(() => vi.restoreAllMocks())

/** systemctl kept in memory. python3 runs for real, inside the temporary home. */
function host(options: { fail?: string; stuck?: string; sticky?: boolean; units?: Record<string, typeof OFF> } = {}) {
  const home = tmpDir()
  const bundle = join(tmpDir(), 'settings.mjs')
  writeFileSync(bundle, 'new bundle')
  const units = new Map(Object.entries(options.units ?? {}))
  const calls: string[] = []
  const real = createSpawnRun()
  let failed = false
  const run: RunFn = async (command, args, env, runOptions) => {
    if (command !== 'systemctl') {
      calls.push(command)
      if (command === options.fail) return { code: 1, stdout: '', stderr: 'canary-secret-value' }
      return real(command, args, env, runOptions)
    }
    const [, verb, ...rest] = args
    const names = rest.filter((arg) => !arg.startsWith('--'))
    const unit = units.get(names[0]!) ?? OFF
    if (verb === 'is-enabled') return { code: 0, stdout: `${unit.enabled}\n`, stderr: '' }
    if (verb === 'is-active') return { code: 0, stdout: unit.active ? 'active\n' : 'inactive\n', stderr: '' }
    calls.push(`${verb} ${rest.join(' ')}`.trim())
    // A verb that is always refused and changes nothing.
    if (verb === options.stuck) return { code: 1, stdout: '', stderr: 'refused' }
    if (verb === options.fail && !failed) {
      failed = true
      return { code: 1, stdout: '', stderr: 'canary-secret-value' }
    }
    for (const name of names) {
      const next = { ...(units.get(name) ?? OFF) }
      const keeps = options.sticky && next.enabled === 'enabled' && rest.includes('--runtime')
      if (verb === 'enable' && !keeps) next.enabled = rest.includes('--runtime') ? 'enabled-runtime' : 'enabled'
      if (verb === 'disable') next.enabled = 'disabled'
      if (verb === 'start' || verb === 'restart' || rest.includes('--now')) next.active = true
      if (verb === 'stop') next.active = false
      units.set(name, next)
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  return { home, units, calls, files: createHostFiles({ home, repoDir, bundle, run }) }
}

function tree(root: string): Record<string, string> {
  const found: Record<string, string> = {}
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const path = join(entry.parentPath, entry.name)
    const name = relative(root, path)
    // The versioned CLI bundles are additive and stay.
    if (name.startsWith('.local/share/aira/cli')) continue
    found[name] = `${(lstatSync(path).mode & 0o777).toString(8)} ${readFileSync(path, 'utf8')}`
  }
  return found
}

function seed(home: string, path: string, text: string, mode: number) {
  const file = join(home, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  chmodSync(file, mode)
}

describe('host files', () => {
  it('installs the files, modes, units and CLI, and restarts the running processes', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const { home, calls, files } = host()

    await files.install()

    const installed = tree(home)
    expect(Object.keys(installed).sort()).toEqual(
      files
        .targets()
        .map((path) => relative(home, path))
        .sort()
    )
    expect(installed['.local/lib/aira/owner-api-bridge.sh']).toMatch(/^755 /)
    expect(installed['.local/lib/aira/dashboard-settings.mjs']).toBe('644 new bundle')
    expect(calls).toEqual([
      'daemon-reload',
      'enable --now aira-directory.path aira-owner-api.socket aira-model-probe.socket aira-settings.socket',
      'try-restart aira-settings.service',
      'try-restart aira-owner-api.service',
      'start aira-directory.service',
      'python3'
    ])
  })

  it.each(['daemon-reload', 'enable', 'try-restart', 'python3'])(
    'restores every file byte and mode, absence and unit state after %s fails',
    async (fail) => {
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      const units = {
        'aira-directory.path': { enabled: 'enabled', active: true },
        'aira-owner-api.socket': { enabled: 'enabled-runtime', active: true },
        'aira-owner-api.service': { enabled: 'static', active: true }
      }
      const { home, files, calls, units: state } = host({ fail, units: structuredClone(units) })
      seed(home, '.local/lib/aira/sync-directory.py', 'old sync', 0o640)
      seed(home, '.local/bin/aira', 'operator launcher', 0o711)
      const before = tree(home)

      const message = await files.install().catch((err: Error) => err.message)

      expect(message).toContain('failed (exit 1)')
      expect(message).not.toContain('canary')
      expect(tree(home)).toEqual(before)
      for (const [name, was] of Object.entries(units)) expect(state.get(name)).toEqual(was)
      expect(state.get('aira-model-probe.socket') ?? OFF).toEqual(OFF)
      // The bridge runs the restored files, not the ones of the failed version.
      expect(calls.at(-1)).toBe('restart aira-owner-api.service')
    }
  )

  it.each(['disable', 'stop'])('reports a restore that a refused %s left incomplete', async (stuck) => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const { files } = host({ fail: 'python3', stuck })
    await expect(files.install()).rejects.toBeInstanceOf(RestoreIncomplete)
  })

  it('gives a runtime enablement back as a runtime one', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const units = { 'aira-directory.path': { enabled: 'enabled-runtime', active: true } }
    const { files, units: state } = host({ fail: 'python3', units: structuredClone(units), sticky: true })
    await expect(files.install()).rejects.toThrow('failed (exit 1)')
    expect(state.get('aira-directory.path')).toEqual(units['aira-directory.path'])
  })

  it('reports a runtime enablement that stayed persistent', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const units = { 'aira-directory.path': { enabled: 'enabled-runtime', active: true } }
    const { files } = host({ fail: 'python3', stuck: 'disable', units, sticky: true })
    await expect(files.install()).rejects.toBeInstanceOf(RestoreIncomplete)
  })

  it('reports no incomplete restore when a refused enable changed nothing', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const units = { 'aira-directory.path': { enabled: 'enabled', active: true } }
    const { files } = host({ stuck: 'enable', units })
    const error = await files.install().catch((err: unknown) => err)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(RestoreIncomplete)
  })

  it('writes nothing through a linked file or folder', async () => {
    for (const path of ['.local/bin/aira', '.local/lib']) {
      const { home, files, calls } = host()
      mkdirSync(dirname(join(home, path)), { recursive: true })
      symlinkSync(tmpDir(), join(home, path))
      await expect(files.install()).rejects.toThrow('is a link')
      expect(calls).toEqual([])
    }
  })
})

describe('the other runner', () => {
  it('never names aira-runner, the name under which a host may run its GitHub runner', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const units = { 'aira-runner.service': { enabled: 'enabled', active: true } }
    const { calls, files, units: state } = host({ fail: 'python3', units: structuredClone(units) })
    await expect(files.install()).rejects.toThrow()
    expect(files.targets().join()).not.toContain('aira-runner')
    expect(calls.join()).not.toContain('aira-runner')
    expect(state.get('aira-runner.service')).toEqual(units['aira-runner.service'])
  })
})
