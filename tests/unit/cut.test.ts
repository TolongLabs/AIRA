import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type Answer, main } from '../../scripts/release/cut.js'
import { notesProblems, operatorLines } from '../../scripts/release/notes.js'
import { type Exec, realOps } from '../../scripts/release/ops.js'
import { ASSET, READY_TYPE, RELEASE_AUTHOR, RELEASE_BRANCH } from '../../scripts/release/promote.js'
import { type Facts, main as gate, makeRun, type ReviewRecord, type Run } from '../../scripts/review-gate.js'
import type { ChatSession } from '../../src/bench/chat.js'
import { loadLiveSet, runLive, writeLiveResult } from '../../src/live/run.js'
import { releaseNotesFile } from '../support/release-notes.js'
import { tmpDir } from '../support/tmp.js'

let root: string
let work: string
let lines: string[]
let listed: string[]
interface State {
  pulls: { number: number; author: string }[]
  candidate: boolean
  down: boolean
  latest: string
  asset: string | null
  signed: unknown[]
  records?: (digest: string) => unknown[]
  draft: boolean
  baseRef: string
  /** An unresolved review thread. */
  thread: boolean
  /** Runs once, after the first review, when the range is read: the world moving after `proceed`. */
  later: (() => void) | null
}
let state: State
let baseline: { version: string; commit: string }
/** The result lines of one real runner pass over both sets, for a tree filled in per test. */
let runnerLines: Record<string, unknown>[]

/** The review gate's recorded responses; `HEAD` stands for the commit. */
function githubChecks(commit: string) {
  const raw = readFileSync('tests/fixtures/review-gate-checks.json', 'utf8')
  const data = JSON.parse(raw.replaceAll('"HEAD"', `"${commit}"`)) as {
    runs: Record<string, unknown>[]
    jobs: { run_id: number }[]
    checks: unknown[]
  }
  for (const entry of data.runs) {
    Object.assign(entry, { head_branch: RELEASE_BRANCH, head_repository: 'TolongLabs/AIRA' })
  }
  return data
}

const SETS = ['tools', 'persona']
const setFile = (set: string) => readFileSync(`live/${set}.yml`, 'utf8')

beforeAll(async () => {
  const session: ChatSession = {
    async send(prompt) {
      const cases = SETS.flatMap((set) => loadLiveSet(`live/${set}.yml`).cases)
      const tools = cases.find((entry) => entry.prompt === prompt)?.expect?.tools?.slice(0, 1) ?? []
      return { content: 'Sure thing.', ms: 1, turn: { state: 'delivered' }, toolCalls: tools.length, tools }
    },
    async close() {}
  }
  const dir = tmpDir('aira-cut-live-')
  runnerLines = []
  for (const name of SETS) {
    const identity = () => ({ commit: 'c'.repeat(40), tree: 'c'.repeat(40), clean: true })
    const result = await runLive({ set: loadLiveSet(`live/${name}.yml`), session, maxChars: 3800, identity })
    const raw = readFileSync(writeLiveResult(dir, result), 'utf8')
    runnerLines.push(
      ...raw
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
    )
  }
})

type Lines = Record<string, unknown>[]
const isRow = (line: Record<string, unknown>) => !line['header'] && !line['summary']
/** The position of the row at `at` among the rows of its set. */
const indexOf = (lines: Record<string, unknown>[], at: number) =>
  lines.slice(0, at).filter((line) => isRow(line) && line['set'] === lines[at]!['set']).length

/** The runner's result for `tree`, after `change`. */
function liveFile(tree: string, change: (lines: Lines) => Lines = (all) => all): string {
  const all: Lines = structuredClone(runnerLines)
  for (const line of all) {
    if (line['header']) Object.assign(line, { tree, mode: 'live', startedAt: new Date().toISOString() })
  }
  for (const line of all) {
    if (line['summary']) line['startedAt'] = all.find((h) => h['header'] && h['set'] === line['set'])!['startedAt']
  }
  return `${change(all)
    .map((line) => JSON.stringify(line))
    .join('\n')}\n`
}

const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  ).trim()

function commit(message: string, files: Record<string, string> = {}): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true })
    writeFileSync(join(work, path), content)
  }
  git('add', '-A')
  git('commit', '-qm', message, '--allow-empty', '--no-verify')
  return git('rev-parse', 'HEAD')
}

const push = (ref = 'main') => git('push', '-qf', 'origin', ref)

/** Lands one commit on main, as a merged pull request would. */
function land(message: string, path = `src/f${lines.length}.ts`): string {
  const hash = commit(message, { [path]: `${message}\n` })
  lines.push(message)
  if (/^(feat|fix|perf|revert)|!:|BREAKING|Release-As/m.test(message)) listed.push(hash.slice(0, 7))
  push()
  return hash
}

/** The reference release-please writes. */
const link = (hash: string) => `([${hash.slice(0, 7)}](https://github.com/TolongLabs/AIRA/commit/${hash}))`

