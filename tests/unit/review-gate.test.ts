import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type Facts,
  type Landed,
  main,
  makeRun,
  type ReviewRecord,
  type Run,
  recordSchema
} from '../../scripts/review-gate.js'

// Trimmed and anonymized responses for one real pull request head; `HEAD` stands for the commit.
const FIXTURE = readFileSync(new URL('../fixtures/review-gate-checks.json', import.meta.url), 'utf8')

let root: string
let work: string
let origin: string
let base: string
let head: string

const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd: work,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }
  ).trim()

function commit(files: Record<string, string>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true })
    writeFileSync(join(work, path), content)
  }
  git('add', '-A')
  git('commit', '-qm', 'c', '--no-verify')
  return git('rev-parse', 'HEAD')
}

/** Publish the branches the way the gate sees them on GitHub. */
const push = () => git('push', '-qf', 'origin', 'main', 'topic')

type CheckRun = {
  id: number
  name: string
  head_sha: string
  status: string
  conclusion: string | null
  app_id: number | null
  suite_id: number
}
type WorkflowRun = {
  id: number
  path: string
  event: string
  head_sha: string
  head_branch: string | null
  head_repository: string | null
  run_number: number
  run_attempt: number
  check_suite_id: number
  prs: number[]
}
type Job = {
  id: number
  run_id: number
  run_attempt: number
  head_sha: string
  name: string
  status: string
  conclusion: string | null
}
type Github = { runs: WorkflowRun[]; jobs: Job[]; checks: CheckRun[] }

const github = () => JSON.parse(FIXTURE.replaceAll('"HEAD"', `"${head}"`)) as Github
const ciRun = (g: Github) => g.runs.find((r) => r.path === '.github/workflows/ci.yml')!

/** Change one required job and its check run together, as GitHub reports them. */
function alter(name: string, over: Partial<Pick<Job, 'status' | 'conclusion' | 'head_sha'>>) {
  state.github = github()
  Object.assign(
    state.github.jobs.find((j) => j.name === name)!,
    over
  )
  Object.assign(
    state.github.checks.find((c) => c.name === name)!,
    over
  )
}

/** Add a second workflow run on the same head with one job. */
function addRun(over: Partial<WorkflowRun>, name: string, conclusion: string) {
  state.github ??= github()
  const run = { ...ciRun(state.github), id: 9e12, check_suite_id: 9e11, run_number: 9999, ...over }
  const job = { id: 9e13, name, head_sha: head, status: 'completed', conclusion }
  state.github.runs.push(run)
  state.github.jobs.push({ ...job, run_id: run.id, run_attempt: run.run_attempt })
  state.github.checks.push({ ...job, app_id: 15368, suite_id: run.check_suite_id })
}

type State = {
  repository: string
  author: { __typename: string; login: string }
  association: string
  pusher: string | null
  github: Github | null
  totals: number
  mergeable: string
  /** Runs after each GitHub answer, to move the live state while the gate reads it. */
  after: (call: string) => void
  threads: { resolved: boolean[]; total?: number; ids?: string[]; cursor?: string | null; more?: boolean }[]
  /** Replaces the branch activity answer. */
  activity: { id?: number; after: string; activity_type: string }[] | null
  /** Rewrites a Git answer. */
  git: (args: string[], stdout: string) => string
  calls: string[]
  userType: string
  extra: Record<string, unknown>
  down: string | null
}

let state: State

const run: Run = (command, args) => {
  if (command === 'git') {
    const real = makeRun(work)(command, args)
    return { ...real, stdout: state.git(args, real.stdout) }
  }
  state.calls.push(args.join(' '))
  const answer = fakeGh(args)
  state.after(args.join(' '))
  return answer
}

const fakeGh = (args: string[]) => {
  const joined = args.join(' ')
  if (state.down && joined.includes(state.down)) return { code: 1, stdout: 'secret-token' }
  const reply = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value) })
  if (args[0] === 'repo') return reply({ nameWithOwner: state.repository })
  if (args[1] === 'graphql') {
    const cursor = args.find((a) => a.startsWith('cursor='))
    const index = cursor ? Number(cursor.slice('cursor='.length)) : 0
    const page = state.threads[index]!
    const more = page.more ?? index + 1 < state.threads.length
    const endCursor = page.cursor !== undefined ? page.cursor : more ? String(index + 1) : null
    return reply({
      data: {
        repository: {
          pullRequest: {
            number: Number(args.find((a) => a.startsWith('number='))!.slice('number='.length)),
            state: 'OPEN',
            isDraft: false,
            mergeable: state.mergeable,
            authorAssociation: state.association,
            author: state.author,
            headRefOid: head,
            headRefName: 'topic',
            headRepository: { nameWithOwner: state.repository },
            baseRefName: 'main',
            baseRef: { target: { oid: base } },
            reviewThreads: {
              totalCount: page.total ?? state.threads.reduce((n, p) => n + p.resolved.length, 0),
              pageInfo: { hasNextPage: more, endCursor },
              nodes: page.resolved.map((isResolved, i) => ({ id: page.ids?.[i] ?? `t${index}-${i}`, isResolved }))
            },
            ...state.extra
          }
        }
      }
    })
  }
  if (joined.includes('/activity?')) {
    const entries = state.activity ?? [{ after: head, activity_type: 'push' }]
    return reply(state.pusher ? entries.map((entry, id) => ({ id, ...entry, actor: state.pusher })) : [])
  }
  const data = state.github ?? github()
  const list = <T>(key: string, items: T[]) => reply({ total_count: items.length + state.totals, [key]: items })
  if (joined.includes('/check-runs?')) return list('check_runs', data.checks)
  if (joined.includes('/actions/runs?')) return list('workflow_runs', data.runs)
  const jobs = /\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(joined)
  if (jobs) {
    const [, id, attempt] = jobs.map(Number)
    return list(
      'jobs',
      data.jobs.filter((j) => j.run_id === id && j.run_attempt === attempt)
    )
  }
  const login = args[1]!.replace('users/', '')
  return reply({ login, type: state.userType })
}

