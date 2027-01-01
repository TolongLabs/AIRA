import { describe, expect, it } from 'vitest'
import {
  type CardOptions,
  renderCard,
  renderHelp,
  renderList,
  renderSlash,
  type SlashInput,
  selectLine
} from '../../src/agents/render.js'
import { AGENT_MOMENTS, type AgentMoment, type SessionRow } from '../../src/agents/types.js'

const machine = 'mac-laptop'
const session = 'game map'
const line = 'A note.'
const now = new Date('2026-01-01T12:00:00Z')
const groups = [
  { chatId: 'build', name: 'Build group' },
  { chatId: 'friends', name: 'Friends group' }
]
function row(name: string, state: SessionRow['state'], minutes: number): SessionRow {
  return {
    id: name,
    connectionId: 'fixture',
    subjectId: 'owner',
    machine,
    app: 'claude-code',
    name,
    project: 'sample',
    state,
    statusOnly: false,
    lastSeenAt: new Date(now.getTime() - minutes * 60000).toISOString(),
    shares: []
  }
}

describe('agent cards', () => {
  const cards: Record<AgentMoment, [Omit<CardOptions, 'moment'>, string]> = {
    finished: [
      {
        line: "Hmph. {session} is finished. You're welcome.",
        session,
        machine,
        quote: 'Added three new areas and fixed the loading bug. All tests pass.'
      },
      "Hmph. game map is finished. You're welcome.\n\n*game map* · ✅ Done · `mac-laptop`\n> Added three new areas and fixed the loading bug. All tests pass."
    ],
    question: [
      { line, session, machine, quote: 'Which map?' },
      'A note.\n\n*game map* · ❓ Needs You · `mac-laptop`\n> Which map?\n\nReply To This Message To Answer'
    ],
    failed: [
      { line, session, machine, quote: 'Map missing.' },
      'A note.\n\n*game map* · ⚠️ Stopped · `mac-laptop`\n> Map missing.'
    ],
    confirm: [
      {
        line,
        session,
        machine,
        statusOnly: true,
        quote: 'Send it',
        target: { fileTo: 'here', group: 'Build group' },
        quietMinutes: 120
      },
      'A note.\n\n*game map* · ✉️ Ready To Send · `mac-laptop`\n> Send it\n\nFile Will Be Posted In: Build group\nLast Seen 2h. It Waits Up To A Day\n1. Yes, send it\n2. No, cancel'
    ],
    saved: [{ line, session, machine }, 'A note.\n\n*game map* · 📥 Waiting For Check-In'],
    pickedUp: [{ line, session }, 'A note.\n\n*game map* · 📨 Picked Up'],
    expired: [
      { line, session, machine, quote: 'Try it' },
      'A note.\n\n*game map* · ⏳ Expired · `mac-laptop`\n> Try it\n\nOpen That Session, Then Send It Again'
    ],
    groupNext: [{ line, session }, 'A note.\n\n*game map* · 📌 Next Result Posts Here'],
    notOwner: [{ line: 'Leave {session} alone.', session }, 'Leave game map alone.'],
    file: [{ line, session, machine, mentionName: 'You' }, '@You A note.\n\n*game map* · 📎 File Ready'],
    connect: [
      { line, machine, app: 'claude-code', code: '7K4P' },
      'A note.\n\n🔗 Claude Code · `mac-laptop`\n\nReply `yes 7K4P` Only If You Started This On Your Computer Just Now'
    ],
    connected: [{ line, machine }, 'A note.\n\n🔗 Connected · `mac-laptop`\n\nPress Finish In Your Browser'],
    cancelled: [{ line }, 'A note.\n\n✖️ Not Sent'],
    notAllowed: [{ line }, 'A note.\n\nAsk The Person Who Runs This Bot'],
    gone: [{ line }, 'A note.\n\nReply To Its Next Message Instead'],
    trouble: [{ line, next: ['That Code Is Not Valid Now'] }, 'A note.\n\nThat Code Is Not Valid Now']
  }
  for (const moment of AGENT_MOMENTS)
    it(moment, () => {
      const [input, expected] = cards[moment]
      expect(renderCard({ ...input, moment })).toBe(expected)
    })

  it('keeps group actions and instructions separate from incoming text', () => {
    const input = { line, session, machine, group: true, quote: 'Go', moment: 'confirm' } as const
    const head = 'A note.\n\n*game map* · ✉️ Ready To Send\n> Go\n\n'
    expect(renderCard(input)).toBe(head + 'Use WhatsApp Reply on this message.\n1. Yes, send it\n2. No, cancel')
    expect(renderCard({ ...input, target: { fileTo: 'dm' } })).toBe(
      head + 'File Will Come To Our DM\nUse WhatsApp Reply on this message.\n1. Yes, send it\n2. No, cancel'
    )
    expect(renderCard({ ...input, target: { nextResultIn: 'Build group' } })).toBe(
      head +
        'Its Next Result Will Be Posted In: Build group\nUse WhatsApp Reply on this message.\n1. Yes, send it\n2. No, cancel'
    )
    expect(renderCard({ ...input, moment: 'question', statusOnly: true })).toBe(
      'A note.\n\n*game map* · ❓ Needs You\n\nOpen It On Your Machine'
    )
    expect(renderCard({ ...input, mentionName: 'You', moment: 'finished' })).toBe(
      '@You A note.\n\n*game map* · ✅ Done\n> Go'
    )
    expect(renderCard({ line, moment: 'cancelled', cancelledLogin: true })).toBe('A note.\n\n✖️ Not Connected')
  })

  it('quotes every line and breaks numeric tags after removing controls', () => {
    const quote = '*Hi*\r\n@\u200b000\r@\u202e000\n\n> _ok_\u2028`x`\u2029@\u0000000'
    expect(renderCard({ line, session, moment: 'failed', quote })).toBe(
      'A note.\n\n*game map* · ⚠️ Stopped\n> *Hi*\n> @\u200b000\n> @\u200b000\n> \n> > _ok_\n> `x`\n> @\u200b000'
    )
    const long = renderCard({ line, session, moment: 'question', quote: '🍀'.repeat(3000) })
    expect(long.length).toBeLessThanOrEqual(3900)
    expect(long.endsWith('…\n\nReply To This Message To Answer')).toBe(true)
  })

  it('skips the previous variant whenever there is a choice', () => {
    expect(selectLine(['one'], 0)).toBe(0)
    expect(selectLine(['one', 'two'], 0)).toBe(1)
    expect(selectLine(['one', 'two'], 1)).toBe(0)
    expect([0, 2]).toContain(selectLine(['one', 'two', 'three'], 1))
    expect([0, 1]).toContain(selectLine(['one', 'two'], null))
  })
})

