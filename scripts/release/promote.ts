/**
 * Exact promotion (docs/trd/deployment.md#exact-promotion). Pure logic over `Ops`; it builds and deploys nothing.
 * Each phase verifies everything again, compares before every write and reads back after it, so any run can resume.
 */
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'yaml'
import { z } from 'zod'
import { hasDuplicateKey } from '../review-gate.js'
import { notesPath, notesProblems, operatorLines } from './notes.js'

export const REPO = 'TolongLabs/AIRA'
export const IMAGE = 'ghcr.io/tolonglabs/aira'
export const ASSET = 'release-record.json'
export const CANDIDATE_TYPE = `https://github.com/${REPO}/attestations/release-candidate/v1`
export const READY_TYPE = `https://github.com/${REPO}/attestations/release-ready/v1`
export const RELEASE_AUTHOR = 'tolonglabs-release[bot]'
export const RELEASE_BRANCH = 'release-please--branches--main'
export const PENDING = 'autorelease: pending'
export const TAGGED = 'autorelease: tagged'
/** The one release whose record names no predecessor and no operator lines, and may still be a predecessor. */
export const LEGACY = {
  version: '1.9.0',
  digest: 'sha256:6d96c3cb1dfd1d3064caaa1aafd041f12095fe68359ac5977eb25a939d2e60de'
}

export const BUDGET = {
  deadlineMs: 40 * 60_000,
  readTimeoutMs: 60_000,
  writeTimeoutMs: 100_000,
  /** How long a signed record may take to become visible; once per record. */
  recordWaitMs: 3 * 60_000,
  recordPollMs: 10_000,
  attestStepMinutes: 3,
  /** Between the two channel reads of a run that follows an unfinished one. */
  settleMs: 30_000,
  records: 2,
  /** Version tag, git tag, release, minor tag, stable, the release asset and the two label changes. */
  writes: 8
}

const PLATFORMS = ['linux/amd64', 'linux/arm64'] as const
const VERSION_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const COMMIT = /^[0-9a-f]{40}$/
const DIGEST = /^sha256:[0-9a-f]{64}$/
const INDEX_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json'
]

export interface Release {
  tag: string
  draft: boolean
  prerelease: boolean
  body: string
  assets: string[]
}

export interface CiRun {
  id: number
  /** The latest attempt of the run. */
  attempt: number
  path: string
  headSha: string
  headBranch: string
  event: string
  status: string
  conclusion: string | null
}

export interface CiJob {
  name: string
  run: number
  headSha: string
  conclusion: string | null
  attempt: number
  /** Epoch milliseconds. A re-run copies a kept job with its old times. */
  startedAt: number | null
  completedAt: number | null
  steps: { name: string; conclusion: string | null }[]
}

/** The CI run and attempt that a provenance record names. */
export interface Invocation {
  run: number
  attempt: number
}

export interface PullRequest {
  number: number
  merged: boolean
  mergeCommit: string | null
  base: string
  head: string
  author: string
  labels: string[]
}

export interface Ops {
  now(): number
  sleep(ms: number): void
  readFile(commit: string, path: string): string
  tree(commit: string): string
  mainHead(): string
  onMain(commit: string): boolean
  tagCommit(tag: string): string | null
  releases(): Release[]
  latestTag(): string | null
  ciRuns(commit: string): CiRun[]
  /** The jobs of every attempt of a run. */
  ciJobs(run: number): CiJob[]
  /** Creates `refs/tags/<tag>`; it fails when the ref exists. */
  createTag(tag: string, commit: string): void
  /** For an existing tag only. */
  createRelease(release: { tag: string; commit: string; notes: string }): void
  readAsset(tag: string): string
  uploadAsset(tag: string, content: string): void
  /** `null` means absent; an unreadable registry throws. */
  imageDigest(tag: string): string | null
  imageIndex(digest: string): unknown
  tagImage(tag: string, digest: string): void
  verifyProvenance(digest: string, commit: string): Invocation[]
  /** The predicates of the verified records of one type; empty when none exists. */
  records(type: string, digest: string): unknown[]
  /** The pull requests associated with a commit. */
  pulls(commit: string): PullRequest[]
  addLabel(pull: number, label: string): void
  removeLabel(pull: number, label: string): void
}

