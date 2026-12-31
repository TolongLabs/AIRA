// Checks a review record against the live pull request, as specified in
// `docs/references/git-workflow.md` "Review Record". It holds by default. It cannot prove who wrote the
// record and GitHub does not run it, so every answer says `enforcement: 'local'`.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'

export type Run = (command: 'gh' | 'git', args: string[]) => { code: number; stdout: string }

const TIMEOUT_MS = 60_000
const REQUIRED_CHECKS = [
  { workflow: '.github/workflows/ci.yml', names: ['check', 'site', 'scan', 'image', 'images-ok'] },
  { workflow: '.github/workflows/pr-header.yml', names: ['PR header'] }
]
const ACTIONS_APP_ID = 15368
// The release and graph workflows open pull requests with the same GitHub App.
const TRUSTED_APP = 'tolonglabs-release[bot]'
const INSIDERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const POLICY_FILES = ['docs/references/git-workflow.md', 'scripts/review-gate.ts', 'scripts/pr-header.ts']
const WORKFLOWS = '.github/workflows'
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const MAX_PAGES = 30
const MAX_RECORD_BYTES = 1024 * 1024
// The branch activity types that say who put a commit on a branch.
const PUSHES = ['push', 'force_push', 'branch_creation']
const CHANGED_DURING = 'changed_during_check'

const sha = z.string().regex(/^[0-9a-f]{40}$/)
// A name from GitHub or Git is compared as given: trimming would make `topic` and `topic\u00a0` one branch.
const exact = z.string().min(1)
// Someone a record names: also as given, but never blank.
const personName = z.string().regex(/\S/u)
// What a person writes in a record.
const text = z.string().trim().min(1)
const count = z.number().int().nonnegative()
const prNumber = z.number().int().positive()

const factsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  pr: prNumber,
  author: personName,
  latestPusher: personName,
  head: sha,
  base: sha,
  tree: sha,
  files: z.array(z.string().min(1)),
  policy: z.string().regex(/^[0-9a-f]{64}$/)
})
export type Facts = z.infer<typeof factsSchema>

const reviewerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('person'), login: personName }),
  z.strictObject({ kind: z.literal('machine'), role: text, sessionId: text, jobId: text })
])

export const recordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  facts: factsSchema,
  review: z.strictObject({
    reviewer: reviewerSchema,
    authoringSessions: z.array(text),
    integratingSessions: z.array(text),
    interfaces: z.array(text),
    tests: z.array(text).min(1),
    counterexample: text,
    openFindings: z.array(text),
    verdict: z.enum(['pass', 'reject'])
  })
})
export type ReviewRecord = z.infer<typeof recordSchema>

