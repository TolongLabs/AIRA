import { describe, expect, it, vi } from 'vitest'
import {
  COVERAGE_QUESTION,
  createSystemOneClient,
  createSystemOneMemoryJudge,
  createSystemOneMoodJudge,
  createSystemOneTurnJudge,
  REASONING_QUESTION,
  type SystemOneClient,
  turnJudgeState
} from '../../src/judge/systemone.js'

// The hosted judge, with recorded reply shapes only. No test calls the real service.

const key = ['an', 'invented', 'judge', 'key'].join('-')
const signal = () => new AbortController().signal

function client(reply: unknown, status = 200) {
  const send = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify(reply), { status }))
  return {
    send,
    client: createSystemOneClient({ apiKey: key, model: 'judge-model-1', fetch: send as unknown as typeof fetch })
  }
}

describe('the judge client', () => {
  it('sends the state and the questions by id, with the key only in the authorization header', async () => {
    const { send, client: judge } = client({ answers: { a: { type: 'noul', noul: 0.9 } } })
    const answers = await judge.ask('some text', { a: { type: 'noul', instructions: 'Is it?' } }, signal())
    expect(answers['a']).toEqual({ type: 'noul', noul: 0.9 })
    const [url, init] = send.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.typesafe.ai/v1/systemone')
    expect(url).not.toContain(key)
    expect((init.headers as Record<string, string>)['authorization']).toBe(`Bearer ${key}`)
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'judge-model-1',
      state: 'some text',
      questions: { a: { type: 'noul', instructions: 'Is it?' } }
    })
  })

  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate_limit'],
    [529, 'rate_limit'],
    [500, 'transient'],
    [400, 'malformed']
  ])('maps status %i to a %s failure', async (status, kind) => {
    const { client: judge } = client({ error: 'x' }, status)
    await expect(judge.ask('t', { a: { type: 'noul', instructions: 'q' } }, signal())).rejects.toMatchObject({ kind })
  })

  it('reports an aborted request once even if the transport ignores cancellation and resolves later', async () => {
    let finish: (response: Response) => void = () => {}
    const onCall = vi.fn()
    const judge = createSystemOneClient({
      apiKey: key,
      model: 'judge-test',
      fetch: vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve
          })
      ) as typeof fetch,
      onCall
    })
    const controller = new AbortController()
    const pending = judge.ask('invented input', { a: { type: 'noul', instructions: 'q' } }, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ kind: 'transient' })
    expect(onCall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ failureKind: 'transient', durationMs: expect.any(Number) })
    )
    finish(new Response(JSON.stringify({ answers: { a: { type: 'noul', noul: 0.8 } } })))
    await Promise.resolve()
    expect(onCall).toHaveBeenCalledTimes(1)
  })

  it('rejects a reply with no answer, an answer of another type, or a probability out of range', async () => {
    const question = { a: { type: 'noul' as const, instructions: 'q' } }
    for (const reply of [
      {},
      { answers: {} },
      { answers: { a: { type: 'choice', choice: 'x', probabilities: {} } } },
      { answers: { a: { type: 'noul', noul: 1.4 } } }
    ]) {
      await expect(client(reply).client.ask('t', question, signal())).rejects.toMatchObject({ kind: 'malformed' })
    }
  })

  it('rejects as transient when the service cannot be reached, and never puts the key in an error', async () => {
    const judge = createSystemOneClient({
      apiKey: key,
      model: 'm',
      fetch: (async () => {
        throw new Error(`connect failed for ${key}`)
      }) as unknown as typeof fetch
    })
    const error = await judge
      .ask('t', { a: { type: 'noul', instructions: 'q' } }, signal())
      .catch((caught: Error) => caught)
    expect(error).toMatchObject({ kind: 'transient' })
    expect((error as Error).message).not.toContain(key)
  })
})

describe('the mood judge', () => {
  it('asks one choice over the pack moods and returns the choice with its own probability', async () => {
    const { send, client: judge } = client({
      answers: {
        mood: { type: 'choice', choice: 'cheerful', probabilities: { cheerful: 0.7, neutral: 0.3 }, confidence: 0.6 }
      }
    })
    const result = await createSystemOneMoodJudge(judge).judge(
      {
        moods: [
          { key: 'neutral', tone: 'Calm.' },
          { key: 'cheerful', tone: 'Warm.' }
        ],
        messages: ['yay', 'we won']
      },
      signal()
    )
    expect(result).toEqual({ mood: 'cheerful', probability: 0.7 })
    const body = JSON.parse((send.mock.calls[0]![1] as RequestInit).body as string)
    expect(body.state).toBe('yay\nwe won')
    expect(body.questions.mood.criteria).toEqual({ neutral: 'Calm.', cheerful: 'Warm.' })
  })
})

