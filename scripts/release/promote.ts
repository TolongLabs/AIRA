/**
 * Exact promotion (docs/trd/deployment.md#exact-promotion). Pure logic over `Ops`; it builds and deploys nothing.
 * Each phase verifies everything again, compares before every write and reads back after it, so any run can resume.
 */
export const REPO = 'TolongLabs/AIRA'
export const IMAGE = 'ghcr.io/tolonglabs/aira'
export const ASSET = 'release-record.json'
export const CANDIDATE_TYPE = `https://github.com/${REPO}/attestations/release-candidate/v1`
export const READY_TYPE = `https://github.com/${REPO}/attestations/release-ready/v1`
export const RELEASE_AUTHOR = 'tolonglabs-release[bot]'
export const RELEASE_BRANCH = 'release-please--branches--main'
export const PENDING = 'autorelease: pending'
export const TAGGED = 'autorelease: tagged'

export const BUDGET = {
  deadlineMs: 40 * 60_000,
  readTimeoutMs: 60_000,
  writeTimeoutMs: 120_000,
  /** How long a signed record may take to become visible; once per record. */
  recordWaitMs: 3 * 60_000,
  recordPollMs: 10_000,
  attestStepMinutes: 3,
  records: 2,
  /** Version tag, release, minor tag, stable, the release asset and the two label changes. */
  writes: 7,
  attempts: 2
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
  headSha: string
  headBranch: string
  event: string
  status: string
  conclusion: string | null
}

export interface PullRequest {
  number: number
  merged: boolean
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
  ciJobs(run: number): { name: string; conclusion: string | null }[]
  createRelease(release: { tag: string; commit: string; tagExists: boolean; notes: string }): void
  readAsset(tag: string): string
  uploadAsset(tag: string, content: string): void
  /** `null` means absent; an unreadable registry throws. */
  imageDigest(tag: string): string | null
  imageIndex(digest: string): unknown
  tagImage(tag: string, digest: string): void
  verifyProvenance(digest: string, commit: string): void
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
  platforms: Record<string, string>
  channels: string[]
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

const normalize = (text: string) => text.replace(/\r\n/g, '\n').trim()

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

export function createPromotion(ops: Ops, inputs: Inputs, deadline: number) {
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
    const notes = releaseNotes(ops.readFile(commit, 'CHANGELOG.md'), version)
    const tagged = ops.tagCommit(tag)
    if (tagged !== null && tagged !== commit) fail(`Git tag ${tag} resolves to ${tagged}, not ${commit}`)
    return notes
  }

  /** Points 1 and 2, repeated before every write. */
  function guard(): string {
    const notes = checkSource()
    const releases = ops.releases()
    const newer = releases.find((release) => {
      const other = parts(release.tag)
      return !release.draft && other && compare(other, own) > 0
    })
    if (newer) fail(`A newer release, ${newer.tag}, is published`)
    const mine = releases.find((release) => release.tag === tag)
    if (!mine) {
      if (ops.mainHead() !== commit) fail(`${tag} is not published and ${commit} is no longer the head of main`)
      return notes
    }
    if (mine.draft || mine.prerelease) fail(`Release ${tag} exists as a draft or prerelease`)
    if (ops.tagCommit(tag) !== commit) fail(`Release ${tag} has no git tag at ${commit}`)
    if (ops.latestTag() !== tag) fail(`${tag} is published but is not the latest release`)
    return notes
  }