function gate(...argv: string[]): { code: number; out: Omit<Landed, 'decision'> & { decision: string }; raw: string } {
  const lines: string[] = []
  const code = main(argv, run, (line) => lines.push(line))
  expect(lines).toHaveLength(1)
  return { code, out: JSON.parse(lines[0]!) as Landed, raw: lines[0]! }
}

function facts(): Facts {
  const out = join(root, 'facts.json')
  rmSync(out, { force: true })
  expect(gate('facts', '--pr', '7', '--out', out).code).toBe(0)
  return JSON.parse(readFileSync(out, 'utf8')) as Facts
}

function record(review: Partial<ReviewRecord['review']> = {}, over: Partial<Facts> = {}): ReviewRecord {
  return {
    schemaVersion: 1,
    facts: { ...facts(), ...over },
    review: {
      reviewer: { kind: 'machine', role: 'reviewer', sessionId: 'session-review', jobId: 'job-review' },
      authoringSessions: ['session-author'],
      integratingSessions: ['session-integrate'],
      interfaces: ['none'],
      tests: ['tests/unit/a.test.ts'],
      counterexample: 'private free text',
      openFindings: [],
      verdict: 'pass',
      ...review
    }
  }
}

function check(value: unknown, pr = '7') {
  const path = join(root, 'record.json')
  writeFileSync(path, JSON.stringify(value))
  return gate('check', '--pr', pr, '--record', path)
}

/** Check a record given as text, so that it can hold what an object cannot. */
function checkText(value: string) {
  const path = join(root, 'record.json')
  writeFileSync(path, value)
  return gate('check', '--pr', '7', '--record', path)
}

function expectHold(value: unknown, ...reasons: string[]) {
  const answer = check(value)
  expect(answer.code).toBe(1)
  expect(answer.out.decision).toBe('hold')
  expect(answer.out.reasons).toEqual(expect.arrayContaining(reasons))
}

const person = (login: string) => ({ reviewer: { kind: 'person' as const, login } })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'review-gate-'))
  work = join(root, 'work')
  origin = join(root, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['init', '-q', '-b', 'main', work])
  git('remote', 'add', 'origin', origin)
  base = commit({
    'docs/references/git-workflow.md': 'rule\n',
    'scripts/review-gate.ts': 'gate\n',
    'scripts/pr-header.ts': 'header\n',
    '.github/workflows/ci.yml': 'ci\n',
    '.github/workflows/pr-header.yml': 'header\n',
    'a.txt': '1\n2\n3\n4\n5\n6\n7\n8\n9\n'
  })
  git('switch', '-qc', 'topic')
  head = commit({ 'b.txt': 'new\n' })
  push()
  state = {
    repository: 'example/repo',
    author: { __typename: 'User', login: 'author-one' },
    association: 'MEMBER',
    pusher: 'pusher-one',
    github: null,
    totals: 0,
    mergeable: 'MERGEABLE',
    after: () => {},
    threads: [{ resolved: [true] }],
    activity: null,
    git: (_args, stdout) => stdout,
    calls: [],
    userType: 'User',
    extra: {},
    down: null
  }
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('proceed', () => {
  it('accepts an independent machine pass and an independent person pass', () => {
    const machine = check(record())
    expect(machine.code).toBe(0)
    expect(machine.out).toMatchObject({ decision: 'proceed', enforcement: 'local', reasons: [], pr: 7, head, base })
    expect(machine.raw).not.toContain('private free text')
    expect(check(record(person('reviewer-one'))).code).toBe(0)
  })

  it('reports the files and the tree of the candidate', () => {
    const value = facts()
    expect(value.files).toEqual(['b.txt'])
    expect(value.tree).toBe(git('rev-parse', `${head}^{tree}`))
  })
})

