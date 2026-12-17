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
        maxPerMessage: 2,
        think: true
      }),
      tz
    )
    expect(text).toBe(
      [
        '**Commands you can use here**',
        '',
        '**Memory**',
        '- **/remember** _something_: Saves something about you.',
        '',
        '**Reminders**',
        '- **/remind** _what and when_: Sets a reminder.',
        '',
        '**This chat**',
        '- **/help**: Shows this list.',
        '',
        'You can use up to 2 commands in one message.',
        'Start a message with /think for a more careful answer.'
      ].join('\n')
    )
    expect(renderDirect('help', ok({ commands: [] }), tz)).toBe('No commands are switched on in this chat.')
  })

  it('puts the character feedback line before the private form URL', () => {
    const text = renderDirect('feedback_link', ok({ url: 'https://form.invalid/viewform?entry.1=abcdefghij' }), {
      ...tz,
      feedbackLine: 'Tell me what went wrong using this form.'
    })
    expect(text).toBe('Tell me what went wrong using this form.\nhttps://form.invalid/viewform?entry.1=abcdefghij')
  })

  it('says what is on and off in plain words, never as ids', () => {
    const text = renderDirect(
      'list',
      ok({ on: [{ label: 'Web search', text: 'I look things up and read web pages.' }], off: ['Voice notes'] }),
      tz
    )
    expect(text).toBe(
      [
        '**What I can do in this chat**',
        '',
        '- **Web search**: I look things up and read web pages.',
        '',
        '**Off here:** Voice notes.',
        '',
        'Send /help to see the commands.'
      ].join('\n')
    )
    expect(renderDirect('list', ok({ on: [], off: [] }), tz)).toBe(
      '**What I can do in this chat**\n\nNothing extra is switched on in this chat.\n\nSend /help to see the commands.'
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
      'Reminders in this chat:\n1. Buy cake, Fri 20 Nov, 6:00 pm\n2. Call the bank, Wed 18 Nov, 9:00 am, every day (set by someone else)'
    )
    expect(text).not.toMatch(/rem_|T\d\d:|Z\b/)
    expect(renderDirect('reminder_list', ok({ reminders: [] }), tz)).toBe('No reminders in this chat.')
  })
})
