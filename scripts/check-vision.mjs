// One non-interactive #579 acceptance run. A green summary requires every named file and test.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const isolated = [
  'tests/contract/image-intake.test.ts',
  'tests/contract/image-payloads.test.ts',
  'tests/contract/image-routing.test.ts',
  'tests/contract/media-turn.test.ts',
  'tests/contract/media-link.test.ts',
  'tests/contract/standalone-gateway.test.ts',
  'tests/contract/standalone-models.test.ts',
  'tests/contract/subscription.test.ts',
  'tests/unit/prompt.test.ts',
  'tests/replay/native-vision.test.ts'
]
const live = ['tests/uat/images.uat.ts', 'tests/uat/image-routes.uat.ts', 'tests/uat/video-evidence.uat.ts']

function run(directory, stage, files, flags) {
  const output = join(directory, stage + '.json')
  if (!files.every((name) => existsSync(name))) throw new Error('BLOCKED: missing ' + stage + ' suite')
  const child = spawnSync(
    'bun',
    ['run', 'test', '--reporter=verbose', '--reporter=json', '--outputFile.json=' + output, ...flags, ...files],
    { stdio: 'inherit' }
  )
  if (!existsSync(output)) throw new Error('BLOCKED: missing ' + stage + ' test report')
  const report = JSON.parse(readFileSync(output, 'utf8'))
  const complete = files.every((name) =>
    report.testResults.some((result) => resolve(result.name) === resolve(name) && result.assertionResults.length > 0)
  )
  const passed = report.numPassedTests
  const total = report.numTotalTests
  console.info(JSON.stringify({ stage, complete, passed, total }))
  if (child.status !== 0 || !report.success || !complete || !total || passed !== total) {
    const blocked = report.testResults.some((result) =>
      result.assertionResults.some((test) => test.failureMessages.some((message) => message.includes('BLOCKED:')))
    )
    throw new Error((blocked ? 'BLOCKED: ' : 'FAIL: ') + stage)
  }
}

const directory = mkdtempSync(join(tmpdir(), 'aira-visual-'))
try {
  if (!process.env.AIRA_UAT_KEY) throw new Error('BLOCKED: set AIRA_UAT_KEY for the loopback test gateway')
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const modified = !!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()
  console.info(JSON.stringify({ revision, modified, seeds: ['vision-579-v1', 'video-560-v1'] }))
  run(directory, 'offline', isolated, ['--maxWorkers=2'])
  run(directory, 'live', live, ['--config', 'vitest.uat.config.ts', '--silent=false'])
  console.info('PASS: visual acceptance')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  rmSync(directory, { recursive: true, force: true })
}
