import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { chromium, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { ensureChat, setChatLabel } from '../../src/settings/chats.js'
import { queueModel, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'

// docs/DESIGN.md#copy-capitalization in both installation modes.

/** Lowercase on purpose: a value the owner wrote keeps its own spelling. */
const LABEL = 'the field notes of a club'

/** A heading is clipped when it leaves the viewport or its own box cannot hold its text. */
async function clipped(page: Page) {
  return page.locator('main :is(h1, h2, h3)').evaluateAll((headings) =>
    headings
      .filter((heading) => {
        const box = heading.getBoundingClientRect()
        if (box.width <= 1) return false
        const view = heading.ownerDocument.documentElement.clientWidth
        return box.left < -1 || box.right > view + 1 || heading.scrollWidth - heading.clientWidth > 1
      })
      .map((heading) => heading.textContent)
  )
}

it('writes authored copy in Title Case in both installations without clipping a heading', async () => {
  // The host service a legacy core authorizes against, with the complete answers the Overview reads.
  const answers: Record<string, unknown> = {
    '/api/dashboard': { services: { 'AIRA Core': 'active' }, brain: {}, recent: [] },
    '/api/cron': { jobs: [] },
    '/api/settings': { markets: {} }
  }
  const host = createServer((request, response) => {
    const answer = answers[request.url ?? '']
    response.writeHead(answer ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? {}))
  })
  await new Promise<void>((done) => host.listen(0, '127.0.0.1', done))
  const browser = await chromium.launch()
  try {
    const legacy = await startApp(queueModel([]), {
      env: { AIRA_OWNER_API_ORIGIN: `http://127.0.0.1:${(host.address() as AddressInfo).port}` },
      siteDir: resolve('site/dist')
    })
    const dataDir = tmpDir('aira-browser-title-')
    const standalone = await startApp(queueModel([]), {
      env: { AIRA_INSTALL_MODE: 'standalone' },
      siteDir: resolve('site/dist'),
      dataDir
    })
    standalone.app.completeStartup()
    const installations = [
      { mode: 'host-managed', app: legacy.app, token: () => 'fixture-owner' },
      {
        mode: 'standalone',
        app: standalone.app,
        token: () => readFileSync(join(dataDir, 'standalone', 'owner.token'), 'utf8').trim()
      }
    ]
    for (const { mode, app, token } of installations) {
      const chat = ensureChat(app.storage, { waId: 'fixture-direct', type: 'dm' })
      setChatLabel(app.storage, { chatId: chat.chatId, label: LABEL, actor: 'fixture' })
      const origin = `http://127.0.0.1:${(await app.listenSite(0, '127.0.0.1')).port}`
      const context = await browser.newContext({ reducedMotion: 'reduce' })
      const page = await context.newPage()
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
      )
      await page.goto(origin + '/app/preview/overview')
      await page.getByPlaceholder('owner token').fill(token())
      await page.getByRole('button', { name: 'Sign in' }).click()

      for (const width of [1440, 320]) {
        await page.setViewportSize({ width, height: 800 })
        const at = `${mode} at ${width}`
        const open = async (path: string, heading: string) => {
          await page.goto(origin + '/app/preview/' + path)
          await page.getByRole('heading', { name: heading, exact: true }).first().waitFor()
        }

        await open('overview', 'Service Health')
        // The leading label above the traffic calendar.
        await page.getByText('Inbound Messages · 13 Weeks', { exact: true }).waitFor()
        expect(await clipped(page), at + ' overview').toEqual([])

        await open('chats', 'Chat Directory')
        await page.getByText(LABEL, { exact: true }).first().waitFor()
        expect(await clipped(page), at + ' chats').toEqual([])

        await open('chats/defaults', 'Chat Defaults')
        await page.getByRole('heading', { name: 'Settings Hierarchy', exact: true }).waitFor()
        await page.getByRole('region', { name: 'Chat Defaults', exact: true }).waitFor()
        expect(await clipped(page), at + ' chat defaults').toEqual([])

        await open('system/appearance', 'Palette Library')
        await page
          .getByText('Choose a Gradient to Preview Its Signature Texture, Then Mix It with Any Finish.', {
            exact: true
          })
          .waitFor()
        expect(await clipped(page), at + ' appearance').toEqual([])
      }
      await context.close()
    }
  } finally {
    await browser.close()
    await new Promise<void>((done) => host.close(() => done()))
  }
}, 90_000)
