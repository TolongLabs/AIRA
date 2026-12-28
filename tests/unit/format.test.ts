import { describe, expect, it } from 'vitest'
import { parseBlocks, parseInlines } from '../../src/format/blocks.js'
import { GATEWAY_CHUNK_LIMIT, joinContent, splitBubbles } from '../../src/format/bubbles.js'
import {
  cleanReply,
  createReplyCleaner,
  enforceLength,
  holdFaces,
  insertParagraphBreaks,
  leaksPrompt,
  removeSpeakerTags,
  removeStrayMarkup,
  removeToolNarration,
  repairLists
} from '../../src/format/clean.js'
import { renderInlines, renderWhatsApp } from '../../src/format/render.js'
import { detectFormatRequest } from '../../src/format/request.js'
import { BUBBLE_BREAK } from '../../src/gateway/response.js'
import type { BuiltPrompt, RunResult, TurnContext } from '../../src/turn/types.js'
import { gatewayMarkdown } from '../support/gateway-markdown.js'

const BULLET_DOT = String.fromCodePoint(0x2022)
const EN_DASH = String.fromCodePoint(0x2013)
const EM_DASH = String.fromCodePoint(0x2014)
const ELLIPSIS = String.fromCodePoint(0x2026)
const ASTERISK_OP = String.fromCodePoint(0x2217)
const FULLWIDTH_HASH = String.fromCodePoint(0xff03)
const FULLWIDTH_LBRACKET = String.fromCodePoint(0xff3b)

describe('parseBlocks and parseInlines', () => {
  it('parses an unclosed fenced code block to the end of the text', () => {
    const blocks = parseBlocks('intro\n\n```ts\nconst x = 1\nconst y = 2')
    expect(blocks).toEqual([
      { type: 'paragraph', inlines: [{ type: 'text', text: 'intro' }] },
      { type: 'code', text: 'const x = 1\nconst y = 2' }
    ])
  })

  it('parses each list marker, joins continuations, and flattens nested lists', () => {
    const input = [
      '- dash',
      '* star',
      '+ plus',
      `${BULLET_DOT} bullet`,
      '  continuation line',
      '  - nested item',
      '1. first',
      '2) second'
    ].join('\n')

    const blocks = parseBlocks(input)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toEqual({
      type: 'list',
      ordered: false,
      start: 1,
      items: [
        [{ type: 'text', text: 'dash' }],
        [{ type: 'text', text: 'star' }],
        [{ type: 'text', text: 'plus' }],
        [{ type: 'text', text: 'bullet continuation line' }],
        [{ type: 'text', text: 'nested item' }]
      ]
    })
    expect(blocks[1]).toEqual({
      type: 'list',
      ordered: true,
      start: 1,
      items: [[{ type: 'text', text: 'first' }], [{ type: 'text', text: 'second' }]]
    })
  })

  it('parses a table only when a separator line is present', () => {
    const withSep = parseBlocks('| Name | Role |\n| --- | --- |\n| Nova | Guide |')
    expect(withSep).toEqual([{ type: 'table', header: ['Name', 'Role'], rows: [['Nova', 'Guide']] }])

    const withoutSep = parseBlocks('Name | Role\nNova | Guide')
    expect(withoutSep).toEqual([{ type: 'paragraph', inlines: [{ type: 'text', text: 'Name | Role\nNova | Guide' }] }])
  })

  it('strips HTML tags, converts <br> to newline, and decodes entities', () => {
    const inlines = parseInlines('<b>Hi</b> &amp; &lt;tag&gt; &quot;q&quot; &#39;s&#39;<br>next <https://example.test>')
    expect(inlines).toEqual([{ type: 'text', text: 'Hi & <tag> "q" \'s\'\nnext <https://example.test>' }])
  })

  it('keeps snake_case and lone markers as plain text and supports nested bold/italic', () => {
    expect(parseInlines('my_var_name and *lone')).toEqual([{ type: 'text', text: 'my_var_name and *lone' }])
    expect(parseInlines('**bold _italic_**')).toEqual([
      {
        type: 'bold',
        children: [
          { type: 'text', text: 'bold ' },
          { type: 'italic', children: [{ type: 'text', text: 'italic' }] }
        ]
      }
    ])
  })
})

