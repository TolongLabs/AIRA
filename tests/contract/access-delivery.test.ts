import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { accessFlow, sleep, until } from '../fixtures/whatsapp-runtime/access.js'
import { queueModel } from '../support/app.js'

// One send for one reply (docs/trd/access-requests.md#turns-and-delivery).

describe('managed access delivery', () => {
  it.each([
    ['claim', 0],
    ['send drop', 1],
    ['send error', 1],
    ['ack', 1]
  ])(
    'never sends twice when the %s answer is lost',
    async (lost, count) => {
      const f = await accessFlow(queueModel([{ text: 'reply one' }]))
      await f.link()
      await f.emit([f.message('first')])
      await f.approve()
      if (lost.startsWith('send')) writeFileSync(join(f.control, 'send'), lost.slice(5))
      else f.faults.lose = lost
      const next = f.message('question')
      await f.emit([next])
      await until(() => expect(f.asked.some((a) => a.path === 'claim')).toBe(true))
      await sleep(500)
      await f.emit([next])
      await sleep(500)
      expect(f.sent()).toHaveLength(count)
      expect(f.asked.filter((a) => a.path === 'claim')).toHaveLength(1)
      expect(f.model.requests).toHaveLength(1)
      if (lost.startsWith('send'))
        expect(f.rows('SELECT state FROM standalone_delivery')).toEqual([{ state: 'unknown' }])
    },
    60_000
  )
})
