/** The real `Ops`: `gh`, `git` and `docker buildx imagetools`, without a shell and with a timeout on every call. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { ASSET, BUDGET, IMAGE, type Ops, REPO, TransportError, WriteRejected } from './promote.js'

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

const stderrOf = (error: unknown) => String((error as { stderr?: unknown }).stderr ?? '').trim()

/** The whole answer of `gh` for a 401 or a 403. Its one request is the destination. */
const GH_REFUSAL = /^(gh: .*\(HTTP (401|403)\)|HTTP (401|403): .*)$/

/** The whole answer of `docker buildx` for a 401 or a 403 on the manifest of one tag. */
const pushRefusal = (tag: string) => {
  const url = `https://ghcr.io/v2/${IMAGE.slice('ghcr.io/'.length)}/manifests/${tag}`.replace(/\./g, '\\.')
  return new RegExp(`^ERROR: .*unexpected status from PUT request to ${url}: (401 Unauthorized|403 Forbidden)$`)
}

/**
 * A write was refused only when the answer is one line with one status, a 401 or a 403 for that destination.
 * Anything else, or anything more, has an unknown result, which a read resolves.
 */
function refused(refusal: RegExp, error: unknown) {
  const { code, signal } = error as { code?: unknown; signal?: unknown }
  if (code === 'ETIMEDOUT' || signal) return false
  const stderr = stderrOf(error)
  // Any second number outside a URL that could be a status makes it unknown, however it is written.
  const statuses = stderr.replace(/https?:\S+/g, '').match(/(?<!\d)[1-5]\d\d(?!\d)/g)
  return !stderr.includes('\n') && statuses?.length === 1 && refusal.test(stderr)
}

/** `gh` accepts no higher `--limit`. A list this long may be cut short. */
const RECORD_LIMIT = 1000

// The shapes of every answer that a decision rests on. Extra fields are ignored; anything missing or odd throws.
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const digestShape = z.string().regex(/^sha256:[0-9a-f]{64}$/)
const count = z.number().int().positive()
const text = z.string().min(1)
const gitObject = z.object({ type: z.enum(['commit', 'tag']), sha })
const headRef = z.object({ object: z.object({ type: z.literal('commit'), sha }) })
const comparison = z.object({ status: z.enum(['ahead', 'behind', 'identical', 'diverged']) })
const tagRefs = z.array(z.object({ ref: text, object: gitObject }))
const releaseShape = z.object({
  tag_name: text,
  draft: z.boolean(),
  prerelease: z.boolean(),
  body: z.string().nullable(),
  assets: z.array(z.object({ name: text }))
})
const releasePages = z.array(z.array(releaseShape)).min(1)
const runPages = z
  .array(
    z.object({
      total_count: z.number().int().nonnegative(),
      workflow_runs: z.array(
        z.object({
          id: count,
          run_attempt: count,
          path: text,
          head_sha: sha,
          head_branch: z.string().nullable(),
          event: text,
          status: text,
          conclusion: z.string().nullable()
        })
      )
    })
  )
  .min(1)
const time = z.iso.datetime({ offset: true }).nullable()
const jobPages = z
  .array(
    z.object({
      total_count: z.number().int().nonnegative(),
      jobs: z.array(
        z.object({
          name: text,
          run_id: count,
          head_sha: sha,
          run_attempt: count,
          conclusion: z.string().nullable(),
          started_at: time,
          completed_at: time
        })
      )
    })
  )
  .min(1)
const attestationPages = z.array(z.object({ attestations: z.array(z.record(z.string(), z.unknown())) })).min(1)
const verifications = z
  .array(z.object({ verificationResult: z.object({ statement: z.object({ predicate: z.looseObject({}) }) }) }))
  .min(1)
const provenance = z.object({
  runDetails: z.object({
    metadata: z.object({
      invocationId: z.string().regex(new RegExp(`^https://github\\.com/${REPO}/actions/runs/\\d+/attempts/\\d+$`))
    })
  })
})
const imageIndexShape = z.object({
  mediaType: text,
  manifests: z.array(z.object({ digest: digestShape, platform: z.object({ os: text, architecture: text }) }))
})
const pullShapes = z.array(
  z.object({
    number: count,
    merged_at: z.string().nullable(),
    merge_commit_sha: sha.nullable(),
    base: z.object({ ref: text }),
    head: z.object({ ref: text }),
    user: z.object({ login: text }).nullable(),
    labels: z.array(z.object({ name: text }))
  })
)

