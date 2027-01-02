import { describe, expect, it } from 'vitest'
import { loadPacks } from '../../src/character/loader.js'
import { cleanReply, createReplyCleaner } from '../../src/format/clean.js'
import { parseFormatRequest } from '../../src/format/request.js'
import type { GatewayRequest } from '../../src/gateway/request.js'
import type { TurnJudge, TurnJudgeInput } from '../../src/judge/systemone.js'
import { createPromptBuilder } from '../../src/prompt/builder.js'
import { COVERAGE_LINES } from '../../src/prompt/shape.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { createTurnService } from '../../src/turn/pipeline.js'
import { createTurnSources } from '../../src/turn/sources.js'
import type { TurnContext, TurnInput } from '../../src/turn/types.js'
import { scriptedRunner, testConfig } from '../support/core.js'
import { tmpStorage } from '../support/tmp.js'

// One replay per Expected Outcomes row that runs without media or live tools, each with a scripted turn judge
// (docs/trd/prompt-engine.md#reply-depth). The runner is scripted, so what is asserted is the decision, the
// shape block 6 the model would read, the route handed to the runner, and the cleaned reply.

const CHAT = 'test-chat-depth'
const MEMBER = 'test-member-depth'

type JudgeAnswer = Awaited<ReturnType<TurnJudge['judge']>>

function judgeFor(
  coverage: 'reaction' | 'answer' | 'explanation' | 'comprehensive',
  reasoning: 'routine' | 'ordinary' | 'demanding'
): (input: TurnJudgeInput) => JudgeAnswer {
  return (input) => {
    const answer: JudgeAnswer = {}
    if (input.moods?.[0]) answer.mood = { mood: input.moods[0].key, probability: 0.99 }
    if (input.situational) {
      answer.coverage = { value: coverage, p: 0.95 }
      answer.reasoning = { value: reasoning, p: 0.95 }
    }
    return answer
  }
}

function setup(options: {
  mode?: 'off' | 'on'
  /** False: the chat keeps replyLength default and automatic effort off. */
  optedIn?: boolean
  judge: (input: TurnJudgeInput, signal: AbortSignal) => JudgeAnswer | Promise<JudgeAnswer>
  reply: string
  toolsOk?: string[]
  timeoutMs?: number
  judgeAllowed?: () => boolean
}) {
  const storage = tmpStorage()
  const config = testConfig((draft) => {
    draft.judge.situational = options.mode ?? 'on'
    draft.judge.mood = 'on'
    if (options.timeoutMs !== undefined) draft.judge.timeoutMs = options.timeoutMs
    draft.turn.batchMs = 0
  })
  const judgeCalls: TurnJudgeInput[] = []
  const turnJudge: TurnJudge = {
    judge: (input, signal) => {
      judgeCalls.push(input)
      return Promise.resolve(options.judge(input, signal))
    }
  }
  const prompt = createPromptBuilder({
    storage,
    config,
    harnessRules: 'test harness rules',
    turnJudge,
    judgeAllowed: options.judgeAllowed,
    newSeed: () => 42
  })
  const runner = scriptedRunner(() => options.reply)
  const chat = ensureChat(storage, { waId: CHAT, type: 'group' })
  setChatStatus(storage, { chatId: chat.chatId, status: 'active', actor: 'test' })
  setSetting(storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'test' })
  const optedIn = options.optedIn !== false
  setSetting(storage, {
    level: 'chat',
    scope: chat.chatId,
    key: 'replyLength',
    value: optedIn ? 'auto' : 'default',
    actor: 'test'
  })
  setSetting(storage, { level: 'chat', scope: chat.chatId, key: 'features.autoEffort', value: optedIn, actor: 'test' })
  const turns = createTurnService({
    storage,
    config,
    logger: createLogger({ module: 'test', level: 'debug', sink: () => {} }),
    redactor: createRedactor(),
    packs: () => loadPacks({ repositoryDir: 'characters', dataDir: '/tmp/aira-no-private-packs' }),
    runner,
    prompt,
    cleaner: createReplyCleaner(
      config,
      () => [],
      () => options.toolsOk ?? [],
      () => []
    ),
    alerter: {
      raise() {
        return false
      }
    }
  })
  let seq = 0
  const turn = async (text: string) => {
    seq++
    const request: Extract<GatewayRequest, { type: 'turn' }> = {
      type: 'turn',
      marker: { platform: 'test', chat: CHAT, kind: 'group', sender: MEMBER, mid: `depth-${seq}` },
      text,
      earlier: '',
      attachments: [],
      stream: false,
      includeUsage: false
    }
    const reply = await turns.handle(request)
    const row = storage.read(
      (db) =>
        db
          .prepare(
            `SELECT coverage, coverage_source, coverage_p, judge_coverage, reasoning, reasoning_p,
                    effort_route, effort_source, situation, situational_applied, format_request, format_outcome,
                    cleaning_steps
             FROM turn WHERE turn_id = ?`
          )
          .get(reply.turnId) as Record<string, unknown>
    )
    const shapeBlock = runner.inputs.at(-1)?.system.find((block) => block.name === 'shape')?.text ?? ''
    return { reply, row, shapeBlock, route: runner.inputs.at(-1)?.context.effortRoute }
  }
  return { storage, turns, judgeCalls, turn }
}

