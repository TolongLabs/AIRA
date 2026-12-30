import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const TESTS = 'deploy/gateway/tests'
const files = readdirSync(TESTS).filter((name) => /^test.*\.py$/.test(name))

// A file whose tests wait too long for one process runs in parts, side by side. Part i of n runs every n-th test.
const PARTS: Record<string, number> = { 'test_standalone_agents.py': 3, 'test_legacy_photo_restart.py': 3 }
const runs = files.flatMap((name) => {
  const parts = PARTS[name] ?? 1
  return Array.from({ length: parts }, (_, part) => ({ name, part, parts }))
})
const RUN_PART = `
import sys, unittest
folder, name, part, parts = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
def each(suite):
    for test in suite:
        yield from each(test) if isinstance(test, unittest.TestSuite) else (test,)
chosen = list(each(unittest.defaultTestLoader.discover(folder, name)))[part::parts]
result = unittest.TextTestRunner().run(unittest.TestSuite(chosen))
sys.exit(not (result.wasSuccessful() and result.testsRun))
`

// The gateway's helper modules and patch script are Python, run by the gateway on the host
// (docs/trd/system.md#gateway-helper-modules). Their tests are Python unittests, run here so `bun run test` covers
// them. Each file has its own process, so that they run side by side.
describe('gateway helper modules', () => {
  it('has tests', () => {
    expect(files.length).toBeGreaterThan(0)
    expect(files).toEqual(expect.arrayContaining(Object.keys(PARTS)))
  })

  it.concurrent.each(runs)(
    'pass $name, part $part of $parts',
    async ({ name, part, parts }) => {
      // Rejects with the output on a failure or a timeout.
      await promisify(execFile)('python3', ['-c', RUN_PART, TESTS, name, String(part), String(parts)], {
        timeout: 40_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
      })
    },
    45_000
  )
})