describe('independence', () => {
  it.each([
    ['the author', person('Author-One'), 'reviewer_not_independent'],
    ['the latest pusher', person('PUSHER-ONE'), 'reviewer_not_independent'],
    ['a bot login', person('helper[bot]'), 'reviewer_is_bot'],
    ['an authoring session', { authoringSessions: ['SESSION-REVIEW'] }, 'reviewer_not_independent'],
    ['an integrating session', { integratingSessions: ['session-review'] }, 'reviewer_not_independent'],
    [
      'a job id that integrated',
      { reviewer: { kind: 'machine' as const, role: 'r', sessionId: 'x', jobId: 'session-integrate' } },
      'reviewer_not_independent'
    ],
    ['no authoring sessions', { authoringSessions: [] }, 'reviewer_unidentified']
  ])('holds for %s', (_name, review, reason) => {
    expectHold(record(review), reason)
  })

  it('holds when GitHub says the person is a bot', () => {
    state.userType = 'Bot'
    expectHold(record(person('machine-account')), 'reviewer_is_bot')
  })

  it('holds an outside contribution without a person, approved workflow run or not', () => {
    state.association = 'CONTRIBUTOR'
    expectHold(record(), 'human_reviewer_required')
    const answer = gate('check', '--pr', '7', '--record', join(root, 'none.json'))
    expect(answer.out.reasons).toEqual(['record_missing'])
    expect(check(record(person('reviewer-one'))).code).toBe(0)
  })

  it('lets the release App take a machine review, and no other bot', () => {
    state.association = 'NONE'
    state.author = { __typename: 'Bot', login: 'tolonglabs-release' }
    expect(check(record()).code).toBe(0)
    state.author = { __typename: 'Bot', login: 'dependabot' }
    expectHold(record(), 'human_reviewer_required')
  })

  it('holds when the latest pusher is unknown', () => {
    const value = record()
    state.pusher = null
    expectHold(value, 'pusher_unknown')
  })
})

describe('record', () => {
  it('holds for a reject or an open finding', () => {
    expectHold(record({ verdict: 'reject' }), 'verdict_reject')
    expectHold(record({ openFindings: ['broken'] }), 'open_findings')
  })

  it.each(['role', 'sessionId', 'jobId'])('holds for a machine record without %s', (field) => {
    const value = record()
    delete (value.review.reviewer as Record<string, unknown>)[field]
    expect(check(value).out.reasons).toEqual(['record_invalid'])
  })

  it.each([
    ['an unknown field', (r: ReviewRecord) => ({ ...r, comment: 'lgtm' })],
    ['an unknown fact', (r: ReviewRecord) => ({ ...r, facts: { ...r.facts, label: 'ok' } })],
    ['a short SHA', (r: ReviewRecord) => ({ ...r, facts: { ...r.facts, head: r.facts.head.slice(0, 7) } })],
    ['a wrong schema version', (r: ReviewRecord) => ({ ...r, schemaVersion: 2 })],
    ['no review', (r: ReviewRecord) => ({ schemaVersion: 1, facts: r.facts })]
  ])('holds for %s', (_name, change) => {
    expect(check(change(record())).out.reasons).toEqual(['record_invalid'])
  })

  it.each([
    [{ pr: 8 }, 'record_other_pr'],
    [{ repository: 'example/other' }, 'record_other_repository'],
    [{ tree: 'a'.repeat(40) }, 'tree_changed'],
    [{ files: [] }, 'files_changed'],
    [{ files: ['b.txt', 'c.txt'] }, 'files_changed'],
    [{ policy: 'a'.repeat(64) }, 'policy_changed']
  ])('holds when a fact differs: %o', (over, reason) => {
    expectHold(record({}, over), reason)
  })

  it('holds after the head moves', () => {
    const value = record()
    head = commit({ 'c.txt': 'more\n' })
    push()
    expectHold(value, 'head_changed', 'tree_changed', 'files_changed')
  })

  it('holds after the base or its policy moves', () => {
    const value = record()
    git('switch', '-q', 'main')
    base = commit({ '.github/workflows/ci.yml': 'changed\n' })
    push()
    expectHold(value, 'base_changed', 'tree_changed', 'policy_changed')
  })

  it('holds when a policy file is missing on the base', () => {
    const value = record()
    git('switch', '-q', 'main')
    git('rm', '-q', 'scripts/pr-header.ts')
    git('commit', '-qm', 'c', '--no-verify')
    base = git('rev-parse', 'HEAD')
    push()
    expectHold(value, 'policy_file_missing')
  })
})

