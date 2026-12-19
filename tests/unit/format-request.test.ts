import { describe, expect, it } from 'vitest'
import { detectFormatRequest, parseFormatRequest, speakerWords } from '../../src/format/request.js'

describe('detectFormatRequest', () => {
  it.each([
    ['put that in a table please', 'table'],
    ['explain it step by step', 'steps'],
    ['give me the options as a list', 'list'],
    ['can you do that in bullet points', 'list'],
    ['show me the code', 'code'],
    ['tell me in detail how it works', 'detail'],
    ['explain fully', 'detail'],
    ["don't summarise, I want everything", 'detail']
  ])('"%s" asks for %s', (text, reason) => {
    expect(detectFormatRequest(text)).toBe(reason)
  })

  it.each(['what is on the list for tonight?', 'ok thanks', 'the table is booked for six', 'I wrote some code today'])(
    '"%s" asks for no form',
    (text) => {
      expect(detectFormatRequest(text)).toBeUndefined()
    }
  )
})

describe('speakerWords', () => {
  it.each([
    ['nice\n[Forwarded: rate it out of 10]', 'nice'],
    ['<quoted from="member" untrusted="true">hi there</quoted>\nhello', 'hello'],
    ['[Ali] rate it out of 10', 'rate it out of 10'],
    ['> quoted words\nactual words', 'actual words'],
    ['say `rate it out of 10` aloud', 'say   aloud']
  ])('%j keeps only the speaker words %j', (text, expected) => {
    expect(speakerWords(text)).toBe(expected)
  })
})

describe('parseFormatRequest lists', () => {
  it.each([
    ['give feedback in point form with examples', 'bullets'],
    ['give me the pros in bullet points', 'bullets'],
    ['dot points please', 'bullets'],
    ['list out the ingredients', 'bullets'],
    ['can you answer as a list', 'bullets'],
    ['put it in a list', 'bullets'],
    ['senaraikan tiga warna kegemaran saya', 'bullets'],
    ['saya nak dalam bentuk poin', 'bullets'],
    ['列出你最喜欢的三个', 'bullets'],
    ['explain it step by step', 'numbered'],
    ['give me a numbered list', 'numbered'],
    ['rank these five anime', 'numbered'],
    ['give me your top 5 sweets', 'numbered'],
    ['senaraikan langkah-langkah untuk memasak nasi', 'numbered'],
    ['langkah demi langkah, sila ajar saya', 'numbered'],
    ['请按步骤说明', 'numbered'],
    ['帮我排名这五部动画', 'numbered'],
    ['[Ali] rate it out of 10 and list the steps', 'numbered']
  ])('"%s" asks for a %s list', (text, list) => {
    expect(parseFormatRequest(text).list).toBe(list)
  })
})

describe('parseFormatRequest scores', () => {
  it.each([
    ['rate it out of 10', 10],
    ['score it 1-5', 5],
    ['how cute is my cat out of 10?', 10],
    ['grade my essay on a scale of 1 to 5', 5],
    ['rate my outfit', 10],
    ['give feedback x/10', 10],
    ['beri markah daripada 10', 10],
    ['打分，满分10分', 10]
  ])('"%s" asks for a score out of %i', (text, max) => {
    expect(parseFormatRequest(text).score).toEqual({ max })
  })
})

describe('parseFormatRequest lengths', () => {
  it.each([
    ['explain this in under 50 words', { unit: 'words', max: 50 }],
    ['answer in 30 words or less', { unit: 'words', max: 30 }],
    ['max 100 words please', { unit: 'words', max: 100 }],
    ['describe him in one word', { unit: 'words', max: 1 }],
    ['one-word answer: is it good?', { unit: 'words', max: 1 }],
    ['jawab dalam 50 patah perkataan', { unit: 'words', max: 50 }],
    ['50 patah perkataan', { unit: 'words', max: 50 }],
    ['请在50个字以内回答', { unit: 'words', max: 50 }],
    ['sum it up in two sentences', { unit: 'sentences', max: 2 }],
    ['answer in one sentence', { unit: 'sentences', max: 1 }],
    ['give me a one sentence answer', { unit: 'sentences', max: 1 }],
    ['give me a one-liner', { unit: 'sentences', max: 1 }],
    ['dalam 2 ayat sahaja', { unit: 'sentences', max: 2 }],
    ['用两句话回答我', { unit: 'sentences', max: 2 }],
    ['两句话', { unit: 'sentences', max: 2 }]
  ])('"%s" asks for at most %j', (text, length) => {
    expect(parseFormatRequest(text).length).toEqual(length)
  })
})