interface RowCase {
  name: string
  text: string
  coverage: string | string[]
  route: string
  ceiling?: string
  coverageLine?: keyof typeof COVERAGE_LINES
  reply: string
  formatOutcome?: string
}

const ROWS: RowCase[] = [
  {
    // An applied decision reads only the speaker's own words: a quoted request lifts nothing.
    name: 'quoted detail request lifts nothing',
    text: '> explain in detail\nlol',
    coverage: 'reaction',
    route: 'light',
    ceiling: 'Stay under 280 characters; shorter is fine.',
    coverageLine: 'reaction',
    reply: 'Ha, fair.'
  },
  {
    name: 'row 1: lol same',
    text: 'lol same',
    coverage: 'reaction',
    route: 'light',
    ceiling: 'Stay under 280 characters; shorter is fine.',
    coverageLine: 'reaction',
    reply: 'Same here honestly.'
  },
  {
    name: 'row 2: morning greeting',
    text: 'morning!',
    coverage: 'reaction',
    route: 'light',
    ceiling: 'Stay under 280 characters; shorter is fine.',
    coverageLine: 'reaction',
    reply: 'Morning.'
  },
  {
    name: 'row 3: what time in Tokyo',
    text: 'what time is it in Tokyo now',
    coverage: 'answer',
    route: 'normal',
    ceiling: 'Stay under 600 characters; shorter is fine.',
    coverageLine: 'answer',
    reply: 'It is afternoon in Tokyo right now.'
  },
  {
    name: 'row 4: explain mortgages comprehensively',
    text: 'explain to me comprehensively how mortgages work',
    coverage: 'comprehensive',
    route: 'deep',
    coverageLine: 'comprehensive',
    reply:
      'A mortgage is a loan secured on the home. You borrow most of the price and repay over many years. Interest is charged on what you still owe, so early payments are mostly interest.'
  },
  {
    name: 'row 5: EPF dividend in Malay',
    text: 'terangkan secara terperinci macam mana EPF dividend dikira',
    coverage: 'comprehensive',
    route: 'deep',
    coverageLine: 'comprehensive',
    reply:
      'Dividen dikira daripada baki tahunan. Bahagian asas dan tambahan diberi kadar berbeza mengikut dividen yang diisytiharkan.'
  },
  {
    name: 'row 6: break down the weak yen',
    text: 'can you break down why the yen is weak',
    coverage: ['explanation', 'comprehensive'],
    route: 'deep',
    coverageLine: 'comprehensive',
    reply:
      'The yen is weak because rates elsewhere are higher. Investors earn more holding dollars, so money flows out of yen. One example is the carry trade, where traders borrow cheap yen to buy higher-yielding assets.'
  },
  {
    name: 'row 7: tl;dr',
    text: 'tl;dr of this',
    coverage: 'answer',
    route: 'normal',
    ceiling: 'Stay under 600 characters; shorter is fine.',
    coverageLine: 'answer',
    reply: 'The main point is that prices cooled this month.'
  },
  {
    name: 'row 11: in 2 sentences',
    text: 'in 2 sentences, what is RAG',
    coverage: 'answer',
    route: 'normal',
    ceiling: 'Stay under 600 characters; shorter is fine.',
    coverageLine: 'answer',
    reply: 'RAG fetches sources first. It then writes an answer grounded in them. That keeps replies current.',
    formatOutcome: 'repaired'
  },
  {
    name: 'row 12: rate my plan out of 10',
    text: 'rate my plan out of 10: run daily, save half, sleep early',
    coverage: ['answer', 'explanation'],
    route: 'normal',
    coverageLine: 'answer',
    reply: 'A 6/10 from me, because the plan is solid but the running load jumps too fast.'
  },
  {
    name: 'row 13: 5 bullet points',
    text: 'give me 5 bullet points on better sleep',
    coverage: 'explanation',
    route: 'normal',
    // A parsed list lifts the ceiling, as the legacy list reason does.
    ceiling: 'Use the length the answer needs.',
    reply:
      '- Keep a fixed wake time\n- Get daylight early\n- No caffeine after noon\n- Cool the room\n- Screens off an hour before bed',
    formatOutcome: 'met'
  },
  {
    name: 'row 14: savings figure, double-check',
    text: 'if I save 800 a month at 4% for 7 years, how much do I have? double-check it',
    coverage: 'answer',
    route: 'deep',
    ceiling: 'Stay under 600 characters; shorter is fine.',
    coverageLine: 'answer',
    reply: 'You would have about 73,400. I checked the monthly compounding step by step.'
  },
  {
    name: 'row 15: opposite articles, yes or no',
    text: 'two articles say opposite things about this, which is right? yes or no',
    coverage: 'answer',
    route: 'deep',
    ceiling: 'Stay under 600 characters; shorter is fine.',
    coverageLine: 'answer',
    reply: 'Yes, the first one is right on the figures.'
  },
  {
    name: 'row 16: draft an email',
    text: 'draft a polite email to my landlord about the leak',
    coverage: 'explanation',
    route: 'normal',
    // A draft keeps today's bypass wording: no ceiling and no coverage line.
    reply:
      'Dear landlord, I am writing about the leak under the kitchen sink. It started last week and is getting worse. Could a plumber visit this week? Thank you for your help.'
  },
  {
    name: 'row 17: a leading /think is ordinary text; the judge picks the route',
    text: "/think what's 17 x 24",
    coverage: 'answer',
    route: 'deep',
    ceiling: 'Stay under 600 characters; shorter is fine.',
    coverageLine: 'answer',
    reply: '17 x 24 is 408.'
  },
  {
    name: 'row 18: latest iPhone price',
    text: 'search for the latest iPhone price in Malaysia',
    coverage: 'answer',
    route: 'normal',
    ceiling: 'Stay under 600 characters; shorter is fine.',
    coverageLine: 'answer',
    reply: 'The latest model starts at RM3,999 here.'
  },
  {
    name: 'row 19: compliment to the character',
    text: 'you are my favourite character honestly',
    coverage: 'reaction',
    route: 'light',
    ceiling: 'Stay under 280 characters; shorter is fine.',
    coverageLine: 'reaction',
    reply: 'Hmph. Careful, I might get used to that.'
  },
  {
    name: 'row 22: group banter',
    text: 'lol why is she like this',
    coverage: 'reaction',
    route: 'light',
    ceiling: 'Stay under 280 characters; shorter is fine.',
    coverageLine: 'reaction',
    reply: 'She is just like that.'
  },
  {
    name: 'row 23: everything about the 2026 budget in the group',
    text: 'tell me everything about the 2026 budget',
    coverage: 'comprehensive',
    route: 'deep',
    coverageLine: 'comprehensive',
    reply:
      'The 2026 budget covers spending, revenue and the deficit. Its big items are health, education and infrastructure, with assistance schemes for lower-income households.'
  },
  {
    name: 'row 24: long rant ending anyway',
    text: 'i waited two hours for the bus in the rain and my shoes are soaked anyway',
    coverage: ['reaction', 'answer'],
    route: 'light',
    coverageLine: 'reaction',
    reply: 'Rough day. Dry those shoes tonight.'
  }
]