describe('checks and threads', () => {
  it.each([
    [{ conclusion: 'skipped' }],
    [{ conclusion: 'neutral' }],
    [{ conclusion: 'cancelled' }],
    [{ conclusion: 'failure' }],
    [{ conclusion: null, status: 'in_progress' }]
  ])('holds for a required job with %o', (over) => {
    const value = record()
    alter('image', over)
    expectHold(value, 'check_not_successful:image')
  })

  it.each([1, null])('holds for a check from app %s', (app) => {
    const value = record()
    state.github = github()
    state.github.checks.find((c) => c.name === 'image')!.app_id = app
    expectHold(value, 'check_inconsistent:image')
  })

  it('holds for a missing check', () => {
    const value = record()
    state.github = github()
    state.github.jobs = state.github.jobs.filter((j) => j.name !== 'PR header')
    state.github.checks = state.github.checks.filter((c) => c.name !== 'PR header')
    expectHold(value, 'check_missing:pr-header')
  })

  it.each([
    ['another workflow', { path: '.github/workflows/other.yml' }],
    ['a push run', { event: 'push' }],
    ['another branch', { head_branch: 'elsewhere' }],
    ['another repository', { head_repository: 'example/fork' }]
  ])('does not let a successful job from %s stand in for a failed one', (_name, over) => {
    const value = record()
    alter('image', { conclusion: 'failure' })
    addRun(over, 'image', 'success')
    expectHold(value, 'check_wrong_source:image', 'check_not_successful:image')
  })

  it('holds for a second job of a required name from elsewhere, even beside a pass', () => {
    const value = record()
    addRun({ path: '.github/workflows/other.yml' }, 'image', 'success')
    expectHold(value, 'check_wrong_source:image')
  })

  it('takes the newest run of the workflow', () => {
    const value = record()
    addRun({}, 'scan', 'failure')
    expectHold(value, 'check_not_successful:scan', 'check_missing:check')
  })

  it('holds when two runs claim to be the newest', () => {
    const value = record()
    addRun({ run_number: ciRun(github()).run_number }, 'scan', 'failure')
    expectHold(value, 'check_ambiguous:scan')
  })

  it('holds for two jobs of one name in a run', () => {
    const value = record()
    state.github = github()
    const job = state.github.jobs.find((j) => j.name === 'site')!
    state.github.jobs.push({ ...job, id: 5 })
    expectHold(value, 'check_ambiguous:site')
  })

  it('reads the current attempt, not an earlier pass', () => {
    const value = record()
    state.github = github()
    ciRun(state.github).run_attempt = 2
    expectHold(value, 'check_missing:image')
  })

  it('holds when a job and its check run disagree', () => {
    const value = record()
    state.github = github()
    state.github.checks.find((c) => c.name === 'check')!.conclusion = 'failure'
    expectHold(value, 'check_inconsistent:check')
  })

  it('holds for a job on another commit', () => {
    const value = record()
    alter('image', { head_sha: 'b'.repeat(40) })
    expectHold(value, 'checks_incomplete')
  })

  it('holds for a run of another pull request and accepts its own number', () => {
    const value = record()
    state.github = github()
    ciRun(state.github).prs = [7]
    expect(check(value).out.decision).toBe('proceed')
    ciRun(state.github).prs = [8]
    expectHold(value, 'check_other_pr:check')
  })

  it('holds when a total count does not match the list', () => {
    const value = record()
    state.totals = 1
    expectHold(value, 'checks_incomplete')
  })

  it('holds for an open thread on a later page and for a truncated list', () => {
    const value = record()
    state.threads = [{ resolved: [true] }, { resolved: [false] }]
    expectHold(value, 'thread_open')
    state.threads = [{ resolved: [true], total: 101 }]
    expectHold(value, 'threads_incomplete')
  })
})

describe('runs without a full source', () => {
  /** A queued PR header run that has no job yet. */
  const queued = (over: Partial<WorkflowRun>) => {
    state.github = github()
    const old = state.github.runs.find((r) => r.path === '.github/workflows/pr-header.yml')!
    state.github.runs.push({ ...old, id: 9e12, check_suite_id: 9e11, run_number: old.run_number + 1, ...over })
  }

  it.each([
    ['repository', { head_repository: null }],
    ['branch', { head_branch: null }],
    ['repository or branch', { head_repository: null, head_branch: null }],
    ['repository and the same number', { head_repository: null, run_number: 953 }]
  ])('holds for a newer run without a %s', (_name, over) => {
    const value = record()
    queued(over)
    expectHold(value, 'checks_incomplete')
  })

  it.each([
    ['is older', { head_repository: null, run_number: 1 }],
    ['is of another branch', { head_repository: null, head_branch: 'elsewhere' }]
  ])('ignores such a run that %s', (_name, over) => {
    const value = record()
    queued(over)
    expect(check(value).code).toBe(0)
  })
})

