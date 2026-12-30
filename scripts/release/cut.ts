/**
 * Release cut check (docs/trd/deployment.md#release-cuts): `bun scripts/release/cut.ts check`. It reads and reports.
 * It never merges, tags or publishes, and it cannot tell who wrote the decision file. Every doubt is a hold.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { z } from 'zod'
import { caseId, parseLiveSet } from '../../src/live/set.js'
import { hasDuplicateKey, makeRun, type Result as Review, type Run, check as reviewCheck } from '../review-gate.js'
import { notesPath, notesProblems, requiresOperator } from './notes.js'
import { realOps } from './ops.js'
import { ASSET, BUDGET, READY_TYPE, RELEASE_AUTHOR, RELEASE_BRANCH, REPO, releaseNotes } from './promote.js'

const ALLOWED = ['package.json', '.release-please-manifest.json', 'CHANGELOG.md']
const OPERATOR_PATHS = ['src/storage/migrations/', 'deploy/host/', 'scripts/updater/', 'deploy/gateway/']
const LIVE_SETS = ['tools', 'persona']
/** The last release published before signed ready records. */
const BASELINE = { version: '1.8.0', commit: '4a13492b6d17f331742b63df83305e3b9f4af41f' }
const CLOCK_SKEW_MS = 5 * 60_000

const sha = z.string().regex(/^[0-9a-f]{40}$/)
const text = z.string().trim().min(1)
const version = z.string().regex(/^\d+\.\d+\.\d+$/)

/** Every JSON file is read with this: a key named twice could show a reader the other value. */
function strictJson(json: string): unknown {
  const value = JSON.parse(json) as unknown
  if (hasDuplicateKey(json)) throw new Error('duplicate key')
  return value
}

const decisionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  decision: z.enum(['ship', 'hold']),
  version,
  head: sha,
  base: sha,
  tree: sha,
  decidedAt: z.iso.datetime({ offset: true }),
  reason: text,
  nextDecisionAt: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
  overrideReason: text.optional(),
  live: z.strictObject({ file: text, sha256: z.string().regex(/^[0-9a-f]{64}$/), head: sha, base: sha, tree: sha })
})
type Decision = z.infer<typeof decisionSchema>

export interface OpenPull {
  number: number
  draft: boolean
  baseRef: string
  /** The base commit GitHub recorded at the last push; it can be behind the branch. */
  baseSha: string
  branch: string
  head: string
  author: string
}

export interface Commit {
  hash: string
  message: string
}

export interface LastRelease {
  version: string
  /** The commit its tag names. */
  commit: string
  /** Its attached ready record; `null` when it has none. */
  record: string | null
}

export interface Reads {
  openPulls(): OpenPull[]
  /** The newest published release. */
  lastRelease(): LastRelease
  /** The predicates of the verified ready records of an image, as promotion reads them. */
  readyRecords(digest: string): unknown[]
  mainHead(): string
  /** Makes the commits readable by the calls below. */
  fetch(commits: string[]): void
  isAncestor(commit: string, of: string): boolean
  commits(from: string, to: string): Commit[]
  changedFiles(from: string, to: string): string[]
  /** `null` when the revision has no such file. */
  show(revision: string, path: string): string | null
  committedAt(commit: string): number
  review(pr: number, record: string): Review
  /** A local file; `null` when it cannot be read. */
  localFile(path: string): Buffer | null
}

export interface Answer {
  answer: 'ship' | 'hold'
  reasons: string[]
  pr: number | null
  version: string | null
  head: string | null
  base: string | null
  tree: string | null
}

const HEADER = /^(\w+)(?:\([^)]*\))?(!)?: /
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE: /m
const RELEASE_AS = /^Release-As:\s*v?(\d+\.\d+\.\d+)\s*$/im

const isBreaking = ({ message }: Commit) => Boolean(HEADER.exec(message)?.[2]) || BREAKING_FOOTER.test(message)

/** 3 major, 2 minor, 1 patch, 0 not releasable. */
function level(commit: Commit): number {
  if (isBreaking(commit)) return 3
  const type = HEADER.exec(commit.message)?.[1]
  return type === 'feat' ? 2 : type === 'fix' || type === 'perf' || type === 'revert' ? 1 : 0
}

const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number)) as [number[], number[]]
  const at = x.findIndex((part, index) => part !== y[index])
  return at !== -1 && x[at]! > y[at]!
}

