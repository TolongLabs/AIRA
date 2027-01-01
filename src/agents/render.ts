import type { AgentMoment, CardInput, ClientApp, SessionRow } from './types.js'

const apps: Record<ClientApp, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  unknown: 'Unknown'
}

export function cardClock(timeZone = 'UTC') {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

export function selectLine(lines: string[], previous: number | null): number {
  if (!lines.length) throw new RangeError('No agent lines')
  if (lines.length === 1) return 0
  if (previous === null || previous < 0 || previous >= lines.length) return Math.floor(Math.random() * lines.length)
  const index = Math.floor(Math.random() * (lines.length - 1))
  return index >= previous ? index + 1 : index
}

function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, '').replace(/@(?=\p{Nd})/gu, '@\u200b')
}

function code(value: string): string {
  return '`' + plain(value) + '`'
}

const statuses: Record<AgentMoment, string> = {
  finished: '✅ Done',
  question: '❓ Needs You',
  failed: '⚠️ Stopped',
  confirm: '✉️ Ready To Send',
  saved: '📥 Waiting For Check-In',
  pickedUp: '📨 Picked Up',
  expired: '⏳ Expired',
  groupNext: '📌 Next Result Posts Here',
  file: '📎 File Ready',
  connect: '🔗 Agent',
  connected: '🔗 Connected',
  cancelled: '✖️ Not Sent',
  notOwner: '',
  notAllowed: '',
  gone: '',
  trouble: ''
}

export interface CardOptions extends CardInput {
  /** Supply the shared session name in groups. mentionName also implies group delivery. */
  group?: boolean
  statusOnly?: boolean
  app?: ClientApp
  code?: string
  target?: { fileTo: 'dm' } | { fileTo: 'here'; group: string } | { nextResultIn: string }
  quietMinutes?: number
  cancelledLogin?: boolean
}

function age(minutes: number): string {
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d`
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h`
  return `${Math.floor(minutes)}m`
}

function steps(input: CardOptions): string[] {
  if (input.next) return input.next.map(plain)
  switch (input.moment) {
    case 'question':
      return ['Reply To This Message To Answer']
    case 'confirm': {
      const result: string[] = []
      const target = input.target
      if (target && 'nextResultIn' in target)
        result.push(`Its Next Result Will Be Posted In: ${plain(target.nextResultIn)}`)
      else if (target?.fileTo === 'here') result.push(`File Will Be Posted In: ${plain(target.group)}`)
      else if (target) result.push('File Will Come To Our DM')
      if (input.quietMinutes !== undefined && input.quietMinutes > 30)
        result.push(`Last Seen ${age(input.quietMinutes)}. It Waits Up To A Day`)
      if (input.group || input.mentionName) result.push('Use WhatsApp Reply on this message.')
      result.push('1. Yes, send it', '2. No, cancel')
      return result
    }
    case 'expired':
      return ['Open That Session, Then Send It Again']
    case 'connect':
      return input.code ? [`Reply ${code('yes ' + input.code)} Only If You Started This On Your Computer Just Now`] : []
    case 'connected':
      return ['Press Finish In Your Browser']
    case 'notAllowed':
      return ['Ask The Person Who Runs This Bot']
    case 'gone':
      return ['Reply To Its Next Message Instead']
    default:
      return []
  }
}

export function renderCard(input: CardOptions): string {
  const { moment, machine, mentionName } = input
  const session = plain(input.session ?? '')
  const mention = mentionName ? `@${plain(mentionName).replace(/^@/, '')} ` : ''
  const voice = mention + plain(input.line.replace('{session}', () => session))
  let status = statuses[moment]
  if (moment === 'connect' && input.app) status = `🔗 ${apps[input.app]}`
  if (moment === 'cancelled' && input.cancelledLogin) status = '✖️ Not Connected'
  if (status && input.status) status = plain(input.status)
  const showMachine =
    !input.group &&
    !mentionName &&
    ['finished', 'question', 'failed', 'confirm', 'expired', 'connect', 'connected'].includes(moment)
  const header = status
    ? [session && `*${session}*`, status, showMachine && machine && code(machine)].filter(Boolean).join(' · ')
    : ''
  const head = header ? `${voice}\n\n${header}` : voice
  const result = ['finished', 'question', 'failed'].includes(moment)
  const hidden = input.statusOnly && result
  const next = hidden ? ['Open It On Your Machine'] : steps(input)
  const tail = next.length ? '\n\n' + next.join('\n') : ''
  const room = 3900 - head.length - tail.length
  let quote = ''
  if (room >= 4 && input.quote && ((!hidden && result) || moment === 'confirm' || moment === 'expired')) {
    quote = input.quote
      .split(/\r\n|[\r\n\u0085\u2028\u2029]/u)
      .map((line) => '\n> ' + plain(line))
      .join('')
    if (quote.length > room) quote = quote.slice(0, room - 1).replace(/[\uD800-\uDBFF]$|\n>?$/u, '') + '…'
  }
  return (head + quote + tail).slice(0, 3900)
}

