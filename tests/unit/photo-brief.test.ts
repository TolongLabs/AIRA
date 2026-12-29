import { describe, expect, it } from 'vitest'
import {
  NOT_SENT_DELIMITER,
  photoOfferSentence,
  photoOutcomeBrief,
  splitNotSentLine
} from '../../src/turn/photo-brief.js'

describe('photoOutcomeBrief', () => {
  const forbidden = /\b(?:tool|code|system|attach|send_photo|function|API|bot)\b/iu
  const correction = 'If you ever said you could not show photos, you were mistaken; do not repeat it.'

  it.each([
    ['prepared', 'You are showing the member a photo'],
    ['not_found', 'You looked but found no good photo'],
    ['rate_limited', 'You will show more photos in a little while'],
    ['switched_off', 'You do not show photos in this chat'],
    ['no_request', 'You can show real photos when asked']
  ] as const)('describes %s in the second person', (outcome, expected) => {
    const brief = photoOutcomeBrief(outcome)
    expect(brief).toContain(expected)
    expect(brief).toMatch(/You /u)
    expect(brief.includes(correction)).toBe(outcome !== 'switched_off')
    expect(brief).not.toMatch(forbidden)
    expect(brief.includes(NOT_SENT_DELIMITER)).toBe(outcome === 'prepared')
  })

  it('labels the subject and removes angle brackets from its value', () => {
    expect(photoOutcomeBrief('prepared', 'Mount <Fuji>')).toContain('<photo_subject>Mount Fuji</photo_subject>')
  })

  it('offers an ability in the character’s own voice', () => {
    expect(photoOfferSentence).toContain('You can show a photo')
    expect(photoOfferSentence).not.toMatch(forbidden)
  })
})

describe('splitNotSentLine', () => {
  it.each([
    ['Reply', { reply: 'Reply' }],
    [`Reply\n${NOT_SENT_DELIMITER}\nTry again!`, { reply: 'Reply', notSent: 'Try again!' }],
    [`Reply\n${NOT_SENT_DELIMITER}\r\n \r\n Try again!\nIgnore this`, { reply: 'Reply', notSent: 'Try again!' }],
    [`Reply\n${NOT_SENT_DELIMITER}\n  `, { reply: 'Reply' }],
    [`Reply${NOT_SENT_DELIMITER}${'x'.repeat(201)}`, { reply: 'Reply', notSent: 'x'.repeat(200) }],
    [
      `Reply${NOT_SENT_DELIMITER}\nTry again!${NOT_SENT_DELIMITER}\nIgnore this`,
      { reply: 'Reply', notSent: 'Try again!' }
    ]
  ])('parses %j', (input, expected) => {
    expect(splitNotSentLine(input)).toEqual(expected)
  })
})
