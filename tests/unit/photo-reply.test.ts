import { describe, expect, it } from 'vitest'
import { GATEWAY_CHUNK_LIMIT } from '../../src/format/bubbles.js'
import { cleanReply } from '../../src/format/clean.js'
import { forReplay } from '../../src/format/footer.js'
import { photoFactualText, photoHistoryText } from '../../src/format/photo-reply.js'
import { BUBBLE_BREAK } from '../../src/gateway/response.js'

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
  it('retains facts and the outcome within one hard-capped bubble without a photo footer', () => {
    const result = cleanReply('Driver Kestrel finished fourth. ' + 'Extra context. '.repeat(500), {
      ...opts,
      photoOutcome: 'confirmed'
    })
    expect(result.content.length).toBeLessThan(4096)
    expect(result.content).toContain('Driver Kestrel finished fourth.')
    expect(result.content).not.toContain('Here you go.')
    expect(result.content).not.toContain('verified image')
    expect(forReplay(result.content)).not.toContain('verified image')
  })
  it('removes success label if unconfirmed, including with footers off', () => {
    const result = cleanReply('Driver Kestrel finished fourth.', { ...opts, photoOutcome: 'uncertain' })
    expect(result.content).toContain("I'm not sure the picture went through.")
    expect(result.content).not.toContain('verified image')
    expect(cleanReply('', { ...opts, footerOff: true, photoOutcome: 'unsent' }).content).toBe(
      "I couldn't send the picture."
    )
  })

  it.each([
    { maxBubbles: 1, footerOff: false },
    { maxBubbles: 2, footerOff: true }
  ])('keeps an identical factual body with $maxBubbles bubbles and footerOff=$footerOff', (limits) => {
    const body = 'Driver Kestrel finished fourth. ' + 'Extra context. '.repeat(800)
    const variants = [
      ['confirmed', ''],
      ['unsent', "I couldn't send the picture."],
      ['uncertain', "I'm not sure the picture went through."]
    ] as const
    const facts = variants.map(([photoOutcome, notice]) => {
      const result = cleanReply(body, { ...opts, ...limits, photoOutcome })
      expect(result.error).toBeUndefined()
      expect(result.bubbleCount).toBeLessThanOrEqual(limits.maxBubbles)
      expect(result.content.split(`\n${BUBBLE_BREAK}\n`).every((b) => b.length < GATEWAY_CHUNK_LIMIT)).toBe(true)
      expect(result.content).toContain('Driver Kestrel finished fourth.')
      expect(result.content).not.toContain('verified image')
      const replay = forReplay(result.content)
      expect(replay.endsWith(notice)).toBe(true)
      return notice ? replay.slice(0, -notice.length).trimEnd() : replay.trimEnd()
    })
    expect(facts[1]).toBe(facts[0])
    expect(facts[2]).toBe(facts[0])
  })

  it('does not echo past refusals or tool advice in persona speech or history', () => {
    const facts = 'Mount Fuji is in Japan.'
    const legacy =
      "Photo's not happening, friend — nothing in the sample tray for it. (´･＿･｀) Which subject should I show? Reply with its exact name or use /photo."
    expect(photoFactualText(`${facts} ${legacy}`)).toBe(facts)
    expect(photoHistoryText(`${facts} ${legacy} The photo is attached.`)).toBe(facts)
    expect(photoHistoryText('Here you go.')).toBe('')
    expect(cleanReply('', { ...opts, footerOff: true, photoOutcome: 'confirmed' }).content).toBe('Here you go.')
    expect(cleanReply('', { ...opts, footerOff: true, photoOutcome: 'clarify' }).content).toBe(
      'Who or what would you like to see?'
    )
  })

  it('drops model-authored native claims and image directives but preserves factual text', () => {
    expect(
      photoFactualText(
        'Driver Kestrel finished fourth. I attached the photo.\nMEDIA:made-up\n![portrait](https://example.test/a.png)'
      )
    ).toBe('Driver Kestrel finished fourth.')
  })

  it.each([
    ['I attached the photo, and Driver Kestrel finished fourth.', 'Driver Kestrel finished fourth.'],
    ['I attached the photo and Driver Kestrel finished fourth.', 'Driver Kestrel finished fourth.'],
    ['Driver Kestrel finished fourth, and I attached the photo.', 'Driver Kestrel finished fourth.'],
    ['The photo is attached; Driver Kestrel finished fourth.', 'Driver Kestrel finished fourth.'],
    ['I attached the photo: Driver Kestrel finished fourth.', 'Driver Kestrel finished fourth.'],
    ['The photo has been sent successfully, and Driver Kestrel finished fourth.', 'Driver Kestrel finished fourth.'],
    ['Here is a photo of Driver Kestrel. He finished fourth.', 'He finished fourth.'],
    ['Saya telah hantar gambar, dan pemandu itu di tempat keempat.', 'pemandu itu di tempat keempat.'],
    ['我已经发送了照片，车手获得第四名。', '车手获得第四名。'],
    ['The photo was sent yesterday by the race organizer.', 'The photo was sent yesterday by the race organizer.'],
    ['The photo has been uploaded to the museum archive.', 'The photo has been uploaded to the museum archive.'],
    ['Yesterday, the photo was sent.', 'Yesterday, the photo was sent.'],
    ['The photo was sent, by the race organizer.', 'The photo was sent, by the race organizer.'],
    ['The photo was sent to you, and the race ended.', 'the race ended.']
  ])('preserves factual clauses in %s', (input, expected) => {
    expect(photoFactualText(input)).toBe(expected)
    expect(photoFactualText(expected)).toBe(expected)
  })
})
