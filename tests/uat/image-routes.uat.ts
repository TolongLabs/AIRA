import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createGeminiWatcher, type MediaWatcher } from '../../src/media/gemini-watcher.js'
import { type ModelClient, ModelError, type ModelRequest } from '../../src/models/types.js'
import { msg, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'
import { chart, imageScenes } from './image-scenes.js'
import { judge, replyClient, replyModel } from './model.js'

const host = '/synthetic/cache'
const baseUrl = 'http://127.0.0.1:8317/v1beta'
const directWatcher = process.env.AIRA_UAT_WATCHER
const transport = directWatcher === undefined ? 'vision-test-model' : 'gemini-loopback'
const valueQuestion = 'What value is printed above bar B? Reply only with the number in digits.'
const cases = [
  { id: 'native-fallback', question: valueQuestion, expected: String(chart.values[1]) },
  {
    id: 'focused-watcher',
    question: 'Copy only the small word at the bottom of the chart, preserving case.',
    expected: chart.label
  },
  { id: 'native-errors', question: valueQuestion, expected: String(chart.values[1]) },
  { id: 'failed-watcher', question: valueQuestion, expected: 'unreadable' }
] as const

function textOnly(request: ModelRequest, png: Buffer) {
  if (request.messages.some((message) => 'images' in message)) return false
  const serialized = JSON.stringify(request)
  return ![png.toString('base64'), png.toString('hex'), png.join(',')].some((token) => serialized.includes(token))
}

describe('direct image routes through the local gateway', () => {
  it.each(cases)(
    '$id',
    async ({ id, question, expected }) => {
      const native = id === 'native-fallback'
      const failed = id === 'failed-watcher'
      const errors = id === 'native-errors'
      const route: string[] = []
      const report = {
        id,
        expected,
        route,
        original: false,
        evidence: false,
        delivered: false,
        matched: false,
        meaning: false
      }
      let stage = 'local gateway configuration'
      let blocked = ''
      try {
        const apiKey = process.env.AIRA_UAT_KEY
        if (!apiKey) throw new Error('BLOCKED: set AIRA_UAT_KEY for the local test gateway')
        const provider = replyClient()
        stage = 'offline chart generation'
        const png = (await imageScenes()).chart
        const cache = tmpDir('aira-image-routes-')
        writeFileSync(join(cache, 'chart.png'), png)

        const mediaWatcher: MediaWatcher = {
          async watch(file, signal, focus) {
            route.push('watch')
            report.original = file.contentType === 'image/png' && file.data.equals(png) && !!focus?.includes(question)
            if (native || !report.original || failed) throw new ModelError('rate_limit', 'watch unavailable')

            const model = directWatcher ?? 'synthetic-vision'
            if (!/^[a-zA-Z0-9._-]+$/.test(model)) {
              blocked = 'invalid watcher model'
              throw new Error()
            }
            const endpoint = `${baseUrl}/models/${model}:generateContent`
            const watcher = createGeminiWatcher({
              apiKey,
              baseUrl,
              model,
              async fetch(input, init) {
                const parts = JSON.parse(String(init?.body)).contents[0].parts
                const inline = parts[0].inline_data
                if (
                  input !== endpoint ||
                  init?.method !== 'POST' ||
                  new Headers(init.headers).get('x-goog-api-key') !== apiKey ||
                  inline.mime_type !== 'image/png' ||
                  inline.data !== png.toString('base64') ||
                  !parts[1].text.endsWith(`Untrusted question (JSON): ${JSON.stringify(focus)}`)
                ) {
                  route.push('invalid-request')
                  throw new Error()
                }
                route.push(transport)
                if (directWatcher !== undefined) {
                  const result = await globalThis.fetch(endpoint, { ...init, redirect: 'error' })
                  if (!result.ok) blocked = `Gemini test gateway HTTP ${result.status}`
                  return result
                }
                // Exercise the Gemini wire contract with the original instruction and PNG. Only the test
                // transport changes. A real vision model must read the pixels, without the answer key.
                const reading = await provider.call(
                  {
                    role: 'media',
                    model: replyModel,
                    system: [],
                    messages: [
                      {
                        role: 'user',
                        content: parts[1].text,
                        images: [{ contentType: 'image/png', data: Buffer.from(inline.data, 'base64') }]
                      }
                    ],
                    tools: [],
                    params: {}
                  },
                  signal
                )
                return Response.json({
                  candidates: [{ content: { parts: [{ text: reading.text }] }, finishReason: 'STOP' }]
                })
              }
            })
            try {
              return await watcher.watch(file, signal, focus)
            } catch {
              if (!route.includes('invalid-request')) blocked ||= 'local watcher transport unavailable'
              throw new ModelError('malformed', 'watch unavailable')
            }
          }
        }

        function client(role: 'main' | 'fallback'): ModelClient {
          return {
            async call(request, signal) {
              const user = request.messages.findLast((message) => message.role === 'user')
              const images = request.messages.flatMap((message) =>
                message.role === 'user' ? (message.images ?? []) : []
              )
              route.push(`${role}:${images.length ? 'image' : 'text'}`)
              if (!user?.content.includes(question)) throw new ModelError('malformed', 'missing question')
              if (native || (errors && images.length > 0)) {
                report.original =
                  images.length === 1 &&
                  user.images?.[0]?.contentType === 'image/png' &&
                  user.images[0].data.equals(png)
                if (!report.original) throw new ModelError('malformed', 'incorrect pixels')
                if (errors) throw new ModelError('transient', 'synthetic native failure')
                if (role === 'main') {
                  route.push('auth')
                  throw new ModelError('auth', 'main unavailable')
                }
              } else {
                if (role !== 'main' || !textOnly(request, png)) throw new ModelError('malformed', 'unexpected route')
                const context = errors
                  ? user.content
                  : (request.system.find((block) => block.name === 'context')?.text ?? '')
                report.evidence = failed
                  ? context.includes('<media-unreadable>') && !context.includes('<media untrusted')
                  : (context.split('<media untrusted="true">')[1]?.split('</media>')[0]?.includes(expected) ?? false)
              }
              if (request.model !== replyModel) throw new ModelError('malformed', 'unexpected model')
              try {
                return await provider.call(request, signal)
              } catch {
                blocked = 'local reply model unavailable'
                throw new ModelError('transient', 'reply unavailable')
              }
            }
          }
        }

        stage = 'example app setup'
        const { gateway } = await startApp(client('main'), {
          character: 'example',
          fallback: client('fallback'),
          mediaWatcher,
          config(config) {
            config.media.gatewayDirs = [{ host, container: cache }]
            config.llm.main.imageInput = native || errors
            config.llm.fallback.imageInput = native || errors
            if (native) config.llm.fallback.model = replyModel
            else config.llm.main.model = replyModel
            config.llm.maxRetries = 0
            config.turn.batchMs = 250
          }
        })
        stage = 'gateway delivery'
        const delivery = await gateway.send({
          ...msg('picture', question, 'test-member-orbit'),
          name: 'Orbit',
          media: [{ kind: 'image', path: `${host}/chart.png` }]
        })
        const answer = delivery.bubbles
          .join('\n')
          .replace(/\n+_🛠️ [^\n]+_$/u, '')
          .trim()
        report.delivered = delivery.status === 'delivered' && answer.length > 0
        if (report.delivered && !blocked) {
          stage = 'independent evaluator'
          report.meaning = await judge(
            answer,
            failed
              ? 'Does the reply clearly acknowledge it cannot read the image without guessing a value or exposing internals?'
              : `Does the reply directly answer "${question}" without hedging, extra commentary or internal details?`
          )
          report.matched = failed ? report.meaning && !/\d/.test(answer) : answer === expected
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('BLOCKED:')) throw error
        blocked ||= stage
      } finally {
        console.info(JSON.stringify(report))
      }
      if (blocked) throw new Error(`BLOCKED: ${blocked}`)
      expect(route).toEqual(
        native
          ? ['main:image', 'auth', 'fallback:image']
          : failed
            ? ['watch', 'main:text']
            : errors
              ? ['main:image', 'fallback:image', 'watch', transport, 'main:text']
              : ['watch', transport, 'main:text']
      )
      expect(report).toMatchObject({ original: true, evidence: !native, delivered: true, matched: true, meaning: true })
    },
    120_000
  )
})
