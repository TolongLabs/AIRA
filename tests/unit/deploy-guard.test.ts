// The guard as the real process it is (docs/trd/deployment.md#guard-and-recovery), over a scripted docker.
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { spawnGuard } from '../../scripts/updater/guard.js'
import { type Journal, sha256, writeJournal } from '../../scripts/updater/journal.js'
import { tmpDir } from '../support/tmp.js'

const GUARD = fileURLToPath(new URL('../../scripts/updater/guard.ts', import.meta.url))
const IMAGE_ID = `sha256:${'1'.repeat(64)}`
const ID = '00000000-0000-4000-8000-000000000001'

/** A host whose one container is paused, and whose docker records what it is asked to do. */
async function host() {
  const dir = tmpDir()
  const log = join(dir, 'docker.log')
  writeFileSync(log, '')
  const inspect = JSON.stringify([
    {
      Id: 'core',
      Image: IMAGE_ID,
      State: { Status: 'STATUS', StartedAt: 't' },
      Mounts: [],
      HostConfig: { PortBindings: {} }
    }
  ])
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/bash
echo "$*" >> ${log}
case "$1" in
  ps) echo core ;;
  inspect) state=paused; [ -e ${dir}/thawed ] && state=running; echo '${inspect}' | sed "s/STATUS/$state/" ;;
  unpause) touch ${dir}/thawed ;;
esac
`
  )
  chmodSync(join(dir, 'docker'), 0o755)
  const data = 'services: {}\n'
  const file = { data, sha256: sha256(data), mode: 0o600 }
  const journal: Journal = {
    schemaVersion: 1,
    kind: 'switch',
    id: ID,
    phase: 'armed',
    created: [],
    target: 'sha-2',
    targetImageId: `sha256:${'2'.repeat(64)}`,
    previous: { container: 'core', imageId: IMAGE_ID, ref: 'aira:sha-1', mounts: [], ports: [] },
    files: [
      { name: 'compose.yml', before: file, after: file },
      { name: 'config.yml', before: file, after: file },
      { name: '.env', before: file, after: file }
    ]
  }
  for (const { name } of journal.files) writeFileSync(join(dir, name), data)
  await writeJournal(dir, journal)
  const args = { installDir: dir, image: 'aira', repository: 'TolongLabs/AIRA', journalId: ID }
  const env = { PATH: `${dir}:${process.env['PATH']}`, HOME: dir, AIRA_GUARD_WINDOW_MS: '600', AIRA_PORT: '1' }
  return { dir, args, env, calls: () => readFileSync(log, 'utf8') }
}

describe('the guard', () => {
  it('does nothing when the deploy closes the journal', async () => {
    const { args, env, calls } = await host()
    const guard = await spawnGuard(args, env, ['bun', GUARD])
    await guard.disarm()
    expect(calls()).toBe('')
  })

  it('thaws the recorded core when the deploy ends without a word, and kills nothing', async () => {
    const { dir, args, env, calls } = await host()
    const child = spawn('bun', [GUARD, JSON.stringify(args)], { env, stdio: ['pipe', 'pipe', 'inherit'] })
    await new Promise((resolve) => child.stdout.once('data', resolve))
    child.stdin.end()
    await new Promise((resolve) => child.once('close', resolve))
    expect(existsSync(join(dir, 'thawed'))).toBe(true)
    expect(calls()).toContain('unpause core')
    expect(calls()).not.toMatch(/^(kill|stop|rm) /m)
  }, 20_000)

  it('leaves a journal that is not its own', async () => {
    const { args, env, calls } = await host()
    const other = { ...args, journalId: '00000000-0000-4000-8000-000000000002' }
    const child = spawn('bun', [GUARD, JSON.stringify(other)], { env, stdio: ['pipe', 'pipe', 'inherit'] })
    child.stdin.end()
    await new Promise((resolve) => child.once('close', resolve))
    expect(calls()).toBe('')
  }, 20_000)

  it('is refused when it cannot start', async () => {
    const { args, env } = await host()
    await expect(spawnGuard(args, env, ['false'])).rejects.toThrow('guard')
  })
})