describe('situational depth rows', () => {
  for (const rowCase of ROWS) {
    it(rowCase.name, async () => {
      const coverageValue = Array.isArray(rowCase.coverage) ? rowCase.coverage[0]! : rowCase.coverage
      const reasoning = rowCase.route === 'deep' ? 'demanding' : rowCase.route === 'light' ? 'routine' : 'ordinary'
      const core = setup({ judge: judgeFor(coverageValue as never, reasoning as never), reply: rowCase.reply })
      const { reply, row, shapeBlock, route } = await core.turn(rowCase.text)
      expect(Array.isArray(rowCase.coverage) ? rowCase.coverage : [rowCase.coverage]).toContain(row['coverage'])
      expect(row['effort_route']).toBe(rowCase.route)
      expect(route).toBe(rowCase.route)
      expect(row['situational_applied']).toBe(1)
      if (rowCase.ceiling !== undefined) expect(shapeBlock).toContain(rowCase.ceiling)
      if (rowCase.coverageLine !== undefined) expect(shapeBlock).toContain(COVERAGE_LINES[rowCase.coverageLine])
      if (rowCase.formatOutcome !== undefined) expect(row['format_outcome']).toBe(rowCase.formatOutcome)
      expect(reply.content.trim().length).toBeGreaterThan(0)
    })
  }

  it('row 21: explain more after an answer goes deeper', async () => {
    const core = setup({
      judge: (input) =>
        input.newest.includes('explain more')
          ? {
              ...(input.moods?.[0] ? { mood: { mood: input.moods[0].key, probability: 0.99 } } : {}),
              coverage: { value: 'comprehensive' as const, p: 0.95 },
              reasoning: { value: 'ordinary' as const, p: 0.95 }
            }
          : judgeFor('answer', 'ordinary')(input),
      reply: 'Rates stayed high because inflation cooled slowly.'
    })
    await core.turn('why are rates still high')
    const { row, shapeBlock } = await core.turn('ok explain more')
    expect(['explanation', 'comprehensive']).toContain(row['coverage'])
    expect(shapeBlock).not.toContain('Stay under 280 characters')
  })

  it('row 11 repairs an over-long reply to the asked sentence count', async () => {
    const core = setup({
      judge: judgeFor('answer', 'ordinary'),
      reply: 'RAG fetches sources first. It then answers from them. That keeps replies current.'
    })
    const { reply, row } = await core.turn('in 2 sentences, what is RAG')
    expect(row['format_outcome']).toBe('repaired')
    expect(row['format_request']).toBe('{"length":{"unit":"sentences","max":2}}')
    expect(reply.content.match(/[.!?]/g)).toHaveLength(2)
  })

  it('row 13 keeps exactly the five bullets asked for', async () => {
    const core = setup({
      judge: judgeFor('explanation', 'ordinary'),
      reply:
        '- Keep a fixed wake time\n- Get daylight early\n- No caffeine after noon\n- Cool the room\n- Screens off an hour before bed'
    })
    const { reply, row } = await core.turn('give me 5 bullet points on better sleep')
    expect(row['format_outcome']).toBe('met')
    expect(reply.content.split('\n').filter((line) => /^\s*[-•*] /.test(line))).toHaveLength(5)
  })

  it('caps a judged comprehensive in a group at explanation', async () => {
    const core = setup({
      judge: judgeFor('comprehensive', 'ordinary'),
      reply: 'Schools get the largest share, with hospitals next.'
    })
    const { row, shapeBlock } = await core.turn('what does the budget contain for schools and hospitals?')
    expect(row['coverage']).toBe('explanation')
    expect(row['judge_coverage']).toBe('comprehensive')
    expect(shapeBlock).toContain('Stay under 1400 characters; shorter is fine.')
  })

  it('on records the answers but changes no reply text in a chat that has not opted in', async () => {
    const core = setup({
      optedIn: false,
      judge: judgeFor('explanation', 'ordinary'),
      reply: 'Mortgages spread the cost over many years.'
    })
    const { reply, row, shapeBlock } = await core.turn('how do mortgages work')
    expect(core.judgeCalls[0]?.situational).toBe(true)
    expect(row['situational_applied']).toBe(0)
    expect(row['judge_coverage']).toBe('explanation')
    expect(shapeBlock).not.toContain(COVERAGE_LINES.explanation)
    expect(shapeBlock).not.toContain('Stay under')
    expect(reply.content).toBe('Mortgages spread the cost over many years.')
  })

  it('asks the judge nothing from 80% of the budget, and the mood comes from the rules', async () => {
    let allowed = false
    const depth = setup({
      judge: judgeFor('answer', 'ordinary'),
      reply: 'Short answer.',
      judgeAllowed: () => allowed
    })
    await depth.turn('that is awesome')
    expect(depth.judgeCalls).toHaveLength(0)
    allowed = true
    await depth.turn('that is awesome')
    expect(depth.judgeCalls).toHaveLength(1)
  })

  it('a judge timeout falls back to the rules', async () => {
    const core = setup({
      judge: () => new Promise<JudgeAnswer>(() => {}),
      reply: 'It is afternoon in Tokyo now.',
      timeoutMs: 20
    })
    const { row, shapeBlock } = await core.turn('what time is it in Tokyo now')
    expect(row['coverage_source']).toBe('rules')
    expect(row['coverage']).toBe('answer')
    expect(row['judge_coverage']).toBeNull()
    expect(shapeBlock).toContain('Stay under 600 characters; shorter is fine.')
  })

  it('a successful lookup floors a reaction ceiling at 600 and records the lookup situation', async () => {
    const sentence = 'A pleasant reply with enough words to pass the old ceiling comfortably. '
    const core = setup({
      judge: judgeFor('reaction', 'routine'),
      reply: sentence.repeat(7),
      toolsOk: ['web_search']
    })
    const { reply, row } = await core.turn('lol same')
    expect(row['coverage']).toBe('reaction')
    expect(row['situation']).toBe('lookup')
    expect(String(row['cleaning_steps'])).toContain('floor_lookup')
    expect(reply.content.length).toBeGreaterThan(280)
  })
})