describe('the memory judge', () => {
  it('returns the probability for admission and for verification', async () => {
    const { send, client: judge } = client({ answers: { q: { type: 'noul', noul: 0.82 } } })
    const memory = createSystemOneMemoryJudge(judge)
    expect(await memory.admit({ episode: 'invented chat text' }, signal())).toBe(0.82)
    expect(
      await memory.verify({ operation: 'add likes.food = noodles', quote: 'i love noodles', episode: 'x' }, signal())
    ).toBe(0.82)
    const verifyBody = JSON.parse((send.mock.calls[1]![1] as RequestInit).body as string)
    expect(verifyBody.questions.q.instructions).toContain('add likes.food = noodles')
    expect(verifyBody.questions.q.instructions).toContain('i love noodles')
  })

  it('fails closed: any failure rejects, so the caller rejects the operation', async () => {
    const memory = createSystemOneMemoryJudge(client({ error: 'down' }, 500).client)
    await expect(memory.verify({ operation: 'o', quote: 'q', episode: 'e' }, signal())).rejects.toMatchObject({
      kind: 'transient'
    })
    await expect(memory.admit({ episode: 'e' }, signal())).rejects.toMatchObject({ kind: 'transient' })
  })
})

describe('the turn judge', () => {
  const moods = [
    { key: 'neutral', tone: 'Calm.' },
    { key: 'cheerful', tone: 'Warm.' }
  ]
  const input = {
    moods,
    messages: ['earlier one', 'earlier two'],
    newest: 'what is happening?',
    chatType: 'group' as const,
    shared: 'post read',
    situational: true
  }
  const choice = (value: string, probabilities: Record<string, number>) => ({
    type: 'choice',
    choice: value,
    probabilities
  })

  function stubJudge(answers: Record<string, unknown>) {
    const ask = vi.fn(async () => answers)
    const judge = createSystemOneTurnJudge({ ask } as unknown as SystemOneClient)
    return { ask, judge }
  }

  it('exports the coverage and reasoning questions with the contract wording', () => {
    expect(COVERAGE_QUESTION).toEqual({
      type: 'choice',
      instructions: 'How much does the person who wrote the newest message want back?',
      criteria: {
        reaction: 'A reaction, banter, greeting, thanks or passing remark that needs no information back',
        answer: 'A question or request that one direct answer settles, with a little context',
        explanation: 'They want to understand how or why something works, or to compare options',
        comprehensive: 'They ask for the full picture: every part, the exceptions and examples'
      }
    })
    expect(REASONING_QUESTION).toEqual({
      type: 'choice',
      instructions: 'How much careful thinking does a correct reply to the newest message need?',
      criteria: {
        routine: 'Small talk, a reaction, or a fact anyone would know at once',
        ordinary: 'Normal questions and requests, including a lookup or a summary',
        demanding:
          'Several dependent steps, numbers to work out, conflicting evidence, a decision that must be checked, or code'
      }
    })
  })

  it('builds the state from the chat type, what was shared, the earlier messages and the newest message', () => {
    expect(turnJudgeState(input)).toBe(
      'Chat: group\nShared this turn: post read\nEarlier messages:\nearlier one\nearlier two\nNewest message:\nwhat is happening?'
    )
    expect(turnJudgeState({ ...input, messages: [], shared: 'none' })).toBe(
      'Chat: group\nShared this turn: none\nEarlier messages:\n\nNewest message:\nwhat is happening?'
    )
  })

  it('clips a long state to its newest end', () => {
    const state = turnJudgeState({ ...input, messages: ['x'.repeat(30_000)] })
    expect(state.length).toBeLessThanOrEqual(24_000)
    expect(state.endsWith('what is happening?')).toBe(true)
  })

  it('carries all three questions in one request and parses each answer', async () => {
    const { send, client: judge } = client({
      answers: {
        mood: choice('cheerful', { cheerful: 0.7, neutral: 0.3 }),
        coverage: choice('answer', { answer: 0.8, reaction: 0.2 }),
        reasoning: choice('ordinary', { ordinary: 0.6, demanding: 0.4 })
      }
    })
    const result = await createSystemOneTurnJudge(judge).judge(input, signal())
    expect(result).toEqual({
      mood: { mood: 'cheerful', probability: 0.7 },
      coverage: { value: 'answer', p: 0.8 },
      reasoning: { value: 'ordinary', p: 0.6 }
    })
    expect(send).toHaveBeenCalledTimes(1)
    const body = JSON.parse((send.mock.calls[0]![1] as RequestInit).body as string)
    expect(Object.keys(body.questions)).toEqual(['mood', 'coverage', 'reasoning'])
    expect(body.questions.coverage).toEqual(COVERAGE_QUESTION)
    expect(body.questions.reasoning).toEqual(REASONING_QUESTION)
    expect(body.questions.mood.criteria).toEqual({ neutral: 'Calm.', cheerful: 'Warm.' })
    expect(body.state).toBe(turnJudgeState(input))
  })

  it('sends only the mood question when situational is false', async () => {
    const { send, client: judge } = client({ answers: { mood: choice('neutral', { neutral: 0.9 }) } })
    const result = await createSystemOneTurnJudge(judge).judge({ ...input, situational: false }, signal())
    expect(result).toEqual({ mood: { mood: 'neutral', probability: 0.9 } })
    const body = JSON.parse((send.mock.calls[0]![1] as RequestInit).body as string)
    expect(Object.keys(body.questions)).toEqual(['mood'])
    expect(body.state).toBe([...input.messages, input.newest].join('\n'))
  })

  it('sends no mood question when moods are omitted', async () => {
    const { send, client: judge } = client({
      answers: { coverage: choice('reaction', { reaction: 0.9 }), reasoning: choice('routine', { routine: 0.9 }) }
    })
    const result = await createSystemOneTurnJudge(judge).judge({ ...input, moods: undefined }, signal())
    expect(result).toEqual({ coverage: { value: 'reaction', p: 0.9 }, reasoning: { value: 'routine', p: 0.9 } })
    const body = JSON.parse((send.mock.calls[0]![1] as RequestInit).body as string)
    expect(Object.keys(body.questions)).toEqual(['coverage', 'reasoning'])
  })

  it('drops coverage and reasoning when the coverage choice is not an asked key, and keeps mood', async () => {
    const { judge } = stubJudge({
      mood: choice('cheerful', { cheerful: 0.7 }),
      coverage: choice('bogus', { bogus: 0.9 }),
      reasoning: choice('demanding', { demanding: 0.95 })
    })
    const result = await judge.judge(input, signal())
    expect(result.coverage).toBeUndefined()
    expect(result.mood).toEqual({ mood: 'cheerful', probability: 0.7 })
    expect(result.reasoning).toBeUndefined()
  })

  it('drops both situational answers when the coverage probability is missing', async () => {
    const { judge } = stubJudge({
      mood: choice('neutral', { neutral: 0.8 }),
      coverage: choice('answer', {}),
      reasoning: choice('routine', { routine: 0.9 })
    })
    const result = await judge.judge(input, signal())
    expect(result.coverage).toBeUndefined()
    expect(result.reasoning).toBeUndefined()
  })

  it('drops both situational answers when the reasoning choice is not an asked key, and leaves mood absent when it is missing', async () => {
    const { judge } = stubJudge({
      coverage: choice('explanation', { explanation: 0.75 }),
      reasoning: choice('bogus', { bogus: 0.9 })
    })
    const result = await judge.judge(input, signal())
    expect(result.mood).toBeUndefined()
    expect(result.reasoning).toBeUndefined()
    expect(result.coverage).toBeUndefined()
  })

  it('drops only mood when its choice is not one of the pack moods', async () => {
    const { judge } = stubJudge({
      mood: choice('bogus', { bogus: 0.9 }),
      coverage: choice('answer', { answer: 0.8 }),
      reasoning: choice('ordinary', { ordinary: 0.7 })
    })
    const result = await judge.judge(input, signal())
    expect(result.mood).toBeUndefined()
    expect(result.coverage).toEqual({ value: 'answer', p: 0.8 })
    expect(result.reasoning).toEqual({ value: 'ordinary', p: 0.7 })
  })

  it('rejects when the transport fails, so the caller keeps its fallbacks', async () => {
    const { client: judge } = client({ error: 'down' }, 500)
    await expect(createSystemOneTurnJudge(judge).judge(input, signal())).rejects.toMatchObject({ kind: 'transient' })
  })
})
