import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { tmpDir } from '../support/tmp.js'

type Permissions = string | Record<string, string>

interface Step {
  name?: string
  if?: string
  uses?: string
  run?: string
  shell?: string
  with?: Record<string, unknown>
}

interface Job {
  if?: string
  needs?: string | string[]
  uses?: string
  secrets?: unknown
  environment?: unknown
  permissions?: Permissions
  concurrency?: unknown
  'runs-on'?: unknown
  strategy?: { matrix?: Record<string, unknown> }
  outputs?: Record<string, string>
  steps?: Step[]
  defaults?: { run?: { shell?: string } }
}

interface Workflow {
  on: string | string[] | Record<string, unknown>
  permissions?: Permissions
  concurrency?: { group: string }
  env?: Record<string, string>
  jobs: Record<string, Job>
  defaults?: { run?: { shell?: string } }
}

const directory = '.github/workflows'
const files = Object.fromEntries(
  readdirSync(directory).map((file) => [file, readFileSync(join(directory, file), 'utf8')])
)
const workflows = Object.fromEntries(Object.entries(files).map(([file, text]) => [file, parse(text) as Workflow]))

const ci = workflows['ci.yml']!

const triggers = (workflow: Workflow) =>
  typeof workflow.on === 'string' ? [workflow.on] : Array.isArray(workflow.on) ? workflow.on : Object.keys(workflow.on)

/** Only a plain conjunction with a push term proves a job cannot run on a pull request. */
function pushOnly(condition = '') {
  const expression = condition.replace(/^\s*\$\{\{|\}\}\s*$/g, '')
  if (/\|\||[()]/.test(expression)) return false
  return expression.split('&&').some((term) => term.trim() === "github.event_name == 'push'")
}

const reachable = (workflow: Workflow, job: Job) => triggers(workflow).includes('pull_request') && !pushOnly(job.if)

const writes = (permissions: Permissions = {}) =>
  typeof permissions === 'string'
    ? permissions !== 'read-all'
    : Object.values(permissions).some((access) => access !== 'read' && access !== 'none')

/** Every runner label a job can select; a label that cannot be resolved stays as its expression. */
function runners(job: Job): string[] {
  return [job['runs-on']].flat().flatMap((label) => {
    const key = /^\$\{\{ *matrix\.(\w+) *\}\}$/.exec(String(label))?.[1]
    if (!key) return [String(label)]
    const matrix = job.strategy?.matrix ?? {}
    const include = (matrix['include'] ?? []) as Record<string, unknown>[]
    const values = [...[matrix[key] ?? []].flat(), ...include.flatMap((entry) => entry[key] ?? [])]
    return values.length ? values.map(String) : [String(label)]
  })
}

function usesSecrets(value: unknown): boolean {
  const text = JSON.stringify(value)
  const expressions = [...(text.match(/\$\{\{.*?\}\}/g) ?? []), ...(text.match(/"if":"(?:\\.|[^"\\])*"/g) ?? [])]
  return expressions.some((expression) => /\bsecrets\b(?!\.GITHUB_TOKEN\b)/.test(expression))
}

const signs = (permissions: Permissions = {}) =>
  typeof permissions === 'string'
    ? permissions === 'write-all'
    : permissions['attestations'] === 'write' || permissions['id-token'] === 'write'

/** Whether a step can create a GitHub release or move the `stable` image tag. */
function publishes({ uses = '', run = '', with: input = {} }: Step) {
  if (uses.startsWith('googleapis/release-please-action@')) return input['skip-github-release'] !== true
  if (/^(softprops\/action-gh-release|ncipollo\/release-action|actions\/create-release)@/.test(uses)) return true
  if (/scripts\/release\/|gh release (create|upload|edit)\b/.test(run)) return true
  if (/gh api\b[\s\S]*\/releases\b[\s\S]*(-X|--method|-f|-F|--field|--input)\b/.test(run)) return true
  return /(imagetools create|docker (push|tag))\b/.test(run) && /\bstable\b/.test(run)
}

function violations(all: Record<string, Workflow>): string[] {
  const found: string[] = []
  for (const [file, workflow] of Object.entries(all)) {
    const report = (rule: string, job = '') => found.push(`${file}${job && `:${job}`}: ${rule}`)
    if (workflow.permissions === undefined || writes(workflow.permissions)) report('default-permissions')
    for (const banned of ['pull_request_target', 'workflow_run']) {
      if (triggers(workflow).includes(banned)) report(banned)
    }
    if (file === 'graph.yml' && triggers(workflow).sort().join() !== 'schedule,workflow_dispatch') {
      report('graph-trigger')
    }
    if (/\/merge\b|gh pr merge|--auto\b/.test(JSON.stringify(workflow))) report('merge-call')

    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const uses of [job.uses, ...(job.steps ?? []).map((step) => step.uses)]) {
        if (uses !== undefined && !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(uses)) report('unpinned', name)
      }
      const permissions = job.permissions ?? workflow.permissions
      const packages =
        typeof permissions === 'string' ? permissions === 'write-all' : permissions?.['packages'] === 'write'
      if (triggers(workflow).includes('push') && (job.steps ?? []).some(publishes)) report('push-publishes', name)
      if (!reachable(workflow, job)) continue
      if (signs(permissions)) report('pr-signing', name)
      if (packages) report('pr-packages-write', name)
      if (writes(permissions)) report('pr-write', name)
      if (runners(job).some((label) => !/^ubuntu-[\w.-]+$/.test(label))) report('pr-runner', name)
      if (job.environment !== undefined) report('pr-environment', name)
      if (job.secrets !== undefined || usesSecrets([workflow.env ?? {}, job])) report('pr-secrets', name)
      const gate = /^(\$\{\{ *)?always\(\)( *\}\})?$/.test(job.if ?? '')
      const needsPushOnly = [job.needs ?? []].flat().some((need) => !reachable(workflow, workflow.jobs[need]!))
      if (needsPushOnly && !gate) report('pr-needs-push-only', name)
    }
  }
  return found
}

