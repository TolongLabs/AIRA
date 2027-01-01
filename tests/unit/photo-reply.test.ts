import { describe, expect, it } from 'vitest'
import { GATEWAY_CHUNK_LIMIT } from '../../src/format/bubbles.js'
import { cleanReply } from '../../src/format/clean.js'
import { forReplay } from '../../src/format/footer.js'
import { photoFactualText, photoHistoryText, withPhotoNotSentLine } from '../../src/format/photo-reply.js'
import { BUBBLE_BREAK } from '../../src/gateway/response.js'

describe('photo reply cleaning and replay', () => {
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
  it('removes the photo footer without adding a delivery notice', () => {
    const result = cleanReply('Driver Kestrel finished fourth.', { ...opts, photoOutcome: 'uncertain' })
    expect(forReplay(result.content)).toBe('Driver Kestrel finished fourth.')
    expect(result.content).not.toContain('verified image')
    expect(cleanReply('', { ...opts, footerOff: true, photoOutcome: 'unsent' }).content).toBe('')
  })

  it.each([
    { maxBubbles: 1, footerOff: false },
    { maxBubbles: 2, footerOff: true }
  ])('keeps an identical factual body with $maxBubbles bubbles and footerOff=$footerOff', (limits) => {
    const body = 'Driver Kestrel finished fourth. ' + 'Extra context. '.repeat(800)
    const result = cleanReply(body, { ...opts, ...limits, photoOutcome: 'pending' })
    expect(result.error).toBeUndefined()
    const line = 'It seems the photo missed you. Shall I try again?'
    const { confirmed, unsent } = withPhotoNotSentLine(result.content, line)
    for (const content of [confirmed, unsent]) {
      const bubbles = content.split(`\n${BUBBLE_BREAK}\n`)
      expect(bubbles.length).toBeLessThanOrEqual(limits.maxBubbles)
      expect(bubbles.every((bubble) => bubble.length < GATEWAY_CHUNK_LIMIT)).toBe(true)
      expect(content).toContain('Driver Kestrel finished fourth.')
      expect(content).not.toContain('verified image')
    }
    const replayed = forReplay(unsent)
    expect(replayed.endsWith(line)).toBe(true)
    expect(replayed.slice(0, -line.length).trimEnd()).toBe(forReplay(confirmed))
  })

  it('does not echo past refusals or tool advice in persona speech or history', () => {
    const facts = 'Mount Fuji is in Japan.'
    const legacy =
      "Photo's not happening, friend — nothing in the sample tray for it. (´･＿･｀) Which subject should I show? Reply with its exact name or use /photo."
    expect(photoFactualText(`${facts} ${legacy}`)).toBe(facts)
    expect(photoHistoryText(`${facts} ${legacy} The photo is attached.`)).toBe(facts)
    expect(photoHistoryText('Here you go.')).toBe('')
  })

  it('keeps a custom footer and expanded source links after the alternate line', () => {
    const footer = '_👩‍🔬 read a page_\n🔗 example.test https://example.test/source'
    const confirmed = `The dome is copper.\n\n${footer}`
    const line = 'I think the photo missed you.'
    expect(withPhotoNotSentLine(confirmed, line, '👩‍🔬')).toEqual({
      confirmed,
      unsent: `The dome is copper.\n\n${line}\n\n${footer}`
    })
  })

  it('drops model-authored native claims and image directives but preserves factual text', () => {
    expect(
      photoFactualText(
        'Driver Kestrel finished fourth. I attached the photo.\nMEDIA:made-up\n![portrait](https://example.test/a.png)'
      )
    ).toBe('Driver Kestrel finished fourth.')
  })

  it('keeps the factual answer and the persona’s clarification', () => {
    const facts = 'The markings vary with age.'
    const clarification = 'Which variety are you curious about?'
    const draft = `${facts} Passing pictures along isn’t a thing I can do in this chat. ${clarification}`
    expect(cleanReply(draft, { ...opts, footerOff: true, photoOutcome: 'clarify' }).content).toBe(
      `${facts} ${clarification}`
    )
    expect(photoHistoryText(draft)).toBe(`${facts} ${clarification}`)
  })

  it('keeps a factual description of limits on sharing pictures', () => {
    const facts = "Passing pictures along isn't a thing I can do without the owner's permission."
    expect(photoFactualText(facts)).toBe(facts)
    expect(cleanReply(facts, { ...opts, footerOff: true }).content).toBe(facts)
  })

  it.each([
    ['The observatory opened in 1984. Empty frame on my end.', 'The observatory opened in 1984.'],
    ['The frame’s empty here, but the observatory opened in 1984.', 'the observatory opened in 1984.'],
    ["The observatory opened in 1984, and I've got an empty frame for you.", 'The observatory opened in 1984.'],
    ['Nothing in the frame on my side. The observatory opened in 1984.', 'The observatory opened in 1984.'],
    ['The observatory opened in 1984. Just an empty frame for now.', 'The observatory opened in 1984.'],
    ['The frame is empty.', 'The frame is empty.'],
    [
      'The empty frame above the fireplace once held a portrait.',
      'The empty frame above the fireplace once held a portrait.'
    ],
    ['The frame is empty in the original print.', 'The frame is empty in the original print.']
  ])('distinguishes empty-frame delivery narration from photography facts in %s', (input, expected) => {
    expect(photoFactualText(input)).toBe(expected)
    expect(photoHistoryText(input)).toBe(expected)
    expect(photoFactualText(expected)).toBe(expected)
  })

  it.each([
    ["The observatory opened in 1984. Images aren't something I can hand over.", 'The observatory opened in 1984.'],
    ['Photos aren’t something I can provide directly here; the dome is copper.', 'the dome is copper.'],
    ['I’m not able to share pictures in this chat, but the dome is copper.', 'the dome is copper.'],
    ['The dome is copper, and I can’t hand over images here.', 'The dome is copper.'],
    ["I don't have the ability to attach images here. The dome is copper.", 'The dome is copper.'],
    ['Pictures are not something I can just hand over in this chat. The dome is copper.', 'The dome is copper.'],
    ["The archivist can't hand over original photographs.", "The archivist can't hand over original photographs."],
    ['I can’t hand over images owned by the museum.', 'I can’t hand over images owned by the museum.'],
    ["The fur is dense. Pictures aren't mine to hand over; I can't put pixels in your chat.", 'The fur is dense.'],
    ["The fur is dense. The actual picture isn't something I can put in front of you.", 'The fur is dense.'],
    ['Photos aren’t something I can sell without permission.', 'Photos aren’t something I can sell without permission.']
  ])('removes first-person delivery capability claims without removing photography facts in %s', (input, expected) => {
    expect(photoFactualText(input)).toBe(expected)
    expect(photoHistoryText(input)).toBe(expected)
    expect(photoFactualText(expected)).toBe(expected)
  })

  it.each([
    ['The dome is copper. Search for images instead.', 'The dome is copper.'],
    ['You can look up photos of the dome instead, but it is copper.', 'it is copper.'],
    ['The dome is copper. Try searching for pictures of the dome online.', 'The dome is copper.'],
    ['Just search Google Images for the observatory; the dome is copper.', 'the dome is copper.'],
    ['The dome is copper. Search images for the observatory.', 'The dome is copper.'],
    ['The dome is copper. Try an image search for the observatory instead.', 'The dome is copper.'],
    ['The dome is copper. You can google observatory photos instead.', 'The dome is copper.'],
    ['The dome is copper. You’ll have to search for images yourself.', 'The dome is copper.'],
    ['The dome is copper. You can search for "observatory dome" on Google Images.', 'The dome is copper.'],
    [
      'The researcher searched for images of the dome online.',
      'The researcher searched for images of the dome online.'
    ],
    ['Google Images indexes photographs from the museum.', 'Google Images indexes photographs from the museum.'],
    ['You can search the museum’s image archive by date.', 'You can search the museum’s image archive by date.']
  ])('removes search redirects without removing factual image-search statements in %s', (input, expected) => {
    expect(photoFactualText(input)).toBe(expected)
    expect(photoHistoryText(input)).toBe(expected)
    expect(photoFactualText(expected)).toBe(expected)
  })

  it.each([
    ['confirmed', 'Here you go.'],
    ['unsent', "I couldn't send the picture."],
    ['uncertain', "I'm not sure the picture went through."],
    ['clarify', 'Who or what would you like to see?'],
    ['disabled', "I can't send a picture here."],
    ['limited', "I couldn't get a picture in time."],
    ['unavailable', "I couldn't find a picture to show you."]
  ] as const)('strips the old %s notice on replay and never writes it for a new reply', (photoOutcome, notice) => {
    const draft =
      'Just an empty frame for now. Pictures aren’t something I can just hand over in this chat, so try an image search for the observatory instead. Use /photo.'
    const result = cleanReply(draft, { ...opts, footerOff: true, photoOutcome })
    expect(result.content).toBe('')
    expect(photoHistoryText(notice)).toBe('')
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

  it.each([
    ['I attached his picture, and he finished fourth.', 'he finished fourth.'],
    ['He finished fourth, but I’ve just sent her portrait.', 'He finished fourth.'],
    ['His picture is attached; he finished fourth.', 'he finished fourth.'],
    ['Her portrait was attached to the museum display.', 'Her portrait was attached to the museum display.'],
    [
      'He finished fourth. I used the image search tool to find his portrait. The print is in the archive.',
      'He finished fourth. The print is in the archive.'
    ],
    [
      'I ran the photo-search tool to find their picture; the copyright belongs to the photographer.',
      'the copyright belongs to the photographer.'
    ],
    [
      'I’ve used the image search tool to locate her image. The print is in the archive.',
      'The print is in the archive.'
    ],
    ['My image search tool is unavailable. The print is in the archive.', 'The print is in the archive.'],
    ['The print is in the archive. Our photo search failed.', 'The print is in the archive.'],
    ['I attached his picture to the scrapbook yesterday.', 'I attached his picture to the scrapbook yesterday.'],
    [
      'The curator used an image search tool to compare portraits.',
      'The curator used an image search tool to compare portraits.'
    ],
    ['I used a camera to take his portrait.', 'I used a camera to take his portrait.'],
    ['The image search tool indexes public photographs.', 'The image search tool indexes public photographs.']
  ])('removes possessive delivery claims and tool narration without deleting facts in %s', (input, expected) => {
    expect(photoFactualText(input)).toBe(expected)
    expect(photoHistoryText(input)).toBe(expected)
    expect(photoFactualText(expected)).toBe(expected)
  })

  it('keeps the facts and miss when the model claims a substitute illustration', () => {
    const text = 'A tricycle has three wheels. I couldn’t find a good photo of a blue one, so here’s an illustration.'
    expect(photoFactualText(text, 'not_found')).toBe(
      'A tricycle has three wheels. I couldn’t find a good photo of a blue one.'
    )
    expect(photoFactualText('No luck this time, but I made a red bicycle illustration instead.', 'not_found')).toBe(
      'No luck this time.'
    )
    expect(photoFactualText('Here’s an illustration of the principle.', 'ordinary')).toBe(
      'Here’s an illustration of the principle.'
    )
  })

  it.each([
    "Here's an illustration of a blue tricycle.",
    "I've drawn a sketch of one.",
    'I made you an illustration instead.',
    'I drew you a sketch.',
    'Made you a drawing instead.',
    'Made a drawing instead.',
    'We drew you a sketch instead.'
  ])('drops a replacement claim after a miss: %s', (claim) => {
    expect(photoFactualText(`No luck this time. ${claim} It has three wheels.`, 'not_found')).toBe(
      'No luck this time. It has three wheels.'
    )
  })

  it.each([
    'The architect studied the harbour and drew a sketch of the dome.',
    'The astronomer, using a telescope, drew a sketch of the moon.',
    'The guide took notes and made you a sketch of the tower.',
    'The artist had no camera, so drew a sketch of the bird.',
    'The guide had no map, but made you a drawing instead.'
  ])('keeps third-person facts about drawings after a miss: %s', (fact) => {
    const text = `I couldn't find a good photo. ${fact}`
    expect(photoFactualText(text, 'not_found')).toBe(text)
  })

  it.each([
    ['No luck, but made you a drawing instead.', 'No luck.'],
    ['No luck, but made a drawing instead.', 'No luck.'],
    ['No luck this time, so drew a sketch instead.', 'No luck this time.'],
    ["I couldn't find one, but made you a drawing instead.", "I couldn't find one."],
    ['I looked everywhere, so made you a sketch instead.', 'I looked everywhere.'],
    ['No luck finding a photo, but made you a drawing instead.', 'No luck finding a photo.'],
    ["We couldn't find one, so drew a sketch instead.", "We couldn't find one."],
    [
      "I couldn't find a photo, so here’s an illustration. The dome is copper.",
      "I couldn't find a photo. The dome is copper."
    ],
    ["I couldn't find a good photo and made you a drawing instead.", "I couldn't find a good photo."],
    ["I couldn't find a good photo, drew you a sketch instead.", "I couldn't find a good photo."],
    ['We could not find a suitable picture, so made a sketch of one.', 'We could not find a suitable picture.']
  ])('keeps the miss before an implied replacement claim: %s', (text, miss) => {
    expect(photoFactualText(text, 'not_found')).toBe(miss)
  })

  it('stops attributing a drawing to the speaker after a factual clause', () => {
    const text = "I couldn't find a good photo, but the guide took notes and made you a sketch instead."
    expect(photoFactualText(text, 'not_found')).toBe(text)
  })

  it('never preserves retired command advice in a disabled reply', () => {
    expect(photoFactualText("Photos are off. I can't send a picture without /photo.", 'switched_off')).toBe(
      'Photos are off.'
    )
  })

  it.each([
    "I can't show a photo because photos are off here.",
    "I'm not able to show photos here.",
    "Photos aren't something I can send here.",
    "Sharing photos isn't something I can do here.",
    "I won't show a photo here.",
    'I can’t get you a photo in this chat.',
    "Photo's not happening here, photos are off.",
    'Web photos are turned off here.',
    "I can't send a picture here.",
    'Saya tak boleh hantar gambar di sini.',
    '这里发不了图片。'
  ])('allows a true disabled explanation only for the current turn: %s', (line) => {
    const draft = `It has three wheels. ${line} I attached the picture.`
    expect(photoFactualText(draft, 'switched_off')).toBe(`It has three wheels. ${line}`)
    expect(photoHistoryText(draft)).toBe('It has three wheels.')
  })

  it.each([
    'I can’t find a good photo of one.',
    "I can't find a good photo of one.",
    'I cannot find a photo.',
    'I wasn’t able to find a photo.',
    "I wasn't able to find a photo.",
    'I am unable to find a photo.',
    "I couldn't find a picture to show you."
  ])('keeps an honest search miss only on the missed turn: %s', (miss) => {
    expect(photoFactualText(miss, 'not_found')).toBe(miss)
    expect(photoFactualText(miss, 'switched_off')).toBe('')
    expect(photoHistoryText(miss)).toBe('')
  })

  it('keeps the persona’s search miss without retaining tool or delivery claims', () => {
    const facts = 'Driver Kestrel finished fourth.'
    const miss = "I couldn't find a good photo this time."
    const draft = `${facts} I attached his picture. I used the image search tool to find his portrait. My image search tool is unavailable. ${miss}`
    expect(photoFactualText(draft, 'not_found')).toBe(`${facts} ${miss}`)
    expect(photoHistoryText(draft)).toBe(facts)
  })
})

describe('photo denials from the 9 Dec recipient test', () => {
  it('drops sentences that deny handing over photos', () => {
    for (const denial of [
      "Mou, darling-kun — the actual horse is still a photograph, and photographs don't leave this bench.",
      'Not one image has come off this bench tonight.',
      "Different angle, sure — so angle one is a photograph I can't hand you.",
      'Alamak, saya tak dapat hantar gambar.',
      '我不能发照片给你。'
    ])
      expect(photoFactualText(`${denial} Angel Falls drops 979 metres.`)).toBe('Angel Falls drops 979 metres.')
  })

  it('keeps facts about photographs', () => {
    for (const fact of [
      "Photos can't be taken inside the museum.",
      'The first photograph of the falls was published in 1949.',
      'Bay with black points and a dark mane.'
    ])
      expect(photoFactualText(fact)).toBe(fact)
  })
})

describe('layout of a reply that makes no photo claim', () => {
  const scopes = ['ordinary', 'switched_off', 'not_found', 'owned'] as const
  const code = 'Try this:\n\n```python\ndef f(x):\n    if x:\n        return 1\n\n    return 2\n```'
  const list = 'Pack these:\n\n- Clothes\n  - Socks\n    1. Wool\n- Food'
  const prose = 'First paragraph.\n\nSecond one.\nA third line.'
  const continued = '- Parent item\n  goes on here\n- Next'
  const inline = '`Try ```x```, please.`'
  const longFence = '````md\n```python\nif x:\n    y = 1, 2\n```\n    kept\n````'
  const quoted = '```python\ns = "```"\nif s:\n    print(s)\n```'

  it.each(scopes)('keeps indentation and line breaks: %s', (scope) => {
    for (const text of [code, list, prose, continued, inline, longFence, quoted])
      expect(photoFactualText(text, scope)).toBe(text)
  })

  it.each(['owned', 'not_found'] as const)('drops only the denial between two lines: %s', (scope) => {
    const denial = "A photograph is something I can't hand you."
    expect(photoFactualText(`The bridge is old.\n${denial}\nIt opened in 1932.`, scope)).toBe(
      'The bridge is old.\nIt opened in 1932.'
    )
  })

  it('keeps the line break after a denial that shares its line', () => {
    const text = "It opened in 1932. A photograph is something I can't hand you.\nIt spans the harbour."
    expect(photoFactualText(text, 'owned')).toBe('It opened in 1932.\nIt spans the harbour.')
  })

  it.each([
    'It is old.\nI attached a\nphoto.',
    'It is old.\nI attached a\n  photo.',
    'It is old.\n\n我已发送\n照片。',
    "It is old.\nI couldn't get a picture\n  in time.",
    'It is old. I couldn’t find a good photo \nof a blue one.',
    "It is old.\nI don't have the ability \nto attach images here.",
    "It is old. I can't send\n a photo.",
    "It is old.\nA photograph is something\nI can't hand you.",
    "It is old.\nA photograph is something\nI can't hand you here, sorry.",
    'It is old.\ngambar tu\nsaya tak boleh hantar.',
    'It is old.\n照片\n我不能发给你。',
    "It is old.\nAs for the picture\nI can't give you it.",
    'It is old.\nGambar itu ada\ntapi saya tak boleh kongsi dengan awak.'
  ])('removes a claim or denial that wraps over two lines: %j', (text) => {
    expect(photoFactualText(text, 'owned')).toBe('It is old.')
  })

  it.each([
    ['I attached\n\nthe photo you requested.', ''],
    ['It is old. I attached\n\nthe photo you requested.\n\nIt opened in 1932.', 'It is old.\n\nIt opened in 1932.'],
    ['It is old. I attached\n \nthe photo you requested. It opened in 1932.', 'It is old.\n \nIt opened in 1932.'],
    ['It is old.\n\n我已发送\n\n照片。', 'It is old.']
  ])('removes a claim that a blank line splits: %j', (text, kept) => {
    expect(photoFactualText(text, 'owned')).toBe(kept)
  })

  it.each([
    "Bring a passport photo\nI can't give you a pass without it.",
    "- Bring a photo\n- I can't give you the badge without one",
    "Bring a photo\n\ni can't give you a pass without it.",
    "Bring a passport photo\nI can't give you entry without it.",
    "the photo is from 1932\ni can't give you more details than that",
    "the photo is from 1932\n\ni can't give you more details than that",
    "that photo was taken in 1932\n\nand i can't give you exact dates",
    'gambar itu diambil pada 1932\n\nsaya tak boleh bagi tarikh tepat',
    'gambar itu diambil pada 1932\nsaya tak boleh bagi tarikh tepat',
    '这张照片拍于1932年\n\n我没办法给你更多细节',
    '办签证需要两张照片\n\n我不能给你签证\n\n要去移民局申请',
    '带一张护照照片\n我不能给你通行证',
    "the museum has pictures\n\nthey don't leave the building",
    'I attached\n\nThe bridge opened in 1932.',
    'the bridge is old\n\nthe photo in the museum shows it'
  ])('keeps two lines that only look like a claim or denial together: %j', (text) => {
    expect(photoFactualText(text, 'owned')).toBe(text)
  })

  it.each([
    "As for the picture\nI can't give you it.",
    "About that photo,\nI can't give you one.",
    "There is a photo,\nbut I can't give you that.",
    'Gambar itu ada\ntapi saya tak boleh kongsi dengan awak.'
  ])('removes a refusal split by a line break: %j', (text) => {
    expect(photoFactualText(text, 'owned')).toBe('')
  })

  it.each([
    'I sent the photo to you.',
    'I sent the photo to your chat.',
    'I attached\n\nthe photo to this chat.',
    "I've sent the photo to our chat.",
    'I sent the picture to our DM just now.',
    "I've attached the photo to our conversation.",
    'I just sent a photo to our group.',
    'I sent the photo to our little group chat.',
    "I've sent the photo to our one-on-one chat.",
    "I've sent the photo to our WhatsApp.",
    'I attached the photo to my reply here.',
    "I've attached the picture to my last message.",
    'I attached a photo to my answer.',
    'I attached the photo to my response here.',
    'I attached the photo to my reply to you.',
    'I attached the photo to my reply to your question.',
    'I attached the photo to my reply to show you where to park.',
    "I've attached the picture to my response to the question you just asked.",
    'I sent the photo to our chat to make it easier for you to find.',
    'I sent the photo to our convo.',
    'I attached the photo to my  reply here.',
    'I attached the photo to my last msg here.',
    'I attached the photo to my second to last message here.',
    'I attached the image to our messages.'
  ])('still removes a claim of delivery here: %j', (text) => {
    expect(photoFactualText(text, 'owned')).toBe('')
  })

  it.each(['owned', 'not_found'] as const)('keeps the lines around a removed claim: %s', (scope) => {
    const denial = 'I cannot send you a photo.'
    for (const [text, kept] of [
      [`Open daily\n${denial}`, 'Open daily'],
      ['Mon 9 to 5\nTue 9 to 5\nSun closed', 'Mon 9 to 5\nTue 9 to 5\nSun closed'],
      [`First.\n\n${denial}\n\nLast.`, 'First.\n\nLast.'],
      [`Open:\n- Mon\n  - 9 to 5\n\n${denial}`, 'Open:\n- Mon\n  - 9 to 5']
    ] as const)
      expect(photoFactualText(text, scope)).toBe(kept)
  })

  it('keeps trailing spaces inside a code block', () => {
    const text = '```python\ns = """a  \nb"""\n```'
    expect(photoFactualText(text, 'ordinary')).toBe(text)
  })

  it('keeps code indented through the whole cleaner', () => {
    const result = cleanReply(photoFactualText(code, 'ordinary'), {
      toolNames: [],
      speakerNames: [],
      lengthBypass: true,
      shape: {},
      fixedBlocks: [],
      leakCheck: false,
      fallbackLine: 'Fallback.',
      bubbleMaxChars: 1400,
      maxBubbles: 4,
      toolsOk: [],
      footer: { labels: {} },
      sources: []
    })
    expect(result.content).toContain('\n    if x:\n        return 1\n')
  })

  it('handles a long run of spaces quickly', () => {
    const started = performance.now()
    photoFactualText(`a${' '.repeat(60_000)}b`, 'ordinary')
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('still strips a delivery directive inside a code block', () => {
    expect(photoFactualText('```\nMEDIA:/tmp/a.jpg\n    kept\n```', 'ordinary')).not.toContain('MEDIA:')
  })
})
