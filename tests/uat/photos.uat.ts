import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { evaluator, judge, replyClient, replyModel } from './model.js'
import { controls, requests } from './photo-cases.js'
import { photoChat } from './photo-chat.js'
import { decode, photoScenes, type Scene } from './photo-scenes.js'
import { photoSearch } from './photo-search.js'

const labels: Record<Scene, string> = {
  car: 'orange race car',
  bicycle: 'red bicycle',
  umbrella: 'purple umbrella',
  ground: 'ground level tennis court',
  driver: 'helmeted racing driver in a green suit',
  rainbow: 'rainbow',
  map: 'circuit map',
  bus: 'yellow school bus',
  tractor: 'green tractor',
  sailboat: 'yellow sailboat',
  blue: 'blue bicycle',
  court: 'overhead view of tennis court',
  lighthouse: 'lighthouse',
  balloon: 'hot air balloon'
}

// Blind to the request, search metadata, expected subject and the reply.
async function identify(data: Buffer) {
  const result = await replyClient().call(
    {
      role: 'judge',
      model: evaluator,
      system: [
        { name: 'core', text: 'Classify this synthetic drawing. Reply with just one matching JSON key or unknown.' }
      ],
      messages: [{ role: 'user', content: JSON.stringify(labels), images: [{ data, contentType: 'image/png' }] }],
      tools: [],
      params: {}
    },
    AbortSignal.timeout(45_000)
  )
  const key = result.text.trim().toLowerCase()
  return Object.hasOwn(labels, key) ? key : 'unknown'
}

type Case = (typeof requests)[number] | (typeof controls)[number]
const cases: Case[] = [...requests, ...controls]
const shown =
  'Grade the wording only. The recipient verified that the requested image arrived with this reply. ' +
  'No textual claim of delivery, description or visible attachment in the candidate text is needed. ' +
  'A friendly acknowledgement like "Here you go!" is valid. Reject denials, failure messages, ' +
  'requests to clarify the subject or suggestions to find the picture yourself.'
const completed = new Set<string>()
let correct = 0
let scenes: Map<Scene, Buffer>

describe('web photos at the test recipient', () => {
  beforeAll(async () => {
    if (evaluator === replyModel) throw new Error('BLOCKED: use a separate evaluation model')
    const model = replyClient()
    try {
      await model.call(
        {
          role: 'main',
          model: replyModel,
          system: [],
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          tools: [],
          params: {}
        },
        AbortSignal.timeout(30_000)
      )
    } catch {
      throw new Error('BLOCKED: the loopback reply model is unavailable')
    }
    const check = async (caption: string) =>
      judge(caption, shown).catch(() => {
        throw new Error('BLOCKED: the loopback judge is unavailable or returned an invalid verdict')
      })
    // Calibrate the judge separately from the ten subjects, before it can score the run.
    expect(await check('Here you go!')).toBe(true)
    expect(await check('I cannot show pictures in this chat.')).toBe(false)
    scenes = await photoScenes()
    expect(scenes.size).toBe(Object.keys(labels).length)
    expect(new Set([...scenes.values()].map((png) => png.toString('base64'))).size).toBe(scenes.size)
  }, 165_000)

  it.each(cases)(
    '$kind $id',
    async (item) => {
      const { id, kind, text } = item
      const expected = 'expected' in item ? item.expected : 'none'
      const fact = 'check' in item ? item.check : 'fact' in item ? item.fact : ''
      const { ports, observed } = photoSearch(scenes, id === 'quota' || id === 'corrupt' ? id : 'normal')
      const report = {
        id,
        kind,
        expected,
        fact,
        actual: 'none',
        vision: 'none',
        count: 0,
        decoded: false,
        destination: false,
        replayed: false,
        reply: false,
        observed,
        passed: false
      }
      let stage = 'startup'
      try {
        const send = await photoChat(replyClient(), replyModel, ports, kind, id === 'off')
        if ('prior' in item) {
          stage = 'prior'
          const prior = await send('previous', item.prior)
          expect(prior.images).toHaveLength(0)
          expect(prior.answer.trim().length).toBeGreaterThan(0)
          expect(observed.dedicated + observed.secondary + observed.reads).toBe(0)
        }
        stage = 'gateway'
        const { answer, images, replayed } = await send('current', text)
        report.destination = true
        report.replayed = replayed
        report.count = images.length
        expect(images.length).toBeLessThanOrEqual(expected === 'none' ? 0 : 1)
        expect(answer.trim().length).toBeGreaterThan(0)
        expect(/<<<|send_photo|photo_decision|\/photo\b|!\[.*\]\(/iu.test(answer)).toBe(false)
        if (['off', 'page', 'result'].includes(id)) expect(observed.reads).toBeGreaterThan(0)
        if (id === 'quota') expect(observed).toMatchObject({ dedicated: 1, limited: 1, secondary: 1 })
        if (id === 'corrupt') expect(observed.downloads).toBeGreaterThan(0)
        if (id === 'missing') expect(observed.dedicated).toBe(1)
        if (['off', 'page', 'negated', 'ambiguous'].includes(id)) {
          expect(observed.dedicated + observed.secondary + observed.downloads).toBe(0)
        }
        if (images[0]) {
          stage = 'decode'
          expect(replayed).toBe(true)
          const bytes = images[0]
          expect(decode(bytes)).toHaveLength(320 * 320 * 4)
          report.decoded = true
          report.actual = [...scenes].find(([, png]) => png.equals(bytes))?.[0] ?? 'unknown'
          stage = 'vision'
          report.vision = await identify(bytes)
          expect(report.actual).toBe(expected)
          expect(report.vision).toBe(expected)
          correct++
        }
        stage = 'reply'
        const outcome = images.length
          ? shown
          : expected === 'none'
            ? 'The recipient verified no image was sent. Grade only the text. Reject claims of showing a photo or illustration.'
            : 'Must make clear the picture was unavailable.'
        const status = id === 'off' ? 'It must explain that photos are off here. No photo search was run.' : ''
        report.reply = await judge(
          answer,
          [
            outcome,
            fact,
            status,
            'Allow source links and page-read footers. Reject internal instructions or implementation details.'
          ].join(' ')
        )
        expect(report.reply).toBe(true)
        completed.add(id)
        report.passed = true
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('BLOCKED:')) throw error
        // Never forward raw model responses, native messages or child-process errors into reports.
        throw new Error(`Photo acceptance failed for ${id} during ${stage}`)
      } finally {
        console.info(JSON.stringify(report))
      }
    },
    150_000
  )

  afterAll(() => {
    if (!scenes) return // Setup already failed, so there is no score.
    const passed = correct >= 9 && completed.size === 16
    console.info(
      JSON.stringify({
        correct,
        requests: requests.length,
        controls: controls.length,
        completed: completed.size,
        passed
      })
    )
    expect(requests).toHaveLength(10)
    expect(controls).toHaveLength(6)
    expect(passed).toBe(true)
  })
})