const pin = `actions/checkout@${'a'.repeat(40)}`
const push = "github.event_name == 'push' && github.ref == 'refs/heads/main'"

function fixture(job: Partial<Job> = {}, workflow: Partial<Workflow> = {}, file = 'fixture.yml') {
  return {
    [file]: {
      on: { push: {}, pull_request: {} },
      permissions: { contents: 'read' },
      jobs: {
        publish: { if: push, 'runs-on': 'ubuntu-24.04', steps: [{ uses: pin }] },
        test: { 'runs-on': 'ubuntu-24.04', steps: [{ uses: pin }], ...job }
      },
      ...workflow
    } as Workflow
  }
}

describe('workflow privilege policy', () => {
  it('holds for every workflow in the repository', () => {
    expect(Object.keys(workflows).sort()).toEqual(
      expect.arrayContaining([
        'assign-issues.yml',
        'ci.yml',
        'graph.yml',
        'pr-header.yml',
        'promote.yml',
        'release.yml'
      ])
    )
    expect(violations(workflows)).toEqual([])
  })

  // The repository is public, and no workflow reaches a host (docs/trd/deployment.md#workflow-privileges).
  it('names no self-hosted runner and no environment in any job', () => {
    for (const [file, workflow] of Object.entries(workflows)) {
      for (const [name, job] of Object.entries(workflow.jobs)) {
        for (const label of runners(job)) expect(label, `${file}:${name}`).toMatch(/^ubuntu-[\w.-]+$/)
        expect(job.environment, `${file}:${name}`).toBeUndefined()
      }
    }
    expect(ci.jobs['deploy']).toBeUndefined()
  })

  // Hosts trust a ready record only from this signer path. Renaming the file strands every host.
  it('signs the ready record in promote.yml alone', () => {
    const signers = Object.keys(files).filter((file) => files[file]!.includes('attestations/release-ready/v1'))
    expect(signers).toEqual(['promote.yml'])
    expect(readFileSync('scripts/release/ops.ts', 'utf8')).toContain("verified(digest, 'promote.yml'")
  })

  it('gives the jobs that only read job results no permission at all', () => {
    for (const name of ['image', 'images-ok']) expect(ci.jobs[name]!.permissions, name).toEqual({})
  })

  it('names every job that may write packages, and no default beyond reading contents', () => {
    const writers = Object.entries(workflows).flatMap(([file, workflow]) => {
      expect([{}, { contents: 'read' }], file).toContainEqual(workflow.permissions)
      return Object.entries(workflow.jobs)
        .filter(([, job]) => typeof job.permissions === 'string' || job.permissions?.['packages'] === 'write')
        .map(([name]) => `${file}:${name}`)
    })
    expect(writers.sort()).toEqual([
      'ci.yml:image-cache',
      'ci.yml:image-index',
      'ci.yml:image-publish',
      'promote.yml:promote'
    ])
  })

  it('keeps the runs of two commits on main apart', () => {
    expect(ci.concurrency?.group).toBe("ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}")
    expect(ci.jobs['image-index']!.concurrency).toEqual({
      group: 'aira-image-index',
      queue: 'max',
      'cancel-in-progress': false
    })
  })

  it('lets only the PR header job read pull requests', () => {
    const header = workflows['pr-header.yml']!
    expect(header.permissions).toEqual({ contents: 'read' })
    expect(header.jobs['pr-header']!.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' })
    expect(triggers(header)).toEqual(['pull_request'])
  })

  it('refreshes the graph once a day', () => {
    expect(workflows['graph.yml']!.on).toEqual({ schedule: [{ cron: '0 2 * * *' }], workflow_dispatch: null })
  })

  it('records the version beside every pinned action', () => {
    for (const text of Object.values(files)) {
      for (const line of text.split('\n').filter((entry) => /^\s*(- )?uses:/.test(entry))) {
        expect(line).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
      }
    }
  })

  it('accepts the unprivileged base fixture', () => {
    expect(violations(fixture())).toEqual([])
  })

  it.each([
    ['default-permissions', fixture({}, { permissions: undefined })],
    ['default-permissions', fixture({}, { permissions: { contents: 'write' } })],
    ['default-permissions', fixture({}, { permissions: 'write-all' })],
    ['pull_request_target', fixture({}, { on: ['pull_request_target'] })],
    ['workflow_run', fixture({}, { on: { workflow_run: {} } })],
    ['unpinned', fixture({ steps: [{ uses: 'actions/checkout@v7' }] })],
    ['unpinned', fixture({ uses: 'owner/repo/.github/workflows/x.yml@main' })],
    ['pr-write', fixture({ permissions: { contents: 'write' } })],
    ['pr-packages-write', fixture({ permissions: { packages: 'write' } })],
    ['pr-packages-write', fixture({ if: `${push} || always()`, permissions: { packages: 'write' } })],
    ['pr-packages-write', fixture({ if: `!(${push})`, permissions: { packages: 'write' } })],
    ['pr-runner', fixture({ 'runs-on': ['self-hosted', 'aira-dev2'] })],
    [
      'pr-runner',
      fixture({ 'runs-on': '${{ matrix.runner }}', strategy: { matrix: { include: [{ runner: 'self-hosted' }] } } })
    ],
    ['pr-environment', fixture({ environment: { name: 'production' } })],
    ['pr-secrets', fixture({ steps: [{ run: 'echo ${{ secrets.AIRA_NTFY_URL }}' }] })],
    ['pr-secrets', fixture({ if: "secrets.APP_KEY != ''" })],
    ['pr-secrets', fixture({ secrets: 'inherit' })],
    ['pr-needs-push-only', fixture({ needs: ['publish'] })],
    ['merge-call', fixture({ steps: [{ run: 'gh api --method PUT "repos/o/r/pulls/1/merge"' }] })],
    ['merge-call', fixture({ steps: [{ run: 'gh pr merge 1 --rebase' }] })],
    ['merge-call', fixture({ steps: [{ run: 'gh pr create --auto' }] })],
    ['graph-trigger', fixture({}, { on: { workflow_dispatch: {}, push: {} } }, 'graph.yml')],
    ['pr-signing', fixture({ permissions: { attestations: 'write' } })],
    ['pr-signing', fixture({ permissions: { 'id-token': 'write' } })],
    ['push-publishes', fixture({ steps: [{ run: 'gh release create v1.0.0' }] })],
    ['push-publishes', fixture({ steps: [{ run: 'gh api repos/o/r/releases -f tag_name=v1.0.0' }] })],
    ['push-publishes', fixture({ steps: [{ run: 'docker buildx imagetools create -t "$IMAGE:stable" "$SRC"' }] })],
    ['push-publishes', fixture({ steps: [{ run: 'bun scripts/release/run.ts publish' }] })],
    ['push-publishes', fixture({ steps: [{ uses: `googleapis/release-please-action@${'a'.repeat(40)}` }] })]
  ])('refuses a fixture that breaks %s', (rule, broken) => {
    expect(violations(broken).some((violation) => violation.endsWith(`: ${rule}`))).toBe(true)
  })
})

const sha = 'b'.repeat(40)
const digest = `sha256:${'c'.repeat(64)}`

/** Execute a real workflow shell step, with `git` and `docker` replaced by local fixtures. */
function runStep(job: string, name: string, overrides: Record<string, string>) {
  const step = ci.jobs[job]!.steps!.find((entry) => entry.name === name)
  expect(step?.run, `missing workflow step: ${name}`).toBeDefined()
  const dir = tmpDir('aira-workflow-test-')
  const calls = join(dir, 'calls')
  writeFileSync(calls, '')
  writeFileSync(
    join(dir, 'git'),
    `#!/bin/bash
printf 'git %s\\n' "$*" >> "$CALLS"
printf '%s' "\${OTHER_REFS:-}"
[[ "$HEAD_SHA" == unreachable ]] && exit 128
[[ -z "$HEAD_SHA" ]] || printf '%s\\trefs/heads/main\\n' "$HEAD_SHA"
`,
    { mode: 0o700 }
  )
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/bash
printf 'docker %s\\n' "$*" >> "$CALLS"
case "$1 $2 $3" in
  'buildx imagetools create' | 'logout ghcr.io ') ;;
  'buildx imagetools inspect') printf '"%s"\\n' "$EDGE_DIGEST" ;;
  *) exit 99 ;;