const changelog = (version: string, hashes: string[], date = ' (2026-12-30)') =>
  `# Changelog\n\n## [${version}](https://example.test/c)${date}\n\n${hashes.map((h) => `* change ${link(h)}`).join('\n')}\n\n` +
  '## [1.8.0](https://example.test/c) (2026-11-26)\n\n* before\n'

const versionFiles = (version: string, hashes = listed) => ({
  'package.json': JSON.stringify({ version }),
  '.release-please-manifest.json': JSON.stringify({ '.': version }),
  'CHANGELOG.md': changelog(version, hashes)
})

const notes = (version: string, content = releaseNotesFile(version)) => {
  commit('docs: notes', { [`docs/releases/${version}.md`]: content })
  push()
}

/** The release branch as release-please leaves it: one commit on top of main. */
function candidate(version: string, files: Record<string, string> = versionFiles(version)): void {
  git('switch', '-qC', RELEASE_BRANCH, 'main')
  commit(`chore: release ${version}`, files)
  push(RELEASE_BRANCH)
  git('switch', '-q', 'main')
  state.candidate = true
}

const head = () => git('rev-parse', RELEASE_BRANCH)

const run: Run = (command, args) => {
  if (command === 'git') {
    if (args[0] === 'log') {
      const later = state.later
      state.later = null
      later?.()
    }
    return makeRun(work)(command, args)
  }
  const reply = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value) })
  const joined = args.join(' ')
  if (state.down) return { code: 1, stdout: 'secret-token' }
  if (joined.startsWith('repo view')) return reply({ nameWithOwner: 'TolongLabs/AIRA' })
  if (joined.includes('pulls?state=open')) {
    const ref = RELEASE_BRANCH
    return reply([
      state.pulls.map((pull) => ({
        number: pull.number,
        draft: state.draft,
        base: { ref: state.baseRef, sha: git('rev-parse', 'main') },
        head: { ref, sha: state.candidate ? head() : git('rev-parse', 'main') },
        user: { login: pull.author }
      }))
    ])
  }
  if (joined.includes('releases/latest')) {
    return reply({ tag_name: state.latest, assets: state.asset === null ? [] : [{ name: ASSET }] })
  }
  if (joined.startsWith('release download')) return { code: 0, stdout: state.asset! }
  if (args[1] === 'graphql') {
    return reply({
      data: {
        repository: {
          pullRequest: {
            number: 7,
            state: 'OPEN',
            isDraft: state.draft,
            mergeable: 'MERGEABLE',
            authorAssociation: 'NONE',
            author: { __typename: 'Bot', login: 'tolonglabs-release' },
            headRefOid: head(),
            headRefName: RELEASE_BRANCH,
            headRepository: { nameWithOwner: 'TolongLabs/AIRA' },
            baseRefName: state.baseRef,
            baseRef: { target: { oid: git('rev-parse', 'main') } },
            reviewThreads: {
              totalCount: state.thread ? 1 : 0,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: state.thread ? [{ id: 't1', isResolved: false }] : []
            }
          }
        }
      }
    })
  }
  if (joined.includes('/activity?')) {
    return reply([{ id: 1, after: head(), activity_type: 'push', actor: RELEASE_AUTHOR }])
  }
  // The review gate's check-run, workflow-run and job lists.
  const data = githubChecks(head())
  const list = <T>(key: string, items: T[]) => reply({ total_count: items.length, [key]: items })
  if (joined.includes('/check-runs?')) return list('check_runs', data.checks)
  if (joined.includes('/actions/runs?')) return list('workflow_runs', data.runs)
  const [, runId] = /\/actions\/runs\/(\d+)\/attempts\/\d+\/jobs/.exec(joined)!
  return list(
    'jobs',
    data.jobs.filter((job) => job.run_id === Number(runId))
  )
}

interface Options {
  verdict?: 'pass' | 'reject'
  decision?: Record<string, unknown> | null
  live?: ((lines: Lines) => Lines) | string | null
  liveDecision?: Record<string, unknown>
  /** Rewrites the decision file's text. */
  decisionText?: (json: string) => string
}