// release-please ends a bullet with `([short](.../commit/full))`; a `(hash)` or any commit link is a reference too.
const GENERATED = /\(\[([0-9a-f]{7,40})\]\([^()\s]*\/commit\/([0-9a-f]{7,40})\)\)/g
const REFERENCE =
  /\[([0-9a-f]{7,40})\]\([^()\s]*\/commit\/([0-9a-f]{7,40})[^()\s]*\)|\/commit\/([0-9a-f]{7,40})|\(([0-9a-f]{7,40})\)/g

/** Every reference must name one commit of the range; each releasable commit needs a generated link of its own. */
function changelogReasons(text: string, commits: Commit[], releasable: Commit[]): string[] {
  // Git reads a hash in either case.
  const entry = text.toLowerCase()
  const reasons: string[] = []
  const named = (prefix: string) => commits.filter((commit) => commit.hash.startsWith(prefix))
  for (const [, label, address, bare, plain] of entry.matchAll(REFERENCE)) {
    const [match, ...others] = named((address ?? bare ?? plain)!)
    if (!match || (label && !match.hash.startsWith(label))) reasons.push('changelog_unknown_commit')
    else if (others.length) reasons.push('changelog_ambiguous_commit')
  }
  const covered = new Set<string>()
  for (const line of entry.split('\n').filter((line) => /^\s*[*-] /.test(line))) {
    const [, label, address] = [...line.matchAll(GENERATED)].at(-1) ?? []
    const [match, ...others] = address ? named(address) : []
    if (match && !others.length && match.hash.startsWith(label!)) covered.add(match.hash)
  }
  if (releasable.some((commit) => !covered.has(commit.hash))) reasons.push('changelog_missing_commit')
  return reasons
}

const readyRecord = z.object({ tag: text, version, commit: sha, digest: z.string().regex(/^sha256:[0-9a-f]{64}$/) })

/** Whether the tag of the last release can be trusted as the start of the range. */
function isProven(reads: Reads, last: LastRelease, baseline: typeof BASELINE): boolean {
  if (last.version === baseline.version) return last.commit === baseline.commit
  if (!newer(last.version, baseline.version) || last.record === null) return false
  let raw: unknown
  let record: z.infer<typeof readyRecord>
  try {
    raw = strictJson(last.record)
    record = readyRecord.parse(raw)
  } catch {
    return false
  }
  if (record.tag !== `v${last.version}` || record.version !== last.version || record.commit !== last.commit)
    return false
  const signed = reads.readyRecords(record.digest)
  return signed.length > 0 && signed.every((predicate) => isDeepStrictEqual(predicate, raw))
}