export interface Inputs {
  tag: string
  commit: string
  digest: string
}

export interface Candidate extends Inputs {
  version: string
  tree: string
  ciRun: number
  ciAttempt: number
  platforms: Record<string, string>
  channels: string[]
  /** The published release before this one, which `qa-deploy` rehearsed an update from. */
  predecessor: { version: string; digest: string }
  operator: ReturnType<typeof operatorLines>
}

export interface Ready extends Candidate {
  published: {
    versionTag: string
    release: { tag: string; commit: string }
    minorTag: { tag: string; digest: string }
    stable: string
  }
}

export class PromotionError extends Error {}

/** A write whose answer speaks of a refusal. Any other failed write has an unknown result. */
export class WriteRejected extends Error {}

/** A command that did not answer: it failed, timed out or could not start. An answer it did give is never one. */
export class TransportError extends Error {}

function fail(message: string): never {
  throw new PromotionError(message)
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, entry) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
      : entry
  )

export const serialize = (record: Candidate) => `${JSON.stringify(record, null, 2)}\n`

const parts = (tag: string) => VERSION_TAG.exec(tag)?.slice(1).map(Number)

function compare(a: number[], b: number[]) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return 0
}

const lineEndings = (text: string) => text.replace(/\r\n/g, '\n')

/** The dated changelog section of `version`, which must be the newest entry. */
export function releaseNotes(changelog: string, version: string): string {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((line) => line.startsWith('## '))
  const heading = /^## \[?(\d+\.\d+\.\d+)\]?(?:\([^)]*\))?(.*)$/.exec(lines[start] ?? '')
  if (heading?.[1] !== version) fail(`CHANGELOG.md does not name ${version} as its newest entry`)
  if (!/^\s*\(\d{4}-\d{2}-\d{2}\)\s*$/.test(heading[2]!)) fail(`CHANGELOG.md entry ${version} has no date`)
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
  return lines
    .slice(start, end === -1 ? undefined : end)
    .join('\n')
    .trim()
}

/** The only place where the body of a release is built: the hand-written notes at the commit, then its changelog entry. */
export function releaseBody(ops: Pick<Ops, 'readFile'>, commit: string, version: string): string {
  const path = notesPath(version)
  let notes: string
  try {
    notes = ops.readFile(commit, path)
  } catch {
    return fail(`The release notes ${path} cannot be read at ${commit}`)
  }
  const problems = notesProblems(notes, version)
  if (problems.length) fail(`The release notes ${path} are incomplete: ${problems.join(', ')}`)
  return `${lineEndings(notes).trim()}\n\n${releaseNotes(ops.readFile(commit, 'CHANGELOG.md'), version)}`
}

const releasedRecord = z.object({
  tag: z.string(),
  version: z.string(),
  commit: z.string().regex(COMMIT),
  digest: z.string().regex(DIGEST),
  predecessor: z.unknown().optional(),
  operator: z.unknown().optional()
})

/**
 * The version and digest that the record of a published release proves, or `null`: it names that tag's version and
 * commit and equals every signed ready record of its digest. The cut and promotion check a last release this way.
 */
export function provenRelease(
  release: { version: string; commit: string | null; record: string | null },
  signed: (digest: string) => unknown[],
  legacy = LEGACY
): { version: string; digest: string } | null {
  if (release.record === null) return null
  let raw: unknown
  let record: z.infer<typeof releasedRecord>
  try {
    raw = JSON.parse(release.record)
    // A key named twice could show a reader the other value.
    if (hasDuplicateKey(release.record)) return null
    record = releasedRecord.parse(raw)
  } catch {
    return null
  }
  const { version, commit, digest } = record
  if (record.tag !== `v${release.version}` || version !== release.version || commit !== release.commit) return null
  const complete = record.predecessor !== undefined && record.operator !== undefined
  if (!complete && !(version === legacy.version && digest === legacy.digest)) return null
  const records = signed(digest)
  if (!records.length || !records.every((predicate) => isDeepStrictEqual(predicate, raw))) return null
  return { version, digest }
}

const CI = '.github/workflows/ci.yml'
const ON_MAIN = "github.event_name == 'push' && github.ref == 'refs/heads/main'"

/** A GitHub expression, as the workflow writes it. */
const expression = (value: string) => `\${{ ${value} }}`