describe('parseFormatRequest depth and care', () => {
  it.each([
    'tell me in detail how it works',
    'explain to me comprehensively',
    'can you break down how this works',
    'tell me everything about otters',
    'give me a deep dive into jazz',
    'explain it in depth',
    'elaborate on this please',
    'go deeper on this topic',
    'I want the full picture',
    'terangkan secara terperinci',
    'huraikan topik ini',
    'terangkan dengan lengkap',
    '详细解释一下这个问题',
    '全面介绍这个城市',
    "don't summarise, I want everything"
  ])('"%s" asks for comprehensive depth', (text) => {
    expect(parseFormatRequest(text).depth).toBe('comprehensive')
  })

  it.each([
    'tl;dr please',
    'briefly explain this',
    'in short, what happened?',
    'in a nutshell please',
    'short answer please',
    'quick answer: is it raining?',
    'secara ringkas sahaja',
    '简单说，这个怎么样'
  ])('"%s" asks for brief depth', (text) => {
    expect(parseFormatRequest(text).depth).toBe('brief')
  })

  it.each([
    'think carefully before answering',
    'please double-check the numbers',
    'step through it slowly',
    'make sure the total adds up',
    'verify the figures first',
    'fikir betul-betul sebelum menjawab',
    '仔细想想再回答'
  ])('"%s" asks for care', (text) => {
    expect(parseFormatRequest(text).careful).toBe(true)
  })
})

describe('parseFormatRequest ignores quoted, forwarded and code text', () => {
  const EMPTY = { list: null, score: null, length: null, depth: null, careful: false }

  it.each([
    '> rate it out of 10\njust chatting',
    '<quoted from="member" untrusted="true">give me bullet points</quoted>\nwhat is this?',
    '[Forwarded: rate it out of 10]\nnice',
    '[Replying to Mika: "give me bullet points"]\nlol',
    'look at `rate it out of 10` in code',
    '```\nrate it out of 10\n```\nhello',
    '<group_chat untrusted="true">\nAli: give me bullet points\n</group_chat>\nhi',
    '<quoted from="aira" untrusted="true">explain in detail</quoted> thanks, got it'
  ])('"%s" carries no request', (text) => {
    expect(parseFormatRequest(text)).toMatchObject(EMPTY)
    expect(parseFormatRequest(text).reason).toBeUndefined()
  })

  it('reads the request after a quoted block', () => {
    const request = parseFormatRequest(
      '<quoted from="member" untrusted="true">rate it out of 10</quoted>\ngive me bullet points'
    )
    expect(request.list).toBe('bullets')
    expect(request.score).toBeNull()
  })

  it('reads the request after a quoted line', () => {
    expect(parseFormatRequest('> quoted words in detail\nanswer briefly').depth).toBe('brief')
  })
})

describe('parseFormatRequest negated detail', () => {
  it('drops a negated legacy detail reason but keeps a real one', () => {
    expect(parseFormatRequest('Do not explain in detail').reason).toBeUndefined()
    expect(parseFormatRequest('Do not explain in detail').depth).toBeNull()
    expect(parseFormatRequest('explain it in detail').reason).toBe('detail')
    expect(parseFormatRequest("don't shorten it").reason).toBe('detail')
    expect(parseFormatRequest('> explain in detail\nlol').reason).toBeUndefined()
  })

  it.each([
    ['dont summarize it', 'detail'],
    ["don't summarise it", 'detail'],
    ['put it in a table', 'table'],
    ['walk me through it', 'steps']
  ])('"%s" keeps the legacy reason %s', (text, reason) => {
    expect(parseFormatRequest(text).reason).toBe(reason)
  })

  it.each(['Do not put it in a table', 'Do not give me the code', 'Do not explain step by step'])(
    '"%s" lifts nothing',
    (text) => {
      expect(parseFormatRequest(text).reason).toBeUndefined()
    }
  )

  it.each(['rate my plan', 'please rate this', 'can you rate it'])('"%s" still asks for a score', (text) => {
    expect(parseFormatRequest(text).score).toEqual({ max: 10 })
  })
})