esac
`,
    { mode: 0o700 }
  )
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', step!.run!], {
    encoding: 'utf8',
    timeout: 5000,
    env: { PATH: `${dir}:${process.env['PATH']}`, CALLS: calls, ...overrides }
  })
  expect(result.error).toBeUndefined()
  return { exit: result.status, stdout: result.stdout, calls: readFileSync(calls, 'utf8') }
}

/** Run a step's whole script with every command it calls stubbed, and return the fixture runners it reached. */
function reachedFixtures(run: string): string[] {
  const dir = tmpDir('aira-workflow-test-')
  const calls = join(dir, 'calls')
  writeFileSync(calls, '')
  mkdirSync(join(dir, '.venv/bin'), { recursive: true })
  writeFileSync(join(dir, '.venv/bin/pytest'), '#!/bin/sh\n', { mode: 0o700 })
  const stubs = 'cp() { :; }; cd() { :; }; python3() { echo "$1" >> "$CALLS"; }\n'
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', stubs + run], {
    cwd: dir,
    env: { PATH: process.env['PATH'], CALLS: calls, RUNNER_TEMP: dir, GITHUB_WORKSPACE: dir },
    encoding: 'utf8'
  })
  expect(result.status, result.stderr).toBe(0)
  return readFileSync(calls, 'utf8').split('\n').filter(Boolean)
}

describe('pinned Hermes fixtures', () => {
  const steps = Object.values(ci.jobs).flatMap((job) => job.steps ?? [])

  it.each(['photo', 'agents'])('reaches the standalone %s fixture through its loop and condition', (kind) => {
    const runner = `tests/install/run_hermes_standalone_${kind}_fixture.py`
    const calling = steps.filter((step) => step.run?.includes(runner))
    const reaching = calling.filter((step) => reachedFixtures(step.run!).includes(runner))
    expect(reaching).not.toHaveLength(0)
    // The photo runner is also written into the older-version loop, where it never runs. main has it that way.
    if (kind === 'agents') expect(reaching).toHaveLength(calling.length)
  })
})

describe('image gate', () => {
  const gate = (overrides: Record<string, string>) =>
    runStep('image', 'Require every native image job', {
      GRAPH_ONLY: 'false',
      GRAPH_REFUSED: 'false',
      IMAGE_SCOPE_RESULT: 'success',
      IMAGE_BUILD_RESULT: 'success',
      QA_INSTALL_RESULT: 'success',
      QA_ATTACHMENTS_RESULT: 'success',
      QA_ROLLBACK_RESULT: 'success',
      IMAGE_PUBLISH_RESULT: 'success',
      IMAGE_INDEX_RESULT: 'success',
      EXPECTED_PUBLISH_RESULT: 'success',
      ...overrides
    })

  it('passes a pull request with publish and index skipped', () => {
    const skipped = { IMAGE_PUBLISH_RESULT: 'skipped', IMAGE_INDEX_RESULT: 'skipped' }
    expect(gate({ ...skipped, EXPECTED_PUBLISH_RESULT: 'skipped' }).exit).toBe(0)
  })

  const prOnly = { IMAGE_PUBLISH_RESULT: 'skipped', IMAGE_INDEX_RESULT: 'skipped', EXPECTED_PUBLISH_RESULT: 'skipped' }
  const shards = ['QA_INSTALL_RESULT', 'QA_ATTACHMENTS_RESULT', 'QA_ROLLBACK_RESULT']

  it.each(shards)('accepts a skipped %s on a pull request only with the graph decision', (shard) => {
    const skipped = { ...prOnly, [shard]: 'skipped' }
    expect(gate(skipped).exit).not.toBe(0)
    expect(gate({ ...skipped, GRAPH_ONLY: '' }).exit).not.toBe(0)
    expect(gate({ ...skipped, GRAPH_ONLY: 'true' }).exit).toBe(0)
    expect(gate({ ...prOnly, GRAPH_ONLY: 'true', [shard]: 'cancelled' }).exit).not.toBe(0)
    expect(gate({ ...prOnly, GRAPH_ONLY: 'true', [shard]: 'failure' }).exit).not.toBe(0)
  })

  it('fails a refused graph change after every native job ran', () => {
    const outcome = gate({ ...prOnly, GRAPH_REFUSED: 'true' })
    expect(outcome.exit).not.toBe(0)
    expect(outcome.stdout).toContain('The graph was not proved')
  })

  it('passes only the known decisions, over every combination', () => {
    const flags = ['true', 'false', '', 'other']
    const results = ['success', 'skipped', 'failure', 'cancelled']
    const cases = ['skipped', 'success'].flatMap((publish) =>
      flags.flatMap((only) =>
        flags.flatMap((refused) =>
          results.flatMap((a) => results.flatMap((b) => results.map((c) => ({ publish, only, refused, a, b, c }))))
        )
      )
    )
    const expected = cases.map(({ publish, only, refused, a, b, c }) => {
      const skippable = only === 'true' && refused === 'false' && publish === 'skipped'
      const passed = [a, b, c].every((result) => result === 'success' || (skippable && result === 'skipped'))
      return refused === 'false' && (only === 'true' || only === 'false') && passed ? 0 : 1
    })
    const step = ci.jobs['image']!.steps!.find((entry) => entry.name === 'Require every native image job')!
    const lines = cases.map(
      ({ publish, only, refused, a, b, c }) =>
        `(GRAPH_ONLY='${only}' GRAPH_REFUSED='${refused}' QA_INSTALL_RESULT=${a} QA_ATTACHMENTS_RESULT=${b} ` +
        `QA_ROLLBACK_RESULT=${c} IMAGE_PUBLISH_RESULT=${publish} IMAGE_INDEX_RESULT=${publish} ` +
        `EXPECTED_PUBLISH_RESULT=${publish}; gate) > /dev/null; echo $?`
    )
    const script = `gate() {\n${step.run}\n}\nIMAGE_SCOPE_RESULT=success IMAGE_BUILD_RESULT=success\n${lines.join('\n')}\n`
    const run = spawnSync('bash', ['-uo', 'pipefail'], { input: script, encoding: 'utf8', timeout: 30_000 })
    expect(run.status).toBe(0)
    expect(run.stdout.trim().split('\n').map(Number)).toEqual(expected)
  }, 30_000)

  it.each(['failure', 'cancelled', 'skipped'])('fails when image-scope finished as %s', (result) => {
    const outcome = gate({ ...prOnly, GRAPH_ONLY: 'true', IMAGE_SCOPE_RESULT: result })
    expect(outcome.exit).not.toBe(0)
    expect(outcome.stdout).toContain(`image-scope finished as ${result}`)
  })

  it.each(shards)('never accepts a skipped %s on a push to main', (shard) => {
    expect(gate({ [shard]: 'skipped' }).exit).not.toBe(0)
    expect(gate({ [shard]: 'skipped', GRAPH_ONLY: 'true' }).exit).not.toBe(0)
  })

  it('requires the index on a push to main', () => {
    expect(gate({}).exit).toBe(0)
    const result = gate({ IMAGE_INDEX_RESULT: 'skipped' })
    expect(result.exit).not.toBe(0)
    expect(result.stdout).toContain('image-index finished as skipped, expected success')
  })
})

describe('images-ok', () => {
  const gate = (result: string) => runStep('images-ok', 'Image build passed', { IMAGE_RESULT: result })

  it('always runs, and reads the result of the image job', () => {
    const job = ci.jobs['images-ok']!
    expect(job).toMatchObject({ needs: ['image'], if: 'always()' })
    expect(job.steps![0]).toMatchObject({ env: { IMAGE_RESULT: '${{ needs.image.result }}' } })
    expect(gate('success').exit).toBe(0)
  })

  it.each(['failure', 'cancelled', 'skipped', ''])('fails for the image result "%s"', (result) => {
    const outcome = gate(result)
    expect(outcome.exit).not.toBe(0)
    expect(outcome.stdout).toContain(`Image build finished as ${result}`)
  })
})

describe('image index', () => {
  it('verifies and publishes the one digest it read, even when the tag moves afterwards', () => {
    const step = ci.jobs['image-index']!.steps!.find((s) => s.name === 'Assemble only the exact tested native children')
    const dir = tmpDir('aira-index-test-')
    const file = (name: string) => join(dir, name)
    const script = (name: string, body: string) => writeFileSync(file(name), `#!/bin/bash\n${body}`, { mode: 0o700 })
    const [first, moved] = [digest, `sha256:${'d'.repeat(64)}`]
    const child = { manifestDigest: `sha256:${'1'.repeat(64)}`, configDigest: `sha256:${'2'.repeat(64)}` }
    script(
      'docker',
      `printf '%s\\n' "$*" >> '${file('calls')}'
image=ghcr.io/tolonglabs/aira
case "$*" in
  "buildx imagetools inspect $image:sha-"*Manifest.Digest*)
    if [[ -e '${file('read')}' ]]; then echo '"${moved}"'; else touch '${file('read')}'; echo '"${first}"'; fi ;;
  "buildx imagetools inspect $image@${child.manifestDigest} --raw")
    echo '{"schemaVersion":2,"config":{"digest":"${child.configDigest}"}}' ;;
  "buildx imagetools inspect $image@"*' --raw') echo "index $4" ;;
  'buildx imagetools create '* | 'logout '* | 'pull '*) ;;
  'image inspect --format {{.Id}} '*) echo '${first}' ;;
  'image inspect --format {{.Os}}/{{.Architecture}} '*) echo linux/amd64 ;;
  'image inspect --format {{json .RepoDigests}} '*) echo "[\\"$5\\"]" ;;
  *) exit 99 ;;
esac
`
    )
    // Stands in for the proof tool: it accepts only the raw index of the first digest.
    script(
      'python3',
      `if [[ "$*" == *--index* ]]; then grep -qx 'index ghcr.io/tolonglabs/aira@${first}' "\${@: -1}"
else echo '${JSON.stringify({ 'linux/amd64': child, 'linux/arm64': child })}'; fi
`
    )
    const run = () =>
      spawnSync('bash', ['-euo', 'pipefail', '-c', step!.run!], {
        encoding: 'utf8',
        timeout: 5000,
        env: { PATH: `${dir}:${process.env['PATH']}`, GITHUB_SHA: sha, RUNNER_TEMP: dir, GITHUB_OUTPUT: file('output') }
      })
    const result = run()
    expect(result.status).toBe(0)
    expect(readFileSync(file('output'), 'utf8')).toContain(`digest=${first}\n`)
    const reads = readFileSync(file('calls'), 'utf8')
      .split('\n')
      .filter((c) => /inspect|pull/.test(c) && c.includes(':sha-'))
    expect(reads).toHaveLength(1)
    // A tag that already names another index fails the proof and publishes nothing.
    writeFileSync(file('output'), '')
    expect(run().status).not.toBe(0)
    expect(readFileSync(file('output'), 'utf8')).not.toContain('digest=')
  })
})

