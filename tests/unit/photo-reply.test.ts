import { describe, expect, it } from 'vitest'
import { cleanReply } from '../../src/format/clean.js'
import { forReplay } from '../../src/format/footer.js'
import { photoFactualText } from '../../src/format/photo-reply.js'

describe('trusted photo notice before final footer', () => {
  const opts = {
    toolNames: ['send_photo', 'read_page'],
    speakerNames: [],
    lengthBypass: true,
    shape: {},
    fixedBlocks: [],
    leakCheck: false,
    fallbackLine: 'Fallback.',
    bubbleMaxChars: 400,
    maxBubbles: 1,
    toolsOk: ['send_photo', 'read_page'],
    footer: { labels: { send_photo: 'verified image' } },
    sources: ['https://example.test/a']
  }
  it('retains facts and the outcome within one hard-capped bubble with custom success footer', () => {
    const result = cleanReply('Driver Kestrel finished fourth. ' + 'Extra context. '.repeat(500), {
      ...opts,
      photoOutcome: 'confirmed'
    })
    expect(result.content.length).toBeLessThan(4096)
    expect(result.content).toContain('Driver Kestrel finished fourth.')
    expect(result.content).toContain('The photo is attached.')
    expect(result.content).toContain('verified image')
    expect(forReplay(result.content)).not.toContain('verified image')
  })
  it('removes success label if unconfirmed, including with footers off', () => {
    const result = cleanReply('Driver Kestrel finished fourth.', { ...opts, photoOutcome: 'uncertain' })
    expect(result.content).toContain("I couldn't confirm whether the photo went through.")
    expect(result.content).not.toContain('verified image')
    expect(cleanReply('', { ...opts, footerOff: true, photoOutcome: 'unsent' }).content).toBe(
      "I couldn't send the photo."
    )
  })
  it('drops model-authored native claims and image directives but preserves factual text', () => {
    expect(
      photoFactualText(
        'Driver Kestrel finished fourth. I attached the photo.\nMEDIA:made-up\n![portrait](https://example.test/a.png)'
      )
    ).toBe('Driver Kestrel finished fourth.')
  })
})
