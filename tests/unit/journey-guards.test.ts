// The synthetic journey's own guards (docs/trd/guided-start.md#synthetic-journey), without Docker: a recording
// stand-in is the only `docker` on the PATH. The journey itself is not run.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { imageBuildTried, pinDaemon, removeFromDaemon, sentScript } from '../journey/lib.js'

const root = mkdtempSync(join(tmpdir(), 'aira-journey-guards-'))
const calls = join(root, 'calls')
const called = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : [])

beforeAll(() => {
  writeFileSync(join(root, 'docker'), `#!/bin/sh\necho "$*" >> '${calls}'\n`, { mode: 0o700 })
  vi.stubEnv('PATH', `${root}:${process.env['PATH']}`)
  vi.stubEnv('DOCKER_CONTEXT', '')
  vi.stubEnv('BUILDX_BUILDER', '')
})
afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

test('cleanup runs no Docker command before a local engine is pinned', async () => {
  vi.stubEnv('DOCKER_HOST', 'ssh://elsewhere.invalid')
  expect(removeFromDaemon()).toEqual([])
  await expect(pinDaemon()).rejects.toThrow('local Docker engine')
  expect(removeFromDaemon()).toEqual([])
  expect(called()).toEqual([])
})

test('the image is removed only after its build was tried on the pinned engine', async () => {
  vi.stubEnv('DOCKER_HOST', 'unix://' + join(root, 'engine.sock'))
  await pinDaemon()
  rmSync(calls)
  removeFromDaemon()
  expect(called()).toEqual([])
  imageBuildTried()
  removeFromDaemon()
  expect(called().map((call) => call.split(' ')[0])).toEqual(['rmi', 'images'])
})

test('only a delivery log that is not there yet counts as no sends', () => {
  const read = (log: string) => execFileSync('sh', ['-c', sentScript(log)], { encoding: 'utf8', stdio: 'pipe' })
  expect(read(join(root, 'absent.log'))).toBe('')
  const unreadable = join(root, 'unreadable.log')
  mkdirSync(unreadable)
  expect(() => read(unreadable)).toThrow()
})
