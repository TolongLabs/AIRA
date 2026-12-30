import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { AxeBuilder } from '@axe-core/playwright'
import { type Browser, chromium, type Page } from 'playwright'
import { expect, it, vi } from 'vitest'
import { type App, createApp } from '../../src/app.js'
import { createStandaloneModelStore } from '../../src/config/standalone-models.js'
import { createLogger } from '../../src/records/logger.js'
import { queueModel, startApp } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

// The one model editor of both installation modes (docs/trd/dashboard-state.md#shared-model-editor).
vi.setConfig({ testTimeout: 180_000 })

const sentinel = 'synthetic-editor-key-sentinel'
const replacement = 'synthetic-editor-key-replacement'
const desktop = { width: 1440, height: 810 }
const phone = { width: 396, height: 704 }

async function listen(server: Server) {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** A model provider that only counts what reaches it. */
async function fakeProvider() {
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(request.url ?? '')
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}')
  })
  return { server, requests, origin: await listen(server) }
}

/** A standalone installation whose activation restarts are driven by the test. */
async function standaloneFixture() {
  const root = tmpDir('aira-browser-editor-')
  const config = testConfig((value) => {
    value.storage.path = root
    value.storage.minFreeMb = 2
    value.storage.criticalFreeMb = 1
    value.gateway.hostDataDir = root
  })
  const restart = vi.fn()
  const model = queueModel([])
  const logs: string[] = []
  let app: App | undefined
  let port = 0
  async function boot() {
    await app?.close()
    app = await createApp({
      config,
      env: { AIRA_INSTALL_MODE: 'standalone' },
      siteDir: resolve('site/dist'),
      clients: { main: model },
      onActivationRequested: restart,
      logger: createLogger({ level: 'debug', module: 'test', sink: (line) => logs.push(String(line)) })
    })
    await app.listen(0, '127.0.0.1')
    port = (await app.listenSite(port, '127.0.0.1')).port
    app.completeStartup()
  }
  await boot()
  const store = createStandaloneModelStore(root, config)
  const file = (suffix: string) =>
    readFileSync(join(root, 'standalone', 'revisions', store.snapshot().savedRevision! + suffix), 'utf8')
  return {
    store,
    file,
    boot,
    restart,
    logs,
    model,
    origin: `http://127.0.0.1:${port}`,
    token: readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim(),
    close: async () => app?.close()
  }
}

/** A host-managed installation with the host settings middleware the route editor reads. */
async function hostFixture() {
  const field = (value: string) => ({ kind: 'string', display: value, value })
  const llm = Object.fromEntries(
    [
      ['transport', 'api'],
      ['fallbackTransport', 'api'],
      ...['main', 'fallback'].flatMap((role) => [
        [role + '.provider', 'openai-compatible'],
        [role + '.model', 'fixture-' + role],
        [role + '.effort', ''],
        [role + '.deepEffort', ''],
        [role + '.baseUrl', 'https://models.invalid/v1']
      ])
    ].map(([name, value]) => [name!, field(value!)])
  )
  const fixtures: Record<string, unknown> = {
    '/api/dashboard': { services: { Core: 'active' }, brain: {}, recent: [] },
    '/api/cron': { jobs: [] },
    '/api/settings': { markets: {} },
    '/api/settings/core_config': {
      revision: 'fixture-revision',
      state: 'current',
      fields: { llm },
      credentials: [],
      router: { available: false, status: 'Unavailable' }
    }
  }
  const server = createServer((request, response) => {
    const value = fixtures[request.url ?? '']
    response.writeHead(value ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(value ?? {}))
  })
  const { app } = await startApp(queueModel([]), {
    env: { AIRA_OWNER_API_ORIGIN: await listen(server) },
    siteDir: resolve('site/dist')
  })
  const origin = `http://127.0.0.1:${(await app.listenSite(0, '127.0.0.1')).port}`
  return { server, origin, token: 'fixture-owner' }
}

const editorAddress = '/app/preview/system/settings#models'