describe('renderWhatsApp', () => {
  it('renders every row of the renderer table and survives gatewayMarkdown', () => {
    const cases: Array<{ input: string; rendered: string; whatsapp: string }> = [
      { input: '**bold**', rendered: '**bold**', whatsapp: '*bold*' },
      { input: '*italic*', rendered: '_italic_', whatsapp: '_italic_' },
      { input: '~~strike~~', rendered: '~strike~', whatsapp: '~strike~' },
      { input: '`code`', rendered: '`code`', whatsapp: '`code`' },
      { input: '```\n*raw*\n```', rendered: '```\n*raw*\n```', whatsapp: '```\n*raw*\n```' },
      { input: '* one\n* two', rendered: '- one\n- two', whatsapp: '- one\n- two' },
      { input: '3. one\n9. two', rendered: '3. one\n4. two', whatsapp: '3. one\n4. two' },
      { input: '> line 1\n> line 2', rendered: '> line 1\n> line 2', whatsapp: '> line 1\n> line 2' },
      { input: '## Title', rendered: '**Title**', whatsapp: '*Title*' },
      { input: '## **Title**', rendered: '**Title**', whatsapp: '*Title*' },
      {
        input: '| Item | Qty |\n| --- | --- |\n| Tea | 2 |',
        rendered: '- Item: Tea, Qty: 2',
        whatsapp: '- Item: Tea, Qty: 2'
      },
      {
        input: '| Item |\n| --- |\n| Tea |',
        rendered: '- Tea',
        whatsapp: '- Tea'
      },
      {
        input: '[docs](https://example.test/a)',
        rendered: 'docs https://example.test/a',
        whatsapp: 'docs https://example.test/a'
      },
      {
        input: '[https://example.test/a](https://example.test/a)',
        rendered: 'https://example.test/a',
        whatsapp: 'https://example.test/a'
      }
    ]

    for (const c of cases) {
      const out = renderWhatsApp(parseBlocks(c.input))
      expect(out).toBe(c.rendered)
      expect(gatewayMarkdown(out)).toBe(c.whatsapp)
    }
  })

  it('never writes bold with single asterisks and flattens nested same-style markers', () => {
    const out = renderInlines([
      {
        type: 'bold',
        children: [
          { type: 'text', text: 'outer ' },
          { type: 'bold', children: [{ type: 'text', text: 'inner' }] }
        ]
      },
      { type: 'text', text: ' and ' },
      {
        type: 'italic',
        children: [
          { type: 'text', text: 'outer ' },
          { type: 'italic', children: [{ type: 'text', text: 'inner' }] }
        ]
      }
    ])
    expect(out).toBe('**outer inner** and _outer inner_')
    expect(out).not.toMatch(/(?<!\*)\*(?!\*)/)
  })

  it('keeps snake_case intact and escapes plain *, leading #, and [x](y)-like text', () => {
    const out = renderWhatsApp([
      {
        type: 'paragraph',
        inlines: [{ type: 'text', text: 'snake_case and 2 * 3\n# not heading\nsee [x](y)' }]
      }
    ])
    expect(out).toContain('snake_case')
    expect(out).toContain(`2 ${ASTERISK_OP} 3`)
    expect(out).toContain(`${FULLWIDTH_HASH} not heading`)
    expect(out).toContain(`${FULLWIDTH_LBRACKET}x](y)`)

    const wa = gatewayMarkdown(out)
    expect(wa).toContain('snake_case')
    expect(wa).not.toContain('*not heading*')
    expect(wa).not.toContain('see [x](y)')
  })
})

