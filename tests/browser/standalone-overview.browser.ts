import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { chromium, type Page } from 'playwright'
import { expect, it } from 'vitest'
import type { App } from '../../src/app.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { queueModel, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'

const destinations = ['Overview', 'Chats', 'Character Studio', 'Library', 'Automations', 'Markets', 'System']
const headings = ['Service Health', 'Chats', 'Routines', 'Library', 'Activity']
const phone = { width: 396, height: 704 }

/** The host service a legacy core authorizes against, reporting the same three units and nothing stored. */
async function fakeHost() {
  const fixtures: Record<string, unknown> = {
    '/api/dashboard': {
      services: { 'AIRA Core': 'active', 'Reply Model': 'inactive', 'WhatsApp Route': 'inactive' },
      brain: {},
      recent: []
    },
    '/api/cron': { jobs: [] },
    '/api/settings': { markets: {} }
  }
  const server = createServer((request, response) => {
    const value = fixtures[request.url ?? '']
    response.writeHead(value ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(value ?? {}))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

/** The same chats and inbound activity in both installations. */
function seed(app: App) {
  const chat = ensureChat(app.storage, { waId: 'fixture-direct', type: 'dm' })
  setChatStatus(app.storage, { chatId: chat.chatId, status: 'pending', actor: 'fixture' })
  app.storage.tx((db) => {
    const insert = db.prepare(
      "INSERT INTO inbound_message(chat_id,mid,sender_id,state,received_at,closed_at) VALUES(?,?,?,'dropped',?,?)"
    )
    for (let ago = 0; ago < 5; ago++) {
      const at = new Date(Date.now() - ago * 86400000).toISOString()
      insert.run(chat.chatId, 'fixture-in-' + ago, 's_fixture', at, at)
    }
  })
}

async function signIn(page: Page, origin: string, token: string) {
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  )
  await page.goto(origin + '/app/preview/overview')
  await page.getByPlaceholder('owner token').fill(token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByText('1 of 3 Online', { exact: true }).waitFor()
  await page.getByText('1 Active', { exact: true }).waitFor()
}

async function cards(page: Page) {
  await page.locator('.operations-board .workspace-loading').waitFor({ state: 'detached' })
  await page.evaluate('document.fonts.ready.then(() => true)')
  return Promise.all(
    (await page.locator('.operations-board > *').all()).map(async (card) => (await card.boundingBox())!)
  )
}

async function capture(page: Page, name: string) {
  const folder = process.env.AIRA_DASHBOARD_EVIDENCE_DIR
  if (!folder) return
  await mkdir(folder, { recursive: true })
  await page.screenshot({ path: resolve(folder, name + '.png'), animations: 'disabled' })
}

it('matches the host Overview and navigation, and keeps unsupported views off the host', async () => {
  const host = await fakeHost()
  const browser = await chromium.launch()
  try {
    const legacy = await startApp(queueModel([]), {
      env: { AIRA_OWNER_API_ORIGIN: host.origin },
      siteDir: resolve('site/dist')
    })
    const dataDir = tmpDir('aira-browser-matched-')
    const standalone = await startApp(queueModel([]), {
      env: { AIRA_INSTALL_MODE: 'standalone' },
      siteDir: resolve('site/dist'),
      dataDir
    })
    standalone.app.completeStartup()
    seed(legacy.app)
    seed(standalone.app)
    const origins = await Promise.all(
      [legacy, standalone].map(async ({ app }) => `http://127.0.0.1:${(await app.listenSite(0, '127.0.0.1')).port}`)
    )
    const tokens = ['fixture-owner', readFileSync(join(dataDir, 'standalone', 'owner.token'), 'utf8').trim()]
    const pages: Page[] = []
    const hostRequests: string[] = []
    for (const [index, origin] of origins.entries()) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
      const page = await context.newPage()
      if (index === 1)
        page.on('request', (request) => {
          const { pathname } = new URL(request.url())
          const hostRoute = pathname.startsWith('/owner-api/') && !pathname.startsWith('/owner-api/core/')
          if (hostRoute || pathname.startsWith('/api/')) hostRequests.push(pathname)
        })
      await signIn(page, origin, tokens[index]!)
      pages.push(page)
    }
    const [hostPage, page] = pages as [Page, Page]
    const strip = page.getByRole('region', { name: 'Setup', exact: true })
    await strip.waitFor()

    // The strip adds height above the cards and leaves their columns alone.
    for (const [index, box] of (await cards(page)).entries()) {
      const matched = (await cards(hostPage))[index]!
      expect(Math.abs(box.x - matched.x)).toBeLessThanOrEqual(2)
      expect(Math.abs(box.width - matched.width)).toBeLessThanOrEqual(2)
    }

    // Once the strip is gone the two boards are compared box for box.
    writeFileSync(
      join(dataDir, 'standalone', 'setup.json'),
      JSON.stringify({ schemaVersion: 1, state: 'complete', completedBy: 'owner', at: new Date().toISOString() })
    )
    for (const viewport of [{ width: 1440, height: 810 }, phone]) {
      const measured = []
      for (const [index, view] of [hostPage, page].entries()) {
        await view.setViewportSize(viewport)
        await view.reload()
        await view.getByText('1 of 3 Online', { exact: true }).waitFor()
        expect(await view.locator('.operations-board h2').allTextContents()).toEqual(headings)
        expect(await view.locator('aside nav a').allTextContents()).toEqual(destinations)
        measured.push(await cards(view))
        await capture(view, `matched-${index ? 'standalone' : 'host'}-${viewport.width}`)
      }
      expect(await strip.count()).toBe(0)
      const [expected, actual] = measured as [Awaited<ReturnType<typeof cards>>, Awaited<ReturnType<typeof cards>>]
      expect(actual).toHaveLength(expected.length)
      for (const [index, box] of actual.entries()) {
        // A phone card is as tall as its content: an unsupported card says less than a host card with a source.
        // Those two, and what follows them, can only be matched on their column.
        const sides =
          viewport !== phone || index < 2 ? (['x', 'y', 'width', 'height'] as const) : (['x', 'width'] as const)
        for (const side of sides)
          expect(
            Math.abs(box[side] - expected[index]![side]),
            `${headings[index]} ${side} at ${viewport.width}`
          ).toBeLessThanOrEqual(2)
        if (index) expect(box.y).toBeGreaterThanOrEqual(actual[index - 1]!.y)
      }
    }

    // The phone drawer, by keyboard.
    for (const view of [hostPage, page]) {
      const open = view.getByRole('button', { name: 'Open navigation' })
      await open.focus()
      await view.keyboard.press('Enter')
      const drawer = view.getByRole('dialog', { name: 'Navigation' })
      await drawer.waitFor()
      expect(await drawer.locator('nav[aria-label="Main navigation"] a').allTextContents()).toEqual(destinations)
      await view.keyboard.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      expect(await open.evaluate((el) => el === el.ownerDocument.activeElement)).toBe(true)
    }
    await page.getByRole('button', { name: 'Open navigation' }).press('Enter')
    const drawer = page.getByRole('dialog', { name: 'Navigation' })
    const library = drawer.getByRole('link', { name: 'Library', exact: true })
    for (let tab = 0; tab < 10; tab++) {
      if (await library.evaluate((el) => el === el.ownerDocument.activeElement)) break
      await page.keyboard.press('Tab')
    }
    await page.keyboard.press('Enter')
    await drawer.waitFor({ state: 'hidden' })
    await page.getByText(/Library is not available on this standalone installation/).waitFor()

    for (const [path, label] of [
      ['library', 'Library'],
      ['library/graph', 'Library'],
      ['automations/routines', 'Automations'],
      ['automations/agents', 'Automations'],
      ['markets', 'Markets'],
      ['chats/files', 'Send File']
    ]) {
      await page.goto(origins[1] + '/app/preview/' + path)
      await page.getByText(new RegExp(label + ' is not available on this standalone installation')).waitFor()
    }
    expect(hostRequests).toEqual([])
  } finally {
    await browser.close()
    host.server.close()
  }
}, 120_000)
