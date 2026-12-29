import { describe, expect, it } from 'vitest'
import { configSchema } from '../../src/config/schema.js'
import { createAnthropicClient } from '../../src/models/anthropic-client.js'
import { createOpenAiClient, providerDiagnostics } from '../../src/models/openai-client.js'
import { ModelError, type ModelImage, type ModelRequest } from '../../src/models/types.js'

const images: readonly ModelImage[] = [
  { contentType: 'image/png', data: Buffer.from('first') },
  { contentType: 'image/webp', data: Buffer.from('second') }
]
const request: ModelRequest = {
  role: 'main',
  model: 'synthetic',
  system: [],
  tools: [],
  params: {},
  messages: [
    { role: 'user', content: 'compare', images },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call', name: 'lookup', args: {} }] },
    { role: 'tool', toolCallId: 'call', name: 'lookup', content: 'done' }
  ]
}

describe.each([
  { provider: 'openai', create: createOpenAiClient },
  { provider: 'anthropic', create: createAnthropicClient }
])('$provider image transport', ({ provider, create }) => {
  function client(fetch: typeof globalThis.fetch) {
    return create({
      baseUrl: 'https://synthetic.invalid',
      apiKey: 'synthetic',
      prices: { usdPerMTokIn: 0, usdPerMTokOut: 0, usdPerMTokCached: 0 },
      fetch
    })
  }

  async function sent(messages: ModelRequest['messages']) {
    let body: string | undefined
    const response =
      provider === 'openai'
        ? { choices: [{ message: { content: 'ok' } }] }
        : { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }
    await client(async (_, init) => {
      body = String(init?.body)
      return Response.json(response)
    }).call({ ...request, messages })
    return JSON.parse(String(body)).messages
  }

  it('sends both images in order before the question and keeps the tool exchange', async () => {
    const messages = await sent(request.messages)
    const text = { type: 'text', text: 'compare' }
    if (provider === 'openai') {
      expect(messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'data:image/png;base64,Zmlyc3Q=' } },
            { type: 'image_url', image_url: { url: 'data:image/webp;base64,c2Vjb25k' } },
            text
          ]
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call', type: 'function', function: { name: 'lookup', arguments: '{}' } }]
        },
        { role: 'tool', tool_call_id: 'call', content: 'done' }
      ])
    } else {
      expect(messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'Zmlyc3Q=' } },
            { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'c2Vjb25k' } },
            text
          ]
        },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call', name: 'lookup', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'done' }] }
      ])
    }
  })

  it('keeps text-only content with absent or empty images', async () => {
    const content = provider === 'openai' ? 'hello' : [{ type: 'text', text: 'hello' }]
    for (const extra of [{}, { images: [] }]) {
      expect(await sent([{ role: 'user', content: 'hello', ...extra }])).toEqual([{ role: 'user', content }])
    }
  })

  it('keeps only the status and failure kind when the provider echoes pixels', async () => {
    const error = await client(async () =>
      Response.json({ error: { message: 'Zmlyc3Q=', type: 'echo' } }, { status: 429 })
    )
      .call(request)
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(ModelError)
    expect(error).toMatchObject({ kind: 'rate_limit', message: 'HTTP 429' })
    expect(error).not.toHaveProperty('cause')
    expect(providerDiagnostics(error)).toBeUndefined()
  })

  it('discards echoes from successful HTTP responses that fail parsing', async () => {
    const error = await client(async () =>
      provider === 'openai' ? new Response('Zmlyc3Q=') : Response.json({ content: [], stop_reason: 'Zmlyc3Q=' })
    )
      .call(request)
      .catch((err: unknown) => err)
    expect(error).toMatchObject({ kind: 'malformed' })
    expect(String(error)).not.toContain('Zmlyc3Q=')
    expect(error).not.toHaveProperty('cause')
    expect(providerDiagnostics(error)).toBeUndefined()
  })

  it('drops transport echoes and nested causes', async () => {
    const error = await client(async (_, init) => {
      throw new Error(String(init?.body), { cause: new Error('Zmlyc3Q=') })
    })
      .call(request)
      .catch((err: unknown) => err)
    expect(error).toMatchObject({ kind: 'transient' })
    expect(String(error)).not.toContain('Zmlyc3Q=')
    expect(error).not.toHaveProperty('cause')
    expect(providerDiagnostics(error)).toBeUndefined()
  })
})

it('accepts only explicit booleans and leaves omitted target capabilities absent', () => {
  const target = { provider: 'synthetic', model: 'synthetic', baseUrl: 'https://synthetic.invalid' }
  const { main, fallback } = configSchema.shape.llm.shape
  for (const schema of [main, fallback]) {
    expect(schema.parse(target)).not.toHaveProperty('imageInput')
    for (const imageInput of [true, false]) {
      expect(schema.parse({ ...target, imageInput }).imageInput).toBe(imageInput)
    }
    expect(schema.safeParse({ ...target, imageInput: 'false' }).success).toBe(false)
  }
})
