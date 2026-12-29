import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type Facts, main, makeRun, type Result, type ReviewRecord, type Run } from '../../scripts/review-gate.js'

const CHECKS = ['check', 'site', 'scan', 'image', 'images-ok', 'PR header']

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
}

type State = {
  repository: string
  author: { __typename: string; login: string }
  association: string
  pusher: string | null
  checks: CheckRun[] | null
  threads: { resolved: boolean[]; total?: number }[]
  userType: string
  extra: Record<string, unknown>
  down: string | null
}

let state: State

const run: Run = (command, args) => {
  if (command === 'git') return makeRun(work)(command, args)
  const joined = args.join(' ')
  if (state.down && joined.includes(state.down)) return { code: 1, stdout: 'secret-token' }
  const reply = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value) })
  if (args[0] === 'repo') return reply({ nameWithOwner: state.repository })
  if (args[1] === 'graphql') {
    const cursor = args.find((a) => a.startsWith('cursor='))
    const index = cursor ? Number(cursor.slice('cursor='.length)) : 0
    const page = state.threads[index]!
    const more = index + 1 < state.threads.length
    return reply({
      data: {
        repository: {
          pullRequest: {
            number: Number(args.find((a) => a.startsWith('number='))!.slice('number='.length)),
            state: 'OPEN',
            isDraft: false,
            authorAssociation: state.association,
            author: state.author,
            headRefOid: head,
            headRefName: 'topic',
            headRepository: { nameWithOwner: state.repository },
            baseRefName: 'main',
            baseRef: { target: { oid: base } },
            reviewThreads: {
              totalCount: page.total ?? state.threads.reduce((n, p) => n + p.resolved.length, 0),
              pageInfo: { hasNextPage: more, endCursor: more ? String(index + 1) : null },
              nodes: page.resolved.map((isResolved) => ({ isResolved }))
            },
            ...state.extra
          }
        }
      }
    })
  }
  if (joined.includes('/activity?')) {
    return reply(state.pusher ? [{ id: 1, after: head, activity_type: 'push', actor: state.pusher }] : [])
  }
  if (joined.includes('/check-runs?')) {
    const checks = state.checks ?? CHECKS.map((name, i) => checkRun(name, { id: i + 1 }))
    return reply({ total_count: checks.length, check_runs: checks })
  }
  const login = args[1]!.replace('users/', '')
  return reply({ login, type: state.userType })
}

function checkRun(name: string, over: Partial<CheckRun> = {}): CheckRun {
  return { id: 1, name, head_sha: head, status: 'completed', conclusion: 'success', app_id: 15368, ...over }
}

function gate(...argv: string[]): { code: number; out: Result; raw: string } {
  const lines: string[] = []
  const code = main(argv, run, (line) => lines.push(line))
  expect(lines).toHaveLength(1)
  return { code, out: JSON.parse(lines[0]!) as Result, raw: lines[0]! }
}

function facts(): Facts {
  const out = join(root, 'facts.json')
  expect(gate('facts', '--pr', '7', '--out', out).code).toBe(0)
  return JSON.parse(readFileSync(out, 'utf8')) as Facts
}

function record(review: Partial<ReviewRecord['review']> = {}, over: Partial<Facts> = {}): ReviewRecord {
  return {
    schemaVersion: 1,
    facts: { ...facts(), ...over },
    review: {
      reviewer: { kind: 'machine', role: 'reviewer', sessionId: 'session-review' },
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
    checks: null,
    threads: [{ resolved: [true] }],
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
    ['no id at all', { reviewer: { kind: 'machine' as const, role: 'r' } }, 'reviewer_unidentified'],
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
  const others = (skip: string) => CHECKS.filter((n) => n !== skip).map((name, i) => checkRun(name, { id: i + 10 }))

  it.each([
    [{ conclusion: 'skipped' }, 'check_not_successful:image'],
    [{ conclusion: 'neutral' }, 'check_not_successful:image'],
    [{ conclusion: 'cancelled' }, 'check_not_successful:image'],
    [{ conclusion: 'failure' }, 'check_not_successful:image'],
    [{ conclusion: null, status: 'in_progress' }, 'check_not_successful:image'],
    [{ head_sha: 'b'.repeat(40) }, 'check_not_successful:image'],
    [{ app_id: 1 }, 'check_wrong_app:image'],
    [{ app_id: null }, 'check_wrong_app:image']
  ])('holds for a check with %o', (over, reason) => {
    const value = record()
    state.checks = [...others('image'), checkRun('image', over)]
    expectHold(value, reason)
  })

  it('holds for a missing check', () => {
    const value = record()
    state.checks = others('PR header')
    expectHold(value, 'check_missing:pr-header')
  })

  it('takes the newest run of a name', () => {
    const value = record()
    state.checks = [...others('scan'), checkRun('scan', { id: 1 }), checkRun('scan', { id: 99, conclusion: 'failure' })]
    expectHold(value, 'check_not_successful:scan')
  })

  it('holds for an open thread on a later page and for a truncated list', () => {
    const value = record()
    state.threads = [{ resolved: [true] }, { resolved: [false] }]
    expectHold(value, 'thread_open')
    state.threads = [{ resolved: [true], total: 101 }]
    expectHold(value, 'threads_incomplete')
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
    state.checks = []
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

  it('passes a landed rebase with the same tree and fails a changed one', () => {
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
    expect(pass.out.landed).toBe(value.facts.tree)

    const changed = commit({ 'b.txt': 'edited\n' })
    git('push', '-qf', 'origin', 'main')
    const fail = gate('landed', '--record', path, '--commit', changed)
    expect(fail.code).toBe(1)
    expect(fail.out).toMatchObject({ reasons: ['landed_tree_differs'], tree: value.facts.tree })
    expect(fail.out.landed).toBe(git('rev-parse', `${changed}^{tree}`))
    expect(gate('landed', '--record', path, '--commit', head).out.reasons).toEqual(['commit_not_on_main'])
    expect(gate('landed', '--record', path, '--commit', same.slice(0, 7)).out.reasons).toEqual(['commit_not_full_sha'])
  })
})

describe('unavailable dependencies', () => {
  it.each(['repo view', 'graphql', '/activity?', '/check-runs?', 'users/'])('exits 2 when %s fails', (call) => {
    const value = record(person('reviewer-one'))
    state.down = call
    const answer = check(value)
    expect(answer.code).toBe(2)
    expect(answer.out).toMatchObject({ decision: 'hold', reasons: ['dependency_unavailable'] })
    expect(answer.raw).not.toContain('secret-token')
  })

  it('exits 2 on a response with an unknown field', () => {
    const value = record()
    state.extra = { surprise: true }
    expect(check(value).code).toBe(2)
  })
})