describe('one snapshot', () => {
  const moveBase = () => {
    git('switch', '-q', 'main')
    base = commit({ 'c.txt': 'later\n' })
    push()
  }
  /** Run `change` once, straight after the `nth` GitHub answer that matches. */
  const during = (call: string, change: () => void, nth = 1) => {
    let seen = 0
    state.after = (args) => {
      if (args.includes(call) && ++seen === nth) change()
    }
  }

  /** A second attempt of the CI run in which `image` fails. */
  const rerun = () => {
    state.github ??= github()
    const run = ciRun(state.github)
    run.run_attempt = 2
    const job = { id: 9e13, name: 'image', head_sha: head, status: 'completed', conclusion: 'failure' }
    state.github.jobs.push({ ...job, run_id: run.id, run_attempt: 2 })
    state.github.checks.push({ ...job, app_id: 15368, suite_id: run.check_suite_id })
  }

  it.each([
    ['a rerun fails after the run listing', '/actions/runs?', rerun],
    ['a newer PR header run appears', '/actions/runs?', () => addRun(prHeader(), 'PR header', 'failure')],
    ['a job result changes', '/jobs?', () => alter('image', { conclusion: 'failure' })],
    ['a thread is replaced by another', '/check-runs?', () => (state.threads = [{ resolved: [true], ids: ['new'] }])]
  ])('holds when %s while it reads', (_name, call, change) => {
    const value = record()
    during(call, change)
    expectHold(value, 'changed_during_check')
  })

  it('holds when a rerun starts as the confirmation reads its first jobs', () => {
    const value = record()
    during('/jobs?', rerun, 3)
    expectHold(value, 'changed_during_check')
  })

  it('holds when a run gains a pull request number while it reads', () => {
    const value = record()
    state.github = github()
    during('/jobs?', () => (ciRun(state.github!).prs = [7]))
    expectHold(value, 'changed_during_check')
  })

  it('holds when one person pushes away and back while it reads', () => {
    const value = record()
    during('/activity?', () => (state.activity = [{ id: 2, after: head, activity_type: 'force_push' }]))
    expectHold(value, 'changed_during_check')
  })

  const prHeader = () => ({ path: '.github/workflows/pr-header.yml' })

  it('holds when main advances before the second activity answer', () => {
    const value = record()
    during('/activity?', moveBase, 2)
    expectHold(value, 'changed_during_check')
  })

  it('reads checks and pusher twice and the pull request last', () => {
    const value = record(person('reviewer-one'))
    state.calls = []
    expect(check(value).code).toBe(0)
    for (const call of ['/check-runs?', '/actions/runs?', '/activity?', 'graphql']) {
      expect(state.calls.filter((c) => c.includes(call))).toHaveLength(2)
    }
    expect(state.calls.at(-1)).toContain('graphql')
  })

  it('holds when main advances between two thread pages', () => {
    const value = record()
    state.threads = [{ resolved: [true] }, { resolved: [true] }]
    during('graphql', moveBase)
    expectHold(value, 'changed_during_check')
  })

  it.each([
    ['the base', 'graphql', moveBase],
    ['the base during check collection', '/check-runs?', moveBase],
    ['the head', '/check-runs?', () => (head = base)],
    ['the draft state', '/check-runs?', () => (state.extra = { isDraft: true })],
    ['mergeability', '/check-runs?', () => (state.mergeable = 'CONFLICTING')],
    ['the pusher', '/check-runs?', () => (state.pusher = 'other')],
    ['a thread', '/check-runs?', () => (state.threads = [{ resolved: [false] }])]
  ])('holds when %s changes while it reads', (_name, call, change) => {
    const value = record()
    during(call, change)
    expectHold(value, 'changed_during_check')
  })

  it('writes no facts when the base moves while it reads', () => {
    during('/activity?', moveBase)
    const answer = gate('facts', '--pr', '7', '--out', join(root, 'f.json'))
    expect(answer.code).toBe(1)
    expect(answer.out.reasons).toContain('changed_during_check')
  })

  it.each([
    ['UNKNOWN', 'mergeability_unknown'],
    ['CONFLICTING', 'not_mergeable']
  ])('holds when mergeability is %s', (mergeable, reason) => {
    const value = record()
    state.mergeable = mergeable
    expectHold(value, reason)
  })
})

describe('no bypass', () => {
  it.each([
    ['graph', { 'graphify-out/graph.json': '{}\n' }],
    ['release', { 'CHANGELOG.md': 'x\n' }],
    ['urgent', { 'src/fix.ts': 'x\n' }],
    ['mixed', { 'docs/a.md': 'x\n', 'src/a.ts': 'x\n' }]
  ])('applies every rule to a %s change', (_name, files) => {
    head = commit(files)
    push()
    state.author = { __typename: 'Bot', login: 'tolonglabs-release' }
    const value = record({ verdict: 'reject' })
    state.github = { runs: [], jobs: [], checks: [] }
    expectHold(value, 'verdict_reject', 'check_missing:check')
  })
})

