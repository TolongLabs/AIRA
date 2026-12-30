import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'

it('ends a test cleanly while a fake answer is still on its way', async () => {
  const server = createServer((_, response) => response.end('<script>fetch("/late")</script>'))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const unhandled: unknown[] = []
  const note = (error: unknown) => void unhandled.push(error)
  process.on('unhandledRejection', note)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    let begun = () => {}
    const started = new Promise<void>((done) => (begun = done))
    let closed = () => {}
    const gone = new Promise<void>((done) => (closed = done))
    let ended = false
    await page.route('**/late', async (route) => {
      begun()
      await gone
      try {
        await route.fetch()
      } finally {
        ended = true
      }
    })
    await page.goto(origin)
    await started
    await browser.close()
    closed()
    await expect.poll(() => ended).toBe(true)
    await new Promise((done) => setTimeout(done, 200))
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', note)
    await browser.close()
    server.close()
  }
})