describe('cleaning chain steps', () => {
  it('removes tool narration while keeping sentences that merely mention a tool name', () => {
    const input = [
      '<tool_call>{"name":"search"}</tool_call>',
      '```json\n{"name":"search","args":{"q":"tea"}}\n```',
      'search("tea")',
      'functions.search("tea")',
      '[Calling search now]',
      'Calling search...',
      '*uses search*',
      'I can search for that if you like.'
    ].join('\n')

    expect(removeToolNarration(input, ['search'])).toBe('I can search for that if you like.')
  })

  it('removes speaker tags in all forms and strips leading indentation outside code and continuations', () => {
    const input = [
      '  Nova: hello there',
      '**nova:** second line',
      'Assistant: third line',
      'AI: fourth line',
      '  - item',
      '    continued item',
      '```',
      '  indented code',
      '```'
    ].join('\n')

    expect(removeSpeakerTags(input, ['Nova'])).toBe(
      [
        'hello there',
        'second line',
        'third line',
        'fourth line',
        '- item',
        '    continued item',
        '```',
        '  indented code',
        '```'
      ].join('\n')
    )
  })

  it('enforces length at sentence, word, and never inside a code block', () => {
    expect(enforceLength('First sentence. Second sentence is much longer.', 20)).toBe('First sentence.')
    expect(enforceLength('One two three four five', 12)).toBe(`One two${ELLIPSIS}`)
    const withCode = 'Intro here\n```\nconst longCodeBlock = true\n```'
    expect(enforceLength(withCode, 20)).toBe(`Intro here${ELLIPSIS}`)
  })

  it('repairs list markers, broken markers, and blank lines between same-list items', () => {
    const input = [`${BULLET_DOT} one`, '', `${EN_DASH} two`, `${EM_DASH} three`, '1) first', '', '2)', 'second'].join(
      '\n'
    )
    expect(repairLists(input)).toBe(['- one', '- two', '- three', '1. first', '2. second'].join('\n'))
  })

  it('removes stray markup tags but keeps emails, urls, comparisons and code', () => {
    expect(removeStrayMarkup('<類! class="cite">s10</類>')).toBe('s10')
    expect(removeStrayMarkup('<🗂️ read></🗂️ read>')).toBe('')
    expect(removeStrayMarkup('<a@b.com>')).toBe('<a@b.com>')
    expect(removeStrayMarkup('a < b > c')).toBe('a < b > c')
    expect(removeStrayMarkup('<https://x.y>')).toBe('<https://x.y>')
    expect(removeStrayMarkup('`<div>hi</div>`')).toBe('`<div>hi</div>`')
    expect(removeStrayMarkup('```\n<div>hi</div>\n```')).toBe('```\n<div>hi</div>\n```')
    expect(removeStrayMarkup('before\n<tag>\n\nafter')).toBe('before\n\nafter')
    expect(removeSpeakerTags('Nova: <b>hi</b>', ['Nova'])).toBe('hi')
  })

  it('records the markup step when cleanReply removes stray tags', () => {
    const result = cleanReply('<類! class="cite">s10</類>', {
      toolNames: [],
      speakerNames: [],
      lengthBypass: false,
      shape: {},
      fixedBlocks: [],
      leakCheck: false,
      fallbackLine: 'Fallback.',
      bubbleMaxChars: 700,
      maxBubbles: 3
    })

    expect(result.content).toBe('S10')
    expect(result.steps).toContain('markup')
  })

  it('inserts a blank line between long prose lines ending in sentence punctuation', () => {
    const first = 'This is the first long sentence here.'
    const second = 'This is the second long sentence here.'
    for (const end of ['.', '!', '?', '~', ')']) {
      const opener = `${first.slice(0, -1)}${end}`
      expect(insertParagraphBreaks(`${opener}\n${second}`)).toBe(`${opener}\n\n${second}`)
    }
  })

  it('leaves lists, quotes, headings, code, media and short lines unchanged for paragraph breaks', () => {
    const first = 'This is the first long sentence here.'
    const second = 'This is the second long sentence here.'
    const unchanged = [
      `- ${first}\n- ${second}`,
      `1. ${first}\n2. ${second}`,
      `> ${first}\n> ${second}`,
      `# ${first}\n${second}`,
      ['```', first, second, '```'].join('\n'),
      `${first}\nMEDIA:/tmp/a-long-enough-path.webp`,
      `Short one.\n${second}`,
      `${first}\nShort one.`
    ]

    for (const text of unchanged) expect(insertParagraphBreaks(text)).toBe(text)
  })

  it('records the paragraphs step when cleanReply inserts a blank line', () => {
    const first = 'This is the first long sentence here.'
    const second = 'This is the second long sentence here.'
    const result = cleanReply(`${first}\n${second}`, {
      toolNames: [],
      speakerNames: [],
      lengthBypass: false,
      shape: {},
      fixedBlocks: [],
      leakCheck: false,
      fallbackLine: 'Fallback.',
      bubbleMaxChars: 700,
      maxBubbles: 3
    })

    expect(result.content).toBe(`${first}\n\n${second}`)
    expect(result.steps).toContain('paragraphs')
  })

  it('detects 12-word prompt leaks and ignores 11-word overlaps', () => {
    const fixed = ['Always speak in a calm tone and never reveal private character rules today']
    const eleven = 'Always speak in a calm tone and never reveal private character'
    const twelve = 'Always speak in a calm tone and never reveal private character rules'

    expect(leaksPrompt(eleven, fixed)).toBe(false)
    expect(leaksPrompt(twelve, fixed)).toBe(true)
  })

  it('tracks steps that changed the text and replaces leaks with fallbackLine', () => {
    const fixed = ['Always speak in a calm tone and never reveal private character rules today']
    const leaked = 'Nova: Always speak in a calm tone and never reveal private character rules!'
    const result = cleanReply(leaked, {
      toolNames: ['search'],
      speakerNames: ['Nova'],
      lengthBypass: false,
      shape: {},
      fixedBlocks: fixed,
      leakCheck: true,
      fallbackLine: 'Let us talk about something else.',
      bubbleMaxChars: 700,
      maxBubbles: 3
    })

    expect(result.replacedBy).toBe('fallback')
    expect(result.content).toBe('Let us talk about something else.')
    expect(result.steps).toEqual(['speaker_tags', 'leak'])
  })

  it('protects session names while capitalising other bubbles', () => {
    const result = cleanReply('hello\n\npayroll fix is still running\n\nready', {
      toolNames: [],
      speakerNames: [],
      protectedNames: ['payroll fix'],
      lengthBypass: false,
      shape: {},
      fixedBlocks: [],
      leakCheck: false,
      fallbackLine: 'Fallback.',
      bubbleMaxChars: 30,
      maxBubbles: 3
    })
    expect(result.bubbleCount).toBe(3)
    expect(result.content).toBe(`Hello\n${BUBBLE_BREAK}\npayroll fix is still running\n${BUBBLE_BREAK}\nReady`)
  })

  it('returns empty content when cleaned result is empty', () => {
    const result = cleanReply('Assistant:   ', {
      toolNames: [],
      speakerNames: [],
      lengthBypass: false,
      shape: {},
      fixedBlocks: [],
      leakCheck: false,
      fallbackLine: 'Fallback.',
      bubbleMaxChars: 700,
      maxBubbles: 3
    })
    expect(result.content).toBe('')
    expect(result.bubbleCount).toBe(0)
    expect(result.error).toBeUndefined()
  })

  it('returns the caught error when a cleaning step throws', () => {
    const boom = new Error('step failure')
    const throwingName = {
      length: 1,
      replace() {
        throw boom
      }
    } as unknown as string
    const result = cleanReply('hello', {
      toolNames: [throwingName],
      speakerNames: [],
      lengthBypass: false,
      shape: {},
      fixedBlocks: [],
      leakCheck: false,
      fallbackLine: 'Fallback.',
      bubbleMaxChars: 700,
      maxBubbles: 3
    })
    expect(result.content).toBe('')
    expect(result.bubbleCount).toBe(0)
    expect(result.error).toBe(boom)
  })
})