describe('session lists', () => {
  const shared = { ...row(session, 'idle', 20), shares: [{ chatId: 'build', shownName: session }] }
  it('renders the DM board', () => {
    const sessions = [
      row('client API', 'needs_you', 4),
      row('payroll fix', 'working', 29),
      shared,
      { ...row('new post', 'working', 120), machine: 'hp-workstation', app: 'codex' as const }
    ]
    expect(
      renderList({
        sessions,
        now,
        groups,
        empty: [{ machine: 'spare-box', app: 'opencode' }],
        missed: [{ session: 'payroll fix', moment: 'pickedUp', time: '14:05' }]
      })
    ).toBe(
      [
        '*Your Agents* · 1 Needs You',
        '',
        '`mac-laptop` · Claude Code',
        '├ 1. *client API* · ❓ Needs You',
        '├ 2. *payroll fix* · Working',
        '└ 3. *game map* · Seen 20m → A',
        '',
        '`spare-box` · OpenCode',
        '└ Signed In. No Session Checked In',
        '',
        '*Not Active*',
        '',
        '`hp-workstation` · Codex',
        '└ 4. *new post* · Seen 2h',
        '',
        '*Your Groups*',
        '├ A. Build group',
        '└ B. Friends group',
        '',
        '*Updates You Missed*',
        '└ *payroll fix* · 📨 Picked Up 14:05',
        '',
        'Share One: `/dev share 3 to B`'
      ].join('\n')
    )
  })
  it('shows only current shared names in groups', () => {
    const sessions = [{ ...shared, name: 'other map' }, row('hidden', 'working', 2)]
    expect(renderList({ sessions, now, groups, groupId: 'build' })).toBe(
      '*Your Sessions Here*\n└ 1. *game map* · Seen 20m'
    )
    expect(renderList({ sessions, now, groupId: 'friends' })).toBe('*No Sessions Shared Here*')
    const empty = [{ machine, app: 'codex' as const }]
    expect(renderList({ sessions: [], now, empty })).toBe(
      '*No Sessions Yet*\n\n`mac-laptop` · Codex\n└ Signed In. No Session Checked In\n\n' +
        'Open Your Agent And Ask It To Check In With AIRA'
    )
    expect(renderList({ sessions: [], now })).toBe(
      '*No Sessions Yet*\nOpen Your Agent And Ask It To Check In With AIRA'
    )
    expect(renderList({ sessions, now, empty, groupId: 'build' })).toBe(
      '*Your Sessions Here*\n└ 1. *game map* · Seen 20m'
    )
    expect(renderList({ sessions: [], now, empty, groupId: 'build' })).toBe('*No Sessions Shared Here*')
  })
  it('moves a session at exactly 30 minutes and keeps its number on a mixed later page', () => {
    expect(renderList({ sessions: [row('edge', 'working', 30)], now })).toContain(
      '*Not Active*\n\n`mac-laptop` · Claude Code\n└ 1. *edge* · Seen 30m'
    )
    const sessions = Array.from({ length: 23 }, (_, i) => row('map ' + (i + 1), 'idle', i === 21 ? 1 : 90))
    sessions[21]!.shares = [{ chatId: 'friends', shownName: 'map 22' }]
    expect(renderList({ sessions, now, groups, page: 2 })).toContain(
      '└ 22. *map 22* · Seen 1m → B\n\n*Not Active*\n\n`mac-laptop` · Claude Code\n' +
        '├ 21. *map 21* · Seen 1h\n└ 23. *map 23* · Seen 1h'
    )
  })
  const long = (text: string, size: number) => text.padEnd(size, 'x')
  const crowd = (age: (i: number) => number, machineOf: (i: number) => string) =>
    Array.from({ length: 20 }, (_, i) => ({
      ...row('story ' + i, 'idle', age(i)),
      name: long('story', 40),
      project: long('project', 40),
      machine: machineOf(i),
      app: 'codex' as const
    }))
  const count = (text: string) => text.match(/\d+\. \*story/g)?.length

  it('keeps the Not Active part for two alternating long machine names', () => {
    const sessions = crowd(
      (i) => (i === 19 ? 30 : i + 1),
      (i) => long('box-' + (i % 2), 33)
    )
    const body = renderList({ sessions, now })
    expect(body.length).toBeLessThanOrEqual(3900)
    expect(count(body)).toBe(20)
    expect(body).toContain('*Not Active*')
  })

  it('drops the Not Active split, not a session, when the split headers would pass the limit', () => {
    const sessions = crowd(
      (i) => (i % 2 ? 45 : 5),
      (i) => long('box-' + (Math.floor(i / 2) % 2), 45)
    )
    const body = renderList({ sessions, now, empty: [{ machine: long('spare', 64), app: 'codex' }] })
    expect(body.length).toBeLessThanOrEqual(3900)
    expect(count(body)).toBe(20)
    expect(body).not.toMatch(/Not Active|Signed In/)
    expect(body).toContain('` · 45m')
  })

  it('keeps missed outcomes visible after the last session ends', () => {
    const missed = [{ session: 'closed project', moment: 'expired' as const, time: '10:05' }]
    expect(renderList({ sessions: [], now, missed })).toContain(
      '*Updates You Missed*\n└ *closed project* · ⏳ Expired 10:05'
    )
    expect(renderList({ sessions: [], now, missed, groupId: 'build' })).toBe('*No Sessions Shared Here*')
  })
  it('disambiguates duplicate DM names without exposing projects to groups', () => {
    const same = { ...shared, name: 'story map', project: 'alpha' }
    const sessions = [same, { ...same, id: 'b', machine: 'box-two' }, { ...same, id: 'c', project: 'beta' }]
    const dm = renderList({ sessions, now })
    expect(dm).toContain('*story map* · alpha · ' + String.fromCharCode(96) + 'box-two')
    expect(dm).toContain('*story map* · beta')
    expect(renderList({ sessions, now, groupId: 'build' })).not.toMatch(/alpha|beta|box-two/)
  })
  it('numbers all 45 sessions continuously in both chats', () => {
    const sessions = Array.from({ length: 45 }, (_, i) => ({
      ...row('map ' + (i + 1), 'needs_you', 4320),
      shares: [{ chatId: 'build', shownName: 'map ' + (i + 1) }]
    }))
    for (const [page, start, end] of [
      [1, 1, 20],
      [2, 21, 40],
      [3, 41, 45]
    ] as const) {
      const rows = []
      for (let i: number = start; i <= end; i++) rows.push(`${i === end ? '└' : '├'} ${i}. *map ${i}* · Seen 3d`)
      const footer = `Page ${page} Of 3` + (page === 3 ? '' : ' · Next: `' + '/dev page ' + (page + 1) + '`')
      expect(renderList({ sessions, now, page })).toBe(
        ['*Your Agents*', '', '*Not Active*', '', '`mac-laptop` · Claude Code', ...rows, '', footer].join('\n')
      )
      expect(renderList({ sessions, now, page, groupId: 'build' })).toBe(
        ['*Your Sessions Here*', ...rows, footer].join('\n')
      )
    }
  })
})

