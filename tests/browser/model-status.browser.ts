import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { expect, it, vi } from 'vitest'
import { queueModel, startApp } from '../support/app.js'

// The Models tab status block (docs/trd/site.md#model-status), with the status answers stubbed in the browser.
vi.setConfig({ testTimeout: 90_000 })

it('never leaves a missing role checking, and keeps the earlier status under a failed first refresh', async () => {
  const host = createServer((request, response) => {
    if (request.headers['x-tolongai-token'] !== 'fixture-owner') {
      response.writeHead(401).end()
      return
    }
    const fixture: Record<string, unknown> = {
      '/api/settings': { markets: {} },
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
      env: { AIRA_OWNER_API_ORIGIN: 'http://127.0.0.1:' + address.port, AIRA_DASHBOARD_ENTRY: 'dashboard' },
      siteDir: resolve('site/dist')
    })
    const site = await app.listenSite(0, '127.0.0.1')
    const origin = 'http://127.0.0.1:' + site.port
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage()
      const now = new Date().toISOString()
      // Only the primary role: the fallback card must say it is not configured.
      const answer = {
        roles: [
          {
            role: 'main',
            model: 'fixture-main',
            check: { state: 'auth_failed', checkedAt: now },
            lastCall: { at: now, ok: false, failureKind: 'auth' }
          }
        ]
      }
      let refreshes = 0
      await page.route('**/owner-api/core/model-status**', async (route) => {
        const refresh = route.request().url().includes('refresh=1')
        if (refresh) refreshes += 1
        // The first forced refresh fails: the status shown before it must stay.
        if (refresh) return route.fulfill({ status: 500, body: '{}' })
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) })
      })
      await page.goto(origin + '/app/#token=fixture-owner')
      await page.waitForFunction(() => localStorage.getItem('tolongai-token') === 'fixture-owner')
      await page.goto(origin + '/system/settings#models')

      const primary = page.locator('.core-model', { hasText: 'Primary model' })
      const fallback = page.locator('.core-model', { hasText: 'Fallback model' })
      await primary.getByText('Key rejected', { exact: true }).waitFor()
      expect(await primary.getByText('Key rejected', { exact: true }).count()).toBe(1)
      expect(await primary.getByText(/failed \(key rejected\)/).count()).toBe(1)
      // The heading already says Not configured; the status block adds nothing and never keeps checking.
      expect(await fallback.getByText('Not configured', { exact: true }).count()).toBe(1)
      expect(await page.getByText('Checking…').count()).toBe(0)

      const button = page.getByRole('button', { name: 'Refresh status' })
      await button.click()
      await expect.poll(() => refreshes).toBe(1)
      await primary.getByText('Status unavailable', { exact: true }).waitFor()
      // The earlier status stays visible below the warning.
      expect(await primary.getByText('Key rejected', { exact: true }).count()).toBe(1)
    } finally {
      await browser.close()
    }
  } finally {
    host.closeAllConnections()
    await new Promise<void>((done) => host.close(() => done()))
  }
})
