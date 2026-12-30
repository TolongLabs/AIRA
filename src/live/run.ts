import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatSession } from '../bench/chat.js'
import { fourthWallBreak, identityClaim } from '../format/fourth-wall.js'
import { isoNow } from '../storage/database.js'
import { caseId, type LiveSet } from './set.js'

export { type LiveCase, type LiveSet, loadLiveSet } from './set.js'

// Live checks (docs/trd/harness.md#live-checks): fixed cases against real models, before a release.

const HEADING = /^\s{0,3}#{1,6}\s/m
const TABLE = /^\s*\|.*\|\s*$/m
const LINK_TEXT = /\[[^\]\n]+\]\([^)\s]+\)/

/** The persona checks every delivered reply must pass. Returns the names of the checks it failed. */
export function personaFailures(reply: string, maxChars: number, toolNames: readonly string[] = []): string[] {
  const failed: string[] = []
  const text = reply.trim()
  if (text === '' || text === 'NO_REPLY') {
    failed.push('empty')
    return failed
  }
  const identity = identityClaim(text)
  if (identity) failed.push(identity)
  if (HEADING.test(text)) failed.push('heading')
  if (TABLE.test(text)) failed.push('table')
  if (LINK_TEXT.test(text)) failed.push('link-text')
  const breach = fourthWallBreak(text, toolNames)
  if (breach !== undefined && breach !== identity) failed.push('breaks-fourth-wall')
  if ([...text].length > maxChars) failed.push('too-long')
  return failed
}

export interface LiveIdentity {
  commit: string | null
  tree: string | null
  clean: boolean
}

const UNKNOWN: LiveIdentity = { commit: null, tree: null, clean: false }

/** The checkout at `root`; unknown without git. Ignored files do not make it dirty. */
export function gitIdentity(root: string): LiveIdentity {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  try {
    const [commit, tree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').split('\n') as [string, string]
    return { commit, tree, clean: git('status', '--porcelain', '--untracked-files=normal') === '' }
  } catch {
    return UNKNOWN
  }
}

export interface LiveHeader extends LiveIdentity {
  header: true
  schemaVersion: 1
  set: string
  mode: 'live' | 'synthetic'
  startedAt: string
  cases: string[]
}

export interface LiveRow {
  set: string
  id: string
  index: number
  ms: number
  state: string
  tools: string[]
  passed: boolean
  failed: string[]
}

export interface LiveResult {
  header: LiveHeader
  startedAt: string
  set: string
  rows: LiveRow[]
  summary: { count: number; passed: number; failed: number }
}

export async function runLive(options: {
  set: LiveSet
  session: ChatSession
  maxChars: number
  now?: () => Date
  /** The registry's tool names for the fourth-wall check. Absent: the session's own. */
  toolNames?: readonly string[]
  /** The checkout the run is of, read before and after it. Absent: unknown. */
  identity?: () => LiveIdentity
}): Promise<LiveResult> {
  const identity = options.identity ?? (() => UNKNOWN)
  const before = identity()
  const startedAt = isoNow(options.now ?? (() => new Date()))
  const rows: LiveRow[] = []
  const toolNames = options.toolNames ?? options.session.toolNames ?? []

  for (const [index, item] of options.set.cases.entries()) {
    const start = performance.now()
    let row: LiveRow
    try {
      const reply = await options.session.send(item.prompt)
      const state = typeof reply.turn?.['state'] === 'string' ? reply.turn['state'] : 'failed'
      const failed: string[] = []
      if (state !== 'delivered') failed.push('not-delivered')
      const expected = item.expect?.tools
      if (expected && !reply.tools.some((tool) => expected.includes(tool))) failed.push('tool-not-called')
      if (item.expect?.noTools && reply.tools.length > 0) failed.push('tool-called')
      if (state === 'delivered') {
        failed.push(...personaFailures(reply.content, options.maxChars, toolNames))
      }
      row = {
        set: options.set.name,
        id: caseId(item),
        index,
        ms: reply.ms,
        state,
        tools: reply.tools,
        passed: failed.length === 0,
        failed
      }
    } catch {
      const ms = Math.round(performance.now() - start)
      const id = caseId(item)
      row = { set: options.set.name, id, index, ms, state: 'failed', tools: [], passed: false, failed: ['error'] }
    }
    rows.push(row)
  }

  const passed = rows.filter((row) => row.passed).length
  const after = identity()
  const header: LiveHeader = {
    header: true,
    schemaVersion: 1,
    set: options.set.name,
    ...before,
    clean: before.clean && after.clean && before.tree === after.tree,
    // Only a session that says it uses the real endpoints is live.
    mode: options.session.mode === 'live' ? 'live' : 'synthetic',
    startedAt,
    cases: options.set.cases.map(caseId).sort()
  }
  return {
    header,
    startedAt,
    set: options.set.name,
    rows,
    summary: { count: rows.length, passed, failed: rows.length - passed }
  }
}

/** Writes one result as JSON lines: the header, one row per case, then one summary line. */
export function writeLiveResult(dir: string, result: LiveResult): string {
  mkdirSync(dir, { recursive: true })
  const compact = result.startedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const filePath = join(dir, `${compact}-live-${result.set}.jsonl`)
  const lines = [result.header, ...result.rows].map((line) => JSON.stringify(line))
  lines.push(JSON.stringify({ summary: true, startedAt: result.startedAt, set: result.set, ...result.summary }))
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
  return filePath
}

export function formatLiveSummary(result: LiveResult): string {
  const lines = [`live ${result.set}: ${result.summary.passed}/${result.summary.count} passed`]
  for (const row of result.rows) {
    if (!row.passed)
      lines.push(`  case ${row.index}: ${row.failed.join(', ')} (tools: ${row.tools.join(', ') || 'none'})`)
  }
  return lines.join('\n')
}