describe('tree logic', () => {
  it('holds on a conflict', () => {
    git('switch', '-q', 'main')
    base = commit({ 'b.txt': 'other\n' })
    push()
    const answer = gate('facts', '--pr', '7', '--out', join(root, 'f.json'))
    expect(answer.code).toBe(1)
    expect(answer.out.reasons).toContain('merge_conflict')
  })

  it('holds on a merge commit in the range', () => {
    git('switch', '-q', 'main')
    base = commit({ 'c.txt': 'main\n' })
    git('switch', '-q', 'topic')
    git('merge', '-q', '--no-ff', '--no-verify', '-m', 'm', 'main')
    head = git('rev-parse', 'HEAD')
    push()
    expect(gate('facts', '--pr', '7', '--out', join(root, 'f.json')).out.reasons).toContain('merge_commit_in_range')
  })

  it('holds when a rebase would differ from a one-step merge', () => {
    git('switch', '-q', 'main')
    base = commit({ 'a.txt': '1\nchanged\n3\n4\n5\n6\n7\n8\n9\n' })
    git('switch', '-q', 'topic')
    commit({ 'a.txt': '1\nchanged\n3\n4\n5\n6\n7\n8\n9\n' })
    head = commit({ 'a.txt': '1\n2\n3\n4\n5\n6\n7\n8\n9\n' })
    push()
    expect(gate('facts', '--pr', '7', '--out', join(root, 'f.json')).out.reasons).toContain('rebase_tree_differs')
  })

  it('answers same_tree or different_tree, never proceed', () => {
    git('switch', '-q', 'main')
    base = commit({ 'c.txt': 'main\n' })
    push()
    const path = join(root, 'record.json')
    const value = record()
    writeFileSync(path, JSON.stringify(value))
    git('cherry-pick', head)
    const same = git('rev-parse', 'HEAD')
    git('push', '-qf', 'origin', 'main')
    const pass = gate('landed', '--record', path, '--commit', same)
    expect(pass.code).toBe(0)
    expect(pass.out.decision).toBe('same_tree')
    expect(pass.out.landed).toBe(value.facts.tree)

    const changed = commit({ 'b.txt': 'edited\n' })
    git('push', '-qf', 'origin', 'main')
    const fail = gate('landed', '--record', path, '--commit', changed)
    expect(fail.code).toBe(1)
    expect(fail.out).toMatchObject({
      decision: 'different_tree',
      reasons: ['landed_tree_differs'],
      tree: value.facts.tree
    })
    expect(fail.out.landed).toBe(git('rev-parse', `${changed}^{tree}`))
    expect(gate('landed', '--record', path, '--commit', head).out.reasons).toEqual(['commit_not_on_main'])
    expect(gate('landed', '--record', path, '--commit', same.slice(0, 7)).out.reasons).toEqual(['commit_not_full_sha'])
  })
})

describe('landed refuses a record that did not pass', () => {
  it.each([
    [{ verdict: 'reject' as const }, 'verdict_reject'],
    [{ openFindings: ['broken'] }, 'open_findings']
  ])('holds for %o though the trees match', (review, reason) => {
    const path = join(root, 'record.json')
    writeFileSync(path, JSON.stringify(record(review)))
    git('switch', '-q', 'main')
    git('cherry-pick', head)
    git('push', '-qf', 'origin', 'main')
    const answer = gate('landed', '--record', path, '--commit', git('rev-parse', 'HEAD'))
    expect(answer.code).toBe(1)
    expect(answer.out).toMatchObject({ decision: 'hold', reasons: [reason] })
  })

  it.each(['author', 'latestPusher', 'login'])('holds for a blank %s', (field) => {
    const value = record({ reviewer: { kind: 'person', login: 'someone' } })
    const named = JSON.stringify(value, (key, entry) => (key === field ? ' \u00a0' : entry))
    expect(named).not.toBe(JSON.stringify(value))
    const path = join(root, 'record.json')
    writeFileSync(path, named)
    const answer = gate('landed', '--record', path, '--commit', base)
    expect(answer.code).toBe(1)
    expect(answer.out.reasons).toEqual(['record_invalid'])
  })
})

describe('strict input', () => {
  const twice = (text: string, from: string, extra: string) => {
    expect(text).toContain(from)
    return text.replace(from, `${extra},${from}`)
  }

  it.each([
    ['verdict', '"verdict":"pass"', '"verdict":"reject"'],
    ['an escaped alias', '"verdict":"pass"', '"\\u0076erdict":"reject"'],
    ['authoringSessions', '"authoringSessions":', '"authoringSessions":["session-review"]'],
    ['a fact', '"head":', `"head":"${'a'.repeat(40)}"`],
    ['a reviewer field', '"jobId":', '"jobId" : "session-author"']
  ])('refuses a record that repeats %s', (_name, from, extra) => {
    const answer = checkText(twice(JSON.stringify(record()), from, extra))
    expect(answer.out.reasons).toEqual(['record_invalid'])
  })

  it('accepts braces, quotes and key text inside strings', () => {
    const counterexample = '{"verdict": "reject", } \\ "verdict":'
    expect(check(record({ counterexample, tests: ['verdict', 'verdict'] })).code).toBe(0)
  })

  it('refuses a record that is not strict UTF-8', () => {
    const path = join(root, 'record.json')
    const [before, after] = JSON.stringify(record({ counterexample: 'SPLIT' })).split('SPLIT') as [string, string]
    writeFileSync(path, Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]))
    expect(gate('check', '--pr', '7', '--record', path).out.reasons).toEqual(['record_invalid'])
  })

  it('refuses a record above 1 MiB and accepts one at the limit', () => {
    const value = JSON.stringify(record())
    const padded = (size: number) => value + ' '.repeat(size - Buffer.byteLength(value))
    expect(checkText(padded(1024 * 1024)).code).toBe(0)
    expect(checkText(padded(1024 * 1024 + 1)).out.reasons).toEqual(['record_invalid'])
  })

  it('refuses a record that is not a regular file, without waiting on a pipe', () => {
    const pipe = join(root, 'pipe')
    execFileSync('mkfifo', [pipe])
    for (const path of [pipe, root]) {
      expect(gate('check', '--pr', '7', '--record', path).out.reasons).toEqual(['record_invalid'])
    }
  })

  it.each([['--pr', '8'], ['--record', 'other.json'], ['--pr=7']])('holds for a repeated option: %s', (...again) => {
    const path = join(root, 'record.json')
    writeFileSync(path, JSON.stringify(record()))
    const answer = gate('check', ...again, '--pr', '7', '--record', path)
    expect(answer.code).toBe(1)
    expect(answer.out).toMatchObject({ decision: 'hold', reasons: ['usage'], pr: null })
  })

  it('has a valid record example in the workflow document', () => {
    const document = readFileSync('docs/references/git-workflow.md', 'utf8')
    const section = document.split('## Review Record')[1]!.split('\n## ')[0]!
    const example = /```json\n([\s\S]*?)```/.exec(section)?.[1]
    expect(recordSchema.parse(JSON.parse(example!)).review.verdict).toBe('pass')
  })
})