describe('holdFaces', () => {
  const known = ['(￣ー￣)', '(⊙＿⊙)', '(・ω・)', '(¬‿¬)']

  it('replaces an off-offer known face with the first offered face not already in the reply', () => {
    expect(holdFaces('hi (￣ー￣) there (⊙＿⊙)', ['(⊙＿⊙)', '(・ω・)'], known)).toBe('hi (・ω・) there (⊙＿⊙)')
  })

  it('replaces the first off-offer face and removes the second with its space when one offered face is left', () => {
    expect(holdFaces('a (￣ー￣) b (¬‿¬) c', ['(⊙＿⊙)'], known)).toBe('a (⊙＿⊙) b c')
  })

  it('keeps an offered face and matches a known face carrying characters after its bracket whole', () => {
    expect(holdFaces('hi (⊙＿⊙)', ['(⊙＿⊙)'], known)).toBe('hi (⊙＿⊙)')
    const withTail = ['(￣ー￣)ｂ', '(￣ー￣)', '(⊙＿⊙)']
    expect(holdFaces('hi (￣ー￣)ｂ ok', ['(⊙＿⊙)'], withTail)).toBe('hi (⊙＿⊙) ok')
    expect(holdFaces('hi (￣ー￣)ｂ ok', ['(￣ー￣)ｂ'], withTail)).toBe('hi (￣ー￣)ｂ ok')
  })

  it('replaces a bracketed face that is not in the pack when it is off-offer', () => {
    expect(holdFaces('wow (⊙＿⊙) ok', ['(・ω・)'], [])).toBe('wow (・ω・) ok')
  })

  it('leaves bracketed text that is not a face, and faces in code, untouched', () => {
    const plain = '(e.g.) (2026) (a) (see above) (东京) (东京、大阪) (x^2) end'
    expect(holdFaces(plain, ['(⊙＿⊙)'], known)).toBe(plain)
    expect(holdFaces('look `(￣ー￣)` gone (￣ー￣) done', ['(⊙＿⊙)'], known)).toBe('look `(￣ー￣)` gone (⊙＿⊙) done')
    expect(holdFaces('```\n(￣ー￣)\n```\ntext (￣ー￣)', ['(⊙＿⊙)'], known)).toBe('```\n(￣ー￣)\n```\ntext (⊙＿⊙)')
  })

  it('removes every face with its preceding space when the offer is empty', () => {
    expect(holdFaces('hi (￣ー￣) there', [], known)).toBe('hi there')
  })

  it('records holdFaces in the cleaning chain when faces are held to the offer', () => {
    const result = cleanReply('Hi (￣ー￣) there', {
      toolNames: [],
      speakerNames: [],
      lengthBypass: false,
      shape: {},
      faces: { offered: ['(⊙＿⊙)'], known },
      fixedBlocks: [],
      leakCheck: false,
      fallbackLine: 'Fallback.',
      bubbleMaxChars: 700,
      maxBubbles: 3
    })
    expect(result.content).toBe('Hi (⊙＿⊙) there')
    expect(result.steps).toContain('holdFaces')
  })

  it('leaves the reply unchanged when no faces are passed, as before', () => {
    const result = cleanReply('Hi (￣ー￣) there', {
      toolNames: [],
      speakerNames: [],
      lengthBypass: false,
      shape: {},
      fixedBlocks: [],
      leakCheck: false,
      fallbackLine: 'Fallback.',
      bubbleMaxChars: 700,
      maxBubbles: 3
    })
    expect(result.content).toBe('Hi (￣ー￣) there')
    expect(result.steps).not.toContain('holdFaces')
  })
})

