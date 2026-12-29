import { truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { MediaWatcher } from '../../src/media/gemini-watcher.js'
import { DEFAULT_MEDIA_LIMITS } from '../../src/media/limits.js'
import { type ModelClient, ModelError, type ModelRequest } from '../../src/models/types.js'
import { setSetting } from '../../src/settings/settings.js'
import { SocialPostViewer } from '../../src/social/viewer.js'
import * as ports from '../../src/tools/ports.js'
import type { GatewayMessage } from '../harness/gateway.js'
import { type Answer, msg, queueModel, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'

const host = '/synthetic/cache'
const marker = 'synthetic-pixels-579'
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(marker)])
const video = Buffer.from('00000010667479706d70343200000000', 'hex')
const question = 'Where is the green cap?'
const evidence = 'The green cap is on the left shelf.'
const answer = { text: 'Example: On the left.' }
const unable = { text: 'Example: I could not see the picture.' }
const photo: GatewayMessage = {
  ...msg('picture', question),
  media: [{ kind: 'image', path: `${host}/cap.png` }]
}

function context(request: ModelRequest) {
  return request.system.find((block) => block.name === 'context')?.text ?? ''
}

// Check individual values, including serialized Buffer data, without dumping requests or database rows.
function checkPrivate(value: unknown) {
  if (typeof value === 'string') {
    for (const token of [marker, png.toString('base64'), png.toString('hex'), png.join(',')]) {
      expect(value.includes(token), 'leaked image bytes').toBe(false)
    }
  } else if (value instanceof Uint8Array) {
    expect(Buffer.from(value).includes(png)).toBe(false)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) checkPrivate(item)
  }
}

async function start(
  options: {
    main?: Answer[]
    fallback?: Answer[]
    mainVision?: boolean
    fallbackVision?: boolean
    noWatcher?: boolean
    implicitAnthropic?: boolean
    watcherFails?: boolean
    retries?: number
  } = {}
) {
  const cache = tmpDir('aira-vision-')
  writeFileSync(join(cache, 'cap.png'), png)
  writeFileSync(join(cache, 'clip.mp4'), video)
  const order: string[] = []
  const requests: ModelRequest[] = []
  const watches: { contentType: string; data: Buffer; focus: string | undefined }[] = []

  function client(role: 'main' | 'fallback', answers: Answer[]): ModelClient {
    const model = queueModel(answers)
    return {
      call(request, signal) {
        // Capture the live Buffer before structuredClone turns it into a Uint8Array.
        const images = request.messages.filter((message) => 'images' in message && message.images?.length)
        order.push(`${role}:${images.length ? 'image' : 'text'}`)
        requests.push({ ...request, messages: request.messages.map((message) => ({ ...message })) })
        return model.call(request, signal)
      }
    }
  }

  const watcher: MediaWatcher = {
    async watch(file, _signal, focus) {
      order.push('watch')
      watches.push({ contentType: file.contentType, data: file.data, focus })
      if (options.watcherFails) throw new ModelError('rate_limit', 'watch unavailable')
      return {
        reading: { description: file.contentType === 'video/mp4' ? 'A cap falls.' : evidence },
        usage: { inputTokens: 30, outputTokens: 10, cachedTokens: 0 },
        costUsd: 0,
        model: 'fake-watcher'
      }
    }
  }

  const { app, gateway, logs, chatId } = await startApp(client('main', options.main ?? [answer]), {
    character: 'example',
    fallback: client('fallback', options.fallback ?? [answer]),
    config(config) {
      config.media.gatewayDirs = [{ host, container: cache }]
      config.llm.main.imageInput = options.mainVision ?? true
      config.llm.fallback.imageInput = options.fallbackVision ?? true
      if (options.implicitAnthropic) {
        config.llm.main.provider = 'anthropic'
        delete config.llm.main.imageInput
      }
      config.llm.maxRetries = options.retries ?? 0
    },
    mediaWatcher: options.noWatcher ? undefined : watcher
  })

  const rows = (sql: string) => app.storage.read((db) => db.prepare(sql).all())
  let deliveries = 0
  async function send(message: GatewayMessage, text: string, expected: string[]) {
    const reply = await gateway.send(message)
    expect(order).toEqual(expected)
    expect(reply).toMatchObject({ status: 'delivered', attempts: 1, bubbles: [reply.content], media: [] })
    expect(reply.content.split('\n\n_🛠️')[0]).toBe(text)
    deliveries++
    expect(rows('SELECT state FROM turn')).toEqual(Array(deliveries).fill({ state: 'delivered' }))
    expect(rows("SELECT id FROM session_message WHERE role = 'assistant'")).toHaveLength(deliveries)

    const calls = expected.filter((step) => step !== 'watch')
    requests.forEach((request, index) => {
      if (calls[index]?.endsWith(':image')) {
        const user = request.messages.findLast((message) => message.role === 'user')
        expect(user?.content).toContain(question)
        expect(request.messages.filter((message) => 'images' in message)).toEqual([user])
        expect(user?.images).toEqual([{ contentType: 'image/png', data: png }])
        expect(Buffer.isBuffer(user?.images?.[0]?.data)).toBe(true)
      } else {
        expect(request.messages.some((message) => 'images' in message)).toBe(false)
        checkPrivate(request)
      }
    })
    for (const watch of watches) {
      if (watch.contentType === 'video/mp4') continue
      expect(watch).toEqual({ contentType: 'image/png', data: png, focus: expect.stringContaining(question) })
    }
    const tables = [
      'session_message',
      'inbound_message',
      'turn',
      'model_call',
      'tool_call',
      'failure',
      'failure_diagnostics',
      'memory_job',
      'memory_item',
      'memory_embedding',
      'memory_event'
    ]
    for (const table of tables) {
      checkPrivate(rows(`SELECT * FROM ${table}`))
    }
    checkPrivate(logs)
    return reply.content
  }
  return { send, requests, watches, rows, app, chatId, cache }
}