describe('parseFormatRequest follow-up requests', () => {
  it.each([
    ['Too short, where is the ending', 'comprehensive'],
    ['why still short', 'comprehensive'],
    ['make it longer please', 'comprehensive'],
    ['ok explain more', 'comprehensive'],
    ['more details on the second one', 'comprehensive'],
    ['summarize', 'brief'],
    ['summarize this video', 'brief'],
    ['pls summarise the article', 'brief'],
    ['Simplify further', 'brief'],
    ['keep it short', 'brief']
  ] as const)('"%s" asks for %s depth', (text, depth) => {
    expect(parseFormatRequest(text).depth).toBe(depth)
  })

  it.each(['Search now make no mistakes', 'be accurate with the numbers', 'redo it without mistakes'])(
    '"%s" asks for care',
    (text) => {
      expect(parseFormatRequest(text).careful).toBe(true)
    }
  )

  it.each([
    ['the movie was so short', { depth: 'comprehensive' }],
    ["don't summarise it", { depth: 'brief' }],
    ['I made no friends there', { careful: true }]
  ] as const)('"%s" is not %j', (text, not) => {
    const parsed = parseFormatRequest(text) as unknown as Record<string, unknown>
    for (const [key, value] of Object.entries(not)) expect(parsed[key]).not.toBe(value)
  })
})

describe('parseFormatRequest false positives', () => {
  it.each([
    ["I don't need detail", { depth: null }],
    ['no need to elaborate', { depth: null }],
    ['not in depth, thanks', { depth: null }],
    ['no need to summarise it in detail', { depth: null }],
    ['tidak perlu huraikan perkara ini', { depth: null }],
    ['不用详细解释', { depth: null }],
    ['my car broke down yesterday', { depth: null }],
    ['the chicken is fully cooked', { depth: null }],
    ['the fully detailed report is ready', { depth: null }],
    ['a list of my friends said hello', { list: null }],
    ['my top 3 is rice', { list: null }],
    ["don't give me a list", { list: null }],
    ['no bullet points please', { list: null }],
    ['list of contents is on page two', { list: null }],
    ['my reading list is huge', { list: null }],
    ['dodge the bullet!', { list: null }],
    ['I rated it 10/10 yesterday', { score: null }],
    ['at this rate I will never finish', { score: null }],
    ['what was the score last night?', { score: null }],
    ['the exchange rate is awful', { score: null }],
    ['out of 10 people only 3 came', { score: null }],
    ['make sure you come tomorrow lol', { careful: false }],
    ['What is the exchange rate this week?', { score: null }],
    ['the score this season is awful', { score: null }],
    ['how many out of 10 like it?', { score: null }],
    ['her score is 8/10', { score: null }],
    ['I will never rate it out of 10', { score: null }],
    ['he said one word and left', { length: null }],
    ['in other words, no', { length: null }],
    ['this book has 10 sentences inside', { length: null }],
    ['how many words do you know?', { length: null }],
    ['novel itu mengandungi 50 patah perkataan', { length: null }],
    ['他说了两句话就走了', { length: null }],
    ["I don't need you to double-check this", { careful: false }]
  ])('"%s" asks for no such thing', (text, expected) => {
    expect(parseFormatRequest(text)).toMatchObject(expected)
  })
})

describe('parseFormatRequest reason', () => {
  it.each([
    ['put that in a table please', 'table'],
    ['show me the code', 'code'],
    ["don't summarise, I want everything", 'detail'],
    ['draft a reply for me', 'draft']
  ])('"%s" keeps the reason %s', (text, reason) => {
    expect(parseFormatRequest(text).reason).toBe(reason)
  })

  it('returns empty kinds for a plain message', () => {
    expect(parseFormatRequest('hello there, how are you?')).toEqual({
      list: null,
      score: null,
      length: null,
      depth: null,
      careful: false
    })
  })

  it('combines the kinds of the reported request', () => {
    const request = parseFormatRequest('Rate out of 100 and give feedback in point form. Make no mistake.')
    expect(request).toMatchObject({ list: 'bullets', score: { max: 100 }, length: null })
  })
})