/**
 * The whole rehearsal step of `qa-deploy`. What it runs, how it checks the report and the name that carries the baseline
 * are accepted only together, so the step that passed is known to have used both digests.
 */
const REHEARSAL_STEP = {
  name: `Rehearse from ${expression('steps.baseline.outputs.version')} ${expression('steps.baseline.outputs.digest')}`,
  env: {
    INDEX_DIGEST: expression('needs.image-index.outputs.digest'),
    BASELINE_VERSION: expression('steps.baseline.outputs.version'),
    BASELINE_DIGEST: expression('steps.baseline.outputs.digest'),
    CASES:
      'upgrade,bad-candidate,fails-after-switch,killed-switch,killed-paused,open-work,failed-unit,site-down,epoch,dies-after-migration,updater-tick'
  },
  run: String.raw`report="$RUNNER_TEMP/qa-deploy.json"
bun tests/install/host-upgrade.ts --candidate "ghcr.io/tolonglabs/aira@$INDEX_DIGEST" \
  --baseline "ghcr.io/tolonglabs/aira@$BASELINE_DIGEST" --baseline-version "$BASELINE_VERSION" \
  --require "$CASES" --lanes 1 --report "$report"
jq -e --arg candidate "$INDEX_DIGEST" --arg baseline "$BASELINE_DIGEST" --arg cases "$CASES" '
  .schemaVersion == 2 and .candidate == $candidate and .baseline == $baseline
  and all(.rows[]; .result == "pass")
  and (($cases | split(",")) - [.rows[].case] == [])' "$report" > /dev/null
`
}