const millis = (value: string | null) => (value === null ? null : Date.parse(value))

/** Every page of a counted list, or nothing: a shorter list than GitHub counted stops the job. */
function complete<T>(total: number, entries: T[]) {
  if (entries.length !== total) throw new Error(`GitHub returned an incomplete list: ${entries.length} of ${total}`)
  return entries
}

export function realOps(deadline: number, exec: Exec = run, now: () => number = Date.now): Ops {
  const call = (file: string, args: string[], cap = BUDGET.readTimeoutMs, input?: string) => {
    const left = deadline - now()
    if (left <= 0) throw new TransportError('The promotion deadline has passed')
    try {
      return exec(file, args, { timeout: Math.min(cap, left), ...(input === undefined ? {} : { input }) })
    } catch (error) {
      const { message, stderr, code, signal } = error as Error & Record<string, unknown>
      throw Object.assign(new TransportError(message), { stderr, code, signal })
    }
  }
  const write = (file: string, args: string[], refusal = GH_REFUSAL, input?: string) => {
    try {
      call(file, args, BUDGET.writeTimeoutMs, input)
    } catch (error) {
      if (refused(refusal, error)) throw new WriteRejected(failure(error))
      throw error
    }
  }
  const api = (path: string, ...flags: string[]) => JSON.parse(call('gh', ['api', ...flags, `repos/${REPO}/${path}`]))
  /** `undefined` only for gh's own 404; every other failure is unreadable and throws. A `null` answer is not absent. */
  const found = (path: string, ...flags: string[]): unknown => {
    try {
      return api(path, ...flags)
    } catch (error) {
      if (stderrOf(error) === 'gh: Not Found (HTTP 404)') return undefined
      throw error
    }
  }
  const inspect = (ref: string, ...flags: string[]) =>
    call('docker', ['buildx', 'imagetools', 'inspect', ref, ...flags])
  /** How many attestations of one type exist, from every page of the list; it stops when `gh` could cut them off. */
  const attestationCount = (type: string, digest: string) => {
    const query = `predicate_type=${encodeURIComponent(type)}&per_page=100`
    const listed = found(`attestations/${digest}?${query}`, '--paginate', '--slurp')
    if (listed === undefined) return 0
    const total = attestationPages.parse(listed).reduce((sum, page) => sum + page.attestations.length, 0)
    if (total >= RECORD_LIMIT) throw new Error(`records_truncated: ${digest} has ${total} or more attestations`)
    return total
  }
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
      '--limit',
      String(RECORD_LIMIT),
      '--format',
      'json'
    ])
    const results = verifications.safeParse(JSON.parse(output))
    if (!results.success) throw new Error(`No verified attestation for ${digest}`)
    return results.data.map((result) => result.verificationResult.statement.predicate)
  }

  return {
    now,
    sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    readFile: (commit, path) => call('git', ['show', `${commit}:${path}`]),
    tree: (commit) => call('git', ['rev-parse', '--verify', `${commit}^{tree}`]).trim(),
    mainHead: () => headRef.parse(api('git/ref/heads/main')).object.sha,
    onMain: (commit) =>
      ['ahead', 'identical'].includes(comparison.parse(api(`compare/${commit}...main?per_page=1`)).status),
    tagCommit(tag) {
      const refs = tagRefs.parse(api(`git/matching-refs/tags/${tag}`))
      let object = refs.find((entry) => entry.ref === `refs/tags/${tag}`)?.object
      for (let depth = 0; object?.type === 'tag'; depth++) {
        if (depth === 5) throw new Error(`Git tag ${tag} is nested too deeply`)
        object = z.object({ object: gitObject }).parse(api(`git/tags/${object.sha}`)).object
      }
      return object?.sha ?? null
    },
    releases() {
      const pages = releasePages.parse(api('releases?per_page=100', '--paginate', '--slurp'))
      return pages.flat().map((release) => ({
        tag: release.tag_name,
        draft: release.draft,
        prerelease: release.prerelease,
        body: release.body ?? '',
        assets: release.assets.map((asset) => asset.name)
      }))
    },
    latestTag() {
      const latest = found('releases/latest')
      return latest === undefined ? null : z.object({ tag_name: text }).parse(latest).tag_name
    },
    ciRuns(commit) {
      const query = `event=push&branch=main&head_sha=${commit}&per_page=100`
      const pages = runPages.parse(api(`actions/workflows/ci.yml/runs?${query}`, '--paginate', '--slurp'))
      const runs = pages.flatMap((page) => page.workflow_runs)
      return complete(pages[0]!.total_count, runs).map((entry) => ({
        id: entry.id,
        attempt: entry.run_attempt,
        path: entry.path,
        headSha: entry.head_sha,
        headBranch: entry.head_branch ?? '',
        event: entry.event,
        status: entry.status,
        conclusion: entry.conclusion
      }))
    },
    ciJobs(id) {
      const path = `actions/runs/${id}/jobs?filter=all&per_page=100`
      const pages = jobPages.parse(api(path, '--paginate', '--slurp'))
      const jobs = pages.flatMap((page) => page.jobs)
      return complete(pages[0]!.total_count, jobs).map((job) => ({
        name: job.name,
        run: job.run_id,
        headSha: job.head_sha,
        conclusion: job.conclusion,
        attempt: job.run_attempt,
        startedAt: millis(job.started_at),
        completedAt: millis(job.completed_at)
      }))
    },
    createTag(tag, commit) {
      const ref = ['-f', `ref=refs/tags/${tag}`, '-f', `sha=${commit}`]
      write('gh', ['api', '--method', 'POST', `repos/${REPO}/git/refs`, ...ref])
    },
    createRelease({ tag, commit, notes }) {
      const at = ['--latest', '--target', commit, '--verify-tag']
      const args = ['release', 'create', tag, '--repo', REPO, '--title', tag, '--notes-file', '-', ...at]
      write('gh', args, GH_REFUSAL, notes)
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
      const ref = `${IMAGE}:${tag}`
      let output: string
      try {
        output = inspect(ref, '--format', '{{json .Manifest.Digest}}')
      } catch (error) {
        const stderr = stderrOf(error)
        if (stderr === `ERROR: ${ref}: not found` || stderr === `ERROR: ${ref}: manifest unknown`) return null
        throw error
      }
      return digestShape.parse(JSON.parse(output))
    },
    imageIndex: (digest) => imageIndexShape.parse(JSON.parse(inspect(`${IMAGE}@${digest}`, '--raw'))),
    tagImage(tag, digest) {
      const args = ['buildx', 'imagetools', 'create', '--prefer-index=false', '-t', `${IMAGE}:${tag}`]
      write('docker', [...args, `${IMAGE}@${digest}`], pushRefusal(tag))
    },
    verifyProvenance(digest, commit) {
      attestationCount('https://slsa.dev/provenance/v1', digest)
      return verified(digest, 'ci.yml', ['--source-digest', commit]).map((predicate) => {
        const id = provenance.parse(predicate).runDetails.metadata.invocationId.split('/')
        return { run: Number(id.at(-3)), attempt: Number(id.at(-1)) }
      })
    },
    records(type, digest) {
      // `gh attestation verify` cannot tell "none" from "unreadable", so the list is asked first.
      const listed = attestationCount(type, digest)
      if (!listed) return []
      const records = verified(digest, 'promote.yml', ['--predicate-type', type])
      // `verify` succeeds when any one passes. A record it dropped could be the conflicting one.
      if (records.length !== listed)
        throw new Error(`records_mismatch: ${listed} records of type ${type} are listed, ${records.length} verified`)
      return records
    },
    pulls: (commit) =>
      pullShapes.parse(api(`commits/${commit}/pulls?per_page=100`)).map((pull) => ({
        number: pull.number,
        merged: pull.merged_at !== null,
        mergeCommit: pull.merge_commit_sha,
        base: pull.base.ref,
        head: pull.head.ref,
        author: pull.user?.login ?? '',
        labels: pull.labels.map((label) => label.name)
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