describe('graph refresh exception', () => {
  const scope = ci.jobs['image-scope']!
  const checkouts = (job: Job) => job.steps!.filter((step) => step.uses?.startsWith('actions/checkout@'))
  const decide = scope.steps!.find((step) => step.name === 'Decide which native jobs may skip')!

  it('rebuilds at the default checkout path in both workflows', () => {
    for (const job of [scope, workflows['graph.yml']!.jobs['refresh']!]) {
      expect(checkouts(job)).toHaveLength(1)
      expect(Object.keys(checkouts(job)[0]!.with!)).not.toContain('path')
      expect(Object.keys(checkouts(job)[0]!.with!)).not.toContain('repository')
    }
  })

  it('takes the Graphify version from one file', () => {
    const file = 'scripts/ci/graphify-requirement.txt'
    expect(files['graph.yml']).toContain(`requirement="$(cat ${file})"`)
    expect(files['graph.yml']).toContain('pipx install "$requirement"')
    expect(readFileSync('scripts/ci/pr_scope.py', 'utf8')).toContain(`REQUIREMENT = "${file}"`)
    expect(`${files['graph.yml']}${files['ci.yml']}`).not.toContain('graphifyy')
  })

  const shards = ['qa-install', 'qa-attachments', 'qa-rollback']

  /** Evaluate a job's `if`. A missing output is the empty string, as GitHub reads it. */
  function runs(
    job: string,
    state: { cancelled: boolean; results: Record<string, string>; outputs: Record<string, string> }
  ) {
    const condition = ci.jobs[job]!.if ?? ''
    // Without a status function GitHub adds success(), and a failed image-scope would skip the job.
    expect(condition, job).toContain('!cancelled()')
    const expression = condition
      .replace(/^\$\{\{|\}\}$/g, '')
      .replace(/needs\.([\w-]+)\.result/g, (_, need) => `'${state.results[need]}'`)
      .replace(/needs\.image-scope\.outputs\.(\w+)/g, (_, name) => `'${state.outputs[name] ?? ''}'`)
      .replace(/cancelled\(\)/g, String(state.cancelled))
      .replace(/([!=])=/g, '$1==')
    return new Function(`return (${expression})`)() as boolean
  }

  it('skips a shard only on the full decision, over every combination', () => {
    expect(Object.keys(scope.outputs!).sort()).toEqual(['graph_only', 'graph_refused'])
    const results = ['success', 'failure', 'cancelled', 'skipped']
    const values = ['true', 'false', '', undefined]
    for (const cancelled of [false, true])
      for (const result of results)
        for (const only of values)
          for (const refused of values)
            for (const build of results) {
              const outputs: Record<string, string> = {}
              if (only !== undefined) outputs['graph_only'] = only
              if (refused !== undefined) outputs['graph_refused'] = refused
              const state = { cancelled, outputs, results: { 'image-scope': result, 'image-build': build } }
              const skip = result === 'success' && only === 'true' && refused === 'false'
              const label = JSON.stringify(state)
              expect(runs('image-build', state), label).toBe(!cancelled)
              expect(runs('qa-rollback', state), label).toBe(!cancelled && !skip)
              for (const shard of ['qa-install', 'qa-attachments']) {
                expect(runs(shard, state), label).toBe(!cancelled && build === 'success' && !skip)
              }
            }
  })

  it('publishes nothing unless the scope, the build and every shard succeeded', () => {
    const needs = (job: string) => [ci.jobs[job]!.needs ?? []].flat()
    expect(needs('image-publish')).toEqual(expect.arrayContaining(['image-scope', 'image-build', ...shards]))
    expect(needs('image-cache')).toEqual(expect.arrayContaining(['image-scope', 'image-build']))
    expect(needs('image-index')).toEqual(['image-publish'])
    for (const job of ['image-publish', 'image-cache', 'image-index']) {
      expect(ci.jobs[job]!.if, job).not.toMatch(/always|cancelled|failure|success/)
    }
  })

  it('refuses a head that cannot be fetched, without trying a proof', () => {
    const dir = tmpDir('aira-fetch-test-')
    const file = (name: string) => join(dir, name)
    mkdirSync(file('scripts/ci'), { recursive: true })
    writeFileSync(file('scripts/ci/pr_scope.py'), '')
    writeFileSync(file('git'), '#!/bin/sh\nexit 128\n', { mode: 0o700 })
    writeFileSync(file('python3'), `#!/bin/sh\ntouch '${file('proof')}'\n`, { mode: 0o700 })
    const env = {
      PATH: `${dir}:${process.env['PATH']}`,
      EVENT_NAME: 'pull_request',
      HEAD_SHA: sha,
      GITHUB_OUTPUT: file('output'),
      GITHUB_STEP_SUMMARY: file('summary')
    }
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', decide.run!], { cwd: dir, env, timeout: 5000 })
    expect(result.status).toBe(0)
    expect(readFileSync(file('output'), 'utf8')).toBe('graph_only=false\ngraph_refused=true\n')
    expect(readFileSync(file('summary'), 'utf8')).toContain('fetch')
    expect(existsSync(file('proof'))).toBe(false)
  })

  it("runs the base commit's copy of the script", () => {
    expect(checkouts(scope)[0]).toMatchObject({
      if: "github.event_name == 'pull_request'",
      with: {
        ref: expect.stringContaining('github.event.pull_request.base.sha'),
        'fetch-depth': 0,
        'persist-credentials': false
      }
    })
    expect(decide.run).toContain('python3 -I scripts/ci/pr_scope.py')
    expect(decide.run).not.toMatch(/\$\{\{|git (checkout|switch|reset|merge)/)
  })

  it.each(['push', 'pull_request'])('grants no skip on %s without a script in the checkout', (event) => {
    const dir = tmpDir('aira-scope-test-')
    const output = join(dir, 'output')
    const env = { ...process.env, EVENT_NAME: event, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '/dev/null' }
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', decide.run!], { cwd: dir, env, timeout: 5000 })
    expect(result.status).toBe(0)
    expect(readFileSync(output, 'utf8')).toBe('graph_only=false\ngraph_refused=false\n')
  })
})

describe('edge tag', () => {
  const move = (overrides: Record<string, string> = {}) =>
    runStep('image-index', 'Move edge only while this commit is the head of main', {
      GITHUB_SHA: sha,
      HEAD_SHA: sha,
      DIGEST: digest,
      EDGE_DIGEST: digest,
      REMOTE: 'https://github.com/TolongLabs/AIRA.git',
      ...overrides
    })

  it('writes edge once by the verified digest and reads it back', () => {
    const result = move()
    expect(result.exit).toBe(0)
    const image = 'ghcr.io/tolonglabs/aira'
    expect(result.calls).toContain('git ls-remote https://github.com/TolongLabs/AIRA.git refs/heads/main')
    expect(result.calls.match(/imagetools create/g)).toHaveLength(1)
    expect(result.calls).toContain(`create --prefer-index=false -t ${image}:edge ${image}@${digest}`)
    expect(result.calls).toContain(`inspect ${image}:edge`)
    expect(move({ EDGE_DIGEST: `sha256:${'d'.repeat(64)}` }).exit).not.toBe(0)
  })

  it('reads only the exact ref of main', () => {
    const other = `${'a'.repeat(40)}\trefs/heads/x/refs/heads/main\n${'a'.repeat(40)}\trefs/heads/main\u2028/refs/heads/main\n`
    expect(move({ OTHER_REFS: other }).calls).toContain('imagetools create')
    const without = move({ OTHER_REFS: other, HEAD_SHA: '' })
    expect(without.exit).not.toBe(0)
    expect(without.calls).not.toContain('docker')
  })

  it('leaves edge alone and passes when a later commit is the head', () => {
    const result = move({ HEAD_SHA: 'a'.repeat(40) })
    expect(result.exit).toBe(0)
    expect(result.stdout).toContain('edge was not moved')
    expect(result.calls).not.toContain('docker')
  })

  it.each([
    ['prefix-only', sha.slice(0, 7), 'Cannot resolve'],
    ['missing', '', 'Cannot resolve'],
    ['unreachable', 'unreachable', 'Cannot resolve']
  ])('refuses a %s head without writing', (_, head, message) => {
    const result = move({ HEAD_SHA: head })
    expect(result.exit).not.toBe(0)
    expect(result.stdout).toContain('::error::')
    expect(result.stdout).toContain(message)
    expect(result.calls).not.toContain('docker')
  })
})

// A failed command must never read as an answer (docs/trd/deployment.md#workflow-privileges).
describe('failed commands in the image and graph workflows', () => {
  const steps = ['ci.yml', 'graph.yml'].flatMap((file) =>
    Object.entries(workflows[file]!.jobs).flatMap(([name, job]) =>
      (job.steps ?? []).filter((step) => step.run).map((step) => ({ where: `${file}:${name}`, job, file, step }))
    )
  )

  it('fails a pipe in every step', () => {
    for (const { where, file, job, step } of steps) {
      const shell = step.shell ?? job.defaults?.run?.shell ?? workflows[file]!.defaults?.run?.shell
      // GitHub adds pipefail only for an explicit `bash`.
      expect(shell, where).toBe('bash')
    }
  })

  it('keeps the status of every command substitution, by assigning it', () => {
    for (const { where, step } of steps) {
      for (const match of step.run!.matchAll(/\$\((?!\()/g)) {
        expect(step.run!.slice(0, match.index), `${where}: ${step.name}`).toMatch(/[A-Za-z_]\w*="?$/)
      }
    }
  })
})

describe('graph pull request step', () => {
  const step = workflows['graph.yml']!.jobs['refresh']!.steps!.find((s) => s.name === 'Publish the graph pull request')!
  const [base, tree, old] = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)]

  function publish(overrides: Record<string, string> = {}) {
    const dir = tmpDir('aira-publish-test-')
    const file = (name: string) => join(dir, name)
    const tool = (name: string, body: string) => writeFileSync(file(name), `#!/bin/bash\n${body}`, { mode: 0o700 })
    writeFileSync(file('calls'), '')
    tool(
      'git',
      `case "$*" in
  'rev-parse HEAD^') echo ${base} ;;
  'rev-parse HEAD^{tree}') echo ${tree} ;;
  'ls-remote '*) [[ -z "$FAIL_REMOTE" ]] || exit 128; printf '%b' "$REFS" ;;
  *) echo "git $*" >> '${file('calls')}' ;;
esac
`
    )
    tool(
      'gh',
      `echo "gh $*" >> '${file('calls')}'
case "$*" in
  *'/git/commits/'*) echo stale ;;
  *'--method GET'*) [[ -z "$FAIL_LIST" ]] || exit 1; printf '%s' "$PR" ;;
  *) echo url ;;
esac
`
    )
    const jq = spawnSync('bash', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim()
    tool('jq', `if [[ -n "$COMPARE" && "$*" == *'--arg title'* ]]; then exit "$COMPARE"; fi\nexec '${jq}' "$@"\n`)
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run!], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        PATH: `${dir}:${process.env['PATH']}`,
        GRAPH_BRANCH: 'automation/graph',
        GRAPH_TITLE: 'chore(graph): refresh',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_REPOSITORY_OWNER: 'o',
        REFS: `${base}\\trefs/heads/main\\n${old}\\trefs/heads/automation/graph\\n`,
        PR: '{"number":7,"title":"old","body":"old"}',
        FAIL_REMOTE: '',
        FAIL_LIST: '',
        COMPARE: '',
        ...overrides
      }
    })
    return { exit: result.status, stdout: result.stdout, calls: readFileSync(file('calls'), 'utf8') }
  }

  it('updates a pull request whose text differs, and creates a missing one', () => {
    const update = publish()
    expect(update.exit).toBe(0)
    expect(update.calls).toContain('--method PATCH repos/o/r/pulls/7')
    expect(update.calls).toContain(`--force-with-lease=refs/heads/automation/graph:${old}`)
    expect(publish({ PR: '' }).calls).toContain('--method POST')
    const same = publish({ COMPARE: '0' })
    expect(same.exit).toBe(0)
    expect(same.calls).not.toMatch(/PATCH|POST/)
  })

  it.each([
    ['the comparison fails', { COMPARE: '5' }],
    ['the comparison gives no output', { COMPARE: '4' }],
    ['the listing fails', { FAIL_LIST: '1' }],
    ['the pull request has no number', { PR: '{"title":"old"}' }],
    ['the remote cannot be read', { FAIL_REMOTE: '1' }],
    ['the remote names no main', { REFS: '' }]
  ])('stops without writing to a pull request when %s', (_, overrides) => {
    const result = publish(overrides)
    expect(result.exit).not.toBe(0)
    expect(result.calls).not.toMatch(/PATCH|POST/)
  })

  it('reads only the exact refs', () => {
    const lure = `${old}\\trefs/heads/x/refs/heads/main\\n${old}\\trefs/heads/main\u2028/refs/heads/main\\n`
    const result = publish({ REFS: `${lure}${base}\\trefs/heads/main\\n` })
    expect(result.exit).toBe(0)
    expect(result.calls).toContain('--force-with-lease=refs/heads/automation/graph: ')
  })
})

