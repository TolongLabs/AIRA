import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { realOps } from '../../scripts/release/ops.js'
import { ASSET, BUDGET, CANDIDATE_TYPE, READY_TYPE } from '../../scripts/release/promote.js'
import { releaseNotesFile } from '../support/release-notes.js'
import { tmpDir } from '../support/tmp.js'

interface Step {
  id?: string
  name?: string
  if?: string
  uses?: string
  run?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
  'timeout-minutes'?: number
}

interface Job {
  if?: string
  'timeout-minutes': number
  concurrency?: Record<string, unknown>
  permissions?: Record<string, string>
  env?: Record<string, string>
  steps: Step[]
}

const load = (file: string) =>
  parse(readFileSync(`.github/workflows/${file}`, 'utf8')) as {
    on: Record<string, { inputs?: Record<string, unknown> }>
    permissions: Record<string, string>
    jobs: Record<string, Job>
  }

const workflow = load('promote.yml')
const promote = workflow.jobs['promote']!
const attest = 'actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6'
/** A GitHub Actions expression, as the workflow file spells it. */
const expression = (body: string) => `\${{ ${body} }}`
const sha = 'b'.repeat(40)
const later = 'd'.repeat(40)
const digest = `sha256:${'c'.repeat(64)}`
const amd = `sha256:${'1'.repeat(64)}`
const arm = `sha256:${'2'.repeat(64)}`

