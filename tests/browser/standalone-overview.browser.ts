import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { type Browser, chromium, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { type App, createApp } from '../../src/app.js'
import { createStandaloneModelStore } from '../../src/config/standalone-models.js'
import { createLogger } from '../../src/records/logger.js'
import { ensureChat, listChats, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { queueModel, startApp } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

const destinations = ['Overview', 'Chats', 'Character Studio', 'Library', 'Automations', 'Markets', 'System']
const headings = ['Service Health', 'Chats', 'Routines', 'Library', 'Activity']
const phone = { width: 396, height: 704 }

/** The host service a legacy core authorizes against, reporting the same three units and nothing stored. */
const summary = {
  services: { 'AIRA Core': 'active', 'Reply Model': 'inactive', 'WhatsApp Route': 'inactive' },
  brain: {},
  recent: []
}

async function fakeHost(dashboard: object = summary) {
  const fixtures: Record<string, unknown> = {
    '/api/dashboard': dashboard,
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

/** The Overview has drawn a completed setup, so an absent strip is what the core said and not a wait. */
const drawnComplete = (page: Page) => page.locator('[data-setup="complete"]').waitFor({ state: 'attached' })

/** Waits until the setup answer that `open` asks for has arrived. */
async function withSetup(page: Page, open: () => Promise<unknown>) {
  const setup = page.waitForResponse('**/owner-api/core/setup')
  await open()
  await (await setup).finished()
  await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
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
        if (index) await drawnComplete(view)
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
      ['automations/agents', 'Agents'],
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

it('keeps the setup views truthful and the cards still while the installation changes', async () => {
  const root = tmpDir('aira-browser-progress-')
  const config = testConfig((value) => {
    value.storage.path = root
    value.storage.minFreeMb = 2
    value.storage.criticalFreeMb = 1
    value.gateway.hostDataDir = root
    value.memory.enabled = 'off'
    value.turn.batchMs = 20
  })
  const store = createStandaloneModelStore(root, config)
  const saved = store.save({
    expectedRevision: null,
    main: {
      provider: 'openai-compatible',
      model: 'fixture-model',
      baseUrl: 'http://127.0.0.1:12345/v1',
      effort: '',
      deepEffort: '',
      usdPerMTokIn: 0,
      usdPerMTokOut: 0,
      usdPerMTokCached: 0,
      apiKey: 'synthetic-progress-key'
    },
    fallback: null
  })
  store.requestActivation({ expectedRevision: saved.savedRevision })
  const app = await createApp({
    config,
    env: { AIRA_INSTALL_MODE: 'standalone' },
    siteDir: resolve('site/dist'),
    clients: { main: queueModel([{ text: 'fixture reply' }]) },
    logger: createLogger({ level: 'error', module: 'test', sink: () => undefined })
  })
  const gatewayPort = (await app.listen(0, '127.0.0.1')).port
  const origin = `http://127.0.0.1:${(await app.listenSite(0, '127.0.0.1')).port}`
  app.completeStartup()
  const token = readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim()
  const gatewayToken = readFileSync(join(root, 'standalone', 'gateway.token'), 'utf8').trim()
  async function send(path: string, body: unknown) {
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/aira/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    expect(response.status).toBe(200)
  }
  const route = (action: 'connect' | 'disconnect') =>
    send('attach-check', { schemaVersion: 1, adapterVersion: 'hermes-v0.23.4', profile: 'fixture', action })
  const turn = (mid: string) =>
    send('turn', {
      schemaVersion: 1,
      profile: 'fixture',
      platform: 'whatsapp',
      kind: 'dm',
      chat: 'fixture-progress',
      sender: 'fixture-progress',
      mid,
      text: 'hello'
    })
  const record = (state: 'open' | 'complete', completedBy: 'existing' | null) =>
    writeFileSync(
      join(root, 'standalone', 'setup.json'),
      JSON.stringify({ schemaVersion: 1, state, completedBy, at: new Date().toISOString() })
    )
  const browser = await chromium.launch()
  try {
    await route('connect')
    const context = await browser.newContext({ viewport: { width: 1440, height: 1400 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    const hostRequests: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      const hostRoute = pathname.startsWith('/owner-api/') && !pathname.startsWith('/owner-api/core/')
      if (hostRoute || pathname.startsWith('/api/')) hostRequests.push(pathname)
    })
    const strip = page.getByRole('region', { name: 'Setup', exact: true })
    const board = page.locator('.operations-board')
    const refocus = () => page.evaluate("window.dispatchEvent(new Event('focus'))")
    const nav = (name: string) => page.locator('aside nav').getByRole('link', { name, exact: true }).click()

    await page.goto(origin + '/app/preview/overview')
    await page.getByPlaceholder('owner token').fill(token)
    await page.getByRole('button', { name: 'Sign in' }).click()
    const first = 'Message the Bot First, Then Enable the Chat with a Character'
    await strip.getByText(first, { exact: true }).waitFor()

    // The install mode is read once: a later change of the document hint selects nothing.
    for (const change of [
      "document.documentElement.dataset.airaInstallMode = 'legacy'",
      "document.documentElement.removeAttribute('data-aira-install-mode')"
    ]) {
      await page.evaluate(change)
      await nav('Chats')
      await nav('Overview')
      await board.getByText('No Host Library on This Installation', { exact: true }).waitFor()
    }
    expect(hostRequests).toEqual([])

    for (const body of ['{"schemaVersion":1,', '{}']) {
      await page.route('**/owner-api/core/setup', (r) => r.fulfill({ contentType: 'application/json', body }))
      await refocus()
      await page.reload()
      await strip.getByText('Setup Progress Unavailable', { exact: true }).waitFor()
      expect(await board.locator('h2').allTextContents()).toEqual(headings)
      await page.unroute('**/owner-api/core/setup')
      await strip.getByRole('button', { name: 'Retry' }).click()
      await strip.getByText(first, { exact: true }).waitFor()
    }

    await turn('m1')
    await refocus()
    await strip.getByText('Enable a Chat with a Character', { exact: true }).waitFor()
    setSetting(app.storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'test' })
    setChatStatus(app.storage, { chatId: listChats(app.storage)[0]!.chatId, status: 'active', actor: 'test' })
    await turn('m2')

    // A selected day that leaves the returned range hands the tab stop to the latest day.
    let month = '01'
    let last = '10'
    // The 13 weeks the core calculates: from the Sunday twelve weeks before the week of `today`.
    await page.route('**/owner-api/core/activity', (r) => {
      const today = `2026-${month}-${last}`
      const at = new Date(today)
      const start = new Date(at.getTime() - (84 + at.getUTCDay()) * 86400000).toISOString().slice(0, 10)
      return r.fulfill({ json: { start, today, counts: [] } })
    })
    await refocus()
    const day = (label: RegExp) => board.getByRole('button', { name: label })
    // The arrow key makes the focus visible, so the day also has its tooltip.
    await day(/^Oct 12 \(UTC\)/).focus()
    await page.keyboard.press('ArrowDown')
    const described = board.locator('.traffic-grid button[aria-describedby]')
    expect(await described.count()).toBe(1)
    // A new day at the end of the range takes the tooltip away as well.
    last = '11'
    await refocus()
    await day(/^Jan 11 /).waitFor()
    expect(await described.count()).toBe(0)
    await day(/^Jan 2 /).focus()
    await page.keyboard.press('ArrowUp')
    expect(await described.count()).toBe(1)
    month = '04'
    last = '10'
    await refocus()
    await day(/^Apr 10 /).waitFor()
    expect(await board.locator('.traffic-grid button[tabindex="0"]').count()).toBe(1)
    expect(await day(/^Apr 10 /).getAttribute('tabindex')).toBe('0')
    // Its tooltip goes with it, not to the day that took its place.
    expect(await described.count()).toBe(0)
    await page.unroute('**/owner-api/core/activity')

    // The cards keep their size when the strip leaves.
    await page.reload()
    await strip.getByRole('button', { name: 'I received the reply' }).waitFor()
    await board.getByText('3 of 3 Online', { exact: true }).waitFor()
    const before = await cards(page)
    await capture(page, 'tall-with-strip')
    await strip.getByRole('button', { name: 'I received the reply' }).click()
    await strip.waitFor({ state: 'hidden' })
    for (const [index, box] of (await cards(page)).entries())
      for (const side of ['x', 'width', 'height'] as const)
        expect(Math.abs(box[side] - before[index]![side]), `${headings[index]} ${side}`).toBeLessThanOrEqual(1)

    // Service Health: one refresh reads progress and diagnostics, and completion does not freeze the milestones.
    record('open', null)
    await page.goto(origin + '/app/preview/system/health')
    const listed = (text: string) => page.getByRole('listitem').filter({ hasText: text })
    const refresh = page.getByRole('button', { name: 'Refresh status' })
    await listed('WhatsApp Route: Done').waitFor()
    await route('disconnect')
    await refresh.click()
    await listed('WhatsApp Route: Not Done').waitFor()
    await route('connect')
    await refresh.click()
    await page.getByRole('button', { name: 'I received the reply' }).click()
    await listed('Reply Received: Done').waitFor()
    await route('disconnect')
    await refocus()
    await listed('WhatsApp Route: Not Done').waitFor()
    await listed('Reply Received: Done').waitFor()

    // A failed health refresh withdraws what the earlier answer showed.
    await route('connect')
    await refresh.click()
    const profile = page.getByRole('definition').getByText('fixture', { exact: true })
    await profile.waitFor()
    const roles = page.getByRole('heading', { name: 'Model Roles', exact: true })
    await roles.waitFor()
    await page.route('**/owner-api/core/health', (r) => r.fulfill({ status: 503, json: { error: 'unavailable' } }))
    await refresh.click()
    await page.getByText('Core Diagnostics Unavailable', { exact: true }).waitFor()
    await page.getByText('Hermes Route Unavailable', { exact: true }).waitFor()
    expect(await roles.count()).toBe(0)
    expect(await profile.count()).toBe(0)
    // Without the receipt nobody knows which profile and protocol a command would need.
    expect(await page.getByText(/aira attach-hermes/).count()).toBe(0)
    await page.unroute('**/owner-api/core/health')
    await page.route('**/owner-api/core/health', (r) => r.fulfill({ status: 403, json: { error: 'origin_refused' } }))
    await refresh.click()
    await page.getByText('The Core Refused This Address', { exact: true }).waitFor()
    expect(await page.getByText('Core Diagnostics Unavailable', { exact: true }).count()).toBe(0)
    await page.unroute('**/owner-api/core/health')

    record('complete', 'existing')
    await page.reload()
    await listed('Setup Skipped Because AIRA Was Already in Use').waitFor()
    expect(await listed('Reply Received').count()).toBe(0)
    expect(hostRequests).toEqual([])
  } finally {
    await browser.close()
    await app.close()
  }
}, 120_000)

/** A standalone installation with an applied model and a connected route, signed in on one page. */
async function installation(browser: Browser, height = 900) {
  const root = tmpDir('aira-browser-step-')
  const config = testConfig((value) => {
    value.storage.path = root
    value.storage.minFreeMb = 2
    value.storage.criticalFreeMb = 1
    value.gateway.hostDataDir = root
    value.memory.enabled = 'off'
    value.turn.batchMs = 20
  })
  const store = createStandaloneModelStore(root, config)
  const saved = store.save({
    expectedRevision: null,
    main: {
      provider: 'openai-compatible',
      model: 'fixture-model',
      baseUrl: 'http://127.0.0.1:12345/v1',
      effort: '',
      deepEffort: '',
      usdPerMTokIn: 0,
      usdPerMTokOut: 0,
      usdPerMTokCached: 0,
      apiKey: 'synthetic-step-key'
    },
    fallback: null
  })
  store.requestActivation({ expectedRevision: saved.savedRevision })
  const app = await createApp({
    config,
    env: { AIRA_INSTALL_MODE: 'standalone' },
    siteDir: resolve('site/dist'),
    clients: { main: queueModel([{ text: 'fixture reply' }]) },
    logger: createLogger({ level: 'error', module: 'test', sink: () => undefined })
  })
  const gatewayPort = (await app.listen(0, '127.0.0.1')).port
  const origin = `http://127.0.0.1:${(await app.listenSite(0, '127.0.0.1')).port}`
  app.completeStartup()
  const token = readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim()
  const gatewayToken = readFileSync(join(root, 'standalone', 'gateway.token'), 'utf8').trim()
  async function send(path: string, body: unknown) {
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/aira/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    expect(response.status).toBe(200)
  }
  const route = (action: 'connect' | 'disconnect') =>
    send('attach-check', { schemaVersion: 1, adapterVersion: 'hermes-v0.23.4', profile: 'fixture', action })
  async function typedRoute(capabilities: string[]) {
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v2/aira/attach-check`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        schemaVersion: 2,
        adapterVersion: 'hermes-v0.23.4',
        profile: 'fixture',
        action: 'connect',
        capabilities,
        deadlineMs: Date.now() + 10_000
      })
    })
    expect(response.status).toBe(200)
  }
  const turn = (mid: string) =>
    send('turn', {
      schemaVersion: 1,
      profile: 'fixture',
      platform: 'whatsapp',
      kind: 'dm',
      chat: 'fixture-step',
      sender: 'fixture-step',
      mid,
      text: 'hello'
    })
  await route('connect')
  const context = await browser.newContext({ viewport: { width: 1440, height }, reducedMotion: 'reduce' })
  const page = await context.newPage()
  const faults: string[] = []
  page.on('pageerror', (error) => faults.push(error.message))
  await page.goto(origin + '/app/preview/overview')
  await page.getByPlaceholder('owner token').fill(token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  const strip = page.getByRole('region', { name: 'Setup', exact: true })
  await strip.waitFor()
  return {
    app,
    page,
    token,
    route,
    typedRoute,
    turn,
    faults,
    strip,
    board: page.locator('.operations-board'),
    progress: page.locator('section').filter({ has: page.getByRole('heading', { name: 'Setup Progress' }) }),
    listed: (text: string) => page.getByRole('listitem').filter({ hasText: text }),
    refocus: () => page.evaluate("window.dispatchEvent(new Event('focus'))"),
    nav: (name: string) => page.locator('aside nav').getByRole('link', { name, exact: true }).click(),
    /** Up to the one step that only the owner can finish. */
    async reply() {
      await turn('m1')
      setSetting(app.storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'test' })
      setChatStatus(app.storage, { chatId: listChats(app.storage)[0]!.chatId, status: 'active', actor: 'test' })
      await turn('m2')
      await page.reload()
      await strip.getByRole('button', { name: 'I received the reply' }).waitFor()
    },
    damageRecord() {
      writeFileSync(join(root, 'standalone', 'setup.json'), '{ not json')
    },
    record(state: 'open' | 'complete') {
      writeFileSync(
        join(root, 'standalone', 'setup.json'),
        JSON.stringify({
          schemaVersion: 1,
          state,
          completedBy: state === 'open' ? null : 'owner',
          at: new Date().toISOString()
        })
      )
    }
  }
}

type Installation = Awaited<ReturnType<typeof installation>>

function step(name: string, run: (core: Installation) => Promise<void>, options: { scrollbars?: boolean } = {}) {
  it(
    name,
    async () => {
      const browser = await chromium.launch(options.scrollbars ? { ignoreDefaultArgs: ['--hide-scrollbars'] } : {})
      let core: Installation | undefined
      try {
        core = await installation(browser, options.scrollbars ? 1400 : 900)
        await run(core)
        expect(core.faults).toEqual([])
      } finally {
        await browser.close()
        await core?.app.close()
      }
    },
    120_000
  )
}

const setupRoute = '**/owner-api/core/setup'

step('shows a failed setup read after completion on Service Health only', async (core) => {
  const { page, strip } = core
  await core.reply()
  await strip.getByRole('button', { name: 'I received the reply' }).click()
  await strip.waitFor({ state: 'hidden' })
  await core.nav('System')
  await core.listed('Reply Received: Done').waitFor()
  await page.route(setupRoute, (r) => r.fulfill({ status: 503, json: { error: 'setup_unavailable' } }))
  await core.refocus()
  await core.progress.getByText('Setup Progress Unavailable', { exact: true }).waitFor({ timeout: 5_000 })
  await core.progress.getByRole('button', { name: 'Retry' }).waitFor()
  expect(await core.listed('Reply Model: Done').count()).toBe(0)
  await core.nav('Overview')
  await drawnComplete(page)
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  expect(await strip.count()).toBe(0)
  await core.nav('System')
  await core.progress.getByText('Setup Progress Unavailable', { exact: true }).waitFor()
  await page.unroute(setupRoute)
  await core.progress.getByRole('button', { name: 'Retry' }).click()
  await core.listed('Reply Received: Done').waitFor()
})

step('never lets a late confirm answer overwrite a newer readback', async (core) => {
  const { page } = core
  await core.reply()
  await core.nav('System')
  let release = () => {}
  const gate = new Promise<void>((done) => (release = done))
  let answered = () => {}
  const stored = new Promise<void>((done) => (answered = done))
  await page.route(setupRoute + '/confirm', async (r) => {
    const response = await r.fetch()
    answered()
    await gate
    await r.fulfill({ response })
  })
  await page.getByRole('button', { name: 'I received the reply' }).click()
  // The core has answered the confirmation; only its delivery to the page is held back.
  await stored
  await core.route('disconnect')
  const newer = page.waitForResponse(setupRoute)
  await core.refocus()
  await newer
  release()
  await core.listed('Reply Received: Done').waitFor()
  await core.listed('WhatsApp Route: Not Done').waitFor({ timeout: 5_000 })
})

step('keeps the failure of a confirmation through a new sign-in', async (core) => {
  const { page, token } = core
  await core.reply()
  await core.nav('System')
  let release = () => {}
  const gate = new Promise<void>((done) => (release = done))
  await page.route(setupRoute + '/confirm', async (r) => {
    await gate
    await r.fulfill({ status: 409, json: { error: 'setup_incomplete' } })
  })
  await page.getByRole('button', { name: 'I received the reply' }).click()
  await page.evaluate((value) => localStorage.setItem('tolongai-token', value), 'a'.repeat(64))
  await page.getByRole('button', { name: 'Refresh status' }).click()
  await page.getByPlaceholder('owner token').fill(token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await core.listed('Reply Model: Done').waitFor()
  const settled = page.waitForResponse(setupRoute + '/confirm')
  const fresh = page.waitForResponse(setupRoute)
  release()
  await settled
  await fresh
  await page.getByText('did not accept that confirmation').waitFor({ timeout: 5_000 })
})

step('keeps the failure of a confirmation after another tab replaced the credential', async (core) => {
  const { page, token } = core
  await core.reply()
  await core.nav('System')
  const toasts = page.locator('[role="status"], [role="alert"]')
  await page.route(setupRoute + '/confirm', (r) => r.fulfill({ status: 403, json: { error: 'origin_refused' } }))
  await page.getByRole('button', { name: 'I received the reply' }).click()
  await toasts.filter({ hasText: 'The Core Refused This Address' }).first().waitFor({ timeout: 5_000 })
  await page.unroute(setupRoute + '/confirm')
  let release = () => {}
  const gate = new Promise<void>((done) => (release = done))
  await page.route(setupRoute + '/confirm', async (r) => {
    await gate
    await r.fulfill({ status: 409, json: { error: 'setup_incomplete' } })
  })
  await page.getByRole('button', { name: 'I received the reply' }).click()
  // Shared storage: what the sign-in of another tab leaves behind.
  const other = await page.context().newPage()
  await other.goto(new URL('/app/preview/system/appearance', page.url()).href)
  await other.evaluate((value) => localStorage.setItem('tolongai-token', value), token + ' ')
  const settled = page.waitForResponse(setupRoute + '/confirm')
  const fresh = page.waitForResponse(setupRoute)
  release()
  await settled
  await fresh
  await toasts.filter({ hasText: 'did not accept that confirmation' }).first().waitFor({ timeout: 5_000 })
})

step('shows a confirmation from another tab while its own hangs', async (core) => {
  const { page, token } = core
  await core.reply()
  await core.nav('System')
  await page.route(setupRoute + '/confirm', () => undefined)
  await page.getByRole('button', { name: 'I received the reply' }).click()
  const response = await fetch(new URL('/owner-api/core/setup/confirm', page.url()), {
    method: 'POST',
    headers: { 'x-tolongai-token': token, 'content-type': 'application/json' },
    body: '{}'
  })
  expect(response.status).toBe(200)
  await core.refocus()
  await core.listed('Reply Received: Done').waitFor({ timeout: 5_000 })
})

step('does not contradict a completion with the late refusal of its own confirmation', async (core) => {
  const { page, token } = core
  await core.reply()
  await core.nav('System')
  let release = () => {}
  const gate = new Promise<void>((done) => (release = done))
  await page.route(setupRoute + '/confirm', async (r) => {
    await gate
    await r.fulfill({ status: 409, json: { error: 'setup_incomplete' } })
  })
  await page.getByRole('button', { name: 'I received the reply' }).click()
  const response = await fetch(new URL('/owner-api/core/setup/confirm', page.url()), {
    method: 'POST',
    headers: { 'x-tolongai-token': token, 'content-type': 'application/json' },
    body: '{}'
  })
  expect(response.status).toBe(200)
  await core.refocus()
  await core.listed('Reply Received: Done').waitFor({ timeout: 5_000 })
  const fresh = page.waitForResponse(setupRoute)
  release()
  await fresh
  await page.waitForTimeout(300)
  expect((await page.locator('[role="status"], [role="alert"]').allInnerTexts()).join(' ')).not.toMatch(/confirmation/)
  await core.listed('Reply Received: Done').waitFor()
})

step('shows a refused confirmation in the view that is open, until the setup is complete', async (core) => {
  const { page, strip } = core
  await core.reply()
  const sent = held()
  await page.route(setupRoute + '/confirm', async (r) => {
    await sent.gate
    await r.fulfill({ status: 409, json: { error: 'setup_incomplete' } })
  })
  await strip.getByRole('button', { name: 'I received the reply' }).click()
  await core.nav('System')
  await core.listed('Reply Received: Not Done').waitFor()
  const toasts = page.locator('[role="status"], [role="alert"]')
  sent.release()
  await toasts.filter({ hasText: 'did not accept that confirmation' }).first().waitFor({ timeout: 5_000 })
  // Once another tab has confirmed, nothing is left of it.
  core.record('complete')
  await core.refocus()
  await core.listed('Reply Received: Done').waitFor({ timeout: 5_000 })
  expect((await toasts.allInnerTexts()).join(' ')).not.toMatch(/confirmation/)
})

step('reads the cards again when the core refuses a confirmation', async (core) => {
  const { app, board, strip } = core
  await core.reply()
  await board.getByText('1 Active', { exact: true }).waitFor()
  // Another device turns replies off. This page has not read that yet.
  setChatStatus(app.storage, { chatId: listChats(app.storage)[0]!.chatId, status: 'pending', actor: 'test' })
  await strip.getByRole('button', { name: 'I received the reply' }).click()
  await strip.getByText('did not accept that confirmation').waitFor()
  await strip.getByText('Enable a Chat with a Character', { exact: true }).waitFor()
  await board.getByText('0 Active', { exact: true }).waitFor({ timeout: 5_000 })
})

step('repeats every reading on any Retry, so that no card contradicts the strip', async (core) => {
  const { app, page, board, strip, refocus } = core
  await core.reply()
  const status = (value: 'active' | 'pending') =>
    setChatStatus(app.storage, { chatId: listChats(app.storage)[0]!.chatId, status: value, actor: 'test' })
  const chats = '**/owner-api/core/chats'
  // The card fails alone. Meanwhile another device turns replies off.
  await page.route(chats, (r) => r.abort())
  await refocus()
  await board.getByText('Chats Unavailable', { exact: true }).waitFor()
  await strip.getByRole('button', { name: 'I received the reply' }).waitFor()
  status('pending')
  await page.unroute(chats)
  await board.getByRole('button', { name: 'Retry' }).click()
  await board.getByText('0 Active', { exact: true }).waitFor()
  await strip.getByText('Enable a Chat with a Character', { exact: true }).waitFor({ timeout: 5_000 })
  // And the other way round.
  await page.route(setupRoute, (r) => r.abort())
  await refocus()
  await strip.getByText('Setup Progress Unavailable', { exact: true }).waitFor()
  await board.getByText('0 Active', { exact: true }).waitFor()
  status('active')
  await page.unroute(setupRoute)
  await strip.getByRole('button', { name: 'Retry' }).click()
  await strip.getByRole('button', { name: 'I received the reply' }).waitFor()
  await board.getByText('1 Active', { exact: true }).waitFor({ timeout: 5_000 })
})

step('says that model changes are pending, not that the running model is inactive', async (core) => {
  const { board, page, refocus, token } = core
  await core.reply()
  await board.getByText('3 of 3 Online', { exact: true }).waitFor()
  const url = new URL('/owner-api/core/standalone-config', page.url())
  const headers = { 'x-tolongai-token': token, 'content-type': 'application/json' }
  const current = (await (await fetch(url, { headers })).json()) as { savedRevision: string }
  const target = { provider: 'openai-compatible', model: 'fixture-next', baseUrl: 'http://127.0.0.1:12345/v1' }
  const prices = { effort: '', deepEffort: '', usdPerMTokIn: 0, usdPerMTokOut: 0, usdPerMTokCached: 0 }
  const saved = await fetch(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ expectedRevision: current.savedRevision, main: { ...target, ...prices }, fallback: null })
  })
  expect(saved.status).toBe(200)
  await refocus()
  await board.getByText('2 of 3 Online', { exact: true }).waitFor()
  await board.getByRole('listitem').filter({ hasText: 'Reply Model' }).getByText('Changes Pending').waitFor()
})

step('shows a stored confirmation although a newer read was still open and the next one hangs', async (core) => {
  const { page } = core
  await core.reply()
  await core.nav('System')
  await core.listed('Reply Received: Not Done').waitFor()
  const sent = held()
  await page.route(setupRoute + '/confirm', async (r) => {
    await sent.gate
    await r.continue()
  })
  await page.getByRole('button', { name: 'I received the reply' }).click()
  await withSetup(page, () => core.refocus())
  await page.route(setupRoute, () => undefined)
  sent.release()
  await core.listed('Reply Received: Done').waitFor({ timeout: 5_000 })
  expect(await page.getByRole('button', { name: 'I received the reply' }).count()).toBe(0)
})

step('warns of an unrecorded confirmation while the progress is unavailable', async (core) => {
  const { page, strip } = core
  await core.reply()
  await page.route(/\/owner-api\/core\/setup/, (route) => route.abort())
  await strip.getByRole('button', { name: 'I received the reply' }).click()
  await strip.getByText('Setup Progress Unavailable', { exact: true }).waitFor({ timeout: 5_000 })
  await strip.getByText('may not have been recorded').waitFor({ timeout: 5_000 })
  await core.nav('System')
  await core.progress.getByText('may not have been recorded').waitFor({ timeout: 5_000 })
})

step('warns of an unrecorded confirmation while the next view still loads its progress', async (core) => {
  const { page, strip } = core
  await core.reply()
  await core.nav('System')
  await page.route(setupRoute + '/confirm', (route) => route.abort())
  await page.getByRole('button', { name: 'I received the reply' }).click()
  await core.progress.getByText('may not have been recorded').waitFor({ timeout: 5_000 })
  await page.route(setupRoute, () => undefined)
  await core.nav('Overview')
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  await strip.getByText('may not have been recorded').waitFor({ timeout: 5_000 })
  await strip.getByText('Loading setup progress…').waitFor()
})

step('shows no older milestones in a view that opened after they were asked for', async (core) => {
  const { page, strip } = core
  await core.reply()
  const late = held()
  let reads = 0
  await page.route(setupRoute, async (r) => {
    // The first read is served while the route is connected and arrives late. Every later one hangs.
    if (reads++) return
    const response = await r.fetch()
    await late.gate
    await r.fulfill({ response })
  })
  await strip.waitFor()
  await core.refocus()
  await expect.poll(() => reads).toBe(1)
  await core.nav('System')
  await expect.poll(() => reads).toBe(2)
  const arrived = page.waitForResponse(setupRoute)
  late.release()
  await arrived
  await page.waitForTimeout(300)
  await core.progress.getByText('Loading setup progress…').waitFor()
  expect(await core.listed('WhatsApp Route').count()).toBe(0)
})

step('keeps the sign-in open after an empty submission', async (core) => {
  const { page, token } = core
  const seen: (string | undefined)[] = []
  page.on('request', (request) => {
    if (request.url().includes('/owner-api/core/')) seen.push(request.headers()['x-tolongai-token'])
  })
  await page.evaluate((value) => localStorage.setItem('tolongai-token', value), 'a'.repeat(64))
  await core.refocus()
  await prompt(page).waitFor()
  await page.waitForTimeout(300)
  seen.length = 0
  await prompt(page).fill('  ')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await prompt(page).waitFor()
  await page.waitForTimeout(300)
  expect(seen).toEqual([])
  await prompt(page).fill(token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  expect(await prompt(page).count()).toBe(0)
})

step('shows a typed route and names its protocol in the commands', async (core) => {
  const { page } = core
  await core.typedRoute(['text'])
  await core.nav('System')
  await page.getByRole('definition').getByText('fixture', { exact: true }).waitFor({ timeout: 5_000 })
  for (const mode of ['--dry-run', '--apply'])
    await page.getByText(`aira attach-hermes --profile fixture --protocol v2 ${mode}`, { exact: true }).waitFor()
  await core.nav('Overview')
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
})

step('takes a sign-in from another tab and drops what the old credential left', async (core) => {
  const { page, token } = core
  await core.reply()
  await core.nav('System')
  const other = await page.context().newPage()
  await other.goto(new URL('/app/preview/system/appearance', page.url()).href)
  const store = (value: string) => other.evaluate((next) => localStorage.setItem('tolongai-token', next), value)
  const confirm = page.getByRole('button', { name: 'I received the reply' })

  // The other tab passes through a wrong credential and ends on the first one.
  let release = () => {}
  const gate = new Promise<void>((done) => (release = done))
  await page.route(setupRoute + '/confirm', async (r) => {
    await gate
    await r.fulfill({ status: 409, json: { error: 'setup_incomplete' } })
  })
  await confirm.click()
  await store('b'.repeat(64))
  await store(token)
  const settled = page.waitForResponse(setupRoute + '/confirm')
  release()
  await settled
  await page.getByText('did not accept that confirmation').waitFor({ timeout: 5_000 })
  await page.unroute(setupRoute + '/confirm')

  // A read that is out belongs to the old credential too, and a confirmation that hangs holds back no newer read.
  // Not a late refusal of the wrong credential: the page drops that one unread, and its body never arrives here.
  const fresh = page.waitForResponse((r) => r.url().endsWith('/owner-api/core/setup') && r.ok())
  await core.refocus()
  const old = await (await fresh).json()
  let answer = () => {}
  const held = new Promise<void>((done) => (answer = done))
  let reads = 0
  await page.route(setupRoute, async (r) => {
    if (reads++) return r.continue()
    await held
    await r.fulfill({ json: { ...old, milestones: { ...old.milestones, model: false }, next: 'model' } })
  })
  // It hangs for good. Removing the route instead can let the held request through to the core.
  let confirms = 0
  await page.route(setupRoute + '/confirm', (r) => (confirms++ ? r.continue() : undefined))
  await core.refocus()
  await expect.poll(() => reads).toBe(1)
  await confirm.click()
  await core.route('disconnect')
  await store('b'.repeat(64))
  await store(token)
  await core.listed('WhatsApp Route: Not Done').waitFor({ timeout: 5_000 })
  answer()
  await page.waitForTimeout(300)
  expect(await core.listed('Reply Model: Not Done').count()).toBe(0)
  await page.unroute(setupRoute)
  await core.route('connect')
  await core.refocus()
  // The confirmation that hangs under the old credential holds no control.
  await expect.poll(() => confirm.isEnabled(), { timeout: 5_000 }).toBe(true)

  // A refused credential withdraws the page at once, and a sign-in there answers the prompt that is open here.
  await confirm.waitFor()
  await store('b'.repeat(64))
  const prompt = page.getByPlaceholder('owner token')
  await prompt.waitFor()
  expect(await confirm.count()).toBe(0)
  // A refused token is not kept.
  expect(await page.evaluate("localStorage.getItem('tolongai-token')")).toBeNull()
  await store(token)
  await prompt.waitFor({ state: 'hidden', timeout: 5_000 })
  await confirm.click()
  await core.listed('Reply Received: Done').waitFor()
  await other.close()
})

step('gives no wrong chat instruction from an unavailable or malformed chat list', async (core) => {
  const { page, strip } = core
  const first = 'Message the Bot First, Then Enable the Chat with a Character'
  const chats = '**/owner-api/core/chats'
  let reads = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/owner-api/core/chats')) reads++
  })
  await page.reload()
  await strip.getByText(first, { exact: true }).waitFor()
  await core.board.getByText('No Chats Yet', { exact: true }).waitFor()
  const once = reads
  await core.turn('m1')
  for (const body of ['{}', '{"chats":[{}]}', '{"chats":', 'null']) {
    await page.route(chats, (r) => r.fulfill({ contentType: 'application/json', body }))
    await page.reload()
    await core.board.getByText('Chats Unavailable', { exact: true }).waitFor({ timeout: 5_000 })
    await strip.getByText(first, { exact: true }).waitFor()
    await page.unroute(chats)
  }
  // The strip and the card share one read.
  expect(once).toBe(1)
})

step('withdraws what a refused credential had read before the sign-in prompt waits', async (core) => {
  const { page, token } = core
  await core.reply()
  const refuse = () => page.evaluate((value) => localStorage.setItem('tolongai-token', value), 'a'.repeat(64))
  async function signIn() {
    await page.getByPlaceholder('owner token').fill(token)
    await page.getByRole('button', { name: 'Sign in' }).click()
  }
  await core.nav('System')
  const roles = page.getByRole('heading', { name: 'Model Roles', exact: true })
  const profile = page.getByRole('definition').getByText('fixture', { exact: true })
  await roles.waitFor()
  await profile.waitFor()
  await core.listed('Reply Model: Done').waitFor()
  await refuse()
  await page.getByRole('button', { name: 'Refresh status' }).click()
  await page.getByPlaceholder('owner token').waitFor()
  await roles.waitFor({ state: 'hidden', timeout: 5_000 })
  expect(await profile.count()).toBe(0)
  expect(await core.listed('Reply Model: Done').count()).toBe(0)
  await signIn()
  await roles.waitFor()
  await profile.waitFor()

  await core.nav('Overview')
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  await core.board.getByText('1 Active', { exact: true }).waitFor()
  await refuse()
  await core.refocus()
  await page.getByPlaceholder('owner token').waitFor()
  await core.board.getByText('The Core Refused the Owner Token', { exact: true }).first().waitFor({ timeout: 5_000 })
  await expect.poll(() => core.board.getByText('The Core Refused the Owner Token', { exact: true }).count()).toBe(3)
  expect(await core.board.getByText('1 Active', { exact: true }).count()).toBe(0)
  await signIn()
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  await core.board.getByText('1 Active', { exact: true }).waitFor()
})

step(
  'keeps the board columns when the strip leaves, on both sides of the container breakpoint',
  async (core) => {
    const { page, strip } = core
    await core.reply()
    /** The board's columns as laid out. */
    async function layout(state: 'open' | 'complete') {
      core.record(state)
      await page.reload()
      if (state === 'complete') await drawnComplete(page)
      await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
      if (state === 'open') await strip.waitFor()
      else await expect.poll(() => strip.count()).toBe(0)
      const columns = await core.board.evaluate(
        (el) => el.ownerDocument.defaultView!.getComputedStyle(el).gridTemplateColumns.split(' ').length
      )
      return { columns }
    }
    // The container's own width: what the breakpoint is measured against.
    const container = () =>
      page.locator('#workspace').evaluate((el) => {
        const style = el.ownerDocument.defaultView!.getComputedStyle(el)
        const { clientWidth } = el as unknown as { clientWidth: number }
        return clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      })
    for (const target of [788, 772]) {
      // The padding scales with the viewport, so the width is approached twice.
      let width = 1200
      for (let pass = 0; pass < 3; pass++) {
        await page.setViewportSize({ width, height: 1400 })
        width += Math.round(target - (await container()))
      }
      expect(Math.abs((await container()) - target)).toBeLessThanOrEqual(3)
      const open = await layout('open')
      expect(open.columns, `container ${target}`).toBe(target > 780 ? 6 : 2)
      expect(open, `container ${target}`).toEqual(await layout('complete'))
    }
  },
  { scrollbars: true }
)

/** A response the test holds back until it says so. */
function held() {
  let release = () => {}
  const gate = new Promise<void>((done) => (release = done))
  return { gate, release }
}

const prompt = (page: Page) => page.getByPlaceholder('owner token')

step('keeps a verified completion for a new tab while the record is damaged', async (core) => {
  const { page, strip } = core
  await core.reply()
  await strip.getByRole('button', { name: 'I received the reply' }).click()
  await strip.waitFor({ state: 'hidden' })
  core.damageRecord()
  const tab = await page.context().newPage()
  await tab.goto(page.url())
  await drawnComplete(tab)
  await tab.getByText('3 of 3 Online', { exact: true }).waitFor()
  const failed = tab.getByText('Setup Progress Unavailable', { exact: true })
  expect(await failed.count()).toBe(0)
  await tab.locator('aside nav').getByRole('link', { name: 'System', exact: true }).click()
  await failed.waitFor({ timeout: 5_000 })
})

step('restores nothing from a confirmation that settles after a refusal', async (core) => {
  const { page, token } = core
  await core.reply()
  await core.nav('System')
  const answer = held()
  const stored = held()
  await page.route(setupRoute + '/confirm', async (r) => {
    const response = await r.fetch()
    stored.release()
    await answer.gate
    await r.fulfill({ response })
  })
  await page.getByRole('button', { name: 'I received the reply' }).click()
  await stored.gate
  await page.evaluate((value) => localStorage.setItem('tolongai-token', value), 'a'.repeat(64))
  await page.getByRole('button', { name: 'Refresh status' }).click()
  await prompt(page).waitFor()
  // Any read the page starts from here is held, so only the confirmation's own answer could fill the list.
  const reads = held()
  await page.route(setupRoute, async (r) => {
    await reads.gate
    await r.continue()
  })
  // Anything the list shows from now on, however briefly, was restored.
  await page.evaluate(`new MutationObserver(() => {
    if (document.body.innerText.includes('Reply Received')) document.body.dataset.restored = 'true'
  }).observe(document.body, { subtree: true, childList: true, characterData: true })`)
  const settled = page.waitForResponse(setupRoute + '/confirm')
  answer.release()
  await settled
  await page.waitForTimeout(500)
  expect(await page.locator('body').getAttribute('data-restored')).toBeNull()
  expect(await core.listed('Reply Received').count()).toBe(0)
  expect(await prompt(page).count()).toBe(1)
  reads.release()
  await prompt(page).fill(token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await core.listed('Reply Received: Done').waitFor()
})

step('asks nothing and withdraws nothing for a late refusal of a replaced credential', async (core) => {
  const { page, token } = core
  await core.reply()
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  await page.evaluate((value) => localStorage.setItem('tolongai-token', value), 'a'.repeat(64))
  const late = held()
  let first = true
  const activity = '**/owner-api/core/activity'
  await page.route(activity, async (r) => {
    if (first) {
      first = false
      await late.gate
    }
    await r.continue()
  })
  await core.refocus()
  await prompt(page).waitFor()
  await prompt(page).fill(token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  await core.board.getByText('Inbound Messages · 13 Weeks').waitFor()
  // The request still out was sent under the refused credential: the core refuses it now.
  const refused = page.waitForResponse((response) => response.url().endsWith('/activity') && response.status() === 401)
  late.release()
  await refused
  await page.waitForTimeout(500)
  expect(await prompt(page).count()).toBe(0)
  expect(await core.board.getByText('The Core Refused the Owner Token', { exact: true }).count()).toBe(0)
  await expect.poll(() => core.board.getByText('3 of 3 Online', { exact: true }).count()).toBe(1)
})

step('refreshes every mounted setup view when a confirmation settles after its view was left', async (core) => {
  const { page, strip } = core
  await core.reply()
  const sent = held()
  await page.route(setupRoute + '/confirm', async (r) => {
    await sent.gate
    await r.continue()
  })
  await strip.getByRole('button', { name: 'I received the reply' }).click()
  await core.nav('System')
  await core.listed('Reply Received: Not Done').waitFor()
  sent.release()
  await core.listed('Reply Received: Done').waitFor({ timeout: 5_000 })
})

step('shows malformed health and activity answers as unavailable, never as zero', async (core) => {
  const { page } = core
  for (const body of ['{}', '{"status":']) {
    const routes = /\/owner-api\/core\/(health|activity)$/
    await page.route(routes, (r) => r.fulfill({ contentType: 'application/json', body }))
    await page.reload()
    await core.board.getByText('Traffic Unavailable', { exact: true }).waitFor({ timeout: 5_000 })
    await expect.poll(() => core.board.locator('.insight-health').textContent()).toContain('Unavailable')
    expect(await core.board.getByText(/0\/3|0 of 3/).count()).toBe(0)
    await expect.poll(() => core.board.getByRole('button', { name: 'Retry' }).count()).toBe(2)
    await page.unroute(routes)
    await core.board.getByRole('button', { name: 'Retry' }).first().click()
    await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  }
})

step('names what stops every reply on Overview and on Service Health', async (core) => {
  const { page } = core
  const route = /\/owner-api\/core\/health$/
  for (const [patch, unit] of [
    [{ repliesBlocked: 'budget_reached' }, 'Budget Reached'],
    [{ repliesBlocked: 'storage_failing' }, 'Storage Failing'],
    [{ repliesBlocked: 'no_characters' }, 'No Characters'],
    [{ roles: { main: { configured: true, breakerOpen: true } } }, 'Breaker Open']
  ] as const) {
    await page.route(route, async (r) => {
      const response = await r.fetch()
      const health = await response.json()
      const roles = { ...health.roles, ...('roles' in patch ? patch.roles : {}) }
      await r.fulfill({ response, json: { ...health, ...patch, roles } })
    })
    await core.nav('Overview')
    await page.reload()
    await core.board.getByText('2 of 3 Online', { exact: true }).waitFor()
    await core.board.getByText(unit, { exact: true }).waitFor()
    await core.nav('System')
    await page.getByText(`Not Replying · ${unit}`, { exact: true }).waitFor()
    await page.unroute(route)
  }
  await page.reload()
  // The service row says Ready too, so the value is read next to its own label.
  await page
    .locator('.system-facts dt', { hasText: /^Chatbot$/ })
    .locator('+ dd', { hasText: /^Ready$/ })
    .waitFor()
  expect(await page.getByText(/^Not Replying/).count()).toBe(0)
})

step('shows the capability notice for both spellings of the send form', async (core) => {
  const { page } = core
  await core.reply()
  const chat = listChats(core.app.storage)[0]!.chatId
  const base = new URL(page.url()).origin + '/app/preview/chats/' + chat
  const notice = page.getByText(/Send Message is not available on this standalone installation/)
  for (const path of ['/send', '/settings#send']) {
    await page.goto(base + path)
    await notice.waitFor({ timeout: 5_000 })
  }
  await page.goto(base + '/settings')
  await page.getByRole('tab').first().waitFor()
  expect(await notice.count()).toBe(0)
  await page.evaluate("location.hash = 'send'")
  await notice.waitFor({ timeout: 5_000 })
})

it('words a malformed host summary or activity answer as unavailable on a host-managed board', async () => {
  const host = await fakeHost({})
  const browser = await chromium.launch()
  try {
    const { app } = await startApp(queueModel([]), {
      env: { AIRA_OWNER_API_ORIGIN: host.origin },
      siteDir: resolve('site/dist')
    })
    const origin = `http://127.0.0.1:${(await app.listenSite(0, '127.0.0.1')).port}`
    const page = await browser.newPage()
    await page.route('**/owner-api/core/activity', (r) => r.fulfill({ contentType: 'application/json', body: '{}' }))
    await page.goto(origin + '/app/preview/overview')
    await page.getByPlaceholder('owner token').fill('fixture-owner')
    await page.getByRole('button', { name: 'Sign in' }).click()
    const board = page.locator('.operations-board')
    await board.getByText('Traffic Unavailable', { exact: true }).waitFor({ timeout: 5_000 })
    for (const card of ['.insight-health', '.insight-library'])
      await expect.poll(() => board.locator(card).textContent()).toContain('Unavailable')
    expect(await board.getByText(/Saved Items|No Services Reported|Inbound Messages/).count()).toBe(0)
  } finally {
    await browser.close()
    host.server.close()
  }
}, 120_000)

step('keeps one prompt and current data through refusals that overlap navigation and confirmation', async (core) => {
  const { page, token } = core
  await core.reply()
  const refuse = () => page.evaluate((value) => localStorage.setItem('tolongai-token', value), 'a'.repeat(64))
  async function signIn(value: string) {
    await prompt(page).fill(value)
    await page.getByRole('button', { name: 'Sign in' }).click()
  }
  // Navigation while the prompt waits, then a sign-in that is refused as well.
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  await refuse()
  await core.refocus()
  await prompt(page).waitFor()
  await core.nav('System')
  await core.refocus()
  expect(await prompt(page).count()).toBe(1)
  expect(await core.listed('Reply Model').count()).toBe(0)
  await signIn('b'.repeat(64))
  await prompt(page).waitFor()
  expect(await prompt(page).count()).toBe(1)
  await signIn(token)
  await core.listed('Reply Received: Not Done').waitFor()
  await page.getByRole('heading', { name: 'Model Roles', exact: true }).waitFor()

  // The confirmation is itself refused, beside another read, and is stored once after sign-in.
  await refuse()
  await page.getByRole('button', { name: 'I received the reply' }).click()
  await core.refocus()
  await prompt(page).waitFor()
  expect(await prompt(page).count()).toBe(1)
  expect(await core.listed('Reply Received').count()).toBe(0)
  await signIn(token)
  await core.listed('Reply Received: Done').waitFor()
  expect(await prompt(page).count()).toBe(0)
  await core.nav('Overview')
  await drawnComplete(page)
  await core.board.getByText('3 of 3 Online', { exact: true }).waitFor()
  expect(await core.strip.count()).toBe(0)
})

step('asks for the sign-in it needs, and reads each resource once after it', async (core) => {
  const { page, token } = core
  const context = await page
    .context()
    .browser()!
    .newContext({ viewport: { width: 1440, height: 900 } })
  const fresh = await context.newPage()
  // The owner takes longer to sign in than a request waits for its answer.
  await fresh.addInitScript(`{
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    AbortSignal.timeout = (ms) => timeout(ms / 10)
  }`)
  const answered: string[] = []
  fresh.on('response', (response) => {
    const { pathname } = new URL(response.url())
    if (pathname.startsWith('/owner-api/core/')) answered.push(pathname + ' ' + response.status())
  })
  await fresh.goto(new URL('/app/preview/overview', page.url()).href)
  await fresh.getByPlaceholder('owner token').waitFor()
  await fresh.getByText('Sign In Required', { exact: true }).first().waitFor({ timeout: 5_000 })
  expect(await fresh.getByText('The Core Refused the Owner Token').count()).toBe(0)
  await capture(fresh, 'sign-in-required')
  await fresh.waitForTimeout(1_700)
  await fresh.getByPlaceholder('owner token').fill(token)
  await fresh.getByRole('button', { name: 'Sign in' }).click()
  await fresh
    .locator('.operations-board')
    .getByText(/of 3 Online/)
    .waitFor()
  await fresh.waitForTimeout(800)
  for (const name of ['setup', 'health', 'chats', 'activity', 'whatsapp'])
    expect(
      answered.filter((entry) => entry === `/owner-api/core/${name} 200`),
      name
    ).toHaveLength(1)
})

step('opens Automations without a sign-in and asks for no host data', async (core) => {
  const { page, token } = core
  const context = await page.context().browser()!.newContext()
  const fresh = await context.newPage()
  const hostRequests: string[] = []
  fresh.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (pathname.startsWith('/owner-api/') && !pathname.startsWith('/owner-api/core/')) hostRequests.push(pathname)
  })
  await fresh.goto(new URL('/app/preview/automations/routines', page.url()).href)
  await fresh.getByText(/Automations is not available on this standalone installation/).waitFor()
  await fresh.getByPlaceholder('owner token').fill(token)
  await fresh.getByRole('button', { name: 'Sign in' }).click()
  await fresh.getByPlaceholder('owner token').waitFor({ state: 'hidden' })
  expect(hostRequests).toEqual([])
})

step(
  'keeps the card widths, says so and keeps the focus when the strip leaves',
  async (core) => {
    const { page, strip, board } = core
    await core.reply()
    const widths = async () =>
      Promise.all((await board.locator('> *').all()).map(async (card) => (await card.boundingBox())!.width))
    await board.getByText('3 of 3 Online', { exact: true }).waitFor()
    const before = await widths()
    await strip.getByRole('button', { name: 'I received the reply' }).click()
    await strip.waitFor({ state: 'hidden' })
    await page.getByRole('status').filter({ hasText: 'Setup Is Complete.' }).waitFor({ timeout: 5_000 })
    expect(await page.evaluate('document.activeElement?.id')).toBe('workspace')
    expect(await widths()).toEqual(before)
  },
  { scrollbars: true }
)

step('keeps the failure of a confirmation across a page load', async (core) => {
  const { page, strip } = core
  await core.reply()
  await page.route(setupRoute + '/confirm', (r) => r.fulfill({ status: 409, json: { error: 'setup_incomplete' } }))
  await strip.getByRole('button', { name: 'I received the reply' }).click()
  const said = strip.getByText('did not accept that confirmation')
  await said.waitFor({ timeout: 5_000 })
  await page.reload()
  await said.waitFor({ timeout: 5_000 })
})

step('reads once more when the progress and the chat list disagree', async (core) => {
  const { page, strip } = core
  await core.reply()
  let reads = 0
  await page.route('**/owner-api/core/chats', async (r) => {
    reads++
    const response = await r.fetch()
    const body = await response.json()
    for (const chat of body.chats) chat.status = 'pending'
    await r.fulfill({ response, json: body })
  })
  await page.reload()
  await strip.getByRole('button', { name: 'I received the reply' }).waitFor()
  await expect.poll(() => reads).toBe(2)
  await page.waitForTimeout(800)
  expect(reads).toBe(2)
})

step('withdraws a chat list that a refused confirmation proved old', async (core) => {
  const { page, strip, board } = core
  await core.reply()
  await board.getByText('1 Active', { exact: true }).waitFor()
  await page.route(setupRoute + '/confirm', (r) => r.fulfill({ status: 409, json: { error: 'setup_incomplete' } }))
  await page.route('**/owner-api/core/chats', () => undefined)
  await strip.getByRole('button', { name: 'I received the reply' }).click()
  await board.getByText('1 Active', { exact: true }).waitFor({ state: 'hidden', timeout: 5_000 })
})

step('names a storage fault without a route, and why an address was refused', async (core) => {
  const { page } = core
  await core.reply()
  const health = '**/owner-api/core/health'
  await page.route(health, async (r) => {
    const response = await r.fetch()
    const patch = { chatbot: 'inactive', chatbotReason: 'hermes_disconnected', repliesBlocked: 'storage_failing' }
    await r.fulfill({ response, json: { ...(await response.json()), ...patch } })
  })
  await core.nav('System')
  await page.getByText('Not Replying · Storage Failing · hermes_disconnected', { exact: true }).waitFor()
  await page.unroute(health)
  await page.route(health, (r) => r.fulfill({ status: 403, json: { error: 'host_refused' } }))
  await core.refocus()
  await page.getByText('Open the site by its IP address, not a name.', { exact: true }).waitFor({ timeout: 5_000 })
})

step('heads the send notice and keeps the view on Skip to Content', async (core) => {
  const { page } = core
  await core.reply()
  const chat = listChats(core.app.storage)[0]!.chatId
  await page.goto(new URL(`/app/preview/chats/${chat}/settings#send`, page.url()).href)
  const notice = page.getByText(/Send Message is not available on this standalone installation/)
  await notice.waitFor()
  await page.getByRole('heading', { level: 1, name: 'Send Message' }).waitFor({ timeout: 5_000 })
  await page.getByRole('link', { name: 'Skip to content' }).focus()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(300)
  expect(await notice.count()).toBe(1)
  expect(await page.evaluate('location.hash')).toBe('#send')
  await capture(page, 'send-notice')
  expect(await page.evaluate('document.activeElement?.id')).toBe('workspace')
})