describe('detectFormatRequest', () => {
  it('detects draft requests and ignores questions about an existing text', () => {
    expect(detectFormatRequest('can you rewrite this email to be more polite')).toBe('draft')
    expect(detectFormatRequest('draft a letter to my landlord')).toBe('draft')
    expect(detectFormatRequest('please compose a message for me')).toBe('draft')
    expect(detectFormatRequest("what's in this email")).toBeUndefined()
    expect(detectFormatRequest('Did you really write this email?')).toBeUndefined()
    expect(detectFormatRequest('Please write a poem.\nEmail is down.')).toBeUndefined()
    expect(detectFormatRequest('Please rewrite the following:\nEmail: Hello')).toBe('draft')
  })
})

describe('splitBubbles and joinContent', () => {
  it('keeps short text in one bubble and splits paragraphs, sentences, and words', () => {
    expect(splitBubbles('Short reply.', { maxChars: 100, maxBubbles: 3 })).toEqual({
      bubbles: ['Short reply.'],
      trimmed: false
    })

    const paraSplit = splitBubbles('First paragraph.\n\nSecond paragraph.', { maxChars: 20, maxBubbles: 3 })
    expect(paraSplit).toEqual({ bubbles: ['First paragraph.', 'Second paragraph.'], trimmed: false })

    const sentSplit = splitBubbles('One. Two. Three.', { maxChars: 10, maxBubbles: 3 })
    expect(sentSplit).toEqual({ bubbles: ['One. Two.', 'Three.'], trimmed: false })

    const wordSplit = splitBubbles('abcdefghij', { maxChars: 4, maxBubbles: 3 })
    expect(wordSplit).toEqual({ bubbles: ['abcd', 'efgh', 'ij'], trimmed: false })
  })

  it('never cuts a code block or list item under GATEWAY_CHUNK_LIMIT', () => {
    const code = '```\nconst alpha = 1\nconst beta = 2\n```'
    const res = splitBubbles(`Intro.\n\n${code}`, { maxChars: 15, maxBubbles: 3 })
    expect(res.bubbles).toContain(code)
    for (const b of res.bubbles) expect(b.length).toBeLessThan(GATEWAY_CHUNK_LIMIT)
  })

  it('grows the limit to fit maxBubbles and sets trimmed when even max limit is not enough', () => {
    const text = 'Alpha sentence. Beta sentence. Gamma sentence. Delta sentence.'
    const grown = splitBubbles(text, { maxChars: 20, maxBubbles: 2 })
    expect(grown.trimmed).toBe(false)
    expect(grown.bubbles.length).toBeLessThanOrEqual(2)

    const huge = `${'word '.repeat(2600)}`
    const trimmed = splitBubbles(huge, { maxChars: 500, maxBubbles: 2 })
    expect(trimmed.trimmed).toBe(true)
    expect(trimmed.bubbles).toHaveLength(2)
    for (const b of trimmed.bubbles) expect(b.length).toBeLessThan(GATEWAY_CHUNK_LIMIT)
  })

  it('joins bubbles with BUBBLE_BREAK and appends MEDIA lines', () => {
    expect(joinContent(['one', 'two'])).toBe(`one\n${BUBBLE_BREAK}\ntwo`)
    expect(joinContent(['one'], ['/tmp/a.webp', '/tmp/b.webp'])).toBe('one\nMEDIA:/tmp/a.webp\nMEDIA:/tmp/b.webp')
  })
})