const repositorySchema = z.strictObject({ nameWithOwner: factsSchema.shape.repository })
const pullSchema = z.strictObject({
  data: z.strictObject({
    repository: z.strictObject({
      pullRequest: z.strictObject({
        number: prNumber,
        state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
        isDraft: z.boolean(),
        mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
        authorAssociation: exact,
        author: z.strictObject({ __typename: exact, login: exact }).nullable(),
        headRefOid: sha,
        headRefName: exact,
        headRepository: repositorySchema.nullable(),
        baseRefName: exact,
        baseRef: z.strictObject({ target: z.strictObject({ oid: sha }) }).nullable(),
        reviewThreads: z.strictObject({
          totalCount: count,
          pageInfo: z.strictObject({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          nodes: z.array(z.strictObject({ id: exact, isResolved: z.boolean() }))
        })
      })
    })
  })
})
type Pull = z.infer<typeof pullSchema>['data']['repository']['pullRequest']

const activitySchema = z.array(z.strictObject({ id: count, after: sha, activity_type: exact, actor: exact.nullable() }))
const checkRunSchema = z.strictObject({
  id: count,
  name: z.string(),
  head_sha: sha,
  status: z.string(),
  conclusion: z.string().nullable(),
  app_id: count.nullable(),
  suite_id: count
})
const workflowRunSchema = z.strictObject({
  id: count,
  path: z.string(),
  event: z.string(),
  head_sha: sha,
  head_branch: z.string().nullable(),
  head_repository: z.string().nullable(),
  run_number: count,
  run_attempt: prNumber,
  check_suite_id: count,
  prs: z.array(prNumber)
})
type WorkflowRun = z.infer<typeof workflowRunSchema>
const jobSchema = z.strictObject({
  id: count,
  run_id: count,
  run_attempt: prNumber,
  head_sha: sha,
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable()
})
const userSchema = z.strictObject({ login: exact, type: exact })

const PULL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number state isDraft mergeable authorAssociation author { __typename login }
      headRefOid headRefName headRepository { nameWithOwner } baseRefName baseRef { target { ... on Commit { oid } } }
      reviewThreads(first: 100, after: $cursor) { totalCount pageInfo { hasNextPage endCursor } nodes { id isResolved } }
    }
  }
}`

/** A dependency did not answer. The message is never printed: it could carry a token. */
class Unavailable extends Error {}

// Replacing a bad byte would make two different file names equal. A leading BOM is kept, as before.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function makeRun(cwd: string): Run {
  return (command, args) => {
    const result = spawnSync(command, args, {
      cwd,
      timeout: TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GH_PROMPT_DISABLED: '1' }
    })
    if (result.error || result.status === null) throw new Unavailable()
    try {
      return { code: result.status, stdout: utf8.decode(result.stdout) }
    } catch {
      throw new Unavailable()
    }
  }
}

function output(run: Run, command: 'gh' | 'git', args: string[]): string {
  const result = run(command, args)
  if (result.code !== 0) throw new Unavailable()
  return result.stdout
}

function gh<T>(run: Run, schema: z.ZodType<T>, args: string[]): T {
  const raw = output(run, 'gh', args)
  try {
    return schema.parse(JSON.parse(raw))
  } catch {
    throw new Unavailable()
  }
}

function fetchCommits(run: Run, commits: string[]): void {
  output(run, 'git', ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ...commits])
}

/** Returns null on a conflict. Attributes are read from the empty tree: GitHub runs no local merge driver. */
function mergeTree(run: Run, args: string[]): string | null {
  const result = run('git', [`--attr-source=${EMPTY_TREE}`, 'merge-tree', '--write-tree', ...args])
  if (result.code === 1) return null
  if (result.code !== 0) throw new Unavailable()
  return sha.parse(result.stdout.split('\n')[0])
}

// A rebase merge replays each commit of `base..head` onto the base in order: a three-way merge of the tree so far
// with that commit, taking the commit's parent as the merge base. The one-step merge of head into base gives the
// same tree for most linear ranges, but not all: a change the base already has and the branch later reverts is lost
// by the one-step merge and kept by the replay. So both are computed, and the gate holds unless they agree. A merge
// commit has no single parent to replay from, and GitHub refuses to rebase it.
function candidateTree(run: Run, base: string, head: string): { tree: string } | { reason: string } {
  const range = output(run, 'git', ['rev-list', '--reverse', '--topo-order', '--parents', `${base}..${head}`])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' '))
  if (range.length === 0) return { reason: 'empty_range' }
  if (range.some((commit) => commit.length !== 2)) return { reason: 'merge_commit_in_range' }
  const merged = mergeTree(run, [base, head])
  if (merged === null) return { reason: 'merge_conflict' }
  let replayed = output(run, 'git', ['rev-parse', `${base}^{tree}`]).trim()
  for (const [commit, parent] of range) {
    const next = mergeTree(run, [`--merge-base=${parent}`, replayed, commit!])
    if (next === null) return { reason: 'merge_conflict' }
    replayed = next
  }
  return replayed === merged ? { tree: merged } : { reason: 'rebase_tree_differs' }
}

function policyDigest(run: Run, base: string): string | null {
  const entries = output(run, 'git', ['ls-tree', '-r', '-z', '--full-tree', base, '--', ...POLICY_FILES, WORKFLOWS])
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t')
      const [meta, path] = [entry.slice(0, tab), entry.slice(tab + 1)]
      const [mode = '', type, blob = ''] = meta.split(' ')
      return { path, blob, regular: type === 'blob' && (mode === '100644' || mode === '100755') }
    })
  const regular = new Set(entries.filter((entry) => entry.regular).map((entry) => entry.path))
  const required = [...POLICY_FILES, ...REQUIRED_CHECKS.map((check) => check.workflow)]
  if (entries.some((entry) => /\p{Cc}/u.test(entry.path))) return null
  if (!required.every((path) => regular.has(path))) return null
  const lines = entries.sort((a, b) => (a.path < b.path ? -1 : 1)).map((e) => `${e.path}\0${e.blob}\n`)
  return createHash('sha256').update(lines.join('')).digest('hex')
}

/** Everything on a pull request page that a decision rests on. */
function identity({ reviewThreads, ...pull }: Pull): string {
  return JSON.stringify([pull, reviewThreads.totalCount])
}

type Threads = [id: string, resolved: boolean][]

/**
 * Reads the pull request and every page of its review threads. Every page must describe the same pull request and
 * repeat no thread. `afterFirst` runs between the first page and the next.
 */
function readPull(
  run: Run,
  repository: string,
  pr: number,
  afterFirst?: (pull: Pull) => void
): { pull: Pull; threads: Threads; reasons: string[] } {
  const [owner, name] = repository.split('/')
  let cursor: string | null = null
  let pull: Pull | undefined
  const threads = new Map<string, boolean>()
  let repeated = false
  let open = false
  let changed = false
  let complete = false
  for (let page = 0; page < MAX_PAGES; page++) {
    const args = ['api', 'graphql', '-f', `query=${PULL_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`]
    args.push('-F', `number=${pr}`)
    if (cursor !== null) args.push('-f', `cursor=${cursor}`)
    const next: Pull = gh(run, pullSchema, args).data.repository.pullRequest
    if (next.number !== pr) throw new Unavailable()
    if (page === 0) afterFirst?.(next)
    pull ??= next
    changed ||= identity(next) !== identity(pull)
    const { nodes, pageInfo, totalCount } = next.reviewThreads
    for (const { id, isResolved } of nodes) {
      repeated ||= threads.has(id)
      open ||= !isResolved
      threads.set(id, isResolved)
    }
    cursor = pageInfo.endCursor
    if (!pageInfo.hasNextPage) complete = !repeated && threads.size === totalCount
    if (!pageInfo.hasNextPage || cursor === null) break
  }
  const reasons = !complete ? ['threads_incomplete'] : open ? ['thread_open'] : []
  return {
    pull: pull!,
    threads: [...threads].sort(([a], [b]) => (a < b ? -1 : 1)),
    reasons: changed ? [...reasons, CHANGED_DURING] : reasons
  }
}

type Push = { id: number; actor: string } | null

function latestPush(run: Run, pull: Pull): Push {
  if (!pull.headRepository) return null
  const ref = encodeURIComponent(`refs/heads/${pull.headRefName}`)
  const entries = gh(run, activitySchema, [
    'api',
    `repos/${pull.headRepository.nameWithOwner}/activity?ref=${ref}&direction=desc&per_page=30`,
    '--jq',
    '[.[] | {id, after, activity_type, actor: .actor.login}]'
  ])
  // The newest activity must be the push that made this head.
  const [newest] = entries
  const pushed = newest && PUSHES.includes(newest.activity_type)
  if (!pushed || newest.after !== pull.headRefOid || !newest.actor) return null
  return { id: newest.id, actor: newest.actor }
}

/** Reads every page of a counted list. Null when the pages do not add up to one complete list. */
function readList<T extends { id: number }>(
  run: Run,
  item: z.ZodType<T>,
  key: string,
  path: string,
  jq: string
): T[] | null {
  const schema = z.strictObject({ total_count: count, [key]: z.array(item) })
  const items: T[] = []
  let total: number | undefined
  for (let page = 1; page <= MAX_PAGES; page++) {
    const separator = path.includes('?') ? '&' : '?'
    const url = `${path}${separator}per_page=100&page=${page}`
    const body = gh(run, schema, ['api', url, '--jq', `{total_count, ${key}: [.${key}[] | ${jq}]}`])
    total ??= body.total_count as number
    if (body.total_count !== total) return null
    const next = body[key] as T[]
    items.push(...next)
    if (items.length >= total || next.length === 0) break
  }
  const complete = items.length === total && new Set(items.map((i) => i.id)).size === items.length
  return complete ? items : null
}

/** The reasons the checks give, the runs they chose, and everything read, so that two reads can be compared. */
type Checks = { reasons: string[]; runs: WorkflowRun[]; seen: string }

const byId = <T extends { id: number }>(items: T[]) => [...items].sort((a, b) => a.id - b.id)

/**
 * A required check is a job of its own workflow: the newest `pull_request` run for the reviewed head, in that run's
 * current attempt. The check run of the same id must agree with the job, and no other source may use the name.
 */
function readChecks(run: Run, repository: string, pr: number, pull: Pull, before?: Checks): Checks {
  const head = pull.headRefOid
  const api = `repos/${repository}`
  const attempt = (r: WorkflowRun) => `${api}/actions/runs/${r.id}/attempts/${r.run_attempt}/jobs`
  const readJobs = (r: WorkflowRun) =>
    readList(run, jobSchema, 'jobs', attempt(r), '{id, run_id, run_attempt, head_sha, name, status, conclusion}')
  // Jobs before the workflow list: a rerun between the two calls then shows in the list.
  const early = new Map((before?.runs ?? []).map((r) => [attempt(r), readJobs(r)]))
  const checks = readList(
    run,
    checkRunSchema,
    'check_runs',
    `${api}/commits/${head}/check-runs?filter=all`,
    '{id, name, head_sha, status, conclusion, app_id: .app.id, suite_id: .check_suite.id}'
  )
  const runs = readList(
    run,
    workflowRunSchema,
    'workflow_runs',
    `${api}/actions/runs?head_sha=${head}`,
    '{id, path, event, head_sha, head_branch, head_repository: .head_repository.full_name, run_number, ' +
      'run_attempt, check_suite_id, prs: [.pull_requests[].number]}'
  )
  const incomplete = { reasons: ['checks_incomplete'], runs: [], seen: '' }
  if (!checks || !runs || [...checks, ...runs].some((entry) => entry.head_sha !== head)) return incomplete

  const reasons: string[] = []
  const selected: WorkflowRun[] = []
  const read: unknown[] = []
  for (const { workflow, names } of REQUIRED_CHECKS) {
    const started = runs.filter((r: WorkflowRun) => r.path === workflow && r.event === 'pull_request')
    const branch = [pull.headRefName, null]
    const source = [pull.headRepository?.nameWithOwner, null]
    const possible = started.filter((r) => branch.includes(r.head_branch) && source.includes(r.head_repository))
    const own = possible.filter((r) => r.head_branch !== null && r.head_repository !== null)
    const foreign = (r: WorkflowRun) => r.prs.some((named) => named !== pr)
    const suites = new Set(own.filter((r) => !foreign(r)).map((r) => r.check_suite_id))
    const [newest, second] = [...own].sort((a, b) => b.run_number - a.run_number)
    const tied = newest !== undefined && second?.run_number === newest.run_number
    // A run GitHub lists without its branch or repository may be this pull request's newest one.
    const unplaced = possible.some((r) => !own.includes(r) && r.run_number >= (newest?.run_number ?? 0))
    if (unplaced) reasons.push('checks_incomplete')
    const known = newest && early.get(attempt(newest))
    const jobs = newest && (known === undefined ? readJobs(newest) : known)
    if (jobs === null) return incomplete
    if (jobs?.some((j) => j.run_id !== newest!.id || j.run_attempt !== newest!.run_attempt || j.head_sha !== head)) {
      return incomplete
    }
    if (newest) selected.push(newest)
    read.push([byId(possible), byId(jobs ?? [])])

    for (const name of names) {
      const code = name.toLowerCase().replace(/ /g, '-')
      const named = checks.filter((c) => c.name === name)
      if (named.some((c) => !suites.has(c.suite_id))) reasons.push(`check_wrong_source:${code}`)
      if (newest && foreign(newest)) reasons.push(`check_other_pr:${code}`)
      const [job, another] = jobs?.filter((j) => j.name === name) ?? []
      if (!job) {
        reasons.push(`check_missing:${code}`)
        continue
      }
      // A check run newer than the job in the same suite is an attempt the job list did not show.
      const later = named.some((c) => c.suite_id === newest!.check_suite_id && c.id > job.id)
      if (tied || another || later) reasons.push(`check_ambiguous:${code}`)
      const seen = named.find((c) => c.id === job.id)
      const agrees =
        seen?.app_id === ACTIONS_APP_ID &&
        seen.suite_id === newest!.check_suite_id &&
        seen.status === job.status &&
        seen.conclusion === job.conclusion
      if (!agrees) reasons.push(`check_inconsistent:${code}`)
      if (job.status !== 'completed' || job.conclusion !== 'success') reasons.push(`check_not_successful:${code}`)
    }
  }
  const required = REQUIRED_CHECKS.flatMap((entry) => entry.names)
  const named = byId(checks.filter((c) => required.includes(c.name)))
  return { reasons, runs: selected, seen: JSON.stringify([reasons, read, named]) }
}

type Live = {
  facts: Partial<Facts> & { pr: number }
  outsider: boolean
  reasons: string[]
  pull: Pull
  /** Reads the live state again, the pull request last. Call it immediately before the answer. */
  confirm: (checks?: Checks) => string[]
}

function collect(run: Run, pr: number): Live {
  const repository = gh(run, repositorySchema, ['repo', 'view', '--json', 'nameWithOwner']).nameWithOwner
  const sample: { push: Push } = { push: null }
  const first = readPull(run, repository, pr, (page) => (sample.push = latestPush(run, page)))
  const { pull } = first
  const { push } = sample
  const reasons = [...first.reasons]
  if (pull.state !== 'OPEN' || pull.isDraft) reasons.push('pr_not_open')
  if (pull.baseRefName !== 'main' || !pull.baseRef) reasons.push('base_not_main')
  if (pull.mergeable === 'UNKNOWN') reasons.push('mergeability_unknown')
  if (pull.mergeable === 'CONFLICTING') reasons.push('not_mergeable')

  const bot = pull.author?.__typename === 'Bot'
  const author = pull.author ? `${pull.author.login}${bot ? '[bot]' : ''}` : undefined
  if (!author) reasons.push('author_unknown')
  const pusher = push?.actor
  if (!pusher) reasons.push('pusher_unknown')
  const outsider = !INSIDERS.has(pull.authorAssociation) && !(bot && author === TRUSTED_APP)

  const head = pull.headRefOid
  const base = pull.baseRef?.target.oid
  const facts: Live['facts'] = { schemaVersion: 1, repository, pr, author, latestPusher: pusher, head, base }
  if (base) {
    fetchCommits(run, [base, head])
    const candidate = candidateTree(run, base, head)
    if ('reason' in candidate) reasons.push(candidate.reason)
    else {
      facts.tree = candidate.tree
      facts.files = output(run, 'git', ['diff-tree', '-r', '-z', '--name-only', '--no-renames', base, candidate.tree])
        .split('\0')
        .filter(Boolean)
    }
    facts.policy = policyDigest(run, base) ?? undefined
    if (!facts.policy) reasons.push('policy_file_missing')
  }
  const confirm = (checks?: Checks) => {
    const again = checks && readChecks(run, repository, pr, pull, checks)
    const pushNow = latestPush(run, pull)
    // Nothing may be read after the pull request: the answer is as fresh as this call.
    const last = readPull(run, repository, pr)
    const state = ({ pull, threads, reasons }: typeof first) => JSON.stringify([identity(pull), threads, reasons])
    const same =
      again?.seen === checks?.seen && JSON.stringify(pushNow) === JSON.stringify(push) && state(last) === state(first)
    return [...(again?.reasons ?? []), ...last.reasons, ...(same ? [] : [CHANGED_DURING])]
  }
  return { facts, outsider, reasons, pull, confirm }
}

const unique = (reasons: string[]) => [...new Set(reasons)]

function independenceReasons(run: Run, { review }: ReviewRecord, live: Live): string[] {
  const { reviewer } = review
  if (reviewer.kind === 'machine') {
    const reasons = live.outsider ? ['human_reviewer_required'] : []
    const own = [reviewer.sessionId, reviewer.jobId].map((id) => id.toLowerCase())
    const theirs = [...review.authoringSessions, ...review.integratingSessions].map((id) => id.toLowerCase())
    if (review.authoringSessions.length === 0 || review.integratingSessions.length === 0) {
      reasons.push('reviewer_unidentified')
    } else if (own.some((id) => theirs.includes(id))) reasons.push('reviewer_not_independent')
    return reasons
  }
  const login = reviewer.login.toLowerCase()
  if (login.endsWith('[bot]')) return ['reviewer_is_bot']
  if (!/^[a-z0-9-]+$/.test(login)) return ['reviewer_unidentified']
  const same = [live.facts.author, live.facts.latestPusher].some((other) => other?.toLowerCase() === login)
  if (same) return ['reviewer_not_independent']
  const user = gh(run, userSchema, ['api', `users/${login}`, '--jq', '{login, type}'])
  return user.type === 'User' && user.login.toLowerCase() === login ? [] : ['reviewer_is_bot']
}

const CHANGED: [keyof Facts, string][] = [
  ['repository', 'record_other_repository'],
  ['pr', 'record_other_pr'],
  ['author', 'author_changed'],
  ['latestPusher', 'pusher_changed'],
  ['head', 'head_changed'],
  ['base', 'base_changed'],
  ['tree', 'tree_changed'],
  ['files', 'files_changed'],
  ['policy', 'policy_changed']
]

/** `json` must already parse. A parser keeps the last of two equal keys, so a reader could see the other one. */
export function hasDuplicateKey(json: string): boolean {
  const open: Set<string>[] = []
  // Strings are matched whole, so braces inside them are skipped. A string before a colon is a key.
  for (const [token, key, colon] of json.matchAll(/("[^"\\]*(?:\\.[^"\\]*)*")(\s*:)?|[{}]/g)) {
    if (token === '{') open.push(new Set())
    else if (token === '}') open.pop()
    else if (colon) {
      const name = JSON.parse(key!) as string
      if (open.at(-1)!.has(name)) return true
      open.at(-1)!.add(name)
    }
  }
  return false
}

function readRecord(path: string): ReviewRecord | string {
  let file: number
  try {
    // Without O_NONBLOCK, opening a pipe waits for a writer.
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch {
    return 'record_missing'
  }
  try {
    const stat = fstatSync(file)
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return 'record_invalid'
    const raw = utf8.decode(readFileSync(file))
    const record = recordSchema.parse(JSON.parse(raw))
    return hasDuplicateKey(raw) ? 'record_invalid' : record
  } catch {
    return 'record_invalid'
  } finally {
    closeSync(file)
  }
}

/** Creates a new file only: `wx` refuses whatever is already at the path, a link to anywhere included. */
function createFile(path: string, content: string): boolean {
  try {
    writeFileSync(path, content, { flag: 'wx' })
    return true
  } catch {
    return false
  }
}

type Answer<Decision extends string> = {
  decision: Decision
  enforcement: 'local'
  reasons: string[]
  pr: number | null
  head: string | null
  base: string | null
  tree: string | null
}
export type Result = Answer<'proceed' | 'hold'>
/** `landed` compares trees only, so it has its own words and never says `proceed`. */
export type Landed = Answer<'same_tree' | 'different_tree' | 'hold'> & { landed?: string }

function answer<Decision extends string>(decision: Decision, reasons: string[], facts: Partial<Facts>) {
  return {
    decision,
    enforcement: 'local' as const,
    reasons,
    pr: facts.pr ?? null,
    head: facts.head ?? null,
    base: facts.base ?? null,
    tree: facts.tree ?? null
  }
}

function result(reasons: string[], facts: Partial<Facts>): Result {
  return answer(reasons.length === 0 ? 'proceed' : 'hold', reasons, facts)
}

export function check(run: Run, pr: number, recordPath: string): Result {
  const record = readRecord(recordPath)
  if (typeof record === 'string') return result([record], { pr })
  const live = collect(run, pr)
  const reasons = [...live.reasons]
  for (const [key, reason] of CHANGED) {
    const now = live.facts[key]
    // An unreadable fact already has its own reason.
    if (now !== undefined && JSON.stringify(now) !== JSON.stringify(record.facts[key])) reasons.push(reason)
  }
  if (record.review.verdict !== 'pass') reasons.push('verdict_reject')
  if (record.review.openFindings.length > 0) reasons.push('open_findings')
  reasons.push(...independenceReasons(run, record, live))
  const checks = readChecks(run, live.facts.repository!, pr, live.pull)
  reasons.push(...checks.reasons, ...live.confirm(checks))
  return result(unique(reasons), live.facts)
}

export function landed(run: Run, recordPath: string, commit: string): Landed {
  const record = readRecord(recordPath)
  if (typeof record === 'string') return answer('hold', [record], {})
  const { facts, review } = record
  const refused: string[] = []
  if (review.verdict !== 'pass') refused.push('verdict_reject')
  if (review.openFindings.length > 0) refused.push('open_findings')
  if (refused.length > 0) return answer('hold', refused, facts)
  if (!sha.safeParse(commit).success) return answer('hold', ['commit_not_full_sha'], facts)
  // The pattern matches the end of a ref name, so another ref can answer too: exactly this one line is accepted.
  const advertised = output(run, 'git', ['ls-remote', 'origin', 'refs/heads/main'])
  const main = /^([0-9a-f]{40})\trefs\/heads\/main\n$/.exec(advertised)?.[1]
  if (!main) throw new Unavailable()
  fetchCommits(run, [main])
  const ancestor = run('git', ['merge-base', '--is-ancestor', commit, main])
  if (ancestor.code !== 0) return answer('hold', ['commit_not_on_main'], facts)
  const tree = sha.parse(output(run, 'git', ['rev-parse', `${commit}^{tree}`]).trim())
  const compared =
    tree === facts.tree ? answer('same_tree', [], facts) : answer('different_tree', ['landed_tree_differs'], facts)
  return { ...compared, landed: tree }
}

export function main(argv: string[], run: Run, print: (line: string) => void): number {
  let pr: number | undefined
  try {
    const { values, positionals, tokens } = parseArgs({
      args: argv,
      allowPositionals: true,
      tokens: true,
      options: {
        pr: { type: 'string' },
        out: { type: 'string' },
        record: { type: 'string' },
        commit: { type: 'string' }
      }
    })
    // `parseArgs` keeps the last of two values, so a repeated option names no command.
    const options = tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []))
    const repeated = new Set(options).size !== options.length
    const [command, ...extra] = repeated ? [] : positionals
    if (!repeated && /^[1-9]\d*$/.test(values.pr ?? '')) pr = Number(values.pr)
    let reply: Result | Landed | undefined
    if (extra.length === 0 && command === 'facts' && pr && values.out) {
      const live = collect(run, pr)
      const reasons = unique([...live.reasons, ...live.confirm()])
      const facts = factsSchema.safeParse(live.facts)
      if (reasons.every((reason) => reason === 'thread_open') && facts.success) {
        if (createFile(values.out, `${JSON.stringify(facts.data, null, 2)}\n`)) {
          const { head, base, tree } = facts.data
          print(JSON.stringify({ written: true, pr, head, base, tree }))
          return 0
        }
        reply = result(['out_not_created'], live.facts)
      } else reply = result(reasons, live.facts)
    } else if (extra.length === 0 && command === 'check' && pr && values.record) {
      reply = check(run, pr, values.record)
    } else if (extra.length === 0 && command === 'landed' && values.record && values.commit) {
      reply = landed(run, values.record, values.commit)
    }
    reply ??= result(['usage'], { pr })
    print(JSON.stringify(reply))
    return reply.decision === 'proceed' || reply.decision === 'same_tree' ? 0 : 1
  } catch {
    // Anything unexpected is a hold. The error itself is not printed.
    print(JSON.stringify(result(['dependency_unavailable'], { pr })))
    return 2
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) process.exitCode = main(process.argv.slice(2), makeRun(process.cwd()), (line) => console.log(line))