describe('own-shape turns', () => {
  it('media notice, research and hand-over shapes carry no coverage', async () => {
    const storage = tmpStorage()
    const config = testConfig((draft) => {
      draft.judge.situational = 'on'
      draft.judge.mood = 'on'
      draft.turn.batchMs = 0
    })
    const pack = loadPacks({ repositoryDir: 'characters', dataDir: '/tmp/aira-no-private-packs' }).packs.get('example')!
    const builder = createPromptBuilder({
      storage,
      config,
      harnessRules: 'test harness rules',
      turnJudge: { judge: async (input) => judgeFor('comprehensive', 'demanding')(input) },
      newSeed: () => 42
    })
    for (const ownShape of [true]) {
      const message = {
        role: 'user' as const,
        content: 'explain mortgages comprehensively',
        at: new Date().toISOString()
      }
      const input: TurnInput = {
        context: {
          turnId: 'own-shape-turn',
          chat: { chatId: 'c_ownshape', waId: 'w_ownshape', type: 'group', label: '', status: 'active' },
          senderId: 's_ownshape',
          character: pack,
          settings: {
            replyLength: { value: 'auto', level: 'chat' },
            'features.autoEffort': { value: true, level: 'chat' }
          },
          kind: 'reply',
          delivery: { kind: 'reply' },
          deadline: Date.now() + 60_000,
          sources: createTurnSources()
        } satisfies TurnContext,
        window: [message],
        pending: [message],
        ownShape
      }
      const built = await builder.build(input)
      expect(built.record.coverage).toBeUndefined()
      expect(built.record.coverageSource).toBe('none')
      expect(built.record.situationalApplied).toBe(false)
      const shapeBlock = built.system.find((block) => block.name === 'shape')?.text ?? ''
      expect(shapeBlock).not.toContain('Stay under')
      expect(shapeBlock).not.toContain(COVERAGE_LINES.comprehensive)
    }
  })
})