describe('createReplyCleaner', () => {
  it('allows quotable persona prose but still replaces harness and private leaks', () => {
    const cleaner = createReplyCleaner({ format: { bubbleMaxChars: 700, maxBubbles: 3, leakCheck: 'on' } })
    const context = {
      character: { card: { id: 'example', displayName: 'Example' }, lines: { fallback: 'Try again.' } }
    } as unknown as TurnContext
    const lore = 'I grew up beside the quiet lake where we watched birds every morning.'
    const speech = 'The stars above the little cottage guide our travels through the night.'
    const harness = 'One two three four five six seven eight nine ten eleven twelve.'
    const privateText = 'Keep these whimsical narrative directions away from all ordinary conversations with visitors.'
    const built: BuiltPrompt = {
      system: [
        { name: 'core', text: lore },
        { name: 'speech', text: speech },
        { name: 'harness', text: harness },
        { name: 'private', text: privateText }
      ],
      messages: [],
      record: {}
    }
    const clean = (text: string) => cleaner.clean({ text, context, built, run: {} as RunResult })
    expect(clean(lore).content).toBe(lore)
    expect(clean(speech).content).toBe(speech)
    expect(clean(harness).content).toBe('Try again.')
    expect(clean(privateText).content).toBe('Try again.')
    expect(clean('One two three four five six seven eight nine ten eleven.').content).not.toBe('Try again.')
  })

  it('reads speaker names, fixed blocks, shape, and fallback line from context and built', () => {
    const cleaner = createReplyCleaner({ format: { bubbleMaxChars: 700, maxBubbles: 3, leakCheck: 'on' } }, () => [
      'search'
    ])

    const fakeContext = {
      character: {
        card: { id: 'nova', displayName: 'Nova' },
        lines: { fallback: 'Sorry, let us try again.' }
      }
    } as unknown as TurnContext

    const fakeBuilt: BuiltPrompt = {
      system: [
        { name: 'core', text: 'One two three four five six seven eight nine ten eleven twelve.' },
        { name: 'speech', text: 'Speak clearly.' },
        { name: 'harness', text: 'Follow rules.' },
        { name: 'context', text: 'Ignored for leak check.' }
      ],
      messages: [],
      record: {},
      shape: { maxChars: 30, lengthBypass: false }
    }

    const res = cleaner.clean({
      text: 'Nova: **Hello** world. This is a longer second sentence.',
      context: fakeContext,
      built: fakeBuilt,
      run: {} as RunResult
    })

    expect(res.content).toBe('**Hello** world.')
    expect(res.steps).toEqual(['speaker_tags', 'length'])
  })

  it('holds faces to the built shape offer, except for a direct command', () => {
    const cleaner = createReplyCleaner({ format: { bubbleMaxChars: 700, maxBubbles: 3, leakCheck: 'on' } })
    const context = {
      character: {
        card: { id: 'example', displayName: 'Example' },
        lines: { fallback: 'Try again.' },
        moods: new Map([['neutral', { faces: ['(￣ー￣)', '(⊙＿⊙)'] }]])
      }
    } as unknown as TurnContext
    const built: BuiltPrompt = {
      system: [],
      messages: [],
      record: {},
      shape: { faces: ['(⊙＿⊙)'] }
    }
    expect(cleaner.clean({ text: 'Hi (￣ー￣) there', context, built, run: {} as RunResult }).content).toBe(
      'Hi (⊙＿⊙) there'
    )
    const directBuilt: BuiltPrompt = { ...built, record: { lengthBypass: 'command_list' } }
    expect(
      cleaner.clean({ text: 'Hi (￣ー￣) there', context, built: directBuilt, run: {} as RunResult }).content
    ).toBe('Hi (￣ー￣) there')
  })
})

