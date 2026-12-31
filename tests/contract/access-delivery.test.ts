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

  it('refuses a claim at another epoch than the one the delivery was made under', async () => {
    const f = await accessFlow(queueModel([{ text: 'reply one' }]))
    await f.link()
    await f.emit([f.message('first')])
    await f.approve()
    let claim: { answer?: unknown } | undefined
    f.faults.before = async (action) => {
      if (action !== 'claim') return
      const entry = f.asked.at(-1)!
      claim = entry
      const body = entry.body as { epoch: number }
      // A new form of the open grant raises its epoch, and the claim names the new one.
      await f.emit([f.message('second form', { alt: '12345678@lid' })])
      await until(() =>
        expect(f.rows<{ epoch: number }>('SELECT epoch FROM access_scope')[0]!.epoch).toBeGreaterThan(body.epoch)
      )
      body.epoch = f.rows<{ epoch: number }>('SELECT epoch FROM access_scope')[0]!.epoch
    }
    await f.emit([f.message('question')])
    await until(() => expect(claim).toBeDefined())
    await sleep(1000)
    expect(claim!.answer).toBeUndefined()
    expect(f.rows('SELECT state FROM standalone_delivery')).toEqual([{ state: 'pending' }])
  }, 60_000)
})