describe('thread pages', () => {
  const page = { resolved: [true] }

  it.each([
    [
      'a repeated page',
      [
        { ...page, ids: ['a'] },
        { ...page, ids: ['a'] }
      ]
    ],
    ['a next page without a cursor', [{ ...page, more: true, cursor: null }]],
    ['more than 30 pages', Array.from({ length: 31 }, () => page)]
  ])('holds for %s', (_name, threads) => {
    const value = record()
    state.threads = threads
    expectHold(value, 'threads_incomplete')
  })

  it('accepts 30 pages', () => {
    const value = record()
    state.threads = Array.from({ length: 30 }, () => page)
    expect(check(value).code).toBe(0)
  })
})

describe('policy and pusher', () => {
  const onBase = (change: () => void) => {
    git('switch', '-q', 'main')
    change()
    git('add', '-A')
    git('commit', '-qm', 'c', '--no-verify')
    base = git('rev-parse', 'HEAD')
    push()
  }

  it.each(['.github/workflows/ci.yml', '.github/workflows/pr-header.yml'])('holds when the base lacks %s', (path) => {
    const value = record()
    onBase(() => git('rm', '-q', path))
    expectHold(value, 'policy_file_missing')
  })

  it('holds when a policy path is a symbolic link', () => {
    const value = record()
    onBase(() => {
      rmSync(join(work, 'scripts/pr-header.ts'))
      symlinkSync('review-gate.ts', join(work, 'scripts/pr-header.ts'))
    })
    expectHold(value, 'policy_file_missing')
  })

  it('holds when a required file has a longer name with a tab', () => {
    const value = record()
    onBase(() => git('mv', '.github/workflows/pr-header.yml', '.github/workflows/pr-header.yml\told'))
    expectHold(value, 'policy_file_missing')
  })

  it.each(['a\tb.yml', 'a\nb.yml', 'a\u007f.yml'])('holds for a policy file named %j', (name) => {
    const value = record()
    onBase(() => writeFileSync(join(work, '.github/workflows', name), 'x\n'))
    expectHold(value, 'policy_file_missing')
  })

  it.each(['force_push', 'branch_creation'])('accepts a head made by %s', (activity_type) => {
    state.activity = [{ after: head, activity_type }]
    expect(check(record()).code).toBe(0)
  })

  it.each(['branch_deletion', 'pr_merge', 'merge_queue_merge'])('does not name a pusher from %s', (activity_type) => {
    const value = record()
    state.activity = [
      { after: head, activity_type },
      { after: head, activity_type: 'push' }
    ]
    expectHold(value, 'pusher_unknown')
  })

  it('does not name a pusher from an activity type it does not know', () => {
    const value = record()
    state.activity = [
      { after: head, activity_type: 'mystery' },
      { after: head, activity_type: 'push' }
    ]
    expectHold(value, 'pusher_unknown')
  })
})

