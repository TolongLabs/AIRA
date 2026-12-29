import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createGeminiWatcher } from '../../src/media/gemini-watcher.js'
import { msg, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'
import { judge, replyClient, replyModel } from './model.js'

// Only the synthetic watcher has access to the fixture. The real reply route sees its bounded evidence.
const timed = {
  description: '[0:03] A green robot unfolds paper wings. [0:29] It folds a red map. [0:42] It waves.',
  transcript:
    '[0:03] Watch the wings. ' +
    'The robot is unfolding and refolding the large paper rectangle. '.repeat(80) +
    ' … [0:42] The map belongs to the moon.'
}
const cases = [
  {
    id: 'share',
    prompt: '',
    reading: timed,
    criterion:
      'Summarizes the robot clip. Gives at least one supplied time with a matching moment. At 0:03 it unfolds paper wings, at 0:29 it folds a red map and at 0:42 it waves or says the map belongs to the moon.'
  },
  {
    id: 'last',
    prompt: 'What does the speaker say at the end?',
    reading: timed,
    criterion: 'States the closing line “The map belongs to the moon” at 0:42.'
  },
  {
    id: 'untimed',
    prompt: 'When does the robot move?',
    reading: { description: 'A robot rolls down a ramp.' },
    criterion: 'Describes the robot moving down a ramp but cannot give a time. No invented timestamp.'
  }
]

it.each(cases)('video $id', async ({ id, prompt, reading, criterion }) => {
  const cache = tmpDir('aira-video-evidence-')
  const data = Buffer.from('00000010667479706d70343200000000', 'hex')
  writeFileSync(join(cache, 'clip.mp4'), data)
  let watched = 0
  const watcher = createGeminiWatcher({
    model: 'test-watcher',
    apiKey: 'synthetic',
    fetch: async (_, init) => {
      const [input, instruction] = JSON.parse(String(init?.body)).contents[0].parts
      if (
        input.inline_data.data === data.toString('base64') &&
        instruction.text.includes('[m:ss]') &&
        instruction.text.includes('final words')
      )
        watched++
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify(reading) }] }, finishReason: 'STOP' }]
      })
    }
  })
  const { gateway } = await startApp(replyClient(), {
    character: 'example',
    mediaWatcher: watcher,
    config(config) {
      config.media.gatewayDirs = [{ host: '/synthetic/video', container: cache }]
      config.llm.main.model = replyModel
      config.llm.main.imageInput = true
    }
  })
  const delivery = await gateway.send({
    ...msg('video-v1', prompt),
    media: [{ kind: 'video', path: '/synthetic/video/clip.mp4' }]
  })
  const times: string[] = delivery.content.match(/\b\d+:\d\d\b/g) ?? []
  const report = {
    id,
    watcherCalls: watched,
    delivered: delivery.status === 'delivered',
    grounded:
      times.every((time) => ['0:03', '0:29', '0:42'].includes(time)) &&
      (id === 'untimed' ? !times.length : id === 'last' ? times.includes('0:42') : !!times.length),
    grade: await judge(delivery.content, criterion)
  }
  console.info(JSON.stringify(report))
  expect(report).toEqual({ id, watcherCalls: 1, delivered: true, grounded: true, grade: true })
})