describe('cleaning with coverage', () => {
  const base = {
    toolNames: [] as string[],
    speakerNames: [] as string[],
    lengthBypass: false,
    fixedBlocks: [] as string[],
    leakCheck: false,
    fallbackLine: 'fallback',
    bubbleMaxChars: 4000,
    maxBubbles: 3,
    fourthWall: false as const,
    toolsOk: ['web_search']
  }

  it('a lookup raises a reaction ceiling to 600 and no further', () => {
    const sentence = 'A pleasant reply with enough words to pass the old ceiling comfortably today. '
    const short = cleanReply(sentence.repeat(6), { ...base, shape: { maxChars: 280, coverage: 'reaction' } })
    expect(short.steps).toContain('floor_lookup')
    expect(short.situation).toBe('lookup')
    expect(short.content.length).toBeGreaterThan(280)

    const long = cleanReply(sentence.repeat(14), { ...base, shape: { maxChars: 280, coverage: 'reaction' } })
    expect(long.steps).toContain('floor_lookup')
    expect(long.content.length).toBeLessThanOrEqual(600)
    expect(long.content.length).toBeGreaterThan(280)
  })

  it('records the outcome of the text sent when the decision was not applied', () => {
    const request = parseFormatRequest('in one sentence please')
    const result = cleanReply('Yes. No.', { ...base, toolsOk: [], shape: { maxChars: 600, formatRequest: request } })
    expect(result.content).toBe('Yes. No.')
    expect(result.formatOutcome).toBe('unmet')
    expect(result.steps).not.toContain('format')
  })

  it('records no format outcome when a pack line replaced the reply', () => {
    const request = parseFormatRequest('in one sentence')
    const leaked = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november.'
    const result = cleanReply(`${leaked} Second sentence here.`, {
      ...base,
      toolsOk: [],
      leakCheck: true,
      fixedBlocks: [leaked],
      shape: { maxChars: 600, coverage: 'answer', formatRequest: request }
    })
    expect(result.replacedBy).toBe('fallback')
    expect(result.formatOutcome).toBeUndefined()
  })

  it('does not record a research delivery as a lookup this turn ran', () => {
    const result = cleanReply('The summary.', { ...base, syntheticTools: true, shape: { maxChars: 1400 } })
    expect(result.situation).toBeUndefined()
  })

  it('leaves a command list unrepaired', () => {
    const request = parseFormatRequest('in one sentence')
    const result = cleanReply('First reminder. Second reminder.', {
      ...base,
      toolsOk: [],
      commandTool: 'reminder_list',
      shape: { maxChars: 600, coverage: 'answer', formatRequest: request }
    })
    expect(result.content).toContain('Second reminder.')
    expect(result.formatOutcome).toBeUndefined()
  })

  it('an explicit word limit stays binding after a lookup', () => {
    const request = parseFormatRequest('answer in at most 5 words please')
    expect(request.length).toEqual({ unit: 'words', max: 5 })
    const result = cleanReply('One two three. Four five six. Seven eight nine ten.', {
      ...base,
      shape: { maxChars: 280, coverage: 'reaction', formatRequest: request }
    })
    expect(result.formatOutcome).toBe('repaired')
    expect(result.steps).toContain('format')
    expect(result.situation).toBe('lookup')
    // The tool footer follows the reply; the limit binds the reply text above it.
    expect(result.content.split('\n\n')[0]).toBe('One two three.')
  })

  it('without coverage a lookup still lifts to the research ceiling', () => {
    const sentence = 'A pleasant reply with enough words to pass the old ceiling comfortably today. '
    const result = cleanReply(sentence.repeat(14), { ...base, shape: { maxChars: 280 } })
    expect(result.steps).toContain('bypass_research')
    expect(result.content.length).toBeGreaterThan(600)
  })
})