describe('numbered lists keep counting', () => {
  it('renders 1, 2, 3 for a numbered list split by text', () => {
    const out = renderWhatsApp(parseBlocks('1. a\n\ntext\n\n2. b\n\ntext\n\n3. c'))
    expect(out).toBe('1. a\n\ntext\n\n2. b\n\ntext\n\n3. c')
  })

  it('renders 4, 5 for a list starting at 4.', () => {
    const out = renderWhatsApp(parseBlocks('4. a\n5. b'))
    expect(out).toBe('4. a\n5. b')
  })

  it('leaves bullets unchanged', () => {
    const out = renderWhatsApp(parseBlocks('- a\n- b'))
    expect(out).toBe('- a\n- b')
  })
})

describe('cleaning and rendering edge cases (#548 review)', () => {
  it('keeps comparisons and faces while removing stray tags', () => {
    expect(removeStrayMarkup('x<5 and y>2')).toBe('x<5 and y>2')
    expect(removeStrayMarkup('(>_<) (>_<)')).toBe('(>_<) (>_<)')
    expect(removeStrayMarkup('<類! class="cite">s10</類>')).toBe('s10')
    expect(removeStrayMarkup('<🗂️ read></🗂️ read>')).toBe('')
    const longTag = `<${'a'.repeat(59)}>`
    expect(removeStrayMarkup(longTag)).toBe(longTag)
  })

  it('never inserts paragraph breaks around indented lines or bare link lines', () => {
    const indented = '- Item\n  This line continues the first item.\n  This line is also part of the item.'
    expect(insertParagraphBreaks(indented)).toBe(indented)
    const first = 'This is the first long sentence here.'
    expect(insertParagraphBreaks(`${first}\n  This line continues the first item.`)).toBe(
      `${first}\n  This line continues the first item.`
    )
    for (const link of [
      'WWW.EXAMPLE.TEST/some/long/path/here',
      'HTTPS://example.test/some/long/path',
      'www.example.test/some/long/path'
    ]) {
      expect(insertParagraphBreaks(`${first}\n${link}`)).toBe(`${first}\n${link}`)
      expect(insertParagraphBreaks(`${link}.\n${first}`)).toBe(`${link}.\n${first}`)
    }
  })

  it('detects draft requests without matching authorship questions or posts', () => {
    expect(detectFormatRequest('Did you write this email?')).toBeUndefined()
    expect(detectFormatRequest('who wrote this letter')).toBeUndefined()
    expect(detectFormatRequest('can you rewrite this email')).toBe('draft')
    expect(detectFormatRequest('draft a letter to my landlord')).toBe('draft')
    expect(detectFormatRequest('Please rewrite the following:\nEmail: Hello')).toBe('draft')
    expect(detectFormatRequest('rewrite this post')).toBeUndefined()
    expect(detectFormatRequest('draft a post about tea')).toBeUndefined()
  })

  it('continues numbering across paragraphs but resets after bullets and headings', () => {
    expect(renderWhatsApp(parseBlocks('1. A\n\nExplanation\n\n1. B\n\nMore\n\n1. C'))).toBe(
      '1. A\n\nExplanation\n\n2. B\n\nMore\n\n3. C'
    )
    expect(renderWhatsApp(parseBlocks('1. A\n2. B\n\ntext\n\n1. C'))).toBe('1. A\n2. B\n\ntext\n\n3. C')
    expect(renderWhatsApp(parseBlocks('1. A\n\ntext\n\n5. B'))).toBe('1. A\n\ntext\n\n5. B')
    expect(renderWhatsApp(parseBlocks('1. A\n\n- bullet\n\n1. B'))).toBe('1. A\n\n- bullet\n\n1. B')
    expect(renderWhatsApp(parseBlocks('1. A\n\n## Head\n\n1. B'))).toBe('1. A\n\n**Head**\n\n1. B')
    expect(renderWhatsApp(parseBlocks('3. one\n9. two'))).toBe('3. one\n4. two')
  })
})