/** Run the workflow's own `prepare` command, with `gh`, `git` and `docker` replaced by local fixtures. */
function prepare(tagCommit: string) {
  const dir = tmpDir('aira-release-test-')
  const entry = '## [1.6.1](https://example.test) (2026-11-26)'
  const file = releaseNotesFile('1.6.1')
  const release = {
    tag_name: 'v1.6.1',
    draft: false,
    prerelease: false,
    body: `${file.trim()}\n\n${entry}`,
    assets: []
  }
  const files: Record<string, string> = {
    'package.json': '{"version":"1.6.1"}',
    '.release-please-manifest.json': '{".":"1.6.1"}',
    'CHANGELOG.md': `${entry}\n`,
    'docs/releases/1.6.1.md': file,
    '.github/workflows/ci.yml': [
      'jobs:',
      '  qa-deploy:',
      '    needs: [image-index]',
      '    steps:',
      '      - run: bun tests/install/host-upgrade.ts --candidate "ghcr.io/tolonglabs/aira@${{ needs.image-index.outputs.digest }}"',
      ''
    ].join('\n')
  }
  const path = '.github/workflows/ci.yml'
  const run = {
    id: 7,
    run_attempt: 1,
    path,
    head_sha: sha,
    head_branch: 'main',
    event: 'push',
    status: 'completed',
    conclusion: 'success'
  }
  const job = (name: string, start: string, end: string) => ({
    name,
    run_id: 7,
    head_sha: sha,
    run_attempt: 1,
    conclusion: 'success',
    started_at: `2026-11-26T${start}:00Z`,
    completed_at: `2026-11-26T${end}:00Z`
  })
  const prior = `sha256:${'9'.repeat(64)}`
  const previous = {
    version: '1.6.0',
    tag: 'v1.6.0',
    commit: later,
    digest: prior,
    predecessor: { version: '1.5.0', digest: prior },
    operator: { manual: [], afterwards: [] }
  }
  const rehearsal = { name: `Rehearse from 1.6.0 ${prior}`, conclusion: 'success' }
  const older = { tag_name: 'v1.6.0', draft: false, prerelease: false, body: '', assets: [{ name: ASSET }] }
  const verifiedPrevious = [{ verificationResult: { statement: { predicate: previous } } }]
  const pull = {
    number: 9,
    merged_at: '2026-11-26T09:00:00Z',
    merge_commit_sha: sha,
    base: { ref: 'main' },
    head: { ref: 'release-please--branches--main--components--aira' },
    user: { login: 'tolonglabs-release[bot]' },
    labels: [{ name: 'autorelease: pending' }]
  }
  const invocationId = 'https://github.com/TolongLabs/AIRA/actions/runs/7/attempts/1'
  const verification = [
    { verificationResult: { statement: { predicate: { runDetails: { metadata: { invocationId } } } } } }
  ]
  const answers: [string, unknown][] = [
    ['compare/', { status: 'ahead' }],
    ['matching-refs/tags/v1.6.0', [{ ref: 'refs/tags/v1.6.0', object: { type: 'commit', sha: later } }]],
    ['matching-refs', [{ ref: 'refs/tags/v1.6.1', object: { type: 'commit', sha: tagCommit } }]],
    ['releases/latest', release],
    ['releases?', [[release, older]]],
    ['git/ref/heads/main', { object: { type: 'commit', sha: later } }],
    [
      '/jobs?',
      [
        {
          total_count: 2,
          jobs: [job('image-index', '10:00', '10:01'), { ...job('qa-deploy', '10:02', '10:03'), steps: [rehearsal] }]
        }
      ]
    ],
    ['workflows/ci.yml/runs', [{ total_count: 1, workflow_runs: [run] }]],
    ['commits/', [pull]],
    [`attestations/${prior}`, [{ attestations: [{}] }]],
    ['attestations/', [{ attestations: [] }]]
  ]
  const index = {
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [
      { digest: amd, platform: { os: 'linux', architecture: 'amd64' } },
      { digest: arm, platform: { os: 'linux', architecture: 'arm64' } }
    ]
  }
  const fixture = (body: string) => `#!/usr/bin/env node
const args = process.argv.slice(2)
require('node:fs').appendFileSync(process.env.CALLS, process.argv[1].split('/').pop() + ' ' + args.join(' ') + '\\n')
${body}
`
  const bin = {
    gh: `if (args[0] === 'release') console.log(JSON.stringify(${JSON.stringify(previous)}))
else if (args[0] === 'attestation') console.log(JSON.stringify(args[2].endsWith('${prior}') ? ${JSON.stringify(verifiedPrevious)} : ${JSON.stringify(verification)}))
else console.log(JSON.stringify(${JSON.stringify(answers)}.find(([part]) => args.at(-1).includes(part))[1]))`,
    git: `if (args[0] === 'rev-parse') console.log('${'e'.repeat(40)}')
else process.stdout.write(${JSON.stringify(files)}[args[1].split(':')[1]])`,
    docker: `if (args.includes('--raw')) console.log(JSON.stringify(${JSON.stringify(index)}))
else if (args[3].endsWith(':sha-${sha.slice(0, 7)}')) console.log('"${digest}"')
else { console.error('ERROR: ' + args[3] + ': not found'); process.exit(1) }`
  }
  for (const [name, body] of Object.entries(bin)) writeFileSync(join(dir, name), fixture(body), { mode: 0o700 })
  const output = join(dir, 'output')
  const calls = join(dir, 'calls')
  for (const file of [output, calls]) writeFileSync(file, '')
  const step = promote.steps.find((entry) => entry.id === 'prepare')!
  const result = spawnSync('bash', ['--norc', '-euo', 'pipefail', '-c', step.run!], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      PATH: `${dir}:${process.env['PATH']}`,
      HOME: dir,
      CALLS: calls,
      GITHUB_OUTPUT: output,
      GITHUB_SHA: later,
      RUNNER_TEMP: dir,
      DEADLINE: String(Math.floor(Date.now() / 1000) + 600),
      TAG: 'v1.6.1',
      COMMIT: sha,
      DIGEST: digest
    }
  })
  expect(result.error).toBeUndefined()
  const read = (name: string) => readFileSync(join(dir, name), 'utf8')
  return { exit: result.status, stderr: result.stderr, output: read('output'), calls: read('calls'), read }
}