function tree(rows: string[]): string {
  return rows.map((row, i) => (i === rows.length - 1 ? '└ ' : '├ ') + row).join('\n')
}

function section(title: string, rows: string[]): string {
  return `*${title}*\n${tree(rows)}`
}

/** `dmOnly` leaves out the group commands. */
export function renderHelp(dmOnly = false): string {
  return [
    '*Your Agent Commands*',
    dmOnly
      ? '- */dev* — Find session numbers in our DM.'
      : '- */dev* — Find session numbers and group letters in our DM.',
    '- */dev page* `page-number` — Change pages.',
    '',
    ...(dmOnly
      ? []
      : [
          '*Sharing*',
          '- */dev share* `session-number` to `group-letter` — Share the name and status.',
          '- */dev unshare* `session-number` from `group-letter` — Stop sharing.',
          ''
        ]),
    '*Updates*',
    '- */dev status-only* `session-number` — Keep status updates. Skip sending and saving text from new reports and questions.',
    '- */dev status-only* `session-number` *off* — Restore text updates.',
    '',
    '*Your Data*',
    '- */dev data* — See machine names and what I store.',
    '- */dev forget* `session-number` — Remove the session and its waiting messages from AIRA.',
    '',
    '*Machines*',
    '- */dev disconnect* `machine-name` — Remove this machine and all its sessions from AIRA.'
  ].join('\n')
}

export interface ListInput {
  /** Snapshot order determines numbers and letters. A null holds the number of a session that is not shown. */
  sessions: readonly (SessionRow | null)[]
  now: Date
  page?: number
  groupId?: string
  groups?: readonly { chatId: string; name: string }[]
  missed?: readonly { session: string; moment: AgentMoment; time: string }[]
  /** Signed-in apps without a session. A login proves the computer, never an open session. */
  empty?: readonly { machine: string; app: ClientApp }[]
}

function minutesQuiet(row: SessionRow, now: Date): number {
  return Math.max(0, (now.getTime() - Date.parse(row.lastSeenAt)) / 60000)
}

/** Minutes without a call before a session counts as not active. */
export const quietAfter = 30

function state(row: SessionRow, now: Date, bare: boolean): string {
  const minutes = minutesQuiet(row, now)
  // No longer than the labels the list had before, so the text limit keeps the same rows.
  const seen = `Seen ${age(minutes)}`
  if (minutes >= quietAfter) {
    // A session that just left read "Working" or "Idle 0m" before. The bare layout must not be longer than that.
    const grew = seen.length > 'Working'.length && (row.state === 'working' || row.state === 'idle')
    return bare && grew ? age(minutes) : seen
  }
  switch (row.state) {
    case 'working':
      return 'Working'
    case 'needs_you':
      return statuses.question
    case 'failed':
      return statuses.failed
    case 'idle':
      return seen
  }
}

function signedIn({ machine, app }: { machine: string; app: ClientApp }): string {
  return `${code(machine)} · ${apps[app]}\n` + tree(['Signed In. No Session Checked In'])
}