/** Records a review and a decision for the live candidate; `after` changes the world before the check. */
function cut(options: Options = {}, after: () => void = () => {}): Answer & { code: number; raw: string } {
  const record = join(root, 'record.json')
  const decision = join(root, 'decision.json')
  rmSync(record, { force: true })
  rmSync(decision, { force: true })
  rmSync(join(root, 'live.jsonl'), { force: true })
  if (state.candidate) {
    const out = join(root, 'facts.json')
    rmSync(out, { force: true })
    expect(gate(['facts', '--pr', '7', '--out', out], run, () => {})).toBe(0)
    const facts = JSON.parse(readFileSync(out, 'utf8')) as Facts
    const value: ReviewRecord = {
      schemaVersion: 1,
      facts,
      review: {
        reviewer: { kind: 'machine', role: 'reviewer', sessionId: 'session-review', jobId: 'job-review' },
        authoringSessions: ['session-author'],
        integratingSessions: ['session-integrate'],
        interfaces: ['none'],
        tests: ['tests/unit/cut.test.ts'],
        counterexample: 'none found',
        openFindings: [],
        verdict: options.verdict ?? 'pass'
      }
    }
    writeFileSync(record, JSON.stringify(value))
  }
  const tree = state.candidate
    ? (JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8')) as Facts).tree
    : 'a'.repeat(40)
  const live = options.live === null || typeof options.live === 'string' ? options.live : liveFile(tree, options.live)
  if (live !== null) writeFileSync(join(root, 'live.jsonl'), live)
  if (options.decision !== null) {
    const facts = state.candidate
      ? (JSON.parse(readFileSync(join(root, 'facts.json'), 'utf8')) as Facts)
      : { head: 'a'.repeat(40), base: git('rev-parse', 'main'), tree: 'a'.repeat(40) }
    const json = JSON.stringify({
      schemaVersion: 1,
      decision: 'ship',
      version: JSON.parse(state.candidate ? git('show', `${RELEASE_BRANCH}:package.json`) : '{"version":"1.8.1"}')
        .version,
      head: facts.head,
      base: facts.base,
      tree: facts.tree,
      decidedAt: new Date(Date.now() + 1000).toISOString(),
      reason: 'ready',
      nextDecisionAt: '2027-01-05',
      live: {
        file: 'live.jsonl',
        sha256: createHash('sha256')
          .update(live ?? '')
          .digest('hex'),
        head: facts.head,
        base: facts.base,
        tree: facts.tree,
        ...options.liveDecision
      },
      ...options.decision
    })
    writeFileSync(decision, options.decisionText?.(json) ?? json)
  }
  after()
  const out: string[] = []
  const argv = ['check', '--pr', '7', '--decision', decision, '--record', record]
  const code = main(argv, run, (line) => out.push(line), { baseline, records: state.records ?? (() => state.signed) })
  expect(out).toHaveLength(1)
  return { ...(JSON.parse(out[0]!) as Answer), code, raw: out[0]! }
}

function expectHold(answer: ReturnType<typeof cut>, ...reasons: string[]) {
  expect(answer.reasons).toEqual(expect.arrayContaining(reasons))
  expect(answer).toMatchObject({ answer: 'hold', code: 1 })
}

/** A releasable change, its notes and its candidate. */
function ready(message = 'fix: a fault', version = '1.8.1') {
  land(message)
  notes(version)
  candidate(version)
}

beforeEach(() => {
  root = tmpDir('aira-cut-test-')
  work = join(root, 'work')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')])
  execFileSync('git', ['init', '-q', '-b', 'main', work])
  git('remote', 'add', 'origin', join(root, 'origin.git'))
  lines = []
  listed = []
  commit('chore: release 1.8.0', {
    ...versionFiles('1.8.0', []),
    'docs/references/git-workflow.md': 'rule\n',
    'scripts/review-gate.ts': 'gate\n',
    'scripts/pr-header.ts': 'header\n',
    '.github/workflows/pr-header.yml': 'header\n',
    'live/tools.yml': setFile('tools'),
    'live/persona.yml': setFile('persona'),
    '.github/workflows/ci.yml': 'ci\n'
  })
  git('tag', '-a', '-m', 'v1.8.0', 'v1.8.0')
  push()
  push('v1.8.0')
  baseline = { version: '1.8.0', commit: git('rev-parse', 'HEAD') }
  const pulls = [{ number: 7, author: RELEASE_AUTHOR }]
  state = {
    pulls,
    candidate: false,
    down: false,
    latest: 'v1.8.0',
    asset: null,
    signed: [],
    draft: false,
    baseRef: 'main',
    thread: false,
    later: null
  }
})

describe('version', () => {
  it.each([
    ['fix: a fault', '1.8.1'],
    ['perf: faster', '1.8.1'],
    ['revert: a change', '1.8.1'],
    ['feat(chat): a feature', '1.9.0'],
    ['feat!: drop the old shape', '2.0.0'],
    ['refactor: move\n\nBREAKING CHANGE: callers change', '2.0.0']
  ])('ships %j as %s', (message, version) => {
    land(message)
    notes(version, releaseNotesFile(version, version === '2.0.0' ? 'Manual: update the callers.' : 'None.'))
    candidate(version)
    const answer = cut()
    expect(answer.reasons).toEqual([])
    expect(answer).toMatchObject({ answer: 'ship', code: 0, pr: 7, version, head: head() })
    expect(answer.base).toBe(git('rev-parse', 'main'))
    expect(answer.tree).toBe(git('rev-parse', `${RELEASE_BRANCH}^{tree}`))
  })

  it('makes an urgent fix after a feature a minor release that lists both', () => {
    land('feat: a feature')
    ready('fix: urgent', '1.9.0')
    expect(listed).toHaveLength(2)
    expect(cut()).toMatchObject({ answer: 'ship', version: '1.9.0' })
    candidate('1.9.0', versionFiles('1.9.0', listed.slice(1)))
    expectHold(cut(), 'changelog_missing_commit')
  })

  it('holds an empty cut and an internal-only range', () => {
    state.pulls = []
    const empty = cut({ decision: null })
    expectHold(empty, 'nothing_releasable', 'release_pr_missing', 'decision_missing')
    expect(empty.version).toBeNull()
    land('chore: tidy')
    land('docs: explain')
    state.pulls = [{ number: 7, author: RELEASE_AUTHOR }]
    candidate('1.8.1')
    expectHold(cut(), 'nothing_releasable')
  })

  it('honours Release-As only with a written reason', () => {
    land('fix: a fault\n\nRelease-As: 1.10.0')
    notes('1.10.0')
    candidate('1.10.0')
    expectHold(cut(), 'release_as_without_reason', 'version_mismatch:package')
    expect(cut({ decision: { overrideReason: 'aligns the line' } })).toMatchObject({
      answer: 'ship',
      version: '1.10.0'
    })
  })

  it.each([
    ['package.json', JSON.stringify({ version: '1.9.0' }), 'version_mismatch:package'],
    ['.release-please-manifest.json', JSON.stringify({ '.': '1.9.0' }), 'version_mismatch:manifest'],
    ['CHANGELOG.md', changelog('1.9.0', []), 'version_mismatch:changelog'],
    ['CHANGELOG.md', changelog('1.8.1', [], ''), 'changelog_undated']
  ])('holds for a wrong %s: %#', (path, content, reason) => {
    land('fix: a fault')
    notes('1.8.1')
    candidate('1.8.1', { ...versionFiles('1.8.1'), [path]: content })
    expectHold(cut(), reason)
  })
})

describe('candidate', () => {
  it('holds for a second release pull request, a foreign author and an extra file', () => {
    land('fix: a fault')
    notes('1.8.1')
    candidate('1.8.1', { ...versionFiles('1.8.1'), 'src/extra.ts': 'x\n' })
    expectHold(cut(), 'extra_files')
    state.pulls = [
      { number: 7, author: 'someone' },
      { number: 8, author: RELEASE_AUTHOR }
    ]
    expectHold(cut(), 'second_release_pr', 'author_not_app')
  })

  it('holds for a stale review, a review hold and a missing record', () => {
    ready()
    expectHold(
      cut({}, () => candidate('1.8.1', { ...versionFiles('1.8.1'), 'CHANGELOG.md': changelog('1.8.1', []) })),
      'review:head_changed',
      'decision_other_head'
    )
    candidate('1.8.1')
    expectHold(cut({ verdict: 'reject' }), 'review:verdict_reject')
    expectHold(
      cut({}, () => rmSync(join(root, 'record.json'))),
      'review:record_missing'
    )
  })

  it('holds when a later merge moves the base', () => {
    ready()
    expectHold(
      cut({}, () => land('chore: later')),
      'review:base_changed',
      'decision_other_base'
    )
  })

  it('answers hold with exit 2 when GitHub does not answer, without the error text', () => {
    ready()
    const answer = cut({}, () => {
      state.down = true
    })
    expect(answer).toMatchObject({ answer: 'hold', code: 2, reasons: ['dependency_unavailable'] })
    expect(answer.raw).not.toContain('secret-token')
  })
})

describe('release notes', () => {
  it.each([
    ['missing', null, 'notes_missing'],
    ['undated', releaseNotesFile('1.8.1').replace(/- \*\*Date.*\n/, ''), 'notes_undated'],
    ['incomplete', releaseNotesFile('1.8.1').replace('## Backup', '## Other'), 'notes_section_missing:backup']
  ])('holds when they are %s', (_name, content, reason) => {
    land('fix: a fault')
    if (content !== null) notes('1.8.1', content)
    candidate('1.8.1')
    expectHold(cut(), reason)
  })

  const noted = (version: string, action: string) => {
    notes(version, releaseNotesFile(version, action))
    candidate(version)
    return cut().reasons
  }

  it('requires Manual: for a breaking change, and Afterwards: does not do', () => {
    land('feat!: break', 'src/a.ts')
    expect(noted('2.0.0', 'None.')).toEqual(['manual_line_missing'])
    expect(noted('2.0.0', 'Afterwards: run the steps.')).toEqual(['manual_line_missing'])
    expect(noted('2.0.0', 'Manual: run the steps.')).toEqual([])
  })

  it.each(['Manual: run the steps.', 'Afterwards: run the steps.'])(
    'requires an operator line for a gateway change: %s',
    (action) => {
      land('chore: patch', 'deploy/gateway/a.patch')
      land('fix: a fault')
      expect(noted('1.8.1', 'None.')).toEqual(['operator_line_missing'])
      expect(noted('1.8.1', action)).toEqual([])
    }
  )

  it.each(['src/storage/migrations/9.sql', 'deploy/host/a.service', 'scripts/updater/a.ts'])(
    'needs no operator line for %s',
    (path) => {
      land('fix: a fault', path)
      expect(noted('1.8.1', 'None.')).toEqual([])
    }
  )

  it('accepts only None. or operator lines that hosts read', () => {
    const problems = (action: string) => notesProblems(releaseNotesFile('1.8.1', action), '1.8.1')
    expect(problems('None.')).toEqual([])
    expect(problems('Manual: run it.\nThen check the log.')).toEqual([])
    expect(problems('Afterwards: run it.')).toEqual([])
    for (const action of [
      '- Manual: run it.',
      'Restart it.',
      'None.\nManual: run it.',
      'manual: run it.',
      '- Afterwards: run it.',
      'None.\nAfterwards: run it.',
      'afterwards: run it.',
      'Manual: run it.\n  Afterwards: run it.'
    ]) {
      expect(problems(action), action).toEqual(['notes_operator_action'])
    }
    expect(problems('')).toEqual(['notes_section_empty:operator-action'])
    expect(notesProblems(`${releaseNotesFile('1.8.1')}\nmanual\n`, '1.8.1')).toEqual(['notes_operator_action'])
    expect(notesProblems(`${releaseNotesFile('1.8.1')}\nAfterwards: run it.\n`, '1.8.1')).toEqual([
      'notes_operator_action'
    ])
    expect(operatorLines(releaseNotesFile('1.8.1'))).toEqual({ manual: [], afterwards: [] })
    const both = releaseNotesFile('1.8.1', 'Manual: one.\r\nAfterwards: two.\nManual: three.  ')
    expect(operatorLines(both)).toEqual({ manual: ['one.', 'three.'], afterwards: ['two.'] })
  })

  it.each([
    ['an impossible date', releaseNotesFile('1.8.1').replace('2026-12-30', '2026-02-30'), 'notes_undated'],
    ['the template heading', releaseNotesFile('<version>'), 'notes_heading'],
    ['another version', releaseNotesFile('1.8.2'), 'notes_heading']
  ])('refuses %s', (_name, content, problem) => {
    expect(notesProblems(content, '1.8.1')).toEqual([problem])
  })

  it('gives a template that fails until it is dated and filled', () => {
    const guide = readFileSync('docs/releases/README.md', 'utf8')
    const template = /```markdown\n([\s\S]*?)\n```/.exec(guide)![1]!
    expect(notesProblems(template, '1.8.1')).toContain('notes_undated')
    const filled = template
      .replace('<version>', '1.8.1')
      .replace('YYYY-MM-DD', '2026-12-30')
      .replace(/<!--.*?-->/g, 'None.')
    expect(notesProblems(filled, '1.8.1')).toEqual([])
  })
})

describe('decision and live checks', () => {
  beforeEach(() => ready())

  it.each([
    [{ decision: 'hold' }, 'decision_hold'],
    [{ head: 'b'.repeat(40) }, 'decision_other_head'],
    [{ tree: 'b'.repeat(40) }, 'decision_other_tree'],
    [{ version: '1.9.0' }, 'decision_other_version'],
    [{ decidedAt: '2000-01-01T00:00:00Z' }, 'decision_stale'],
    [{ extra: true }, 'decision_invalid'],
    [{ reason: ' ' }, 'decision_invalid']
  ])('holds for a decision with %o', (decision, reason) => {
    expectHold(cut({ decision }), reason)
  })

  it('holds without a decision', () => {
    expectHold(cut({ decision: null }), 'decision_missing')
  })

  it('ships with every case of both sets, each passed', () => {
    const rows = runnerLines.filter(isRow)
    expect(rows.length).toBeGreaterThan(5)
    expect(cut().reasons).toEqual([])
  })

  it.each<[string, Options, string]>([
    ['is missing', { live: null }, 'live_file_missing'],
    ['has another hash', { liveDecision: { sha256: '0'.repeat(64) } }, 'live_hash_mismatch'],
    ['is named for another tree', { liveDecision: { tree: 'b'.repeat(40) } }, 'live_other_tree'],
    ['is not JSON lines', { live: 'passed\n' }, 'live_result_invalid']
  ])('holds when the live file %s', (_name, options, reason) => {
    expectHold(cut(options), reason)
  })

  const header = (patch: Record<string, unknown>) => (all: Lines) =>
    all.map((line) => (line['header'] && line['set'] === 'tools' ? { ...line, ...patch } : line))
  const firstRow = (change: (row: Record<string, unknown>) => Lines) => (all: Lines) => {
    const at = all.findIndex(isRow)
    return [...all.slice(0, at), ...change(all[at]!), ...all.slice(at + 1)]
  }

  it.each<[string, (all: Lines) => Lines, string]>([
    ['summaries only', (all) => all.filter((line) => line['summary']), 'live_missing:tools'],
    ['no case lines', (all) => all.filter((line) => !isRow(line)), 'live_cases:tools'],
    ['one set only', (all) => all.filter((line) => line['set'] === 'tools'), 'live_missing:persona'],
    ['synthetic mode', header({ mode: 'synthetic' }), 'live_synthetic:tools'],
    ['another tree', header({ tree: 'b'.repeat(40) }), 'live_other_tree'],
    ['an unknown tree', header({ tree: null, commit: null }), 'live_other_tree'],
    ['a dirty tree', header({ clean: false }), 'live_dirty:tools'],
    ['a missing case', firstRow(() => []), 'live_cases:tools'],
    ['a duplicate case', firstRow((row) => [row, row]), 'live_cases:tools'],
    ['an extra case', firstRow((row) => [row, { ...row, id: 'f'.repeat(16) }]), 'live_cases:tools'],
    ['an unknown case', firstRow((row) => [{ ...row, id: 'f'.repeat(16) }]), 'live_cases:tools'],
    ['an unknown line', (all) => [...all, { note: 'x' }], 'live_result_invalid'],
    ['an unknown set', (all) => [...all, { ...all[0], set: 'other' }], 'live_result_invalid'],
    ['a failed case', firstRow((row) => [{ ...row, passed: false, failed: ['empty'] }]), 'live_failed'],
    ['an undelivered case', firstRow((row) => [{ ...row, state: 'failed' }]), 'live_failed'],
    [
      'a summary of zero passes',
      (all) => all.map((line) => (line['summary'] ? { ...line, passed: 0 } : line)),
      'live_summary_mismatch:tools'
    ],
    ['a second run', (all) => [...all, ...all], 'live_duplicate:tools']
  ])('holds for live evidence with %s', (_name, change, reason) => {
    expectHold(cut({ live: change }), reason)
  })

  it('expects the cases of the set in the candidate tree', () => {
    const more = `${setFile('tools')}  - prompt: one more invented case\n`
    land('fix: add a case', 'src/other.ts')
    commit('fix: the set grows', { 'live/tools.yml': more })
    listed.push(git('rev-parse', '--short=7', 'HEAD'))
    push()
    candidate('1.8.1')
    expectHold(cut(), 'live_cases:tools')
  })
})

describe('changelog references', () => {
  const withEntry = (lines: string[]) => ({
    ...versionFiles('1.8.1', []),
    'CHANGELOG.md': changelog('1.8.1', []).replace('\n\n\n', `\n\n${lines.join('\n')}\n\n`)
  })
  let hash: string
  beforeEach(() => {
    hash = land('fix: a fault')
    notes('1.8.1')
  })

  it('reads the link form that release-please writes', () => {
    candidate('1.8.1', withEntry([`* a fault ${link(hash)}, refs [#1](https://example.test/1)`]))
    expect(cut().reasons).toEqual([])
  })

  it('does not accept a hash found inside another hash', () => {
    const other = `${'0'.repeat(10)}${hash.slice(0, 7)}${'0'.repeat(23)}`
    candidate('1.8.1', withEntry([`* a fault ${link(other)}`]))
    expectHold(cut(), 'changelog_missing_commit', 'changelog_unknown_commit')
  })

  it('holds for a reference outside the range, even beside a valid link', () => {
    candidate('1.8.1', withEntry([`* undo (4a13492) ${link(hash)}`]))
    expectHold(cut(), 'changelog_unknown_commit')
    candidate('1.8.1', withEntry([`* a fault ${link(hash)}`, '', 'Also see (4a13492).']))
    expectHold(cut(), 'changelog_unknown_commit')
    candidate('1.8.1', withEntry([`* undo (4A13492) ${link(hash)}`]))
    expectHold(cut(), 'changelog_unknown_commit')
  })

  it('holds for a link whose text names another commit', () => {
    candidate('1.8.1', withEntry([`* a fault ([4a13492](https://github.com/TolongLabs/AIRA/commit/${hash}))`]))
    expectHold(cut(), 'changelog_unknown_commit')
    const other = `[4a13492](https://github.com/TolongLabs/AIRA/commit/${hash}#diff)`
    candidate('1.8.1', withEntry([`* a fault, see ${other} ${link(hash)}`]))
    expectHold(cut(), 'changelog_unknown_commit')
  })

  it('does not count a hash that is only words in a subject', () => {
    candidate('1.8.1', withEntry([`* a fault (${hash.slice(0, 7)})`]))
    expectHold(cut(), 'changelog_missing_commit')
    candidate('1.8.1', withEntry([`* undo (${hash.slice(0, 7)}) ${link('e'.repeat(40))}`]))
    expectHold(cut(), 'changelog_missing_commit')
  })
})

describe('Release-As', () => {
  it.each(['1.8.0', '1.7.9'])('holds for %s, which is not newer', (version) => {
    land(`fix: a fault\n\nRelease-As: ${version}`)
    notes(version)
    candidate(version)
    expectHold(cut({ decision: { overrideReason: 'reason' } }), 'release_as_not_newer')
  })
})

describe('decision time', () => {
  beforeEach(() => ready())
  const at = (ms: number) => ({ decidedAt: new Date(Date.now() + ms).toISOString() })

  it('holds when it is before the base commit', () => {
    // The base is dated after the head and after the decision, which is later than the head.
    process.env['GIT_COMMITTER_DATE'] = new Date(Date.now() + 120_000).toISOString()
    try {
      land('chore: later base')
    } finally {
      delete process.env['GIT_COMMITTER_DATE']
    }
    expectHold(cut(), 'decision_stale')
  })

  it('holds when it is before a live run started', () => {
    const later = new Date(Date.now() + 60_000).toISOString()
    const change = (all: Lines) => all.map((line) => ('startedAt' in line ? { ...line, startedAt: later } : line))
    expectHold(cut({ live: change }), 'decision_stale')
  })

  it('holds when it is in the future beyond five minutes', () => {
    expectHold(cut({ decision: at(6 * 60_000) }), 'decision_in_future')
    expect(cut({ decision: at(4 * 60_000) }).reasons).toEqual([])
  })
})

describe('last release', () => {
  beforeEach(() => ready())

  it('holds when the pinned tag has moved', () => {
    land('feat: skipped', 'src/storage/migrations/9.sql')
    git('tag', '-f', 'v1.8.0', 'main')
    git('push', '-qf', 'origin', 'v1.8.0')
    notes('1.8.1')
    candidate('1.8.1')
    expectHold(cut(), 'last_release_unproven')
  })

  const released = () => {
    git('tag', 'v1.8.1', baseline.commit)
    git('push', '-q', 'origin', 'v1.8.1')
    state.latest = 'v1.8.1'
    notes('1.8.2')
    candidate('1.8.2')
    return {
      version: '1.8.1',
      tag: 'v1.8.1',
      commit: baseline.commit,
      digest: `sha256:${'d'.repeat(64)}`,
      predecessor: { version: '1.8.0', digest: `sha256:${'c'.repeat(64)}` },
      operator: { manual: [], afterwards: [] }
    }
  }

  it('holds after a record without the new fields', () => {
    const { predecessor: _, operator: __, ...record } = released()
    state.asset = JSON.stringify(record)
    state.signed = [record]
    expectHold(cut(), 'last_release_unproven')
  })

  it('ships after a release with a signed record', () => {
    const record = released()
    state.asset = JSON.stringify(record)
    state.signed = [record]
    expect(cut().reasons).toEqual([])
  })

  it.each<[string, (record: Record<string, unknown>) => void]>([
    ['no record', () => {}],
    ['an unsigned record', (record) => (state.asset = JSON.stringify(record))],
    [
      'a record that differs from the signed one',
      (record) => {
        state.asset = JSON.stringify(record)
        state.signed = [{ ...record, digest: `sha256:${'e'.repeat(64)}` }]
      }
    ],
    [
      'a record for another commit',
      (record) => {
        const other = { ...record, commit: 'e'.repeat(40) }
        state.asset = JSON.stringify(other)
        state.signed = [other]
      }
    ],
    ['an unreadable record', () => (state.asset = 'x')]
  ])('holds after a release with %s', (_name, arrange) => {
    arrange(released())
    expectHold(cut(), 'last_release_unproven')
  })

  it("holds when promotion's own record list answers not found", () => {
    state.asset = JSON.stringify(released())
    const calls: string[][] = []
    const exec: Exec = (_, args) => {
      calls.push(args)
      throw Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' })
    }
    state.records = (digest) => realOps(Date.now() + 60_000, exec).records(READY_TYPE, digest)
    const answer = cut()
    expect(answer.reasons).toEqual(['last_release_unproven'])
    // Nothing is verified when the list is absent.
    expect(calls.map((args) => args[0])).not.toContain('attestation')
  })

  it('holds for an older release than the baseline', () => {
    git('tag', 'v1.7.1', baseline.commit)
    git('push', '-q', 'origin', 'v1.7.1')
    state.latest = 'v1.7.1'
    expectHold(cut(), 'last_release_unproven')
  })
})

describe('one snapshot', () => {
  beforeEach(() => ready())

  it.each<[string, () => void]>([
    ['main', () => land('chore: during the check')],
    ['the release pull requests', () => state.pulls.push({ number: 8, author: RELEASE_AUTHOR })],
    ['the latest release', () => (state.asset = '{}')],
    [
      'the tag',
      () => {
        git('tag', '-f', 'v1.8.0', `${RELEASE_BRANCH}`)
        git('push', '-qf', 'origin', 'v1.8.0')
      }
    ]
  ])('holds when %s moves during the check', (_name, move) => {
    expectHold(
      cut({}, () => (state.later = move)),
      'moved'
    )
  })
})

describe('after the review said proceed', () => {
  beforeEach(() => ready())

  it.each<[string, () => void]>([
    ['the pull request becomes a draft', () => (state.draft = true)],
    ['it is retargeted', () => (state.baseRef = 'release')],
    ['a review thread opens', () => (state.thread = true)],
    ['the signed records change', () => (state.signed = [{}])],
    ['the decision turns to hold', () => writeFileSync(join(root, 'decision.json'), '{}')],
    ['the review record changes', () => writeFileSync(join(root, 'record.json'), '{}')],
    ['the live file changes', () => writeFileSync(join(root, 'live.jsonl'), '')]
  ])('holds when %s', (name, move) => {
    if (name === 'the signed records change') {
      git('tag', 'v1.8.1', baseline.commit)
      git('push', '-q', 'origin', 'v1.8.1')
      const digest = `sha256:${'d'.repeat(64)}`
      const added = { predecessor: { version: '1.8.0', digest }, operator: { manual: [], afterwards: [] } }
      const record = { version: '1.8.1', tag: 'v1.8.1', commit: baseline.commit, digest, ...added }
      Object.assign(state, { latest: 'v1.8.1', asset: JSON.stringify(record), signed: [record] })
      notes('1.8.2')
      candidate('1.8.2')
    }
    expectHold(
      cut({}, () => (state.later = move)),
      'moved'
    )
    expect(state.later).toBeNull()
  })

  it.each<[string, () => void, string]>([
    ['a draft', () => (state.draft = true), 'pr_draft'],
    ['aimed at another branch', () => (state.baseRef = 'release'), 'base_not_main']
  ])('holds for a pull request that is %s', (_name, arrange, reason) => {
    expectHold(cut({}, arrange), reason)
  })
})

describe('evidence for this candidate', () => {
  beforeEach(() => ready())

  it.each([
    [{ head: 'b'.repeat(40) }, 'live_other_head'],
    [{ base: 'b'.repeat(40) }, 'live_other_base']
  ])('holds for a live file named for %o', (liveDecision, reason) => {
    expectHold(cut({ liveDecision }), reason)
  })

  it('holds for runs older than the head: a refreshed head voids them', () => {
    const before = new Date(Date.now() - 3_600_000).toISOString()
    const change = (all: Lines) => all.map((line) => ('startedAt' in line ? { ...line, startedAt: before } : line))
    expectHold(cut({ live: change }), 'live_stale')
  })

  const swap = (all: Lines) => {
    const [first, second] = all.filter((line) => isRow(line) && line['set'] === 'tools')
    return all.map((line) => (line === first ? second! : line === second ? first! : line))
  }

  it.each<[string, (all: Lines) => Lines]>([
    ['rows in another order', swap],
    [
      'rows and indexes in another order',
      (all) => swap(all).map((line, at, lines) => (isRow(line) ? { ...line, index: indexOf(lines, at) } : line))
    ],
    [
      'a wrong index',
      (all) =>
        all
          .map((line) => (isRow(line) ? { ...line, index: line['index'] as number } : line))
          .map((line, at, lines) => (at === lines.findIndex(isRow) ? { ...line, index: 40 } : line))
    ],
    [
      'header cases in another order',
      (all) =>
        all.map((line) => (line['header'] ? { ...line, cases: [...(line['cases'] as string[])].reverse() } : line))
    ]
  ])('holds for %s', (_name, change) => {
    expectHold(cut({ live: change }), 'live_cases:tools')
  })
})

describe('one key once', () => {
  beforeEach(() => ready())

  it('holds for a decision that names its answer twice', () => {
    const decisionText = (json: string) => json.replace('{', '{"decision":"hold",')
    expectHold(cut({ decisionText }), 'decision_invalid')
  })

  it('holds for a live line that names a key twice', () => {
    const tree = git('rev-parse', `${RELEASE_BRANCH}^{tree}`)
    const live = liveFile(tree).replace('"passed":true', '"passed":false,"passed":true')
    expectHold(cut({ live }), 'live_result_invalid')
  })

  it('holds for a version file that names the version twice', () => {
    const files = versionFiles('1.8.1')
    candidate('1.8.1', { ...files, 'package.json': '{"version":"9.9.9","version":"1.8.1"}' })
    expectHold(cut({ decision: { version: '1.8.1' } }), 'version_mismatch:package')
  })

  it('holds for a ready record that names a key twice', () => {
    git('tag', 'v1.8.1', baseline.commit)
    git('push', '-q', 'origin', 'v1.8.1')
    const digest = `sha256:${'d'.repeat(64)}`
    const record = { version: '1.8.1', tag: 'v1.8.1', commit: baseline.commit, digest }
    state.latest = 'v1.8.1'
    state.asset = JSON.stringify(record).replace('{', '{"commit":"x",')
    state.signed = [record]
    expectHold(cut(), 'last_release_unproven')
  })
})