describe('release promotion workflow', () => {
  it('targets the published tag commit, never the dispatching commit', () => {
    const result = prepare(sha)
    expect(result.stderr).toBe('')
    expect(result.exit).toBe(0)
    expect(result.output).toBe(`digest=${digest}\nsigned=false\n`)
    expect(JSON.parse(result.read('candidate.json'))).toMatchObject({
      tag: 'v1.6.1',
      commit: sha,
      digest,
      predecessor: { version: '1.6.0' },
      operator: { manual: [], afterwards: [] }
    })
    expect(result.calls).toContain(`head_sha=${sha}`)
    expect(result.calls).not.toContain(later)
    expect(result.calls).not.toMatch(/release create|imagetools create/)
    const moved = prepare(later)
    expect(moved.exit).not.toBe(0)
    expect(moved.stderr).toContain('::error::Git tag v1.6.1 resolves to')
  })

  it('starts only by hand on main, one run at a time, with named inputs', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
    expect(Object.keys(workflow.on['workflow_dispatch']!.inputs!)).toEqual(['tag', 'commit', 'digest'])
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(Object.keys(workflow.jobs)).toEqual(['promote'])
    expect(promote.if).toBe("github.ref == 'refs/heads/main'")
    expect(promote.concurrency).toEqual({ group: 'aira-release-promote', queue: 'max', 'cancel-in-progress': false })
    expect(promote.permissions).toEqual({
      contents: 'write',
      packages: 'write',
      actions: 'read',
      'id-token': 'write',
      attestations: 'write',
      'pull-requests': 'write'
    })
  })

  it('passes inputs through the environment only and takes its scripts from the dispatching commit', () => {
    expect(promote.env).toMatchObject({
      TAG: expression('inputs.tag'),
      COMMIT: expression('inputs.commit'),
      DIGEST: expression('inputs.digest')
    })
    for (const step of promote.steps) expect(step.run ?? '').not.toContain('${{')
    const checkout = promote.steps.find((step) => step.uses?.startsWith('actions/checkout@'))!
    expect(checkout.with).toEqual({ 'fetch-depth': 0, 'persist-credentials': false })
  })

  it('signs each missing record between the phases', () => {
    const phases = promote.steps.flatMap((step) => {
      if (step.uses?.startsWith(attest)) return [`attest if ${step.if}`]
      const phase = /run\.ts (\w+)$/.exec(step.run ?? '')?.[1]
      return phase ? [phase] : []
    })
    expect(phases).toEqual([
      'prepare',
      "attest if steps.prepare.outputs.signed == 'false'",
      'publish',
      "attest if steps.publish.outputs.signed == 'false'",
      'finish'
    ])
    const records = promote.steps.filter((step) => step.uses?.startsWith(attest)).map((step) => step.with)
    expect(records.map((entry) => entry?.['predicate-type'])).toEqual([CANDIDATE_TYPE, READY_TYPE])
    for (const entry of records) expect(entry?.['subject-digest']).toBe(expression('steps.prepare.outputs.digest'))
  })

  it('keeps one deadline inside the job timeout with time to report', () => {
    expect(promote.steps[0]!.run).toContain(`+ ${BUDGET.deadlineMs / 1000} ))" >> "$GITHUB_ENV"`)
    expect(promote.steps.filter((step) => step.run?.includes('DEADLINE='))).toHaveLength(1)
    const attestSteps = promote.steps.filter((step) => step.uses?.startsWith(attest))
    for (const step of attestSteps) expect(step['timeout-minutes']).toBe(BUDGET.attestStepMinutes)
    const deadline = BUDGET.deadlineMs / 60_000
    expect(promote['timeout-minutes']).toBeGreaterThanOrEqual(deadline + 5)
    // An attest step already running at the deadline may overrun it by its own timeout.
    expect(deadline + BUDGET.attestStepMinutes).toBeLessThanOrEqual(promote['timeout-minutes'] - 5)
  })

  it('installs the locked dependencies before the first script', () => {
    const at = (test: (run: string) => boolean) => promote.steps.findIndex((step) => test(step.run ?? ''))
    const install = at((run) => run === 'bun install --frozen-lockfile --production --ignore-scripts')
    expect(install).toBeGreaterThanOrEqual(0)
    expect(install).toBeLessThan(at((run) => run.includes('run.ts')))
  })
})