async function open(browser: Browser, origin: string, token: string, seen: string[] = []) {
  const context = await browser.newContext({ viewport: desktop, reducedMotion: 'reduce' })
  const page = await context.newPage()
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  )
  page.on('console', (message) => seen.push(message.text()))
  page.on('response', (response) => {
    seen.push(response.url())
    void response
      .text()
      .then((body) => seen.push(body))
      .catch(() => {})
  })
  await page.goto(origin + '/app/preview/overview')
  await page.getByPlaceholder('owner token').fill(token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('heading', { level: 1, name: 'Overview', exact: true }).waitFor()
  await page.goto(origin + editorAddress)
  await page.locator('.core-model').first().waitFor()
  return page
}

const exact = { exact: true } as const
const state = (page: Page, word: string) => page.locator('.core-save-state strong').getByText(word, exact)
const field = (page: Page, name: string) => page.getByRole('textbox', { name, ...exact })
const toggle = (page: Page, name: string) => page.getByRole('switch', { name })
const save = (page: Page) => page.getByRole('button', { name: 'Save revision', ...exact })
const apply = (page: Page) => page.getByRole('button', { name: 'Apply saved revision', ...exact })
const card = (page: Page, title: string) =>
  page.locator('.core-model').filter({ has: page.getByRole('heading', { name: title, ...exact }) })

async function capture(page: Page, name: string) {
  const folder = process.env.AIRA_DASHBOARD_EVIDENCE_DIR
  if (!folder) return
  await mkdir(folder, { recursive: true })
  await page.screenshot({ path: resolve(folder, name + '.png'), fullPage: true, animations: 'disabled' })
}

