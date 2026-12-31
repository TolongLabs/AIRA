import { expect, it } from 'vitest'
import { renderList } from '../../src/agents/render.js'
import type { SessionRow } from '../../src/agents/types.js'

/*
 * The list as it was before sessions could be quiet or leave: its label function and its layout, kept here to prove
 * that the limit never delivers less than it did.
 */
const titles = { pickedUp: '📨 Picked Up', expired: '⏳ Expired', cancelled: '✖️ Not Sent' }
function age(minutes: number) {
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d`
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes)}m`
}
function oldState(row: SessionRow, now: Date) {
  const minutes = Math.max(0, (now.getTime() - Date.parse(row.lastSeenAt)) / 60000)
  if (minutes > 30) return 'Last Seen ' + age(minutes)
  if (row.state === 'working') return 'Working'
  if (row.state === 'needs_you') return '❓ Needs You'
  return row.state === 'failed' ? '⚠️ Stopped' : 'Idle ' + age(minutes)
}
const tree = (rows: string[]) => rows.map((r, i) => (i === rows.length - 1 ? '└ ' : '├ ') + r).join('\n')

// The earlier list knew no empty slot.
type Input = Omit<Parameters<typeof renderList>[0], 'sessions'> & { sessions: readonly SessionRow[] }
function oldList({ sessions, now, page = 1, groupId, groups = [], missed = [] }: Input) {
  const group = groupId !== undefined
  const rows = sessions.flatMap((row) => {
    const name = group ? row.shares.find((s) => s.chatId === groupId)?.shownName : row.name
    return name === undefined ? [] : [{ row, name, label: oldState(row, now) }]
  })
  const updates = missed.length
    ? '*Updates You Missed*\n' + tree(missed.map((m) => `*${m.session}* · ${titles.cancelled} ${m.time}`))
    : undefined
  if (!rows.length) {
    if (group) return '*No Sessions Shared Here*'
    return ['*No Sessions Yet*\nOpen Your Agent And Ask It To Check In With AIRA', updates].filter(Boolean).join('\n\n')
  }
  const start = (page - 1) * 20
  const pages = Math.ceil(rows.length / 20)
  const needs = rows.filter((r) => r.label === '❓ Needs You').length
  const parts = [group ? '*Your Sessions Here*' : '*Your Agents*' + (needs ? ` · ${needs} Needs You` : '')]
  const blocks: { title: string; items: string[] }[] = []
  let example: string | undefined
  let first: string | undefined
  for (const [index, { row, name, label }] of rows.slice(start, start + 20).entries()) {
    const number = start + index + 1
    const title = group ? '' : `\`${row.machine}\` · Codex`
    let block = blocks.at(-1)
    if (block?.title !== title) {
      block = { title, items: [] }
      blocks.push(block)
    }
    const same = group ? [] : rows.filter((other) => other.name === name)
    const repeated = same.filter((other) => other.row.project === row.project).length > 1
    const which = same.length < 2 ? '' : ' · ' + row.project + (repeated ? ` · \`${row.machine}\`` : '')
    const shared: string[] = []
    if (!group) {
      let available: string | undefined
      for (const [i, { chatId }] of groups.entries()) {
        const letter = String.fromCharCode(65 + i)
        if (row.shares.some((s) => s.chatId === chatId)) shared.push(letter)
        else available ??= `/dev share ${number} to ${letter}`
      }
      first ??= available
      if (shared.length) example ??= available
    }
    block.items.push(`${number}. *${name}*${which} · ${label}` + (shared.length ? ' → ' + shared.join(', ') : ''))
  }
  for (const block of blocks) parts.push((block.title ? block.title + '\n' : '') + tree(block.items))
  if (pages > 1) parts.push(`Page ${page} Of ${pages}` + (page < pages ? ` · Next: \`/dev page ${page + 1}\`` : ''))
  if (group) return parts.join('\n')
  if (groups.length) parts.push('*Your Groups*\n' + tree(groups.map((g, i) => 'ABC'[i] + '. ' + g.name)))
  if (updates) parts.push(updates)
  example ??= first
  if (example) parts.push(`Share One: \`${example}\``)
  return parts.join('\n\n')
}

it('delivers every session and update that the earlier list delivered, also after a leave', () => {
  let seed = 7
  const n = (limit: number) => {
    seed = (seed * 48271) % 2147483647
    return seed % limit
  }
  const now = new Date('2026-01-01T12:00:00Z')
  const at = (minutes: number) => new Date(+now - minutes * 60000).toISOString()
  const states = ['working', 'needs_you', 'idle', 'failed'] as const
  /** The loop in commands.ts: one more update while the list fits. */
  function deliver(render: (input: Input) => string, input: Input, updates: NonNullable<Input['missed']>) {
    let body = render(input)
    let shown = 0
    for (let i = 1; i <= updates.length; i++) {
      const candidate = render({ ...input, missed: updates.slice(0, i) })
      if (candidate.length > 3900) break
      body = candidate
      shown = i
    }
    return { body, shown, rows: body.match(/\d+\. \*/g)?.length ?? 0 }
  }
  let near = 0
  for (let round = 0; round < 3000; round++) {
    const machines = 1 + n(3)
    const width = 20 + n(30)
    const nameWidth = 20 + n(21)
    const names = 1 + n(30)
    const exact = n(2) === 0
    // Half the rounds hold no old row, whose shorter label would hide a row that grew.
    const fresh = n(2) === 0
    const sessions: SessionRow[] = Array.from({ length: 12 + n(14) }, (_, i) => ({
      id: 's' + i,
      connectionId: 'c',
      subjectId: 'owner',
      machine: String(n(machines)).padEnd(width, 'm'),
      app: 'codex',
      name: String(n(names)).padEnd(nameWidth, 'n'),
      project: 'p'.repeat(1 + n(40)),
      state: states[n(4)]!,
      statusOnly: false,
      lastSeenAt: at(fresh ? [0, n(10), exact ? 30 : 29][n(3)]! : [0, n(30), exact ? 30 : 31, 31 + n(3000)][n(4)]!),
      shares: n(2) ? [{ chatId: 'g', shownName: 'shared ' + i }] : []
    }))
    // Right after a leave, on the same stored order: some rows are now 30 minutes old.
    const left = sessions.map((row) => (row.lastSeenAt > at(30) && !n(3) ? { ...row, lastSeenAt: at(30) } : row))
    const later = new Date(+now + (exact ? 0 : 1000))
    const updates = Array.from({ length: n(70) }, (_, i) => ({
      session: 'u'.repeat(1 + n(40)) + i,
      moment: 'cancelled' as const,
      time: '10:00'
    }))
    const base: Input = {
      sessions,
      now: later,
      groups: n(2) ? [{ chatId: 'g', name: 'G' }] : [],
      ...(n(5) ? {} : { groupId: 'g' })
    }
    const empty = Array.from({ length: n(3) }, () => ({ machine: 'e'.repeat(1 + n(64)), app: 'codex' as const }))
    const order = [...left].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    for (const [before, after] of [
      [sessions, sessions],
      [sessions, left],
      [order, order]
    ]) {
      const old = deliver(oldList, { ...base, sessions: before! }, updates)
      const next = deliver(renderList, { ...base, sessions: after!, empty }, updates)
      if (old.body.length > 3900) continue
      if (old.body.length > 3700) near++
      expect(next.body.length).toBeLessThanOrEqual(3900)
      expect(next.rows).toBe(old.rows)
      expect(next.shown).toBeGreaterThanOrEqual(old.shown)
    }
  }
  expect(near).toBeGreaterThan(300)
}, 60_000)