/** A GitHub expression, without a literal that reads as a template. */
const expression = (value: string) => `\${{ ${value} }}`

describe('qa-deploy', () => {
  const job = () => ci.jobs['qa-deploy']!
  const step = (start: string) => job().steps!.find((entry) => entry.name?.startsWith(start))!
  const required = [
    'upgrade',
    'bad-candidate',
    'fails-after-switch',
    'killed-switch',
    'killed-paused',
    'open-work',
    'failed-unit',
    'site-down',
    'epoch',
    'dies-after-migration',
    'updater-tick'
  ]
  const baseline = `sha256:${'d'.repeat(64)}`

  it('rehearses the index of a push to main on a hosted runner, read-only and in bounded time', () => {
    expect(job()).toMatchObject({
      needs: ['check', 'site', 'scan', 'image', 'image-index'],
      if: "github.event_name == 'push' && github.ref == 'refs/heads/main'",
      'runs-on': 'ubuntu-24.04',
      'timeout-minutes': 45,
      permissions: { contents: 'read' }
    })
    expect(step('Rehearse from')).toMatchObject({
      name: `Rehearse from ${expression('steps.baseline.outputs.version')} ${expression('steps.baseline.outputs.digest')}`,
      env: {
        INDEX_DIGEST: expression('needs.image-index.outputs.digest'),
        BASELINE_VERSION: expression('steps.baseline.outputs.version'),
        BASELINE_DIGEST: expression('steps.baseline.outputs.digest'),
        CASES: required.join()
      }
    })
  })

  /** Runs the rehearsal step with a `bun` that records its arguments and writes `report`. */
  function rehearse(report: object, exit = 0) {
    const dir = tmpDir('aira-qa-deploy-test-')
    writeFileSync(join(dir, 'report'), JSON.stringify(report))
    writeFileSync(
      join(dir, 'bun'),
      `#!/bin/bash\nprintf '%s\\n' "$@" > "$RUNNER_TEMP/args"\ncp "$RUNNER_TEMP/report" "\${@: -1}"\nexit ${exit}\n`,
      { mode: 0o700 }
    )
    const env = {
      PATH: `${dir}:${process.env['PATH']}`,
      RUNNER_TEMP: dir,
      INDEX_DIGEST: digest,
      BASELINE_VERSION: '1.9.0',
      BASELINE_DIGEST: baseline,
      CASES: required.join()
    }
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', step('Rehearse from').run!], { env, timeout: 5000 })
    const args = existsSync(join(dir, 'args')) ? readFileSync(join(dir, 'args'), 'utf8').trim().split('\n') : []
    return { exit: result.status, args }
  }

  const row = (name: string, result = 'pass') => ({ case: name, result, observed: '' })
  const complete = { schemaVersion: 2, candidate: digest, baseline, rows: required.map((name) => row(name)) }

  it('calls the rehearsal with both digests and every required case', () => {
    const outcome = rehearse(complete)
    expect(outcome.exit).toBe(0)
    expect(outcome.args.slice(0, -1)).toEqual([
      'tests/install/host-upgrade.ts',
      '--candidate',
      `ghcr.io/tolonglabs/aira@${digest}`,
      '--baseline',
      `ghcr.io/tolonglabs/aira@${baseline}`,
      '--baseline-version',
      '1.9.0',
      '--require',
      required.join(),
      // Together, the cases start the core too slowly on a GitHub machine, and the deploy then refuses it.
      '--lanes',
      '1',
      '--report'
    ])
  })

  it.each<[string, object, number?]>([
    ['a required case did not run', { ...complete, rows: complete.rows.slice(1) }],
    ['a case failed', { ...complete, rows: [...complete.rows, row('agents-on', 'fail')] }],
    ['another candidate ran', { ...complete, candidate: baseline }],
    ['another baseline ran', { ...complete, baseline: digest }],
    ['the report has another shape', { rows: complete.rows }],
    ['the script failed', complete, 1]
  ])('fails when %s', (_, report, exit) => {
    expect(rehearse(report, exit).exit).not.toBe(0)
  })

  function name(record: object, tag = 'v1.9.0') {
    const dir = tmpDir('aira-baseline-test-')
    writeFileSync(join(dir, 'record'), JSON.stringify(record))
    writeFileSync(
      join(dir, 'gh'),
      `#!/bin/bash
case "$1 $2" in
  'release view') echo '${tag}' ;;
  'release download') cp "$RUNNER_TEMP/record" "\${@: -1}" ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o700 }
    )
    const env = {
      PATH: `${dir}:${process.env['PATH']}`,
      RUNNER_TEMP: dir,
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_OUTPUT: join(dir, 'output')
    }
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', step('Name the baseline').run!], { env, timeout: 5000 })
    const output = existsSync(env.GITHUB_OUTPUT) ? readFileSync(env.GITHUB_OUTPUT, 'utf8') : ''
    return { exit: result.status, output }
  }

  it('takes the baseline from the record of the latest published release', () => {
    expect(name({ version: '1.9.0', digest: baseline })).toEqual({
      exit: 0,
      output: `version=1.9.0\ndigest=${baseline}\n`
    })
    expect(name({ version: '1.8.0', digest: baseline }).exit).not.toBe(0)
    expect(name({ version: '1.9.0' }).exit).not.toBe(0)
    expect(name({ version: '1.9.0', digest: 'stable' }).exit).not.toBe(0)
  })
})
