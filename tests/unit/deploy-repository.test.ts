import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { tmpDir } from '../support/tmp.js'

// The workflow of the private deploy repository (docs/trd/deployment.md#deploy-repository).
const text = readFileSync('deploy/deploy-repository/deploy.yml', 'utf8')
const workflow = parse(text)
const { verify, deploy } = workflow.jobs
const publicDeploy = parse(readFileSync('.github/workflows/ci.yml', 'utf8')).jobs.deploy

const commit = 'a'.repeat(40)
const digest = `sha256:${'b'.repeat(64)}`
const green = ['check', 'site', 'scan', 'image', 'image-index'].map((name) => ({ name, conclusion: 'success' }))
const run = {
  id: 9,
  head_sha: commit,
  head_branch: 'main',
  event: 'push',
  head_repository: { full_name: 'TolongLabs/AIRA' }
}

const index = {
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: ['amd64', 'arm64'].map((architecture) => ({ platform: { os: 'linux', architecture } }))
}

function prove(change: Record<string, unknown> = {}, script: string = verify.steps[0].run) {
  const dir = tmpDir('aira-deploy-repository-')
  const tool = (name: string, body: string) => writeFileSync(join(dir, name), `#!/bin/bash\n${body}`, { mode: 0o700 })
  tool('git', `[[ -z "$NO_REMOTE" ]] || exit 128; printf '%s\\trefs/heads/main\\n' "$HEAD_SHA"\n`)
  tool('docker', `printf '%s' "$MANIFEST"\n`)
  tool(
    'gh',
    `echo "$*" >> '${join(dir, 'calls')}'
case "$*" in
  *ci.yml/runs*) printf '%s' "$RUNS" ;;
  *runs/9/jobs*) printf '%s' "$JOBS" ;;
  'attestation verify '*) exit "$ATTESTED" ;;
  *) exit 1 ;;
esac
`
  )
  writeFileSync(join(dir, 'calls'), '')
  const { runs = [run], jobs = green, manifest = index, ...env } = change
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      PATH: `${dir}:${process.env['PATH']}`,
      COMMIT: commit,
      DIGEST: digest,
      HEAD_SHA: commit,
      NO_REMOTE: '',
      ATTESTED: '0',
      RUNS: JSON.stringify({ workflow_runs: runs }),
      MANIFEST: JSON.stringify(manifest),
      JOBS: JSON.stringify([{ jobs }]),
      ...(env as Record<string, string>)
    }
  })
  return { exit: result.status, calls: readFileSync(join(dir, 'calls'), 'utf8') }
}

describe('deploy repository workflow', () => {
  it('starts only by request and reads only', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(workflow.concurrency).toEqual({ group: 'aira-deploy', 'cancel-in-progress': false })
    for (const job of [verify, deploy])
      for (const step of job.steps) if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/)
  })

  it('reaches the host only after the proof, which runs elsewhere', () => {
    expect(verify['runs-on']).toBe('ubuntu-24.04')
    expect(deploy.needs).toEqual(['verify'])
    expect(deploy.if).toBeUndefined()
    expect(deploy['runs-on']).toEqual(['self-hosted', 'aira-dev2'])
    expect(deploy.steps[1].with).toMatchObject({ repository: 'TolongLabs/AIRA', ref: '${{ inputs.commit }}' })
  })

  it('checks the head of main again on the host, before any code of the commit arrives', () => {
    const first = deploy.steps[0]
    expect(first.uses).toBeUndefined()
    expect(prove({}, first.run).exit).toBe(0)
    expect(prove({ HEAD_SHA: 'c'.repeat(40) }, first.run).exit).not.toBe(0)
    expect(prove({ NO_REMOTE: '1' }, first.run).exit).not.toBe(0)
  })

  it('names the commit and the image in the run, so a green run proves which deploy it was', () => {
    expect(workflow['run-name']).toBe('deploy ${{ inputs.commit }} ${{ inputs.digest }} ${{ inputs.request }}')
  })

  it('never puts an input into a script', () => {
    for (const job of [verify, deploy]) for (const step of job.steps) expect(step.run ?? '').not.toContain('${{')
  })

  it('runs the same host commands as the direct path', () => {
    const host = (job: { steps: { run?: string }[] }) =>
      job.steps
        .flatMap((step) => (step.run && !step.run.includes('request-deploy.ts') ? [step.run] : []))
        .join('\n')
        .replaceAll('GITHUB_SHA', 'COMMIT')
        .replaceAll('INDEX_DIGEST', 'DIGEST')
    expect(host({ steps: deploy.steps.slice(1) })).toBe(host(publicDeploy))
  })

  it('accepts the proved head of main', () => {
    const result = prove()
    expect(result.exit).toBe(0)
    expect(result.calls).toContain(`oci://ghcr.io/tolonglabs/aira@${digest}`)
    expect(result.calls).toContain(`--source-digest ${commit}`)
    expect(result.calls).toContain('--source-ref refs/heads/main')
  })

  it.each<[string, Record<string, unknown>]>([
    ['a short commit', { COMMIT: 'abc' }],
    ['a tag for a digest', { DIGEST: 'sha-abcdefa' }],
    ['a commit that is not the head', { HEAD_SHA: 'c'.repeat(40) }],
    ['an unreadable head', { NO_REMOTE: '1' }],
    ['a commit without a run', { runs: [] }],
    ['a run of another branch', { runs: [{ ...run, head_branch: 'x' }] }],
    ['a run of a pull request', { runs: [{ ...run, event: 'pull_request' }] }],
    ['a run of a fork', { runs: [{ ...run, head_repository: { full_name: 'x/AIRA' } }] }],
    ['a failed check', { jobs: [{ name: 'check', conclusion: 'failure' }, ...green.slice(1)] }],
    ['a check that still runs', { jobs: [{ name: 'check', conclusion: null }, ...green.slice(1)] }],
    ['a missing check', { jobs: green.slice(1) }],
    ['a name that two jobs share', { jobs: [...green, green[0]] }],
    ['one child instead of the index', { manifest: { mediaType: 'application/vnd.oci.image.manifest.v1+json' } }],
    ['an index without arm64', { manifest: { ...index, manifests: index.manifests.slice(0, 1) } }],
    ['an image of unproved origin', { ATTESTED: '1' }]
  ])('refuses %s', (_, change) => {
    expect(prove(change).exit).not.toBe(0)
  })
})
