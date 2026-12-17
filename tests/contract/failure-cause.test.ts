import { describe, expect, it } from 'vitest'
import { causeFor, SILENT_REASONS } from '../../src/media/failure-cause.js'
import { mediaPromptText } from '../../src/media/turn-media.js'

describe('causeFor', () => {
  it('maps failure reasons to plain causes and keeps skips silent', () => {
    expect(causeFor('gated')).toMatch(/signed-in or age-checked/)
    expect(causeFor('http_503')).toBe(causeFor('timeout'))
    expect(causeFor('too_long')).toMatch(/5 minutes/)
    expect(causeFor('extractor_error')).toBe('The post could not be opened.')
    for (const reason of SILENT_REASONS) expect(causeFor(reason)).toBeNull()
    expect([...SILENT_REASONS]).toEqual(expect.arrayContaining(['repeat', 'link_limit', 'no_media', 'cache_hit']))
    expect(causeFor(undefined)).toBeNull()
  })

  it('names no tool, reader or code in any cause', () => {
    const reasons = ['gated', 'not_found', 'timeout', 'too_long', 'too_large', 'preview_only', 'whatever', 'http_500']
    for (const reason of reasons) {
      expect(causeFor(reason)).not.toMatch(/yt-dlp|fxtwitter|apify|reader|mirror|tool|_/i)
    }
  })

  it('puts the cause into the in-turn unreadable note', () => {
    const text = mediaPromptText(
      { readings: [], unreadable: [{ kind: 'Instagram link', reason: 'link', cause: causeFor('gated')! }] },
      'I could not open that.'
    )
    expect(text).toContain('(The Instagram post could not be opened: The platform shows this post only to')
  })
})