describe('native vision on the reply route', () => {
  it('uses an explicit main image route without a watcher at normal or deep effort', async () => {
    const { send, rows } = await start({ noWatcher: true, fallbackVision: false })
    await send(photo, 'On the left.', ['main:image'])
    expect(rows('SELECT effort_route FROM turn')).toEqual([{ effort_route: expect.stringMatching(/^(normal|deep)$/) }])
  })

  it('uses an explicit fallback for a quoted picture without a watcher', async () => {
    const { send } = await start({ noWatcher: true, mainVision: false })
    await send({ ...photo, quote: { id: 'earlier', text: 'Check the shelves' } }, 'On the left.', ['fallback:image'])
  })

  it('reads a linked photo through the explicit fallback without a watcher', async ({ onTestFinished }) => {
    const url = 'https://www.threads.com/@example/post/P1'
    const imageUrl = 'https://img.example/cap.png'
    const lookup = vi.spyOn(SocialPostViewer.prototype, 'lookup').mockImplementation(async (target) => ({
      status: 'found' as const,
      missing: [],
      post: {
        target,
        platform: target.platform,
        id: 'P1',
        canonicalUrl: url,
        authorHandle: 'example',
        authorName: 'Example',
        createdAt: null,
        text: 'Check the shelves',
        quotedText: '',
        quotedAuthorHandle: '',
        photoCount: 1,
        videoCount: 0,
        imageUrl,
        photoUrls: [imageUrl],
        thread: [],
        externalTitle: '',
        replyCount: null,
        durationSec: null,
        video: null
      }
    }))
    const download = vi.fn(async (_url: string) => ({ data: png, contentType: 'image/png' }))
    const page = vi.spyOn(ports, 'createFetchPagePort').mockReturnValue({
      read: async () => ({ title: '', text: '' }),
      download
    })
    onTestFinished(() => {
      page.mockRestore()
      lookup.mockRestore()
    })
    const { send } = await start({ noWatcher: true, mainVision: false })
    await send(msg('linked', `${question} ${url}`), 'On the left.', ['fallback:image'])
    expect(download.mock.calls.map(([source]) => source)).toEqual([imageUrl])
  })

  it('reports a failed native-only read without inventing evidence', async () => {
    const { send, requests } = await start({
      noWatcher: true,
      fallbackVision: false,
      main: [new ModelError('transient', 'unavailable'), unable]
    })
    const reply = await send(photo, 'I could not see the picture.', ['main:image', 'main:text'])
    expect(reply).not.toContain('looked at an image')
    const text = requests[1]!
    expect(text.messages.at(-1)?.content).toContain('could not be read')
    expect(JSON.stringify(text)).not.toContain(evidence)
    expect(context(text)).not.toContain('<media untrusted')
  })

  it('keeps implicit Anthropic vision off without a watcher', async () => {
    const { send } = await start({ noWatcher: true, implicitAnthropic: true, fallbackVision: false, main: [unable] })
    await send(photo, 'I could not see the picture.', ['main:text'])
  })

  it('answers a quoted picture once and leaves its pixels out of the next turn', async () => {
    const { send, requests } = await start({ main: [answer, { text: 'Example: Sure.' }] })
    await send({ ...photo, quote: { id: 'earlier', text: 'Check the shelves' } }, 'On the left.', ['main:image'])
    expect(requests[0]!.messages.some((message) => message.content.includes('Check the shelves'))).toBe(true)
    await send(msg('next', 'Thanks!'), 'Sure.', ['main:image', 'main:text'])
    expect(requests[1]!.messages.at(-1)?.content).toContain('Thanks!')
  })

  it('skips a text-only main route', async () => {
    const { send } = await start({ mainVision: false })
    await send(photo, 'On the left.', ['fallback:image'])
  })

  it('switches to the capable fallback on main authentication failure', async () => {
    const { send } = await start({ main: [new ModelError('auth', 'main unavailable')] })
    await send(photo, 'On the left.', ['main:image', 'fallback:image'])
  })

  it('uses focused evidence once after both native requests fail', async () => {
    const { send, requests } = await start({
      main: [new ModelError('transient', 'temporary failure'), answer],
      fallback: [new ModelError('malformed', 'empty response')]
    })
    await send(photo, 'On the left.', ['main:image', 'fallback:image', 'watch', 'main:text'])
    expect(requests[2]!.messages.at(-1)?.content).toContain(evidence)
  })

  it('reports unreadable pixels after all three routes fail without repeating a read', async () => {
    const { send, requests } = await start({
      main: [new ModelError('transient', 'unavailable'), unable],
      fallback: [new ModelError('transient', 'unavailable')],
      watcherFails: true
    })
    const reply = await send(photo, 'I could not see the picture.', [
      'main:image',
      'fallback:image',
      'watch',
      'main:text'
    ])
    expect(reply).not.toContain('looked at an image')
    expect(requests[2]!.messages.at(-1)?.content).toContain('could not be read')
  })

  it('focuses the watcher on the question when neither route accepts images', async () => {
    const { send, requests } = await start({ mainVision: false, fallbackVision: false })
    await send(photo, 'On the left.', ['watch', 'main:text'])
    expect(context(requests[0]!)).toContain(evidence)
  })

  it('explicitly acknowledges the missing read when the only reader fails', async () => {
    const { send, requests } = await start({
      mainVision: false,
      fallbackVision: false,
      watcherFails: true,
      main: [unable]
    })
    const reply = await send(photo, 'I could not see the picture.', ['watch', 'main:text'])
    expect(reply).not.toContain('looked at an image')
    expect(context(requests[0]!)).toContain('<media-unreadable>')
    expect(context(requests[0]!)).not.toContain('<media untrusted')
  })

  it.each([
    { mode: 'disabled', noWatcher: false },
    { mode: 'rejected', noWatcher: false },
    { mode: 'disabled', noWatcher: true },
    { mode: 'rejected', noWatcher: true },
    { mode: 'unsupported', noWatcher: true },
    { mode: 'oversized', noWatcher: true }
  ])('sends no pixels for $mode media (noWatcher=$noWatcher)', async ({ mode, noWatcher }) => {
    const { send, app, chatId, cache } = await start({ noWatcher, main: [unable] })
    if (mode === 'oversized') truncateSync(join(cache, 'cap.png'), DEFAULT_MEDIA_LIMITS.maxBytes + 1)
    if (mode === 'disabled') {
      setSetting(app.storage, { level: 'chat', scope: chatId, key: 'features.media', value: false, actor: 'test' })
    }
    const message = { ...photo }
    if (mode === 'rejected') message.media = [{ kind: 'image', path: '/synthetic/outside/cap.png' }]
    if (mode === 'unsupported') message.media = [{ kind: 'video', path: `${host}/clip.mp4` }]
    const reply = await send(message, 'I could not see the picture.', ['main:text'])
    expect(reply).not.toContain('looked at an image')
  })

  it('keeps video on the dedicated watcher', async () => {
    const { send, requests, watches } = await start({ main: [{ text: 'Example: It fell.' }] })
    await send({ ...msg('clip', 'What happened?'), media: [{ kind: 'video', path: `${host}/clip.mp4` }] }, 'It fell.', [
      'watch',
      'main:text'
    ])
    expect(watches[0]).toMatchObject({ contentType: 'video/mp4', data: video })
    expect(context(requests[0]!)).toContain('A cap falls.')
  })

  it('retries the reply with the completed recall result and runs recall only once', async () => {
    const { send, requests, rows } = await start({
      retries: 1,
      fallback: [answer],
      main: [
        { toolCalls: [{ id: 'lookup', name: 'recall', args: { query: 'green cap' } }] },
        new ModelError('transient', 'reply interrupted')
      ]
    })
    await send(photo, 'On the left.', ['main:image', 'main:image', 'fallback:image'])
    const result = requests[1]!.messages.filter((message) => message.role === 'tool')
    expect(result).toMatchObject([{ name: 'recall', toolCallId: 'lookup' }])
    expect(requests[2]!.messages.filter((message) => message.role === 'tool')).toEqual(result)
    expect(rows('SELECT tool, outcome FROM tool_call')).toEqual([{ tool: 'recall', outcome: 'ok' }])
  })
})