describe('release preparation workflow', () => {
  const release = load('release.yml') as ReturnType<typeof load> & { concurrency: Record<string, unknown> }
  const job = release.jobs['release']!
  const please = job.steps.find((step) => step.id === 'rp')!
  const named = (name: string) => job.steps.find((step) => step.name === name)!

  it('runs weekly or by hand with a reason, never on a push', () => {
    expect(Object.keys(release.on)).toEqual(['schedule', 'workflow_dispatch'])
    expect(release.on['schedule']).toEqual([{ cron: '0 9 * * 2' }])
    expect(release.on['workflow_dispatch']!.inputs).toMatchObject({ reason: { required: true, type: 'string' } })
  })

  it('cannot publish', () => {
    expect(Object.keys(release.jobs)).toEqual(['release'])
    expect(release.permissions).toEqual({ contents: 'read' })
    // Only the App writes, so the workflow token gets nothing.
    expect(job.permissions).toEqual({})
    expect(job).not.toHaveProperty('outputs')
    expect(please.with?.['skip-github-release']).toBe(true)
    expect(job.steps.map((step) => step.run ?? '').join('\n')).not.toMatch(/gh |git |docker|release\//)
  })

  // Configuration only: that release-please updates its one branch is its behaviour, not something run here.
  it('serialises runs on the one release branch, so a duplicate run keeps one candidate', () => {
    expect(release.concurrency).toEqual({ group: 'aira-release-cut', 'cancel-in-progress': false })
    expect(please.uses).toBe('googleapis/release-please-action@27f1e904f8f8f51ba798e71484ab92895a74d0dc')
  })

  it('opens the pull request only with the App token and fails visibly without the App', () => {
    expect(please.with?.['token']).toBe(expression('steps.app-token.outputs.token'))
    const scopes = Object.entries(job.steps.find((step) => step.id === 'app-token')!.with!).filter(([key]) =>
      key.startsWith('permission-')
    )
    expect(Object.fromEntries(scopes)).toEqual({
      'permission-contents': 'write',
      'permission-issues': 'write',
      'permission-pull-requests': 'write'
    })
    const guard = named('Require the release App')
    expect(job.steps.indexOf(guard)).toBeLessThan(job.steps.indexOf(please))
    expect(guard.if).toBe("vars.RELEASE_APP_ID == '' || env.HAS_APP_KEY != 'true'")
    const result = spawnSync('bash', ['--norc', '-euo', 'pipefail', '-c', guard.run!], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('::error::')
  })

  it('writes the reason to the summary as data, and refuses a blank one', () => {
    const step = named('Record why this cut is urgent')
    expect(step.env).toEqual({ REASON: expression('inputs.reason') })
    expect(step.run).not.toContain('${{')
    const summary = join(tmpDir('aira-reason-test-'), 'summary')
    const record = (reason: string) => {
      writeFileSync(summary, '')
      const env = { PATH: process.env['PATH'], REASON: reason, GITHUB_STEP_SUMMARY: summary }
      const { status } = spawnSync('bash', ['--norc', '-euo', 'pipefail', '-c', step.run!], { env })
      return { status, written: readFileSync(summary, 'utf8') }
    }
    const reason = '$(exit 7) `id` "quoted"'
    expect(record(reason)).toEqual({ status: 0, written: `Urgent cut: ${reason}\n` })
    expect(record('  ')).toEqual({ status: 1, written: '' })
  })

  it('leaves opening pull requests out of promotion', () => {
    expect(JSON.stringify(workflow)).not.toMatch(/release-please|gh pr create/)
    expect(Object.keys(realOps(1)).join(' ')).not.toMatch(/createPull|openPull/i)
    expect(readFileSync('scripts/release/ops.ts', 'utf8')).not.toMatch(/'pr',|\/pulls['`]/)
  })
})

describe('image provenance', () => {
  const index = load('ci.yml').jobs['image-index']!
  const at = (test: (step: Step) => boolean) => index.steps.findIndex(test)

  it('signs after the index is verified and before edge moves', () => {
    expect(index.permissions).toMatchObject({ 'id-token': 'write', attestations: 'write' })
    const signed = at((step) => step.uses?.startsWith(attest) === true)
    expect(signed).toBeGreaterThan(at((step) => step.id === 'index'))
    expect(signed).toBeLessThan(at((step) => step.name === 'Move edge only while this commit is the head of main'))
    expect(index.steps[signed]!.with).toEqual({ 'subject-checksums': `${expression('runner.temp')}/subjects.txt` })
  })

  it('names the index and both children as three subjects', () => {
    const step = index.steps.find((entry) => entry.name === 'List the index and both children as provenance subjects')!
    const dir = tmpDir('aira-subjects-test-')
    const run = (env: Record<string, string>) =>
      spawnSync('bash', ['--norc', '-euo', 'pipefail', '-c', step.run!], {
        env: { PATH: process.env['PATH'], RUNNER_TEMP: dir, INDEX: digest, AMD64: amd, ARM64: arm, ...env }
      }).status
    expect(run({})).toBe(0)
    expect(readFileSync(join(dir, 'subjects.txt'), 'utf8')).toBe(
      [digest, amd, arm].map((entry) => `${entry.slice(7)}  ghcr.io/tolonglabs/aira\n`).join('')
    )
    expect(run({ ARM64: '' })).not.toBe(0)
  })
})