  function ciRun(): number {
    const runs = ops
      .ciRuns(commit)
      .filter(
        (run) =>
          run.headSha === commit &&
          run.headBranch === 'main' &&
          run.event === 'push' &&
          run.status === 'completed' &&
          run.conclusion === 'success'
      )
      .filter((run) => ops.ciJobs(run.id).some((job) => job.name === 'deploy' && job.conclusion === 'success'))
    if (!runs.length) fail(`No successful main push CI run with a successful deploy job exists for ${commit}`)
    return Math.min(...runs.map((run) => run.id))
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

  /** Every check that must pass before the first write of a phase. */
  function verify(): { candidate: Candidate; notes: string } {
    inTime()
    const notes = guard()
    const run = ciRun()
    const children = platforms()
    for (const subject of [digest, ...Object.values(children)]) ops.verifyProvenance(subject, commit)
    const existing = ops.imageDigest(tag)
    if (existing !== null && existing !== digest) fail(`Image tag ${tag} already holds ${existing}`)
    const tree = ops.tree(commit)
    const channels = [tag, minor, 'stable']
    return { candidate: { version, tag, commit, tree, ciRun: run, digest, platforms: children, channels }, notes }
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

  /**
   * Compare, write, read back. A lost answer is unknown: the destination decides. Unchanged means one retry;
   * any third value is a conflict.
   */
  function effect(
    name: string,
    read: () => string | null,
    expected: string,
    replaceable: (current: string | null) => boolean,
    write: () => void
  ) {
    let error: unknown
    for (let attempt = 0; attempt < BUDGET.attempts; attempt++) {
      guard()
      inTime()
      const before = read()
      if (before === expected) return
      if (!replaceable(before)) fail(`${name} already holds a different value`)
      try {
        write()
      } catch (caught) {
        error = caught
      }
      const after = read()
      if (after === expected) return
      if (after !== before) fail(`${name} holds an unexpected value after the write`)
    }
    const reason = error instanceof Error ? `: ${error.message}` : ''
    fail(`${name} was not written after ${BUDGET.attempts} attempts${reason}`)
  }

  const releaseCommit = () => (ops.releases().some((release) => release.tag === tag) ? ops.tagCommit(tag) : null)

  /** Which published patch of this minor the alias holds; unknown stops the job. */
  function minorOwner(current: string): 'older' | 'newer' {
    for (const release of ops.releases()) {
      const other = parts(release.tag)
      if (release.draft || !other || other[0] !== own[0] || other[1] !== own[1] || release.tag === tag) continue
      if (ops.imageDigest(release.tag) === current) return other[2]! > own[2]! ? 'newer' : 'older'
    }
    return fail(`Cannot determine which published version image tag ${minor} holds`)
  }

  const heldByNewer = (current: string | null) =>
    current !== null && current !== digest && minorOwner(current) === 'newer'

  function writeMinor() {
    if (heldByNewer(ops.imageDigest(minor))) return
    effect(
      `Image tag ${minor}`,
      () => ops.imageDigest(minor),
      digest,
      (current) => current === null || minorOwner(current) === 'older',
      () => ops.tagImage(minor, digest)
    )
  }

  function writeRelease(notes: string) {
    let created = false
    effect(
      `Release ${tag}`,
      releaseCommit,
      commit,
      (current) => current === null,
      () => {
        created = true
        ops.createRelease({ tag, commit, tagExists: ops.tagCommit(tag) !== null, notes })
      }
    )
    if (!created) return
    guard()
    const release = ops.releases().find((entry) => entry.tag === tag)
    if (!release || release.draft || release.prerelease || normalize(release.body) !== normalize(notes))
      fail(`Release ${tag} does not match what was requested`)
  }

  /** Reads every destination; the ready record exists only for values read here. */
  function readBack(candidate: Candidate): Ready {
    guard()
    const versionTag = ops.imageDigest(tag)
    const stable = ops.imageDigest('stable')
    const held = ops.imageDigest(minor)
    if (versionTag !== digest) fail(`Image tag ${tag} does not hold the promoted digest`)
    if (releaseCommit() !== commit) fail(`Release ${tag} is missing or is not at ${commit}`)
    if (held === null || (held !== digest && !heldByNewer(held))) fail(`Image tag ${minor} was not updated`)
    if (stable !== digest) fail('Image tag stable does not hold the promoted digest')
    const published = { versionTag, release: { tag, commit }, minorTag: { tag: minor, digest: held }, stable }
    return { ...candidate, published }
  }

  /** release-please opens no new release pull request while a merged one is still pending. */
  function relabel() {
    const releasePull = () => {
      const matches = ops
        .pulls(commit)
        .filter(
          (pull) =>
            pull.merged &&
            pull.base === 'main' &&
            pull.head.startsWith(RELEASE_BRANCH) &&
            pull.author === RELEASE_AUTHOR
        )
      if (matches.length !== 1) fail(`Expected one merged release pull request for ${commit}, found ${matches.length}`)
      return matches[0]!
    }
    const { number } = releasePull()
    const has = (label: string) => String(releasePull().labels.includes(label))
    // Added before pending is removed, so a stop between the two still reads as pending.
    effect(
      `Label ${TAGGED} on #${number}`,
      () => has(TAGGED),
      'true',
      () => true,
      () => ops.addLabel(number, TAGGED)
    )
    effect(
      `Label ${PENDING} on #${number}`,
      () => has(PENDING),
      'false',
      () => true,
      () => ops.removeLabel(number, PENDING)
    )
  }

  return {
    prepare() {
      const { candidate } = verify()
      return { candidate, signed: signed(CANDIDATE_TYPE, candidate) }
    },
    publish() {
      const { candidate, notes } = verify()
      awaitRecord(CANDIDATE_TYPE, candidate)
      effect(
        `Image tag ${tag}`,
        () => ops.imageDigest(tag),
        digest,
        (current) => current === null,
        () => ops.tagImage(tag, digest)
      )
      writeRelease(notes)
      writeMinor()
      effect(
        'Image tag stable',
        () => ops.imageDigest('stable'),
        digest,
        () => true,
        () => ops.tagImage('stable', digest)
      )
      const ready = readBack(candidate)
      return { ready, signed: signed(READY_TYPE, ready) }
    },
    finish() {
      const { candidate } = verify()
      awaitRecord(CANDIDATE_TYPE, candidate)
      const ready = readBack(candidate)
      awaitRecord(READY_TYPE, ready)
      const content = serialize(ready)
      const attached = () =>
        ops.releases().some((release) => release.tag === tag && release.assets.includes(ASSET))
          ? ops.readAsset(tag)
          : null
      effect(
        `Release asset ${ASSET}`,
        attached,
        content,
        (current) => current === null,
        () => ops.uploadAsset(tag, content)
      )
      if (serialize(readBack(candidate)) !== content || attached() !== content) fail('The final read back differs')
      relabel()
      return { ready }
    }
  }
}