it('shows the same cards and route editor in both installations', async () => {
  const standalone = await standaloneFixture()
  const host = await hostFixture()
  const browser = await chromium.launch()
  try {
    const pages = [
      await open(browser, host.origin, host.token),
      await open(browser, standalone.origin, standalone.token)
    ] as const
    await pages[0].getByRole('button', { name: 'Edit reply routes' }).click()
    for (const viewport of [desktop, phone]) {
      const widths: number[][] = []
      for (const [index, page] of pages.entries()) {
        await page.setViewportSize(viewport)
        await page.getByRole('heading', { level: 1, name: 'System', ...exact }).waitFor()
        expect(await page.locator('nav[aria-label="System views"] a').allTextContents()).toEqual([
          'Service Health',
          'Host Settings',
          'Appearance'
        ])
        expect(await page.locator('.core-model h2').allTextContents()).toEqual(['Primary Model', 'Fallback Model'])
        const legends = await page.locator('.core-edit-form legend').allTextContents()
        expect(legends.slice(0, 2)).toEqual(['Primary Model', 'Fallback Model'])
        for (const role of ['main', 'fallback']) {
          for (const name of ['route', 'API provider'])
            await page.getByRole('combobox', { name: `${role} ${name}`, ...exact }).waitFor()
          for (const name of ['model', 'effort', 'deepEffort', 'baseUrl'])
            await field(page, `${role} ${name}`).waitFor()
        }
        const cards = (await page.locator('.core-model-grid').first().boundingBox())!
        const refresh = (await page.getByRole('button', { name: 'Refresh status', ...exact }).boundingBox())!
        const editor = (await page.locator('.core-router').boundingBox())!
        expect(refresh.y).toBeGreaterThanOrEqual(cards.y + cards.height)
        expect(editor.y).toBeGreaterThanOrEqual(refresh.y + refresh.height)
        widths.push([cards.x, cards.width, editor.x, editor.width])
        expect(await page.locator('html').evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(viewport.width)
        await capture(page, `model-editor-${index ? 'standalone' : 'host'}-${viewport.width}`)
      }
      for (const [index, value] of widths[1]!.entries()) expect(Math.abs(value - widths[0]![index]!)).toBeLessThan(3)
    }
    const audit = await new AxeBuilder({ page: pages[1] })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    expect(audit.violations.map((row) => row.id)).toEqual([])

    const tabs = (page: Page) => page.locator('nav[aria-label="Host setting categories"] a').allTextContents()
    expect((await tabs(pages[0])).slice(0, 3)).toEqual(['Models', 'Core Configuration', 'Credentials'])
    expect(await tabs(pages[1])).toEqual(['Models'])
    for (const hash of ['core-config', 'credentials', 'files']) {
      await pages[1].goto(standalone.origin + '/app/preview/system/settings#' + hash)
      await pages[1].getByRole('heading', { name: 'Reply Models', ...exact }).waitFor()
    }
  } finally {
    await browser.close()
    await standalone.close()
    host.server.closeAllConnections()
    host.server.close()
  }
})

it('walks a standalone owner from the first save to a removed key without leaking it', async () => {
  const provider = await fakeProvider()
  const fixture = await standaloneFixture()
  const browser = await chromium.launch()
  const seen: string[] = []
  try {
    const page = await open(browser, fixture.origin, fixture.token, seen)
    const hostRequests: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      const hostRoute = pathname.startsWith('/owner-api/') && !pathname.startsWith('/owner-api/core/')
      if (hostRoute || pathname.startsWith('/api/')) hostRequests.push(pathname)
    })
    await page.reload()

    async function assertNoKey() {
      for (const key of [sentinel, replacement]) {
        expect(await page.content()).not.toContain(key)
        expect(await page.evaluate('JSON.stringify({ ...localStorage, ...sessionStorage })')).not.toContain(key)
        expect(page.url()).not.toContain(key)
        expect(seen.join('\n')).not.toContain(key)
        expect(fixture.logs.join('\n')).not.toContain(key)
      }
    }
    async function activate() {
      const requested = fixture.restart.mock.calls.length
      await apply(page).press('Enter')
      await expect.poll(() => fixture.restart.mock.calls.length).toBe(requested + 1)
      await state(page, 'Applying').waitFor()
      await fixture.boot()
      await state(page, 'Active').waitFor()
      await page.reload()
      await state(page, 'Active').waitFor()
    }

    // First setup: the recommended provider is preselected and nothing is written.
    const providerSelect = page.getByRole('combobox', { name: 'main API provider', ...exact })
    await providerSelect.waitFor()
    expect(await providerSelect.textContent()).toBe('Anthropic')
    expect(await field(page, 'main baseUrl').inputValue()).toBe('https://api.anthropic.com')
    await page.getByText('Anthropic is the recommended choice.').waitFor()
    expect(await toggle(page, 'Use a fallback model').getAttribute('aria-checked')).toBe('false')
    expect(await page.locator('.core-save-state').count()).toBe(0)
    expect(fixture.store.snapshot().savedRevision).toBeNull()

    // The first save, by keyboard only.
    await providerSelect.focus()
    await page.keyboard.press('Enter')
    const focused = () => page.evaluate('document.activeElement.textContent')
    await expect.poll(focused).toBe('Anthropic')
    await page.keyboard.press('ArrowDown')
    await expect.poll(focused).toBe('OpenAI-Compatible')
    await page.keyboard.press('Enter')
    // The select hands focus back to its trigger once it has closed.
    await expect.poll(() => providerSelect.evaluate((el) => el === el.ownerDocument.activeElement)).toBe(true)
    expect(await providerSelect.textContent()).toBe('OpenAI-Compatible')
    await field(page, 'main model').focus()
    await page.keyboard.type('fixture-model')
    expect(await field(page, 'main model').inputValue()).toBe('fixture-model')
    await field(page, 'main baseUrl').fill(provider.origin + '/v1')
    await page.getByLabel('main API key', exact).fill(sentinel)
    await field(page, 'main model').press('Enter')
    await state(page, 'Saved').waitFor()
    await page.getByText('No revision runs yet.').waitFor()
    expect(await page.getByLabel('main API key', exact).inputValue()).toBe('')
    expect(fixture.file('.credentials.json')).toContain(sentinel)
    await assertNoKey()
    await page.reload()
    await state(page, 'Saved').waitFor()
    await activate()
    await card(page, 'Primary Model').getByText('fixture-model', exact).waitFor()

    // The provider is asked only when the owner presses Refresh status.
    await card(page, 'Primary Model').getByText('Not checked yet', exact).waitFor()
    expect(provider.requests).toEqual([])
    await page.getByRole('button', { name: 'Refresh status', ...exact }).press('Enter')
    await card(page, 'Primary Model').getByText('Working', exact).waitFor()
    expect(provider.requests).toEqual(['/v1/models'])
    await page.reload()
    await card(page, 'Primary Model').getByText('Working', exact).waitFor()
    expect(provider.requests).toHaveLength(1)

    // Fallback on: the main key is kept.
    await toggle(page, 'Use a fallback model').press('Space')
    await field(page, 'fallback model').fill('fixture-backup')
    await field(page, 'fallback baseUrl').fill(provider.origin + '/v1')
    await save(page).click()
    await state(page, 'Saved').waitFor()
    await page.getByText(/^Revision .+ still runs\.$/).waitFor()
    expect(JSON.parse(fixture.file('.credentials.json'))).toMatchObject({ main: sentinel, fallback: null })
    await activate()
    await card(page, 'Fallback Model').getByText('fixture-backup', exact).waitFor()

    // One field of the main role: every other saved value stays byte for byte.
    const suffixes = ['.json', '.credentials.json', '.images.json', '.media.json', '.media.credentials.json']
    const before = suffixes.map((suffix) => fixture.file(suffix))
    const revision = fixture.store.snapshot().savedRevision
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await expect.poll(() => fixture.store.snapshot().savedRevision).not.toBe(revision)
    expect(suffixes.map((suffix) => fixture.file(suffix))).toEqual([
      before[0]!.replace('"effort":""', '"effort":"low"'),
      ...before.slice(1)
    ])

    // Fallback off.
    await toggle(page, 'Use a fallback model').click()
    await save(page).click()
    await expect.poll(() => fixture.store.snapshot().saved?.fallback).toBeNull()
    await activate()
    await card(page, 'Fallback Model').getByText('Not configured', exact).waitFor()

    // The key is replaced, then removed.
    await page.getByLabel('main API key', exact).fill(replacement)
    await save(page).click()
    await state(page, 'Saved').waitFor()
    expect(fixture.file('.credentials.json')).toContain(replacement)
    expect(fixture.file('.credentials.json')).not.toContain(sentinel)
    await page.reload()
    await state(page, 'Saved').waitFor()
    await toggle(page, 'Remove the saved key on save').first().click()
    await save(page).click()
    await expect.poll(() => fixture.store.snapshot().saved?.main?.credentialConfigured).toBe(false)
    await activate()
    await card(page, 'Primary Model').getByText('Not configured', exact).waitFor()
    await page.getByText('Setup is still required.').waitFor()

    await assertNoKey()
    expect(hostRequests).toEqual([])
    expect(provider.requests).toHaveLength(1)
    expect(fixture.model.requests).toHaveLength(0)
  } finally {
    await browser.close()
    await fixture.close()
    provider.server.closeAllConnections()
    provider.server.close()
  }
})

