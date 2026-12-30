import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const TESTS = 'deploy/gateway/tests'
const files = readdirSync(TESTS).filter((name) => /^test.*\.py$/.test(name))

// The gateway's helper modules and patch script are Python, run by the gateway on the host
// (docs/trd/system.md#gateway-helper-modules). Their tests are Python unittests, run here so `bun run test` covers
// them. Each file has its own process, so that they run side by side.
describe('gateway helper modules', () => {
  it('has tests', () => expect(files.length).toBeGreaterThan(0))

  it.concurrent.each(files)(
    'pass %s',
    async (name) => {
      // Rejects with the output on a failure or a timeout.
      await promisify(execFile)('python3', ['-m', 'unittest', 'discover', '-s', TESTS, '-p', name], {
        timeout: 40_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
      })
    },
    45_000
  )
})