/** Whether `qa-deploy` rehearses the digest that the run's own index job published, and nothing can hide a failure. */
function rehearsesByDigest(ci: string): boolean {
  const all = parse(ci)?.jobs ?? {}
  // The run reports a job by its display name. Without one that is its key, so no other job can pass for this one.
  if (Object.values<object | null>(all).some((job) => job && 'name' in job)) return false
  const job = all['qa-deploy']
  if (![job?.needs].flat().includes('image-index') || job.if !== ON_MAIN) return false
  if (['continue-on-error', 'env', 'defaults'].some((key) => key in job)) return false
  const steps = [job.steps ?? []].flat()
  // No other step may pass for it by its name, which an expression could also turn into `Rehearse …`.
  const named = steps.filter((step) => /^Rehearse|\$\{\{/.test(String(step?.name ?? '')))
  return named.length === 1 && isDeepStrictEqual(named[0], REHEARSAL_STEP)
}

export function createPromotion(ops: Ops, inputs: Inputs, deadline: number, legacy = LEGACY) {
  const { tag, commit, digest } = inputs
  if (!VERSION_TAG.test(tag)) fail('The tag input must be vX.Y.Z')
  if (!COMMIT.test(commit)) fail('The commit input must be a full commit id')
  if (!DIGEST.test(digest)) fail('The digest input must be sha256:<64 hex>')
  const version = tag.slice(1)
  const own = parts(tag)!
  const minor = `v${own[0]}.${own[1]}`

  const inTime = () => {
    if (ops.now() >= deadline) fail('The promotion deadline has passed')
  }

  /** Point 1: the commit is on main and names the version, and an existing tag resolves to it. */
  function checkSource(): string {
    if (!ops.onMain(commit)) fail(`${commit} is not on main`)
    const named = (path: string, key: string) => JSON.parse(ops.readFile(commit, path))[key]
    if (named('package.json', 'version') !== version) fail(`package.json does not name ${version}`)
    if (named('.release-please-manifest.json', '.') !== version) fail(`The release manifest does not name ${version}`)
    const body = releaseBody(ops, commit, version)
    const tagged = ops.tagCommit(tag)
    if (tagged !== null && tagged !== commit) fail(`Git tag ${tag} resolves to ${tagged}, not ${commit}`)
    return body
  }

  /** The releases, with no newer version among the published ones. */
  function listed() {
    const releases = ops.releases()
    const newer = releases.find((release) => {
      const other = parts(release.tag)
      return !release.draft && other && compare(other, own) > 0
    })
    if (newer) fail(`A newer release, ${newer.tag}, is published`)
    return { releases, mine: releases.find((release) => release.tag === tag) }
  }

  /** An existing release of this version is published, unchanged and still the latest. */
  function checkRelease(release: Release, body: string) {
    if (release.draft || release.prerelease) fail(`Release ${tag} exists as a draft or prerelease`)
    if (lineEndings(release.body) !== lineEndings(body)) fail(`Release ${tag} body differs from the notes at ${commit}`)
    if (ops.latestTag() !== tag) fail(`${tag} is published but is not the latest release`)
  }

  /** One check for each destination this run has written or found written, newest first. */
  const written: (() => void)[] = []

  /** Before every write: points 1 and 2, and every destination written so far. */
  function guard(): { body: string; release: Release | undefined } {
    const body = checkSource()
    const { mine } = listed()
    if (!mine) {
      if (ops.mainHead() !== commit) fail(`${tag} is not published and ${commit} is no longer the head of main`)
    } else {
      checkRelease(mine, body)
      if (ops.tagCommit(tag) !== commit) fail(`Release ${tag} has no git tag at ${commit}`)
    }
    for (const check of written) check()
    return { body, release: mine }
  }

  /** The run that owns the newest index build, rehearsed after it, and the attempt that really ran that build. */
  function build(from: Candidate['predecessor']): Invocation {
    const none = `No successful main push CI run with a successful qa-deploy job exists for ${commit}`
    const runs = ops
      .ciRuns(commit)
      .filter((run) => run.path === CI && run.headSha === commit && run.headBranch === 'main' && run.event === 'push')
      .map((run) => ({ run, jobs: ops.ciJobs(run.id) }))
    for (const { run, jobs } of runs)
      if (jobs.some((job) => job.run !== run.id || job.headSha !== commit || job.attempt > run.attempt))
        fail(`CI run ${run.id} returned an inconsistent job`)
    const builds = runs.flatMap(({ run, jobs }) =>
      jobs
        .filter((job) => job.name === 'image-index' && job.conclusion === 'success')
        .map((job) => ({ id: run.id, attempt: job.attempt, done: job.completedAt ?? fail(none) }))
    )
    if (!builds.length) fail(none)
    const done = Math.max(...builds.map((entry) => entry.done))
    const newest = builds.filter((entry) => entry.done === done)
    const owners = runs.filter(({ run }) => newest.some((entry) => entry.id === run.id))
    const { run, jobs } = owners[0]!
    const built = Math.min(...newest.map((entry) => entry.attempt))
    const rehearsals = jobs.filter(
      (job) => job.name === 'qa-deploy' && job.attempt >= built && job.startedAt !== null && job.startedAt >= done
    )
    // Only the latest execution counts. A copy that a re-run kept has the times of the execution it copies.
    const latest = Math.max(...rehearsals.map((job) => job.startedAt!))
    const last = rehearsals.filter((job) => job.startedAt === latest)
    const passed = last.length > 0 && last.every((job) => job.conclusion === 'success')
    if (owners.length !== 1 || run.status !== 'completed' || run.conclusion !== 'success' || !passed) fail(none)
    // The job names its rehearsal step after the baseline it used.
    const name = `Rehearse from ${from.version} ${from.digest}`
    const rehearsed = (job: CiJob) => {
      const [step, ...others] = job.steps.filter((step) => step.name.startsWith('Rehearse from '))
      return !others.length && step?.name === name && step.conclusion === 'success'
    }
    if (!last.every(rehearsed))
      fail(`qa-deploy of CI run ${run.id} did not rehearse from ${from.version} ${from.digest}, the predecessor`)
    return { run: run.id, attempt: built }
  }

  function platforms(): Record<string, string> {
    const index = ops.imageIndex(digest) as {
      mediaType?: string
      manifests?: { digest?: string; platform?: { os?: string; architecture?: string } }[]
    }
    const found = new Map<string, string>()
    for (const child of index.manifests ?? [])
      found.set(`${child.platform?.os}/${child.platform?.architecture}`, child.digest ?? '')
    if (
      !INDEX_TYPES.includes(index.mediaType ?? '') ||
      index.manifests?.length !== PLATFORMS.length ||
      !PLATFORMS.every((platform) => DIGEST.test(found.get(platform) ?? '')) ||
      new Set(found.values()).size !== PLATFORMS.length
    )
      fail('The index must hold exactly one linux/amd64 and one linux/arm64 child')
    return Object.fromEntries(PLATFORMS.map((platform) => [platform, found.get(platform)!]))
  }

  /** The published releases older than this version, newest first. */
  function olderReleases() {
    return ops
      .releases()
      .flatMap((release) => {
        const other = parts(release.tag)
        return !release.draft && !release.prerelease && other && compare(other, own) < 0 ? [{ ...release, other }] : []
      })
      .sort((a, b) => compare(b.other, a.other))
  }

  /** The highest published release below this version, proven by its signed record; never the changelog or a tag. */
  function predecessor(): Candidate['predecessor'] {
    const last = olderReleases()[0]
    if (!last) fail(`No published release before ${tag} can be its predecessor`)
    const found = provenRelease(
      {
        version: last.tag.slice(1),
        commit: ops.tagCommit(last.tag),
        record: last.assets.includes(ASSET) ? ops.readAsset(last.tag) : null
      },
      (signedDigest) => ops.records(READY_TYPE, signedDigest),
      legacy
    )
    return found ?? fail(`The ready record of ${last.tag} does not prove a predecessor`)
  }

  /** The digest of the version tag of an older published release that a channel holds, newest first. */
  function olderOwner(channel: string, held: string | null): { tag: string; digest: string } | undefined {
    if (held === null || held === digest) return undefined
    const older = olderReleases()
    for (const release of older) if (ops.imageDigest(release.tag) === held) return { tag: release.tag, digest: held }
    return fail(`Cannot determine which published version image tag ${channel} holds`)
  }

  /** The release pull request of this commit and its labels. */
  function releasePull(): PullRequest {
    const matches = ops
      .pulls(commit)
      .filter(
        (pull) =>
          pull.merged &&
          pull.mergeCommit === commit &&
          pull.base === 'main' &&
          pull.head.startsWith(RELEASE_BRANCH) &&
          pull.author === RELEASE_AUTHOR
      )
    if (matches.length !== 1) fail(`Expected one merged release pull request for ${commit}, found ${matches.length}`)
    const pull = matches[0]!
    if (!pull.labels.includes(PENDING) && !pull.labels.includes(TAGGED))
      fail(`Release pull request #${pull.number} has neither release label`)
    return pull
  }

  /** The ready record that a complete publication of this candidate has. */
  const readyFor = (candidate: Candidate): Ready => ({
    ...candidate,
    published: {
      versionTag: digest,
      release: { tag, commit },
      minorTag: { tag: minor, digest },
      stable: digest
    }
  })

  const attached = (release: Release | undefined) => (release?.assets.includes(ASSET) ? ops.readAsset(tag) : null)

  /** Every check that must pass before the first write of a phase. */
  function verify() {
    inTime()
    checkSource()
    if (!rehearsesByDigest(ops.readFile(commit, CI)))
      fail(`qa_deploy_not_by_digest: qa-deploy in ${CI} at ${commit} does not rehearse the index job's digest`)
    const from = predecessor()
    const ciBuild = build(from)
    const children = platforms()
    const deployed = `sha-${commit.slice(0, 7)}`
    if (ops.imageDigest(deployed) !== digest) fail(`Image tag ${deployed} does not hold ${digest}`)
    for (const subject of [digest, ...Object.values(children)]) {
      const named = ops
        .verifyProvenance(subject, commit)
        .some((entry) => entry.run === ciBuild.run && entry.attempt === ciBuild.attempt)
      if (!named) fail(`The provenance of ${subject} does not name CI run ${ciBuild.run} attempt ${ciBuild.attempt}`)
    }
    const candidate: Candidate = {
      version,
      tag,
      commit,
      tree: ops.tree(commit),
      ciRun: ciBuild.run,
      ciAttempt: ciBuild.attempt,
      digest,
      platforms: children,
      channels: [tag, minor, 'stable'],
      predecessor: from,
      operator: operatorLines(ops.readFile(commit, notesPath(version)))
    }
    const existing = ops.imageDigest(tag)
    if (existing !== null && existing !== digest) fail(`Image tag ${tag} already holds ${existing}`)
    // Labels and records are read before the releases: what they claim must still be published afterwards.
    const pull = releasePull()
    const candidateSigned = signed(CANDIDATE_TYPE, candidate)
    const readySigned = signed(READY_TYPE, readyFor(candidate))
    const { release } = guard()
    if (!release && !pull.labels.includes(PENDING)) fail(`The label of #${pull.number} says ${tag} was published`)
    if (!release && readySigned) fail(`A ready record exists, but ${tag} is not published`)
    for (const channel of [minor, 'stable']) olderOwner(channel, ops.imageDigest(channel))
    const content = attached(release)
    if (content !== null && content !== serialize(readyFor(candidate)))
      fail(`Release asset ${ASSET} already holds a different value`)
    return { candidate, candidateSigned, readySigned }
  }

  /**
   * An earlier attempt left a candidate record and no ready record, so one of its writes may still be landing. Two
   * reads of the channels must agree before this run writes anything.
   */
  function settle() {
    const read = () => canonical([minor, 'stable'].map((channel) => ops.imageDigest(channel)))
    const first = read()
    ops.sleep(BUDGET.settleMs)
    inTime()
    if (read() !== first) fail('A channel tag changed while settling; an earlier write may be landing. Run again')
  }

  function signed(type: string, expected: Candidate): boolean {
    const records = ops.records(type, digest)
    if (records.some((record) => canonical(record) !== canonical(expected)))
      fail(`A signed record of type ${type} differs from this promotion`)
    return records.length > 0
  }

  function awaitRecord(type: string, expected: Candidate) {
    const until = Math.min(ops.now() + BUDGET.recordWaitMs, deadline)
    while (!signed(type, expected)) {
      if (ops.now() >= until) fail(`The signed record of type ${type} is not readable`)
      ops.sleep(BUDGET.recordPollMs)
    }
  }

  interface Effect {
    /** Every check for this write, ending with the destination's value. It throws on a conflict. */
    before: () => string | null
    read: () => string | null
    expected: string
    write: () => void
  }

  /**
   * Compare, write once, read back. A failed write is unknown until the destination shows the value: it is read until
   * the deadline and nothing else is written. A refused one that left no trace stops the job; the next run resumes.
   * Only a read that got no answer is repeated; an answer that cannot be parsed stops the job.
   */
  function effect(name: string, { before, read, expected, write }: Effect) {
    const done = () => {
      written.unshift(() => {
        if (read() !== expected) fail(`${name} no longer holds what this run verified`)
      })
    }
    inTime()
    const current = before()
    if (current === expected) return done()
    let refused = false
    let reason = ''
    try {
      write()
    } catch (error) {
      if (error instanceof PromotionError) throw error
      refused = error instanceof WriteRejected
      reason = error instanceof Error ? `: ${error.message}` : ''
    }
    for (;;) {
      let after: string | null | undefined
      try {
        after = read()
      } catch (error) {
        if (!(error instanceof TransportError)) throw error
      }
      if (after === expected) return done()
      if (after !== undefined && after !== current) fail(`${name} holds an unexpected value after the write`)
      if (refused && after === current) fail(`${name} was refused; run the promotion again${reason}`)
      if (ops.now() >= deadline) fail(`The state of ${name} is unknown after the write${reason}`)
      ops.sleep(BUDGET.recordPollMs)
    }
  }

  const releaseCommit = () => (ops.releases().some((release) => release.tag === tag) ? ops.tagCommit(tag) : null)

  function writeVersionTag() {
    effect(`Image tag ${tag}`, {
      before() {
        guard()
        const held = ops.imageDigest(tag)
        if (held !== null && held !== digest) fail(`Image tag ${tag} already holds a different value`)
        return held
      },
      read: () => ops.imageDigest(tag),
      expected: digest,
      write: () => ops.tagImage(tag, digest)
    })
  }

  /** The last reads before the tag or the release is created: `main`, then the tag, which must not be another's. */
  function ownTag(): string | null {
    if (ops.mainHead() !== commit) fail(`${tag} is not published and ${commit} is no longer the head of main`)
    const tagged = ops.tagCommit(tag)
    if (tagged !== null && tagged !== commit) fail(`Git tag ${tag} resolves to ${tagged}, not ${commit}`)
    return tagged
  }

  /** Creating a ref fails when it exists, so no other commit can take the tag between the read and the write. */
  function writeTag() {
    effect(`Git tag ${tag}`, {
      before: () => (guard().release ? commit : ownTag()),
      read: () => ops.tagCommit(tag),
      expected: commit,
      write: () => ops.createTag(tag, commit)
    })
  }

  function writeRelease() {
    let body = ''
    effect(`Release ${tag}`, {
      before() {
        const state = guard()
        body = state.body
        if (state.release) return commit
        if (ops.mainHead() !== commit) fail(`${tag} is not published and ${commit} is no longer the head of main`)
        // The last reads before the release exists: the version image, then the git tag.
        if (ops.imageDigest(tag) !== digest) fail(`Image tag ${tag} does not hold the promoted digest`)
        const tagged = ops.tagCommit(tag)
        if (tagged !== commit) fail(tagged ? `Git tag ${tag} resolves to ${tagged}` : `Git tag ${tag} is missing`)
        return null
      },
      read: releaseCommit,
      expected: commit,
      write: () => ops.createRelease({ tag, commit, notes: body })
    })
    guard()
  }

  /**
   * A channel tag moves only from a known older owner. `guard` ends with the version image and the channel is read
   * last, so the write follows it with nothing between. The registry has no compare-and-swap.
   */
  function writeChannel(channel: string) {
    let owner: { tag: string; digest: string } | undefined
    effect(`Image tag ${channel}`, {
      before() {
        owner = olderOwner(channel, ops.imageDigest(channel))
        if (!guard().release) fail(`Release ${tag} is not published`)
        const held = ops.imageDigest(channel)
        if (held !== null && held !== digest && held !== owner?.digest)
          fail(`Image tag ${channel} already holds ${held}`)
        return held
      },
      read: () => ops.imageDigest(channel),
      expected: digest,
      write: () => ops.tagImage(channel, digest)
    })
  }

  /** Reads every destination; the ready record exists only for values read here. */
  function readBack(candidate: Candidate): Ready {
    guard()
    for (const name of [tag, minor, 'stable'])
      if (ops.imageDigest(name) !== digest) fail(`Image tag ${name} does not hold the promoted digest`)
    if (releaseCommit() !== commit) fail(`Release ${tag} is missing or is not at ${commit}`)
    return readyFor(candidate)
  }

  /** release-please opens no new release pull request while a merged one is still pending. */
  function relabel(check: () => void) {
    const { number } = releasePull()
    const label = (name: string, wanted: boolean, write: () => void) => {
      const read = () => String(releasePull().labels.includes(name))
      const before = () => {
        check()
        return read()
      }
      effect(`Label ${name} on #${number}`, { before, read, expected: String(wanted), write })
    }
    // Added before pending is removed, so a stop between the two still reads as pending.
    label(TAGGED, true, () => ops.addLabel(number, TAGGED))
    label(PENDING, false, () => ops.removeLabel(number, PENDING))
  }

  return {
    prepare() {
      const { candidate, candidateSigned, readySigned } = verify()
      if (candidateSigned && !readySigned) settle()
      return { candidate, signed: candidateSigned }
    },
    publish() {
      const { candidate } = verify()
      awaitRecord(CANDIDATE_TYPE, candidate)
      writeVersionTag()
      writeTag()
      writeRelease()
      writeChannel(minor)
      writeChannel('stable')
      const ready = readBack(candidate)
      return { ready, signed: signed(READY_TYPE, ready) }
    },
    finish() {
      const { candidate } = verify()
      awaitRecord(CANDIDATE_TYPE, candidate)
      const ready = readBack(candidate)
      awaitRecord(READY_TYPE, ready)
      // This process wrote none of the destinations, so it derives all of them again from the inputs.
      const content = serialize(ready)
      const read = () => attached(ops.releases().find((release) => release.tag === tag))
      effect(`Release asset ${ASSET}`, {
        before() {
          readBack(candidate)
          const held = read()
          if (held !== null && held !== content) fail(`Release asset ${ASSET} already holds a different value`)
          return held
        },
        read,
        expected: content,
        write: () => ops.uploadAsset(tag, content)
      })
      const published = () => {
        readBack(candidate)
        if (read() !== content) fail(`Release asset ${ASSET} no longer holds the ready record`)
      }
      relabel(published)
      published()
      return { ready }
    }
  }
}
