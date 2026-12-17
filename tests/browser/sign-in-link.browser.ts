import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { expect, it, vi } from 'vitest'
import { ensureChat } from '../../src/settings/chats.js'
import { queueModel, startApp } from '../support/app.js'

// The sign-in link printed by `aira login` (docs/trd/site.md#owner-sign-in).
vi.setConfig({ testTimeout: 90_000 })

// `aira login` prints `<site>/app/#token=…`, which both dashboard entries serve.
it.each(['dashboard', 'classic'])(
  'signs in from the printed link with the %s entry, strips the token and never asks for it',
  async (entry) => {
    const seen: string[] = []
    let authorized = 0
    const host = createServer((request, response) => {
      seen.push(String(request.url))
      if (request.headers['x-tolongai-token'] === 'fixture-owner') authorized += 1
      if (request.url === '/api/settings') {
        if (request.headers['x-tolongai-token'] !== 'fixture-owner') {
          response.writeHead(401).end()
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ markets: {} }))
        return
      }
      const fixture: Record<string, unknown> = {
        '/api/dashboard': { services: { Core: 'active' }, brain: {}, recent: [] },
        '/api/cron': { jobs: [] }
      }
      const value = fixture[request.url ?? '']
      response.writeHead(value ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(value ?? {}))
    })
    await new Promise<void>((done) => host.listen(0, '127.0.0.1', done))
    const address = host.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture listener')
    try {
      const { app } = await startApp(queueModel([]), {
        env: { AIRA_OWNER_API_ORIGIN: 'http://127.0.0.1:' + address.port, AIRA_DASHBOARD_ENTRY: entry },
        siteDir: resolve('site/dist')
      })
      ensureChat(app.storage, { waId: 'fixture-group', type: 'group' })
      const site = await app.listenSite(0, '127.0.0.1')
      const origin = 'http://127.0.0.1:' + site.port
      const browser = await chromium.launch()
      try {
        const page = await browser.newPage()
        const sent: string[] = []
        page.on('request', (request) => sent.push(request.url()))
        await page.goto(origin + '/app/#token=fixture-owner')
        await page.waitForFunction(() => localStorage.getItem('tolongai-token') === 'fixture-owner')
        // The page has loaded and asked the host for data with the stored token.
        await expect.poll(() => authorized, { timeout: 30_000 }).toBeGreaterThan(0)
        expect(await page.getByPlaceholder('owner token').count()).toBe(0)
        expect(new URL(page.url()).hash).toBe('')
        expect(await page.evaluate(() => localStorage.getItem('tolongai-token'))).toBe('fixture-owner')
        // The fragment never leaves the browser: no request URL carries the token.
        expect(sent.filter((url) => url.includes('fixture-owner'))).toEqual([])
        expect(seen.filter((url) => url.includes('fixture-owner'))).toEqual([])
      } finally {
        await browser.close()
      }
    } finally {
      host.closeAllConnections()
      await new Promise<void>((done) => host.close(() => done()))
    }
  }
)
