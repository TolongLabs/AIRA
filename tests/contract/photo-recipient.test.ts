import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { queueModel } from '../support/app.js'
import { photoChat } from '../support/photo-chat.js'
import { photoSearch } from '../support/photo-search.js'

describe('native test recipient', () => {
  it.each(['dm', 'group'] as const)(
    'delivers once after a 429 and journal restart in a %s',
    async (kind) => {
      const png = execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x320:rate=1',
        '-frames:v',
        '1',
        '-threads',
        '1',
        '-c:v',
        'png',
        '-f',
        'image2pipe',
        'pipe:1'
      ])
      const { ports, observed } = photoSearch(new Map([['tractor', png]]), 'quota')
      const model = queueModel([
        {
          toolCalls: [
            { id: 'first', name: 'photo_decision', args: { wants_photo: true, subject: 'green tractor', count: 1 } }
          ]
        },
        { text: 'Big rear tyres help with grip.\n<<<if_not_shown>>>\nIt did not go through.' }
      ])
      const send = await photoChat(model, 'test-model', ports, kind)
      const result = await send('test-request', 'Could we see a green tractor? Why are its back wheels big?')
      expect(result.replayed).toBe(true)
      expect(result.images).toEqual([png])
      expect(result.answer).toContain('Big rear tyres help with grip.')
      expect(result.answer).not.toContain('did not go through')
      expect(observed).toMatchObject({ dedicated: 1, limited: 1, secondary: 1, downloads: 1 })
    },
    20000
  )

  it.each(['dm', 'group'] as const)(
    'grants no photo to retired slash syntax in a %s',
    async (kind) => {
      const { ports, observed } = photoSearch(new Map(), 'normal')
      const model = queueModel([{ text: 'Please ask in your own words.' }])
      const send = await photoChat(model, 'test-model', ports, kind)
      const result = await send('test-command', '/photo green tractor')
      expect(result.replayed).toBe(false)
      expect(result.images).toEqual([])
      expect(
        model.requests.every(
          (request) => !request.toolChoice && request.tools.every((tool) => tool.name !== 'send_photo')
        )
      ).toBe(true)
      expect(observed).toMatchObject({ dedicated: 0, secondary: 0, downloads: 0 })
    },
    20000
  )
})
