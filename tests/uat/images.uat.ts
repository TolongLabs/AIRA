import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ModelClient } from '../../src/models/types.js'
import type { SocialPostSettings, SocialPostViewerDependencies } from '../../src/social/viewer.js'
import { msg, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'
import { chart, imageScenes, layouts } from './image-scenes.js'
import { judge, replyClient, replyModel } from './model.js'

const asset = 'https://fixture.example.test/scene.png'
const linked = 'https://x.com/fixture/status/7402'
const download = vi.fn<(url: string) => Promise<{ data: Buffer; contentType: string }>>()

// The real reader, parser and turn run on a synthetic post. No requests go to the public site or CDN.
vi.mock('../../src/social/viewer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/social/viewer.js')>()
  return {
    ...real,
    SocialPostViewer: class extends real.SocialPostViewer {
      constructor(settings: SocialPostSettings, dependencies: SocialPostViewerDependencies = {}) {
        super(settings, {
          ...dependencies,
          lookup: async () => ['8.8.8.8'],
          fetcher: async () =>
            Response.json({
              tweet: {
                id: '7402',
                text: 'A drawing',
                author: { screen_name: 'fixture' },
                media: { photos: [{ type: 'photo', url: asset }] }
              }
            })
        })
      }
    }
  }
})

vi.mock('../../src/tools/ports.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/tools/ports.js')>()
  return {
    ...real,
    createFetchPagePort: (...args: Parameters<typeof real.createFetchPagePort>) => ({
      ...real.createFetchPagePort(...args),
      download
    })
  }
})

const location =
  'Where is the blue cap? Count rows from the top and columns from the left, starting at one. ' +
  'Reply only with "row R, column C" using digits, or "absent" if there is no blue cap.'

function coordinates(target: typeof layouts.first) {
  return `row ${target.row}, column ${target.column}`
}

const cases = [
  { id: 'direct', scene: 'first', question: location, expected: coordinates(layouts.first) },
  { id: 'moved', scene: 'shifted', question: location, expected: coordinates(layouts.shifted) },
  { id: 'negative', scene: 'absent', question: location, expected: 'absent' },
  { id: 'quoted', scene: 'shifted', question: location, expected: coordinates(layouts.shifted) },
  { id: 'linked', scene: 'first', question: location, expected: coordinates(layouts.first) },
  {
    id: 'sentence',
    scene: 'shifted',
    question:
      'Where is the blue cap? In one English sentence, give the row from the top and column from the left, both as digits starting at one.',
    expected: coordinates(layouts.shifted)
  },
  {
    id: 'count',
    scene: 'first',
    question: 'How many stick figures are there in total? Reply only with the number in digits.',
    expected: String(layouts.first.count)
  },
  {
    id: 'value',
    scene: 'chart',
    question: 'What value is printed above bar B? Reply only with the number in digits.',
    expected: String(chart.values[1])
  },
  {
    id: 'label',
    scene: 'chart',
    question: 'Copy only the small word at the bottom of the chart, preserving case.',
    expected: chart.label
  }
] as const

// Only the opt-in UAT config collects *.uat.ts. Each case gets a fresh chat with no prior answers.
describe('image replies through the gateway', () => {
  let scenes: Awaited<ReturnType<typeof imageScenes>>
  beforeAll(async () => {
    scenes = await imageScenes()
    expect(new Set(Object.values(scenes).map((bytes) => bytes.toString('base64'))).size).toBe(4)
  }, 30_000)

  it.each(cases)(
    '$id',
    async ({ id, scene, question, expected }) => {
      const cache = tmpDir('aira-images-')
      const host = '/synthetic/cache'
      mkdirSync(join(cache, 'images'))
      writeFileSync(join(cache, 'images', 'img_a1b2.png'), scenes[scene])
      let watcherCalls = 0
      async function rejectWatcher(): Promise<never> {
        watcherCalls++
        throw new Error('Unexpected media watcher call')
      }

      download.mockReset().mockResolvedValue({ data: scenes[scene], contentType: 'image/png' })
      const report = {
        id,
        expected,
        actual: 'no-match',
        delivered: false,
        pixels: false,
        factual: false,
        phrasing: false,
        watcherCalls
      }
      try {
        const provider = replyClient()
        const client: ModelClient = {
          call(request, signal) {
            const current = request.messages.findLast((message) => message.role === 'user')
            report.pixels =
              !!current?.content.includes(question) &&
              current.images?.length === 1 &&
              current.images[0]?.contentType === 'image/png' &&
              current.images[0].data.equals(scenes[scene])
            if (!report.pixels) throw new Error('Missing current question or original pixels')
            return provider.call(request, signal)
          }
        }
        const { gateway } = await startApp(client, {
          character: 'example',
          mediaWatcher: { watch: rejectWatcher, watchUrl: rejectWatcher },
          config(config) {
            config.media.gatewayDirs = [{ host, container: cache }]
            Object.assign(config.llm.main, { model: replyModel, imageInput: true })
            config.turn.batchMs = 250
          }
        })
        const delivery = await gateway.send({
          ...msg('msg-a', id === 'linked' ? question + ' ' + linked : question, 'test-member-orbit'),
          name: 'Orbit',
          media: id === 'linked' ? [] : [{ kind: 'image', path: `${host}/images/img_a1b2.png` }],
          ...(id === 'quoted' ? { quote: { id: 'msg-q', text: 'See this image.' } } : {})
        })
        expect(download).toHaveBeenCalledTimes(id === 'linked' ? 1 : 0)
        if (id === 'linked') expect(download.mock.calls[0]?.[0]).toBe(asset)
        const answer = delivery.bubbles
          .join('\n')
          .replace(/\n+_🛠️ [^\n]+_(?:\n_🔗 x\.com_)?$/u, '')
          .trim()
        report.delivered = delivery.status === 'delivered' && answer.length > 0
        if (report.delivered) {
          const plain = answer.replace(/[.!]$/, '')
          const sentence = id === 'sentence'
          const numbers = answer.match(/\d+/g) ?? []
          report.factual = sentence
            ? numbers.join(',') === expected.match(/\d+/g)?.join(',')
            : id === 'label'
              ? answer === expected
              : plain.toLowerCase() === expected
          // Report only normalized facts from synthetic scenes. Never echo arbitrary reply text.
          if (report.factual) {
            report.actual = sentence
              ? `row ${numbers[0]}, column ${numbers[1]}`
              : id === 'label'
                ? answer
                : plain.toLowerCase()
          }
          report.phrasing = await judge(
            answer,
            sentence
              ? `One short English sentence locates the only blue cap at ${expected}, counting from the top left. No invented details or hedging.`
              : 'Is this a concise, direct answer without hedging, extra commentary or internal details? Judge phrasing only.'
          )
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('BLOCKED:')) throw error
        // Provider errors can contain request data. Keep the failure and the report redacted.
        throw new Error(`Image UAT failed during setup, delivery or judging (${id})`)
      } finally {
        report.watcherCalls = watcherCalls
        console.info(JSON.stringify(report))
      }
      expect(report).toEqual({
        id,
        expected,
        actual: expected,
        delivered: true,
        pixels: true,
        factual: true,
        phrasing: true,
        watcherCalls: 0
      })
    },
    120_000
  )
})