describe('slash replies', () => {
  it('groups short /dev hints with argument labels instead of sample values', () => {
    const help = renderHelp()
    expect(help).toContain('*Your Agent Commands*')
    expect(help).toContain('session numbers and group letters')
    expect(help).toContain('name and status')
    expect(help).toContain('new reports and questions')
    expect(help).toContain('all its sessions')
    expect(help).not.toMatch(/\d|mac-laptop|to A\b|from A\b|example/i)
    const commands = help.split('\n').filter((line) => line.startsWith('- '))
    expect(commands.map((line) => line.split(' — ')[0])).toEqual([
      '- */dev*',
      '- */dev page* `page-number`',
      '- */dev share* `session-number` to `group-letter`',
      '- */dev unshare* `session-number` from `group-letter`',
      '- */dev status-only* `session-number`',
      '- */dev status-only* `session-number` *off*',
      '- */dev data*',
      '- */dev forget* `session-number`',
      '- */dev disconnect* `machine-name`'
    ])
    for (const line of commands) expect(line).toMatch(/ — .+\.$/)
  })
  const group = 'Build group'
  const cases: [SlashInput, string][] = [
    [
      { kind: 'share', session, group },
      '*Session Shared*\n├ Session: *game map*\n├ Group: Build group\n└ They See: Name And State'
    ],
    [{ kind: 'unshare', session, group }, '*Sharing Stopped*\n├ Session: *game map*\n└ Group: Build group'],
    [
      { kind: 'unshare', session, group, cancelled: 1 },
      '*Sharing Stopped*\n├ Session: *game map*\n├ Cancelled: 1 Group Post\n└ Group: Build group'
    ],
    [
      { kind: 'status-only', session, on: true },
      '*Status Only Is On*\n├ Session: *game map*\n└ Texts: Not Sent Or Stored'
    ],
    [
      { kind: 'status-only', session, on: false },
      '*Status Only Is Off*\n├ Session: *game map*\n└ Texts: Sent And Stored'
    ],
    [
      { kind: 'data', machines: [{ machine, waiting: 1 }] },
      '*What I Store*\n\n`mac-laptop`\n├ Kept: Name, Project, State\n├ Waiting Messages: 1\n└ Agent Texts: Deleted Within 24 Hours\n\nDelete One: */dev forget* `session-number`'
    ],
    [
      { kind: 'forget', session, waiting: 1 },
      '*Session Forgotten*\n├ Session: *game map*\n├ Waiting Messages: 1 Deleted\n└ Backups: May Keep Its Name Until They Expire'
    ],
    [
      { kind: 'disconnect', machine, agents: ['claude-code', 'codex'], sessions: 3, waiting: 1 },
      '*Machine Disconnected*\n├ Machine: `mac-laptop`\n├ Agents: Claude Code, Codex\n├ Sessions Removed: 3\n└ Waiting Messages: 1 Deleted'
    ],
    [
      {
        kind: 'setup',
        apps: [
          { app: 'claude-code', commands: ['sample add', 'sample start'], plugin: ['sample market', 'sample plugin'] },
          { app: 'codex', commands: ['other add', 'other start'], guide: 'https://guide.invalid/#codex' },
          { app: 'opencode', commands: ['third add', 'third start'], guide: 'https://guide.invalid/#open' }
        ]
      },
      '*Connect Your Coding Agent*\nGet a message here when your agent finishes or needs you. Reply to answer it.\n\n*1. Add AIRA*\nRun the two lines for your app, on the computer where it works.\n\n- *Claude Code* (in your project folder)\n`sample add`\n`sample start`\n- *Codex*\n`other add`\n`other start`\n- *OpenCode*\n`third add`\n`third start`\n\n*2. Approve It*\nYour browser opens. Name your computer, then send me the code it shows.\n\n*3. Finish*\nGo back to the browser and choose *Finish*.\n\n*Optional: Claude Code Plugin*\nAsks your agent to check in on its first turn and marks the session not active when you exit. For macOS, Linux, or Windows with Git for Windows.\n`sample market`\n`sample plugin`\n\n*Optional: Codex And OpenCode*\nMarks the session not active when you exit. For macOS or Linux, follow these steps.\n- Codex: https://guide.invalid/#codex\n- OpenCode: https://guide.invalid/#open\n\nNeed help? Send `/dev help`'
    ],
    [{ kind: 'notAllowed' }, '*Not Available To You Yet*\nAsk The Person Who Runs This Bot'],
    [{ kind: 'missing', item: 'Session', value: '9' }, '*No Session 9*\nSend `/dev` For The List'],
    [{ kind: 'missing', item: 'Group', value: 'C' }, '*No Group C*\nSend `/dev` For The List'],
    [{ kind: 'missing', item: 'Machine', value: 'x' }, '*No Machine "x"*\nSend `/dev` For The List'],
    [{ kind: 'stale' }, '*That List Is Old*\nSend `/dev` Again, Then Use Its Numbers'],
    [{ kind: 'left' }, '*Cannot Share There*\nReason: You Are Not In That Group Now'],
    [{ kind: 'disabled' }, '*Cannot Share There*\nReason: Agents Are Off There'],
    [{ kind: 'alreadyShared' }, '*Already Shared*'],
    [{ kind: 'notShared' }, '*Was Not Shared*'],
    [{ kind: 'invalid' }, '*I Did Not Get That*\nSee `/dev help`'],
    [{ kind: 'fault' }, '*That Did Not Work*\nNothing Was Changed. Try Again In A Minute'],
    [{ kind: 'dmOnly' }, '*Use That In Our DM*']
  ]
  for (const [index, [input, expected]] of cases.entries())
    it(input.kind + ' ' + index, () => expect(renderSlash(input)).toBe(expected))
})