function bump(previous: string, size: number): string {
  const [major, minor, patch] = previous.split('.').map(Number) as [number, number, number]
  if (size === 3) return `${major + 1}.0.0`
  return size === 2 ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`
}

function parseDecision(raw: Buffer | null): Decision | string {
  if (raw === null) return 'decision_missing'
  try {
    return decisionSchema.parse(strictJson(raw.toString('utf8')))
  } catch {
    return 'decision_invalid'
  }
}

const liveSet = z.enum(LIVE_SETS)
const liveHeader = z.strictObject({
  header: z.literal(true),
  schemaVersion: z.literal(1),
  set: liveSet,
  commit: sha.nullable(),
  tree: sha.nullable(),
  clean: z.boolean(),
  mode: z.enum(['live', 'synthetic']),
  startedAt: z.iso.datetime(),
  cases: z.array(text)
})
const liveRow = z.strictObject({
  set: liveSet,
  id: text,
  index: z.number().int().nonnegative(),
  ms: z.number(),
  state: text,
  tools: z.array(z.string()),
  passed: z.boolean(),
  failed: z.array(z.string())
})
const liveSummary = z.strictObject({
  summary: z.literal(true),
  startedAt: z.iso.datetime(),
  set: liveSet,
  count: z.number().int(),
  passed: z.number().int(),
  failed: z.number().int()
})
const liveLine = z.union([liveHeader, liveRow, liveSummary])

/**
 * The result file is the JSON lines of the `tools` and `persona` runs (`src/live/run.ts`), in one file.
 * `started` is when the latest of those runs began; each must begin after `candidateAt`.
 */
function liveEvidence(
  reads: Reads,
  raw: Buffer | null,
  live: Decision['live'],
  candidate: { head: string | null; base: string; tree: string | null },
  candidateAt: number
): { reasons: string[]; started: number } {
  const { tree } = candidate
  const reasons: string[] = []
  if (candidate.head !== null && live.head !== candidate.head) reasons.push('live_other_head')
  if (live.base !== candidate.base) reasons.push('live_other_base')
  if (tree !== null && live.tree !== tree) reasons.push('live_other_tree')
  const held = (reason: string) => ({ reasons: [...reasons, reason], started: 0 })
  if (raw === null) return held('live_file_missing')
  if (createHash('sha256').update(raw).digest('hex') !== live.sha256) return held('live_hash_mismatch')
  let lines: z.infer<typeof liveLine>[]
  try {
    lines = raw
      .toString('utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => liveLine.parse(strictJson(line)))
  } catch {
    return held('live_result_invalid')
  }
  let started = 0
  for (const set of LIVE_SETS) {
    const own = lines.filter((line) => line.set === set)
    const headers = own.filter((line) => 'header' in line)
    const summaries = own.filter((line) => 'summary' in line)
    const rows = own.filter((line) => 'id' in line)
    const [header] = headers
    const [summary] = summaries
    if (!header || !summary) {
      reasons.push(`live_missing:${set}`)
      continue
    }
    if (headers.length > 1 || summaries.length > 1) reasons.push(`live_duplicate:${set}`)
    started = Math.max(started, Date.parse(header.startedAt))
    if (Date.parse(header.startedAt) <= candidateAt) reasons.push('live_stale')
    if (header.mode !== 'live') reasons.push(`live_synthetic:${set}`)
    if (!header.clean) reasons.push(`live_dirty:${set}`)
    if (tree !== null && header.tree !== tree) reasons.push('live_other_tree')
    if (rows.some((row) => !row.passed || row.failed.length > 0 || row.state !== 'delivered')) {
      reasons.push('live_failed')
    }
    const passed = rows.filter((row) => row.passed).length
    const counted = { count: rows.length, passed, failed: rows.length - passed }
    const { count, failed, startedAt } = summary
    if (
      !isDeepStrictEqual(
        { count, passed: summary.passed, failed, startedAt },
        { ...counted, startedAt: header.startedAt }
      )
    ) {
      reasons.push(`live_summary_mismatch:${set}`)
    }
    if (tree === null) continue
    let expected: string[]
    try {
      const path = `live/${set}.yml`
      expected = parseLiveSet(reads.show(tree, path) ?? '', path).cases.map(caseId)
    } catch {
      reasons.push(`live_set_unreadable:${set}`)
      continue
    }
    const ran = rows.map((row) => row.id)
    const placed = rows.every((row, at) => row.index === at)
    if (!placed || !isDeepStrictEqual(header.cases, expected) || !isDeepStrictEqual(ran, expected)) {
      reasons.push(`live_cases:${set}`)
    }
  }
  return { reasons, started }
}

export interface Trust {
  now: () => number
  baseline: typeof BASELINE
}

export function cut(
  reads: Reads,
  inputs: { pr: number; decision: string; record: string },
  { now, baseline }: Trust = { now: Date.now, baseline: BASELINE }
): Answer {
  const reasons: string[] = []
  /** The files this run was given, and the result file the decision names. */
  const files = () => {
    const decision = reads.localFile(inputs.decision)
    const parsed = parseDecision(decision)
    const live = typeof parsed === 'string' ? null : resolve(dirname(inputs.decision), parsed.live.file)
    return { decision, record: reads.localFile(inputs.record), live: live === null ? null : reads.localFile(live) }
  }
  /** Everything outside this run that the answer depends on. */
  const observe = () => {
    const releases = reads
      .openPulls()
      .filter((pull) => pull.branch.startsWith(RELEASE_BRANCH))
      .sort((a, b) => a.number - b.number)
    const review = releases.some((pull) => pull.number === inputs.pr) ? reads.review(inputs.pr, inputs.record) : null
    const base = reads.mainHead()
    const last = reads.lastRelease()
    return { releases, review, base, last, proven: isProven(reads, last, baseline), files: files() }
  }
  const seen = observe()
  const { releases, review, base, last } = seen
  const pull = releases.find((entry) => entry.number === inputs.pr)
  if (!pull) reasons.push('release_pr_missing')
  if (releases.some((entry) => entry.number !== inputs.pr)) reasons.push('second_release_pr')
  if (pull && pull.author !== RELEASE_AUTHOR) reasons.push('author_not_app')
  if (pull?.draft) reasons.push('pr_draft')
  if (pull && pull.baseRef !== 'main') reasons.push('base_not_main')

  const head = pull?.head ?? null
  reads.fetch([base, last.commit, ...(head ? [head] : [])])

  let tree: string | null = null
  if (review) {
    reasons.push(...review.reasons.map((reason) => `review:${reason}`))
    if (review.decision !== 'proceed' && review.reasons.length === 0) reasons.push('review:hold')
    if ((review.head && review.head !== head) || (review.base && review.base !== base)) reasons.push('candidate_moved')
    tree = review.tree
  }

  const parsed = parseDecision(seen.files.decision)
  const decision = typeof parsed === 'string' ? null : parsed
  if (typeof parsed === 'string') reasons.push(parsed)

  if (!seen.proven) reasons.push('last_release_unproven')
  if (!reads.isAncestor(last.commit, base)) reasons.push('last_release_not_on_base')
  const commits = reads.commits(last.commit, base)
  const releasable = commits.filter((commit) => level(commit) > 0)
  const size = Math.max(0, ...releasable.map(level))
  // Newest first, so a later footer replaces an earlier one.
  const releaseAs = commits.map((commit) => RELEASE_AS.exec(commit.message)?.[1]).find(Boolean)
  if (releaseAs && !decision?.overrideReason) reasons.push('release_as_without_reason')
  if (releaseAs && !newer(releaseAs, last.version)) reasons.push('release_as_not_newer')
  const next = releaseAs && decision?.overrideReason ? releaseAs : size ? bump(last.version, size) : null
  if (next === null) reasons.push('nothing_releasable')

  // What a rebase merge would land; the head stands in when the review could not compute it.
  const candidate = tree ?? head
  if (candidate) {
    const files = reads.changedFiles(base, candidate)
    if (files.some((file) => !ALLOWED.includes(file))) reasons.push('extra_files')
  }

  if (next !== null) {
    if (candidate) {
      const named = (path: string, key: string): unknown => {
        try {
          return (strictJson(reads.show(candidate, path) ?? '') as Record<string, unknown>)[key]
        } catch {
          return undefined
        }
      }
      if (named('package.json', 'version') !== next) reasons.push('version_mismatch:package')
      if (named('.release-please-manifest.json', '.') !== next) reasons.push('version_mismatch:manifest')
      try {
        const entry = releaseNotes(reads.show(candidate, 'CHANGELOG.md') ?? '', next)
        reasons.push(...changelogReasons(entry, commits, releasable))
      } catch (error) {
        const undated = (error as Error).message.includes('has no date')
        reasons.push(undated ? 'changelog_undated' : 'version_mismatch:changelog')
      }
    }

    const notes = reads.show(base, notesPath(next))
    if (notes === null) reasons.push('notes_missing')
    else {
      reasons.push(...notesProblems(notes, next))
      const manual =
        commits.some(isBreaking) ||
        reads.changedFiles(last.commit, base).some((file) => OPERATOR_PATHS.some((path) => file.startsWith(path)))
      if (manual && !requiresOperator(notes)) reasons.push('manual_line_missing')
    }
  }

  if (decision) {
    if (decision.decision !== 'ship') reasons.push('decision_hold')
    if (head && decision.head !== head) reasons.push('decision_other_head')
    if (decision.base !== base) reasons.push('decision_other_base')
    if (tree && decision.tree !== tree) reasons.push('decision_other_tree')
    if (next && decision.version !== next) reasons.push('decision_other_version')
    const candidateAt = Math.max(reads.committedAt(base), ...(head ? [reads.committedAt(head)] : []))
    const live = liveEvidence(reads, seen.files.live, decision.live, { head, base, tree }, candidateAt)
    reasons.push(...live.reasons)
    const decided = Date.parse(decision.decidedAt)
    if (decided <= Math.max(live.started, candidateAt)) reasons.push('decision_stale')
    if (decided > now() + CLOCK_SKEW_MS) reasons.push('decision_in_future')
  }

  if (!isDeepStrictEqual(observe(), seen)) reasons.push('moved')

  const unique = [...new Set(reasons)]
  const answer = unique.length === 0 && tree !== null ? 'ship' : 'hold'
  return { answer, reasons: unique, pr: inputs.pr, version: next, head, base, tree }
}

/** The real `Reads`: `gh` and `git` through the review gate's runner, which has no shell and a timeout. */
export function realReads(run: Run, records: Reads['readyRecords']): Reads {
  const call = (command: 'gh' | 'git', args: string[]) => {
    const result = run(command, args)
    if (result.code !== 0) throw new Error(`${command} failed`)
    return result.stdout
  }
  const api = (path: string, ...flags: string[]) => JSON.parse(call('gh', ['api', ...flags, `repos/${REPO}/${path}`]))
  const pullPages = z.array(
    z.array(
      z.object({
        number: z.number().int().positive(),
        draft: z.boolean(),
        base: z.object({ ref: z.string(), sha }),
        head: z.object({ ref: z.string(), sha }),
        user: z.object({ login: z.string() }).nullable()
      })
    )
  )
  const git = (...args: string[]) => call('git', args)
  const remote = (...refs: string[]) =>
    new Map(
      git('ls-remote', 'origin', ...refs)
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('\t').reverse() as [string, string])
    )
  const fetch = (commits: string[]) =>
    void git('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ...commits)

  return {
    openPulls: () =>
      pullPages
        .parse(api('pulls?state=open&per_page=100', '--paginate', '--slurp'))
        .flat()
        .map((pull) => ({
          number: pull.number,
          draft: pull.draft,
          baseRef: pull.base.ref,
          baseSha: pull.base.sha,
          branch: pull.head.ref,
          head: pull.head.sha,
          author: pull.user?.login ?? ''
        })),
    lastRelease() {
      const latest = z
        .object({ tag_name: z.string(), assets: z.array(z.object({ name: z.string() })) })
        .parse(api('releases/latest'))
      const tag = latest.tag_name
      const ref = `refs/tags/${tag}`
      const refs = remote(ref, `${ref}^{}`)
      // An annotated tag lists the commit under `^{}`.
      const commit = sha.parse(refs.get(`${ref}^{}`) ?? refs.get(ref))
      const record = latest.assets.some((asset) => asset.name === ASSET)
        ? call('gh', ['release', 'download', tag, '--repo', REPO, '--pattern', ASSET, '--output', '-'])
        : null
      return { version: version.parse(tag.replace(/^v/, '')), commit, record }
    },
    readyRecords: records,
    mainHead: () => sha.parse(remote('refs/heads/main').get('refs/heads/main')),
    fetch,
    isAncestor(commit, of) {
      const { code } = run('git', ['merge-base', '--is-ancestor', commit, of])
      if (code > 1) throw new Error('git failed')
      return code === 0
    },
    commits: (from, to) =>
      git('log', '-z', '--format=%H%n%B', `${from}..${to}`)
        .split('\0')
        .filter(Boolean)
        .map((entry) => ({ hash: entry.slice(0, 40), message: entry.slice(41) })),
    changedFiles: (from, to) => git('diff', '--name-only', '--no-renames', '-z', from, to).split('\0').filter(Boolean),
    show(revision, path) {
      const result = run('git', ['show', `${revision}:${path}`])
      return result.code === 0 ? result.stdout : null
    },
    committedAt(commit) {
      const at = Date.parse(git('show', '-s', '--format=%cI', commit).trim())
      if (!Number.isFinite(at)) throw new Error('git gave no commit date')
      return at
    },
    review: (pr, record) => reviewCheck(run, pr, record),
    localFile(path) {
      try {
        return readFileSync(path)
      } catch {
        return null
      }
    }
  }
}

/** Promotion's own provenance check of the ready record. */
const verifiedRecords = (digest: string) => realOps(Date.now() + BUDGET.readTimeoutMs * 3).records(READY_TYPE, digest)

export function main(
  argv: string[],
  run: Run,
  print: (line: string) => void,
  trust: Partial<Trust> & { records?: Reads['readyRecords'] } = {}
): number {
  let pr: number | null = null
  const unavailable = (reason: string) => {
    const empty = { version: null, head: null, base: null, tree: null }
    print(JSON.stringify({ answer: 'hold', reasons: [reason], pr, ...empty }))
    return 2
  }
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { pr: { type: 'string' }, decision: { type: 'string' }, record: { type: 'string' } }
    })
    if (/^[1-9]\d*$/.test(values.pr ?? '')) pr = Number(values.pr)
    const { decision, record } = values
    if (positionals.join(' ') !== 'check' || pr === null || !decision || !record) return unavailable('usage')
    const { now = Date.now, baseline = BASELINE, records = verifiedRecords } = trust
    const answer = cut(realReads(run, records), { pr, decision, record }, { now, baseline })
    print(JSON.stringify(answer))
    return answer.answer === 'ship' ? 0 : 1
  } catch {
    // Anything unexpected is a hold. The error itself is not printed: it could carry a token.
    return unavailable('dependency_unavailable')
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) process.exitCode = main(process.argv.slice(2), makeRun(process.cwd()), (line) => console.log(line))
