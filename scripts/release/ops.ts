/** The real `Ops`: `gh`, `git` and `docker buildx imagetools`, without a shell and with a timeout on every call. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ASSET, BUDGET, IMAGE, type Ops, REPO } from './promote.js'

export type Exec = (file: string, args: string[], options: { timeout: number; input?: string }) => string

const run: Exec = (file, args, { timeout, input }) =>
  execFileSync(file, args, {
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 32 * 1024 * 1024,
    input: input ?? '',
    stdio: ['pipe', 'pipe', 'pipe']
  })

const failure = (error: unknown) =>
  `${(error as { stderr?: unknown }).stderr ?? ''}\n${error instanceof Error ? error.message : error}`

export function realOps(deadline: number, exec: Exec = run, now: () => number = Date.now): Ops {
  const call = (file: string, args: string[], cap = BUDGET.readTimeoutMs, input?: string) => {
    const left = deadline - now()
    if (left <= 0) throw new Error('The promotion deadline has passed')
    return exec(file, args, { timeout: Math.min(cap, left), ...(input === undefined ? {} : { input }) })
  }
  const write = (file: string, args: string[], input?: string) => call(file, args, BUDGET.writeTimeoutMs, input)
  const api = (path: string, ...flags: string[]) => JSON.parse(call('gh', ['api', ...flags, `repos/${REPO}/${path}`]))
  /** `null` only for a clear 404; every other failure is unreadable and throws. */
  const found = (path: string) => {
    try {
      return api(path)
    } catch (error) {
      if (/\(HTTP 404\)/.test(failure(error))) return null
      throw error
    }
  }
  const inspect = (ref: string, ...flags: string[]) =>
    call('docker', ['buildx', 'imagetools', 'inspect', ref, ...flags])
  const verified = (digest: string, workflow: string, extra: string[]) => {
    const output = call('gh', [
      'attestation',
      'verify',
      `oci://${IMAGE}@${digest}`,
      '--repo',
      REPO,
      '--signer-workflow',
      `${REPO}/.github/workflows/${workflow}`,
      '--source-ref',
      'refs/heads/main',
      ...extra,
      '--format',
      'json'
    ])
    const results = JSON.parse(output) as { verificationResult: { statement: { predicate: unknown } } }[]
    if (!Array.isArray(results) || !results.length) throw new Error(`No verified attestation for ${digest}`)
    return results.map((result) => result.verificationResult.statement.predicate)
  }

  return {
    now,
    sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    readFile: (commit, path) => call('git', ['show', `${commit}:${path}`]),
    tree: (commit) => call('git', ['rev-parse', '--verify', `${commit}^{tree}`]).trim(),
    mainHead: () => api('git/ref/heads/main').object.sha,
    onMain: (commit) => ['ahead', 'identical'].includes(api(`compare/${commit}...main?per_page=1`).status),
    tagCommit(tag) {
      const refs = api(`git/matching-refs/tags/${tag}`) as { ref: string; object: { type: string; sha: string } }[]
      let object = refs.find((entry) => entry.ref === `refs/tags/${tag}`)?.object
      while (object?.type === 'tag') object = api(`git/tags/${object.sha}`).object
      return object?.sha ?? null
    },
    releases() {
      const pages = api('releases?per_page=100', '--paginate', '--slurp') as any[][]
      return pages.flat().map((release) => ({
        tag: release.tag_name,
        draft: release.draft,
        prerelease: release.prerelease,
        body: release.body ?? '',
        assets: release.assets.map((asset: { name: string }) => asset.name)
      }))
    },
    latestTag: () => found('releases/latest')?.tag_name ?? null,
    ciRuns: (commit) =>
      api(`actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${commit}&per_page=100`).workflow_runs.map(
        (entry: any) => ({
          id: entry.id,
          headSha: entry.head_sha,
          headBranch: entry.head_branch,
          event: entry.event,
          status: entry.status,
          conclusion: entry.conclusion
        })
      ),
    ciJobs: (id) => api(`actions/runs/${id}/jobs?filter=latest&per_page=100`).jobs,
    createRelease({ tag, commit, tagExists, notes }) {
      const at = tagExists ? ['--verify-tag'] : ['--target', commit]
      const args = ['release', 'create', tag, '--repo', REPO, '--title', tag, '--notes-file', '-', '--latest', ...at]
      write('gh', args, notes)
    },
    readAsset: (tag) => call('gh', ['release', 'download', tag, '--repo', REPO, '--pattern', ASSET, '--output', '-']),
    uploadAsset(tag, content) {
      const directory = mkdtempSync(join(tmpdir(), 'aira-record-'))
      try {
        writeFileSync(join(directory, ASSET), content)
        write('gh', ['release', 'upload', tag, join(directory, ASSET), '--repo', REPO])
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
    imageDigest(tag) {
      try {
        return JSON.parse(inspect(`${IMAGE}:${tag}`, '--format', '{{json .Manifest.Digest}}'))
      } catch (error) {
        if (/(: not found|manifest unknown)\s*$/m.test(failure(error))) return null
        throw error
      }
    },
    imageIndex: (digest) => JSON.parse(inspect(`${IMAGE}@${digest}`, '--raw')),
    tagImage(tag, digest) {
      const args = ['buildx', 'imagetools', 'create', '--prefer-index=false', '-t', `${IMAGE}:${tag}`]
      write('docker', [...args, `${IMAGE}@${digest}`])
    },
    verifyProvenance(digest, commit) {
      verified(digest, 'ci.yml', ['--source-digest', commit])
    },
    records(type, digest) {
      // `gh attestation verify` cannot tell "none" from "unreadable", so the list is asked first.
      const listed = found(`attestations/${digest}?predicate_type=${encodeURIComponent(type)}&per_page=30`)
      if (!listed?.attestations?.length) return []
      return verified(digest, 'promote.yml', ['--predicate-type', type])
    },
    pulls: (commit) =>
      (api(`commits/${commit}/pulls?per_page=100`) as any[]).map((pull) => ({
        number: pull.number,
        merged: Boolean(pull.merged_at),
        base: pull.base.ref,
        head: pull.head.ref,
        author: pull.user?.login ?? '',
        labels: pull.labels.map((label: { name: string }) => label.name)
      })),
    // One label at a time, so every other label stays.
    addLabel(pull, label) {
      write('gh', ['api', '--method', 'POST', `repos/${REPO}/issues/${pull}/labels`, '-f', `labels[]=${label}`])
    },
    removeLabel(pull, label) {
      const path = `repos/${REPO}/issues/${pull}/labels/${encodeURIComponent(label)}`
      write('gh', ['api', '--method', 'DELETE', path])
    }
  }
}