function letter(index: number): string {
  return (index >= 26 ? letter(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + (index % 26))
}

export function renderList(input: ListInput): string {
  // The size limit costs the extras first: the signed-in apps, then the Not Active part. Never a row or an update.
  const full = layout(input, true)
  if (full.length <= 3900) return full
  const bare = { ...input, empty: [] }
  const split = layout(bare, true)
  return split.length <= 3900 ? split : layout(bare, false)
}

function layout(input: ListInput, split: boolean): string {
  const { sessions, now, page = 1, groupId, groups = [], missed = [], empty = [] } = input
  const group = groupId !== undefined
  const slots = sessions.flatMap((row) => {
    if (!row) return [null]
    const name = group ? row.shares.find((s) => s.chatId === groupId)?.shownName : row.name
    return name === undefined ? [] : [{ row, name: plain(name), label: state(row, now, !split) }]
  })
  const rows = slots.filter((slot) => slot !== null)
  const updates = missed.length
    ? section(
        'Updates You Missed',
        missed.map((m) => `*${plain(m.session)}* · ${statuses[m.moment]} ${plain(m.time)}`)
      )
    : undefined
  if (!rows.length) {
    if (group) return '*No Sessions Shared Here*'
    const hints = empty.map((app) => '\n\n' + signedIn(app)).join('')
    const title = '*No Sessions Yet*' + hints + (hints ? '\n\n' : '\n')
    return [title + 'Open Your Agent And Ask It To Check In With AIRA', updates].filter(Boolean).join('\n\n')
  }
  const start = (page - 1) * 20
  const pages = Math.ceil(slots.length / 20)
  if (!Number.isInteger(page) || page < 1 || page > pages) return renderSlash({ kind: 'invalid' })
  const needs = rows.filter((row) => row.label === statuses.question).length
  const parts = [group ? '*Your Sessions Here*' : '*Your Agents*' + (needs ? ` · ${needs} Needs You` : '')]
  const blocks: { title: string; items: string[]; quiet: boolean }[] = []
  function distinguish(row: SessionRow, name: string): string {
    if (group) return ''
    const matches = rows.filter((other) => other.name === name)
    if (matches.length < 2) return ''
    const repeated = matches.filter((other) => other.row.project === row.project).length > 1
    return ' · ' + plain(row.project) + (repeated ? ' · ' + code(row.machine) : '')
  }
  let example: string | undefined
  let firstAvailable: string | undefined
  for (const [index, slot] of slots.slice(start, start + 20).entries()) {
    if (!slot) continue
    const { row, name, label } = slot
    const number = start + index + 1
    const title = group ? '' : `${code(row.machine)} · ${apps[row.app]}`
    // A later page keeps its stored numbers, so they can be out of order here after a fresh check-in.
    const quiet = split && !group && minutesQuiet(row, now) >= quietAfter
    let block = blocks.findLast((other) => other.quiet === quiet)
    if (block?.title !== title) {
      block = { title, items: [], quiet }
      blocks.push(block)
    }
    const shared: string[] = []
    if (!group) {
      let available: string | undefined
      for (const [i, { chatId }] of groups.entries()) {
        if (row.shares.some((s) => s.chatId === chatId)) shared.push(letter(i))
        else available ??= `/dev share ${number} to ${letter(i)}`
      }
      firstAvailable ??= available
      if (shared.length) example ??= available
    }
    block.items.push(
      `${number}. *${name}*${distinguish(row, name)} · ${label}` + (shared.length ? ' → ' + shared.join(', ') : '')
    )
  }
  const show = (block: { title: string; items: string[] }) =>
    parts.push((block.title ? block.title + '\n' : '') + tree(block.items))
  blocks.filter((block) => !block.quiet).forEach(show)
  if (page === 1 && !group) parts.push(...empty.map(signedIn))
  const quiet = blocks.filter((block) => block.quiet)
  if (quiet.length) parts.push('*Not Active*')
  quiet.forEach(show)
  if (pages > 1)
    parts.push(`Page ${page} Of ${pages}` + (page < pages ? ' · Next: ' + code(`/dev page ${page + 1}`) : ''))
  if (group) return parts.join('\n')
  if (groups.length)
    parts.push(
      section(
        'Your Groups',
        groups.map((g, i) => letter(i) + '. ' + plain(g.name))
      )
    )
  if (updates) parts.push(updates)
  example ??= firstAvailable
  if (example) parts.push('Share One: ' + code(example))
  return parts.join('\n\n')
}

const replies = {
  notAllowed: '*Not Available To You Yet*\nAsk The Person Who Runs This Bot',
  requestSent: '*Invite Request Sent*\nAsk The Owner To Approve It, Then Send `/dev` Again',
  approved: '*You Can Connect Your Agent Now*\nSend `/dev`',
  stale: '*That List Is Old*\nSend `/dev` Again, Then Use Its Numbers',
  left: '*Cannot Share There*\nReason: You Are Not In That Group Now',
  disabled: '*Cannot Share There*\nReason: Agents Are Off There',
  alreadyShared: '*Already Shared*',
  notShared: '*Was Not Shared*',
  invalid: '*I Did Not Get That*\nSee `/dev help`',
  fault: '*That Did Not Work*\nNothing Was Changed. Try Again In A Minute',
  dmOnly: '*Use That In Our DM*'
}

export interface AppSetup {
  app: ClientApp
  commands: [string, string]
  /** Optional extra after the connection works (docs/trd/agents.md#claude-code-plugin). */
  plugin?: [string, string]
  /** The same for an app whose steps are too long for a chat: a link to them. */
  guide?: string
}

export type SlashInput =
  | { kind: keyof typeof replies }
  | { kind: 'setup'; apps: AppSetup[] }
  | { kind: 'missing'; item: 'Session' | 'Group' | 'Machine'; value: string }
  | { kind: 'share' | 'unshare'; session: string; group: string; cancelled?: number }
  | { kind: 'status-only'; session: string; on: boolean }
  | { kind: 'data'; machines: { machine: string; waiting: number }[] }
  | { kind: 'forget'; session: string; waiting: number }
  | { kind: 'disconnect'; machine: string; agents: ClientApp[]; sessions: number; waiting: number }

export function renderSlash(input: SlashInput): string {
  const session = 'session' in input ? `Session: *${plain(input.session)}*` : ''
  const deleted = 'waiting' in input ? `Waiting Messages: ${input.waiting} Deleted` : ''
  switch (input.kind) {
    case 'setup': {
      const guides = input.apps.filter(({ guide }) => guide)
      return [
        '*Connect Your Coding Agent*',
        'Get a message here when your agent finishes or needs you. Reply to answer it.',
        '',
        '*1. Add AIRA*',
        'Run the two lines for your app, on the computer where it works.',
        '',
        ...input.apps.flatMap(({ app, commands }) => [
          `- *${apps[app]}*${app === 'claude-code' ? ' (in your project folder)' : ''}`,
          ...commands.map(code)
        ]),
        '',
        '*2. Approve It*',
        'Your browser opens. Name your computer, then send me the code it shows.',
        '',
        '*3. Finish*',
        'Go back to the browser and choose *Finish*.',
        '',
        ...input.apps.flatMap(({ app, plugin }) =>
          plugin
            ? [
                `*Optional: ${apps[app]} Plugin*`,
                'Asks your agent to check in on its first turn and marks the session not active when you exit. For macOS, Linux, or Windows with Git for Windows.',
                ...plugin.map(code),
                ''
              ]
            : []
        ),
        ...(guides.length
          ? [
              `*Optional: ${guides.map(({ app }) => apps[app]).join(' And ')}*`,
              'Marks the session not active when you exit. For macOS or Linux, follow these steps.',
              ...guides.map(({ app, guide }) => `- ${apps[app]}: ${guide}`),
              ''
            ]
          : []),
        'Need help? Send `/dev help`'
      ].join('\n')
    }
    case 'missing': {
      const name = plain(input.value)
      return `*No ${input.item} ${input.item === 'Machine' ? `"${name}"` : name}*\nSend ${code('/dev')} For The List`
    }
    case 'share':
      return section('Session Shared', [session, 'Group: ' + plain(input.group), 'They See: Name And State'])
    case 'unshare': {
      const rows = [session]
      if (input.cancelled) rows.push(`Cancelled: ${input.cancelled} Group Post${input.cancelled === 1 ? '' : 's'}`)
      return section('Sharing Stopped', [...rows, 'Group: ' + plain(input.group)])
    }
    case 'status-only':
      return section(input.on ? 'Status Only Is On' : 'Status Only Is Off', [
        session,
        input.on ? 'Texts: Not Sent Or Stored' : 'Texts: Sent And Stored'
      ])
    case 'data':
      return [
        '*What I Store*',
        ...input.machines.map(
          (m) =>
            code(m.machine) +
            '\n' +
            tree([
              'Kept: Name, Project, State',
              `Waiting Messages: ${m.waiting}`,
              'Agent Texts: Deleted Within 24 Hours'
            ])
        ),
        'Delete One: */dev forget* `session-number`'
      ].join('\n\n')
    case 'forget':
      return section('Session Forgotten', [session, deleted, 'Backups: May Keep Its Name Until They Expire'])
    case 'disconnect':
      return section('Machine Disconnected', [
        'Machine: ' + code(input.machine),
        'Agents: ' + input.agents.map((app) => apps[app]).join(', '),
        `Sessions Removed: ${input.sessions}`,
        deleted
      ])
    default:
      return replies[input.kind]
  }
}