describe('exact names', () => {
  const lookalike = 'topic\u00a0'

  it('does not read the branch of a similar name as the source branch', () => {
    const value = record(person('reviewer-one'))
    state.extra = { headRefName: lookalike }
    state.github = github()
    for (const old of [...state.github.runs]) {
      const queued = { id: old.id + 1, check_suite_id: old.check_suite_id + 1, run_number: old.run_number + 1 }
      state.github.runs.push({ ...old, ...queued, head_branch: lookalike })
    }
    state.calls = []
    expectHold(value, 'check_missing:image', 'check_missing:pr-header')
    expect(state.calls.find((c) => c.includes('/activity?'))).toContain('refs%2Fheads%2Ftopic%C2%A0&')
  })

  it('sees the target branch change to a similar name', () => {
    const value = record()
    let seen = 0
    state.after = (args) => {
      if (args.includes('/activity?') && ++seen === 2) state.extra = { baseRefName: 'main\u00a0' }
    }
    expectHold(value, 'changed_during_check')
  })

  it('holds for a file name that is not UTF-8, though the record names the replacement character', () => {
    const value = record()
    writeFileSync(Buffer.concat([Buffer.from(`${work}/f-`), Buffer.from([0xff])]), 'x\n')
    head = commit({})
    push()
    Object.assign(value.facts, { head, tree: git('rev-parse', `${head}^{tree}`), files: ['b.txt', 'f-\ufffd'] })
    const answer = check(value)
    expect(answer.code).toBe(2)
    expect(answer.out.reasons).toEqual(['dependency_unavailable'])
  })
})

describe('sources of a check name', () => {
  /** An older CI run of the same branch and head, with a failed `image`, beside a current run for this PR. */
  const older = (prs: number[]) => {
    state.github = github()
    ciRun(state.github).prs = [7]
    addRun({ run_number: 1, prs }, 'image', 'failure')
  }
  const olderRun = () => state.github!.runs.find((r) => r.run_number === 1)!

  it.each([[[6]], [[6, 7]]])('refuses an older run that names pull requests %j', (prs) => {
    const value = record()
    older(prs)
    expectHold(value, 'check_wrong_source:image')
  })

  it.each([
    ['another', [6], ['changed_during_check', 'check_wrong_source:image']],
    ['this', [7], ['changed_during_check']]
  ])('compares an older run that comes to name %s pull request', (_name, prs, reasons) => {
    const value = record()
    older([])
    let seen = 0
    state.after = (args) => {
      if (args.includes('/jobs?') && ++seen === 3) olderRun().prs = prs
    }
    expectHold(value, ...reasons)
  })
})

describe('facts output', () => {
  it.each([
    ['an existing file', (out: string) => writeFileSync(out, 'keep\n')],
    [
      'a link to a file',
      (out: string) => {
        writeFileSync(join(root, 'target'), 'keep\n')
        symlinkSync(join(root, 'target'), out)
      }
    ],
    ['a link to nothing', (out: string) => symlinkSync(join(root, 'target'), out)]
  ])('does not write through %s', (name, prepare) => {
    const out = join(root, 'out.json')
    prepare(out)
    const answer = gate('facts', '--pr', '7', '--out', out)
    expect(answer.code).toBe(1)
    expect(answer.out.reasons).toEqual(['out_not_created'])
    if (name === 'a link to nothing') expect(existsSync(join(root, 'target'))).toBe(false)
    else expect(readFileSync(out, 'utf8')).toBe('keep\n')
  })
})

describe('first activity sample', () => {
  it('sees one person push away and back while later conversation pages are read', () => {
    const value = record()
    state.threads = [{ resolved: [true] }, { resolved: [true] }]
    let seen = 0
    state.after = (args) => {
      if (args.includes('graphql') && ++seen === 2) state.activity = [{ id: 2, after: head, activity_type: 'push' }]
    }
    expectHold(value, 'changed_during_check')
  })
})

describe('git answers', () => {
  const extra = (stdout: string) => `${stdout}${'a'.repeat(40)}\n`

  it.each([
    ['ls-remote', extra],
    ['ls-remote', (stdout: string) => stdout + stdout],
    ['ls-remote', (stdout: string) => stdout.replace('refs/heads/main', 'refs/x/refs/heads/main')]
  ])('lands nothing on a malformed %s answer', (command, change) => {
    const path = join(root, 'record.json')
    writeFileSync(path, JSON.stringify(record()))
    state.git = (args, stdout) => (args.includes(command) ? change(stdout) : stdout)
    const answer = gate('landed', '--record', path, '--commit', base)
    expect(answer.code).toBe(2)
    expect(answer.raw).not.toContain('secret-token')
  })

  it('accepts a clean merge that merges inside one file', () => {
    head = commit({ 'a.txt': '1\n2\n3\n4\n5\n6\n7\n8\nnine\n' })
    git('switch', '-q', 'main')
    base = commit({ 'a.txt': 'one\n2\n3\n4\n5\n6\n7\n8\n9\n' })
    push()
    expect(check(record()).code).toBe(0)
  })
})

describe('unavailable dependencies', () => {
  it.each(['repo view', 'graphql', '/activity?', '/check-runs?', '/actions/runs?', '/jobs?', 'users/'])(
    'exits 2 when %s fails',
    (call) => {
      const value = record(person('reviewer-one'))
      state.down = call
      const answer = check(value)
      expect(answer.code).toBe(2)
      expect(answer.out).toMatchObject({ decision: 'hold', reasons: ['dependency_unavailable'] })
      expect(answer.raw).not.toContain('secret-token')
    }
  )

  it('exits 2 on a response with an unknown field', () => {
    const value = record()
    state.extra = { surprise: true }
    expect(check(value).code).toBe(2)
  })
})
