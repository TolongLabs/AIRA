import { describe, expect, it } from 'vitest'
import { renderDirect } from '../../src/tools/commands.js'

// Direct command answers in plain words (docs/trd/tools.md#direct-command-answers).
const ok = (data: unknown) => ({ ok: true as const, data })
const tz = { timeZone: 'Asia/Kuala_Lumpur' }

describe('direct command answers', () => {
  it('groups commands under plain headings, with a hint of what to type', () => {
    const text = renderDirect(
      'help',
      ok({
        commands: [
          { command: '/remind', group: 'Reminders', hint: 'what and when', description: 'Sets a reminder.' },
          { command: '/remember', group: 'Memory', hint: 'something', description: 'Saves something about you.' },
          { command: '/help', group: 'This chat', description: 'Shows this list.' }
        ],
        maxPerMessage: 2
      }),
      tz
    )
    expect(text).toBe(
      [
        '**Commands You Can Use Here**',
        '',
        '**Memory**',
        '- **/remember** _Something_: Saves something about you.',
        '',
        '**Reminders**',
        '- **/remind** _What And When_: Sets a reminder.',
        '',
        '**This Chat**',
        '- **/help**: Shows this list.',
        '',
        'Most Commands In One Message: 2'
      ].join('\n')
    )
    expect(renderDirect('help', ok({ commands: [] }), tz)).toBe('**No Commands Are On In This Chat**')
  })

  it('labels the private form and preserves its URL', () => {
    const url = 'https://form.invalid/viewform?entry.1=abcdefghij'
    expect(renderDirect('feedback_link', ok({ url }), tz)).toBe(`**Report A Problem**\n${url}`)
  })

  it('acknowledges an empty result', () => {
    expect(renderDirect('probe', ok({}), tz)).toBe('**Done**')
  })

  it('says what is on and off in plain words, never as ids', () => {
    const text = renderDirect(
      'list',
      ok({ on: [{ label: 'Web search', text: 'I look things up and read web pages.' }], off: ['Voice notes'] }),
      tz
    )
    expect(text).toBe(
      [
        '**What I Can Do In This Chat**',
        '',
        '- **Web search**: I look things up and read web pages.',
        '',
        '**Off Here:** Voice notes.',
        '',
        'See The Commands: /help'
      ].join('\n')
    )
    expect(renderDirect('list', ok({ on: [], off: [] }), tz)).toBe(
      '**What I Can Do In This Chat**\n\n**Nothing Extra Is On In This Chat**\n\nSee The Commands: /help'
    )
  })

  it('shows reminders in local time, with the repeat and who set it, and no id or UTC stamp', () => {
    const text = renderDirect(
      'reminder_list',
      ok({
        reminders: [
          { reminderId: 'rem_5efd685dc13e', dueAt: '2026-11-20T10:00:00.000Z', text: 'Buy cake.', mine: true },
          {
            reminderId: 'rem_x',
            dueAt: '2026-11-18T01:00:00.000Z',
            text: 'Call the bank',
            repeat: 'daily',
            mine: false
          }
        ]
      }),
      tz
    )
    expect(text).toBe(
      '**Reminders In This Chat**\n1. Buy cake, Fri 20 Nov, 6:00 pm\n2. Call the bank, Wed 18 Nov, 9:00 am, every day (set by someone else)'
    )
    expect(text).not.toMatch(/rem_|T\d\d:|Z\b/)
    expect(renderDirect('reminder_list', ok({ reminders: [] }), tz)).toBe('**No Reminders In This Chat**')
  })
})