it('keeps a stale draft, ignores a late readback and names what still runs after a failed activation', async () => {
  const fixture = await standaloneFixture()
  const main = {
    provider: 'openai-compatible' as const,
    model: 'fixture-model',
    baseUrl: 'http://127.0.0.1:12345/v1',
    effort: '',
    deepEffort: '',
    usdPerMTokIn: 0,
    usdPerMTokOut: 0,
    usdPerMTokCached: 0
  }
  const first = fixture.store.save({ expectedRevision: null, main: { ...main, apiKey: sentinel }, fallback: null })
  fixture.store.requestActivation({ expectedRevision: first.savedRevision })
  await fixture.boot()
  const running = `Revision ${first.savedRevision!.slice(0, 12)}`
  const browser = await chromium.launch()
  try {
    const page = await open(browser, fixture.origin, fixture.token)
    const other = await open(browser, fixture.origin, fixture.token)
    await state(page, 'Active').waitFor()
    await state(other, 'Active').waitFor()

    // Another tab saves first: the stale save keeps the draft and names the differing roles.
    await field(other, 'main model').fill('their-model')
    await save(other).click()
    await state(other, 'Saved').waitFor()
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await page.getByText('Primary Model differs: Model ID, Normal effort').waitFor()
    expect(await field(page, 'main effort').inputValue()).toBe('low')
    await page.getByRole('button', { name: 'Save my draft over the new revision' }).click()
    await expect.poll(() => fixture.store.snapshot().saved?.main?.effort).toBe('low')
    // Only the owner's change moved: the other tab's model stays.
    expect(fixture.store.snapshot().saved?.main?.model).toBe('their-model')

    // The second tab is now stale and discards.
    await field(other, 'main deepEffort').fill('high')
    await save(other).click()
    await other.getByRole('button', { name: 'Discard draft' }).click()
    expect(await field(other, 'main deepEffort').inputValue()).toBe('')
    expect(await field(other, 'main effort').inputValue()).toBe('low')

    // A readback that was answered before a save arrives after it and changes nothing.
    await page.reload()
    await state(page, 'Saved').waitFor()
    let release = () => {}
    let held = false
    const address = '**/owner-api/core/standalone-config'
    await page.route(address, async (route) => {
      if (route.request().method() !== 'GET' || held) return route.continue()
      const response = await route.fetch()
      held = true
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ response })
    })
    await page.evaluate("window.dispatchEvent(new Event('focus'))")
    await expect.poll(() => held).toBe(true)
    await field(page, 'main model').fill('newest-model')
    await save(page).click()
    await page.getByText('openai-compatible · newest-model · key saved', exact).waitFor()
    const answered = page.waitForResponse((response) => response.url().endsWith('/standalone-config'))
    release()
    await answered
    await page.waitForTimeout(500)
    await page.getByRole('button', { name: 'Reset to saved' }).click()
    expect(await field(page, 'main model').inputValue()).toBe('newest-model')
    expect(await page.getByText('Settings changed in another session.').count()).toBe(0)
    await page.unroute(address)

    // A failed activation names the revision that still runs.
    await apply(page).click()
    await expect.poll(() => fixture.restart.mock.calls.length).toBe(1)
    const failing = fixture.store.beginBoot().revision!
    fixture.store.failActivation(failing)
    await state(page, 'Failed').waitFor()
    await page.getByText(running + ' still runs.').waitFor()
    await page.reload()
    await state(page, 'Failed').waitFor()
    await page.getByText(running + ' still runs.').waitFor()

    // Without an answer by the deadline the state is Unknown.
    await page.clock.install()
    await page.reload()
    await state(page, 'Failed').waitFor()
    await apply(page).click()
    await state(page, 'Applying').waitFor()
    await expect.poll(() => fixture.restart.mock.calls.length).toBe(2)
    await page.clock.fastForward(61_000)
    await state(page, 'Unknown').waitFor()
    await page.getByText(running + ' still runs.').waitFor()
    await page.reload()
    await state(page, 'Applying').waitFor()
    await fixture.boot()
    await page.clock.fastForward(3_000)
    await state(page, 'Active').waitFor()

    // A provider this page does not offer stays visible and is kept.
    await page.route(address, async (route) => {
      if (route.request().method() === 'PUT') {
        expect(route.request().postDataJSON().main.provider).toBe('fixture-provider')
        return route.fulfill({ status: 400, json: { error: 'model_config_invalid' } })
      }
      const response = await route.fetch()
      const body = await response.json()
      body.saved.main.provider = 'fixture-provider'
      await route.fulfill({ response, json: body })
    })
    await page.reload()
    const select = page.getByRole('combobox', { name: 'main API provider', ...exact })
    await select.getByText('fixture-provider', exact).waitFor()
    await save(page).click()
    await page.getByText(/model_config_invalid/).waitFor()
    expect(await select.textContent()).toBe('fixture-provider')
  } finally {
    await browser.close()
    await fixture.close()
  }
})
