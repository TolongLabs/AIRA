// Noninteractive visual acceptance. A green summary requires every named file and test.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const webPhotos = {
  label: 'web photo',
  seeds: ['photo-361-v1'],
  offline: [
    'tests/contract/photo-recipient.test.ts',
    'tests/contract/photo-phase.test.ts',
    'tests/contract/photo-resolution-storage.test.ts',
    'tests/contract/photo-window.test.ts',
    'tests/contract/standalone-photo-capability.test.ts',
    'tests/contract/web-photo-delivery.test.ts',
    'tests/contract/web-photo-e2e.test.ts',
    'tests/contract/web-photo-gateway.test.ts',
    'tests/contract/web-photo-storage.test.ts',
    'tests/unit/photo-brief.test.ts',
    'tests/unit/photo-cancel.test.ts',
    'tests/unit/photo-candidates.test.ts',
    'tests/unit/photo-cue.test.ts',
    'tests/unit/photo-decision.test.ts',
    'tests/unit/photo-discovery.test.ts',
    'tests/unit/photo-eval.test.ts',
    'tests/unit/photo-reply.test.ts'
  ],
  live: ['tests/uat/photos.uat.ts'],
  preflight() {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) throw new Error('BLOCKED: install ffmpeg')
    if (spawnSync('python3', ['-B', '-c', 'import tests.support.photo_recipient']).status !== 0)
      throw new Error('BLOCKED: Python 3 cannot import the test photo recipient')
  }
}
const visual = {
  label: 'visual',
  seeds: ['vision-579-v1', 'video-560-v1'],
  offline: [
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
  ],
  live: ['tests/uat/images.uat.ts', 'tests/uat/image-routes.uat.ts', 'tests/uat/video-evidence.uat.ts']
}

function run(directory, stage, files, flags) {
  const output = join(directory, stage + '.json')
  if (!files.every((name) => existsSync(name))) throw new Error('BLOCKED: missing ' + stage + ' suite')
  const child = spawnSync(
    'bun',
    ['run', 'test', '--reporter=verbose', '--reporter=json', '--outputFile.json=' + output, ...flags, ...files],
    { stdio: ['inherit', 'inherit', 'pipe'], encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0' } }
  )
  if (child.stderr) process.stderr.write(child.stderr)
  if (!existsSync(output)) throw new Error('BLOCKED: missing ' + stage + ' test report')
  const report = JSON.parse(readFileSync(output, 'utf8'))
  const complete = files.every((name) =>
    report.testResults.some((result) => resolve(result.name) === resolve(name) && result.assertionResults.length > 0)
  )
  const passed = report.numPassedTests
  const total = report.numTotalTests
  console.info(JSON.stringify({ stage, complete, passed, total }))
  if (child.status !== 0 || !report.success || !complete || !total || passed !== total) {
    // A blocked dependency must never hide a real failure in another case.
    const blocked = (message) => message?.match(/^(?:Error: )?BLOCKED: ([^\r\n]+)/mu)?.[1]
    const failed = report.testResults.flatMap((result) =>
      result.assertionResults.filter((test) => test.status === 'failed')
    )
    if (failed.some((test) => !test.failureMessages.some(blocked))) throw new Error('FAIL: ' + stage)
    // Vitest can leave the JSON message empty for a failed beforeAll. Preserve its redacted error.
    const reason =
      failed
        .flatMap((test) => test.failureMessages)
        .map(blocked)
        .find(Boolean) ||
      report.testResults.map((result) => blocked(result.message)).find(Boolean) ||
      blocked(child.stderr)
    if (reason) throw new Error(`BLOCKED: ${stage} (${reason})`)
    if (!complete || !total) throw new Error(`BLOCKED: missing ${stage} checks`)
    throw new Error('FAIL: ' + stage)
  }
}

const directory = mkdtempSync(join(tmpdir(), 'aira-visual-'))
try {
  if (!process.env.AIRA_UAT_KEY) throw new Error('BLOCKED: set AIRA_UAT_KEY for the loopback test gateway')
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const modified = !!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()
  const suite = process.argv.includes('--photos') ? webPhotos : visual
  console.info(JSON.stringify({ revision, modified, seeds: suite.seeds }))
  suite.preflight?.()
  run(directory, 'offline', suite.offline, ['--maxWorkers=2'])
  run(directory, 'live', suite.live, ['--config', 'vitest.uat.config.ts', '--silent=false'])
  console.info('PASS: ' + suite.label + ' acceptance')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  rmSync(directory, { recursive: true, force: true })
}
