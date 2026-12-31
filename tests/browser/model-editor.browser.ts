import { readFileSync, writeFileSync } from 'node:fs'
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
    root,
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
async function hostFixture(settingsState: 'current' | 'pending' = 'current') {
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
    '/api/settings/core_apply': { ok: true },
    '/api/settings/core_config': {
      revision: 'fixture-revision',
      state: settingsState,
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
const group = (page: Page, role: string) =>
  page.getByRole('group', { name: role === 'main' ? 'Primary Model' : 'Fallback Model', ...exact })
const labels: Record<string, string> = {
  model: 'Model ID',
  effort: 'Normal effort',
  deepEffort: 'Deep effort',
  baseUrl: 'API endpoint'
}
/** `main model` is the Model ID box of the Primary Model group. */
const field = (page: Page, name: string) => {
  const [role, key] = name.split(' ') as [string, string]
  return group(page, role).getByRole('textbox', { name: labels[key]!, ...exact })
}
const choice = (page: Page, role: string, name: string) => group(page, role).getByRole('combobox', { name, ...exact })
const secret = (page: Page, role: string) => group(page, role).getByLabel('API key', exact)
const toggle = (page: Page, name: string) => page.getByRole('switch', { name })
const save = (page: Page) => page.getByRole('button', { name: 'Save revision', ...exact })
const apply = (page: Page) => page.getByRole('button', { name: 'Apply saved revision', ...exact })
const bar = (page: Page) => page.getByRole('group', { name: 'Pending changes', ...exact })
const barText = (page: Page, title: string) => page.getByRole('status').getByText(title, exact)
const discardChanges = (page: Page) => page.getByRole('button', { name: 'Discard changes', ...exact })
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
          for (const name of ['Route', 'API provider']) await choice(page, role, name).waitFor()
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
      // A key press does not wait for the button, which stays off until the page has the answer of the last Save.
      await expect.poll(() => apply(page).isEnabled()).toBe(true)
      await apply(page).press('Enter')
      await expect.poll(() => fixture.restart.mock.calls.length).toBe(requested + 1)
      await state(page, 'Applying').waitFor()
      await fixture.boot()
      await state(page, 'Active').waitFor()
      await page.reload()
      await state(page, 'Active').waitFor()
    }

    // First setup: the recommended provider is preselected and nothing is written.
    const providerSelect = choice(page, 'main', 'API provider')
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
    // Leaving Anthropic cleared the recommended endpoint the owner had not touched.
    expect(await field(page, 'main baseUrl').inputValue()).toBe('')
    await field(page, 'main model').focus()
    await page.keyboard.type('fixture-model')
    expect(await field(page, 'main model').inputValue()).toBe('fixture-model')
    await field(page, 'main baseUrl').fill(provider.origin + '/v1')
    await secret(page, 'main').fill(sentinel)
    await field(page, 'main model').press('Enter')
    await state(page, 'Saved').waitFor()
    await page.getByText('No revision runs yet.').waitFor()
    expect(await secret(page, 'main').inputValue()).toBe('')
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
    await secret(page, 'main').fill(replacement)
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

    // Another tab saves another role first: the stale save keeps the draft and can move onto it.
    await toggle(other, 'Use a fallback model').click()
    await field(other, 'fallback model').fill('their-model')
    await save(other).click()
    await state(other, 'Saved').waitFor()
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await page.getByText('Fallback Model differs: On or off').waitFor()
    expect(await field(page, 'main effort').inputValue()).toBe('low')
    await page.getByRole('button', { name: 'Save my draft over the new revision' }).click()
    await expect.poll(() => fixture.store.snapshot().saved?.main?.effort).toBe('low')
    // Only the owner's role moved: the other tab's fallback stays.
    expect(fixture.store.snapshot().saved?.fallback?.model).toBe('their-model')

    // The second tab now changes the same role, so it can only discard.
    await field(other, 'main deepEffort').fill('high')
    await save(other).click()
    await other.getByText('Both sessions changed the same role.').waitFor()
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
    // The old readback made no change of it, so nothing is unsaved.
    expect(await discardChanges(page).count()).toBe(0)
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
    const last = running.replace('Revision', 'Last confirmed applied revision')
    await page.getByText(last + '. Which revision runs now is not known.').waitFor()
    expect(await page.getByText(running + ' still runs.').count()).toBe(0)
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
      // Equal revision ids must carry equal values, so both pairs name it.
      body.saved.main.provider = 'fixture-provider'
      body.applied.main.provider = 'fixture-provider'
      await route.fulfill({ response, json: body })
    })
    await page.reload()
    const select = choice(page, 'main', 'API provider')
    await select.getByText('fixture-provider', exact).waitFor()
    await field(page, 'main effort').fill('high')
    await save(page).click()
    await page.getByText(/model_config_invalid/).waitFor()
    expect(await select.textContent()).toBe('fixture-provider')
  } finally {
    await browser.close()
    await fixture.close()
  }
})

const target = {
  provider: 'openai-compatible' as const,
  model: 'fixture-model',
  baseUrl: 'http://127.0.0.1:12345/v1',
  effort: '',
  deepEffort: '',
  usdPerMTokIn: 0,
  usdPerMTokOut: 0,
  usdPerMTokCached: 0
}
const configAddress = '**/owner-api/core/standalone-config'

/** A standalone page on one applied revision, with short waits. */
async function applied(run: (page: Page, fixture: Awaited<ReturnType<typeof standaloneFixture>>) => Promise<void>) {
  const fixture = await standaloneFixture()
  const first = fixture.store.save({
    expectedRevision: null,
    main: { ...target, apiKey: sentinel },
    fallback: { ...target, model: 'fixture-backup', apiKey: sentinel }
  })
  fixture.store.requestActivation({ expectedRevision: first.savedRevision })
  await fixture.boot()
  const browser = await chromium.launch()
  try {
    const page = await open(browser, fixture.origin, fixture.token)
    page.setDefaultTimeout(8_000)
    await state(page, 'Active').waitFor()
    await run(page, fixture)
  } finally {
    await browser.close()
    await fixture.close()
  }
}
const revisionOf = (fixture: Awaited<ReturnType<typeof standaloneFixture>>) => fixture.store.snapshot().savedRevision
const discard = (page: Page) => page.getByRole('button', { name: 'Discard draft', ...exact })
const overwrite = (page: Page) => page.getByRole('button', { name: 'Save my draft over the new revision', ...exact })
const refocus = (page: Page) => page.evaluate("window.dispatchEvent(new Event('focus'))")

it('offers only Discard when both sessions changed the role that holds a typed key', () =>
  applied(async (page, fixture) => {
    await secret(page, 'main').fill(replacement)
    const theirs = fixture.store.save({
      expectedRevision: revisionOf(fixture),
      main: { ...target, baseUrl: 'http://127.0.0.1:9/v1' },
      fallback: { ...target, model: 'fixture-backup' }
    })
    await save(page).click()
    await page.getByText('Primary Model differs: API endpoint, New key').waitFor()
    expect(await overwrite(page).count()).toBe(0)
    expect(await secret(page, 'main').inputValue()).toBe(replacement)
    expect(revisionOf(fixture)).toBe(theirs.savedRevision)
    await discard(page).click()
    expect(await secret(page, 'main').inputValue()).toBe('')
    expect(await field(page, 'main baseUrl').inputValue()).toBe('http://127.0.0.1:9/v1')
  }))

it('asks before a saved key follows the role to another endpoint', () =>
  applied(async (page, fixture) => {
    const before = revisionOf(fixture)
    await field(page, 'main baseUrl').fill('http://127.0.0.1:9/v1')
    const main = group(page, 'main')
    await main.getByText('The saved key will be sent to the new endpoint.').waitFor()
    await save(page).click()
    await page.getByText(/Choose what happens to the saved key of the primary model/).waitFor()
    expect(revisionOf(fixture)).toBe(before)
    await main.getByRole('switch', { name: 'Keep the saved key for the new endpoint', ...exact }).click()
    await save(page).click()
    await state(page, 'Saved').waitFor()
    expect(fixture.store.snapshot().saved?.main?.baseUrl).toBe('http://127.0.0.1:9/v1')
    await main.getByRole('switch', { name: 'Send images to the main model', ...exact }).waitFor()
  }))

it('keeps the valid baseline through an invalid or older readback and saves nothing meanwhile', () =>
  applied(async (page, fixture) => {
    const writes: unknown[] = []
    let shape: 'invalid' | 'unreadable' | 'valid' | 'older' = 'invalid'
    await page.route(configAddress, async (route) => {
      if (route.request().method() === 'PUT') {
        writes.push(route.request().postDataJSON())
        return route.continue()
      }
      const response = await route.fetch()
      const body = await response.json()
      if (shape === 'invalid') Object.assign(body, { configuration: 'invalid', saved: null, applied: null })
      if (shape === 'unreadable')
        Object.assign(body, { configuration: 'invalid', savedRevision: null, saved: null, applied: null })
      if (shape === 'older') delete body.optionalRoles
      await route.fulfill({ response, json: body })
    })
    await refocus(page)
    await state(page, 'Failed').waitFor()
    expect(await field(page, 'main effort').isDisabled()).toBe(true)
    expect(await field(page, 'fallback model').inputValue()).toBe('fixture-backup')
    expect(await bar(page).count()).toBe(0)
    shape = 'valid'
    await refocus(page)
    await state(page, 'Active').waitFor()
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0]).toMatchObject({ fallback: { model: 'fixture-backup' }, main: { effort: 'low' } })
    await state(page, 'Saved').waitFor()

    // A first load that cannot read even the revision seeds nothing to go stale.
    shape = 'unreadable'
    await page.reload()
    await state(page, 'Failed').waitFor()
    shape = 'valid'
    await refocus(page)
    await state(page, 'Saved').waitFor()
    expect(await page.getByText('Settings changed in another session.').count()).toBe(0)
    expect(await field(page, 'main effort').inputValue()).toBe('low')

    shape = 'older'
    await refocus(page)
    await page.getByRole('group', { name: 'Media Model', ...exact }).waitFor({ state: 'detached' })
    await field(page, 'main deepEffort').fill('high')
    await save(page).click()
    await page.getByText(/An older core may be running/).waitFor()
    expect(writes).toHaveLength(1)
    expect(fixture.store.snapshot().saved?.main?.deepEffort).toBe('')
  }))

it('ends a hanging activation at the deadline and shows Unknown, not the earlier failure', () =>
  applied(async (page, fixture) => {
    await field(page, 'main model').fill('next-model')
    await save(page).click()
    await state(page, 'Saved').waitFor()
    fixture.store.requestActivation({ expectedRevision: revisionOf(fixture) })
    fixture.store.failActivation(fixture.store.beginBoot().revision!)
    await page.clock.install()
    await page.reload()
    await state(page, 'Failed').waitFor()
    let release = () => {}
    await page.route(configAddress + '/activate', async (route) => {
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ status: 500, json: { error: 'internal' } })
    })
    await apply(page).click()
    // Unanswered, the activation is not known to be accepted.
    await expect.poll(() => apply(page).isDisabled()).toBe(true)
    expect(await state(page, 'Applying').count()).toBe(0)
    await page.clock.fastForward(61_000)
    await state(page, 'Unknown').waitFor()
    // Refresh reads again, and the answer counts.
    fixture.store.save({ expectedRevision: revisionOf(fixture), main: { ...target, model: 'later' }, fallback: null })
    await page.getByRole('button', { name: 'Refresh', ...exact }).click()
    await page.getByText('openai-compatible · later · key saved', exact).waitFor()
    release()
    await page.waitForTimeout(500)
    expect(await page.getByText(/internal error/).count()).toBe(0)
  }))

it('shows Unknown after a refused save that it cannot read back', () =>
  applied(async (page) => {
    await page.route(configAddress, (route) =>
      route.request().method() === 'PUT'
        ? route.fulfill({ status: 409, json: { error: 'stale_revision' } })
        : route.abort()
    )
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await state(page, 'Unknown').waitFor()
    expect(await state(page, 'Active').count()).toBe(0)
  }))

it('shows no status that another revision or model answered for', () =>
  applied(async (page) => {
    await card(page, 'Primary Model').getByText('Not checked yet', exact).waitFor()
    await page.route('**/owner-api/core/model-status**', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      body.revision = '99999999-9999-4999-8999-999999999999'
      await route.fulfill({ response, json: body })
    })
    await page.reload()
    await state(page, 'Active').waitFor()
    await page.waitForTimeout(1_000)
    expect(await card(page, 'Primary Model').locator('.core-model-status p').count()).toBe(0)
  }))

it('keeps the pending Apply control of the host page when the settings read fails', async () => {
  const host = await hostFixture('pending')
  const browser = await chromium.launch()
  try {
    const page = await open(browser, host.origin, host.token)
    page.setDefaultTimeout(8_000)
    const pending = page.getByRole('button', { name: 'Apply saved changes', ...exact })
    await pending.waitFor()
    await page.route('**/owner-api/settings/core_config', (route) => route.abort())
    await page.getByRole('button', { name: 'Refresh', ...exact }).click()
    await page.getByText('The host settings middleware is unavailable. Refresh to reconnect.').waitFor()
    await state(page, 'Unknown').waitFor()
    expect(await pending.count()).toBe(1)
    await page.goto(host.origin + '/app/preview/system/settings#core-config')
    await page.getByText('Edit the Installed config.yml, Then Apply Saved Changes to the Core.', exact).waitFor()
  } finally {
    await browser.close()
    host.server.closeAllConnections()
    host.server.close()
  }
})

/** Answers the readback with `change` applied to the real one, until it returns undefined. */
interface Answer {
  optionalRoles?: unknown
  cachedStatus?: unknown
  saved: { fallback?: unknown; main: { credentialConfigured?: boolean } }
  applied?: unknown
}
async function reshape(page: Page, change: { read?: (body: Answer) => void }) {
  const writes: unknown[] = []
  await page.route(configAddress, async (route) => {
    if (route.request().method() === 'PUT') {
      writes.push(route.request().postDataJSON())
      return route.continue()
    }
    const response = await route.fetch()
    const body = await response.json()
    change.read?.(body)
    await route.fulfill({ response, json: body })
  })
  return writes
}

it('keeps the baseline, the draft and the typed key through a partial readback and an empty write answer', () =>
  applied(async (page, fixture) => {
    const change: { read?: (body: Answer) => void } = {
      read: (body) => {
        delete body.saved.fallback
        delete body.saved.main.credentialConfigured
      }
    }
    await reshape(page, change)
    await refocus(page)
    await state(page, 'Unknown').waitFor()
    expect(await field(page, 'main effort').isDisabled()).toBe(true)
    expect(await field(page, 'fallback model').inputValue()).toBe('fixture-backup')
    delete change.read
    await refocus(page)
    await state(page, 'Active').waitFor()
    await page.unroute(configAddress)

    const before = revisionOf(fixture)
    await field(page, 'main effort').fill('low')
    await secret(page, 'main').fill(replacement)
    await page.route(configAddress, (route) =>
      route.request().method() === 'PUT' ? route.fulfill({ status: 200, json: {} }) : route.abort()
    )
    await save(page).click()
    await state(page, 'Unknown').waitFor()
    expect(await field(page, 'main effort').inputValue()).toBe('low')
    expect(await secret(page, 'main').inputValue()).toBe(replacement)
    expect(await page.getByText('Saved. Apply to activate it.').count()).toBe(0)
    expect(revisionOf(fixture)).toBe(before)
  }))

it('clears a typed key when its provider or endpoint changes, and says so', () =>
  applied(async (page) => {
    await secret(page, 'main').fill(replacement)
    await field(page, 'main baseUrl').fill('http://127.0.0.1:9/v1')
    expect(await secret(page, 'main').inputValue()).toBe('')
    await group(page, 'main').getByText('The typed key was for the previous endpoint and was cleared.').waitFor()
    await group(page, 'main').getByText('The saved key will be sent to the new endpoint.').waitFor()
    await secret(page, 'fallback').fill(replacement)
    await choice(page, 'fallback', 'API provider').click()
    await page.getByRole('option', { name: 'Anthropic', ...exact }).click()
    await expect.poll(() => secret(page, 'fallback').inputValue()).toBe('')
  }))

it('records capabilities from write answers too and blocks writes while one is lost', () =>
  applied(async (page) => {
    let older = true
    const writes = await reshape(page, {
      read: (body) => {
        if (older) delete body.optionalRoles
      }
    })
    await page.reload()
    await state(page, 'Active').waitFor()
    // Only the write answer advertises the media role.
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await expect.poll(() => writes.length).toBe(1)
    await state(page, 'Saved').waitFor()
    await refocus(page)
    await page.getByText(/An older core may be running/).waitFor()
    expect(await apply(page).isDisabled()).toBe(true)
    await field(page, 'main deepEffort').fill('high')
    await save(page).click()
    await page.waitForTimeout(300)
    expect(writes).toHaveLength(1)

    older = false
    await refocus(page)
    await page.getByText(/An older core may be running/).waitFor({ state: 'detached' })
    await discardChanges(page).click()
    await expect.poll(() => apply(page).isDisabled()).toBe(false)
  }))

it('forgets a typed media key when its field leaves the page', () =>
  applied(async (page, fixture) => {
    await toggle(page, 'Use a media model').click()
    const media = page.getByRole('group', { name: 'Media Model', ...exact })
    await media.getByRole('textbox', { name: 'Model ID', ...exact }).fill('fixture-gemini')
    await media.getByLabel('API key', exact).fill(replacement)
    const change: { read?: (body: Answer) => void } = { read: (body) => delete body.optionalRoles }
    await reshape(page, change)
    await refocus(page)
    await media.waitFor({ state: 'detached' })
    delete change.read
    await refocus(page)
    await media.waitFor()
    expect(await media.getByLabel('API key', exact).inputValue()).toBe('')
    fixture.store.save({
      expectedRevision: revisionOf(fixture),
      main: { ...target, effort: 'high' },
      fallback: null,
      media: { provider: 'gemini', model: 'their-gemini', apiKey: sentinel }
    })
    await refocus(page)
    await page.getByText(/Media Model differs/).waitFor()
    expect(await page.getByText(/New key/).count()).toBe(0)
  }))

it('asks for a model before it submits a key for an empty role', () =>
  applied(async (page, fixture) => {
    const writes = await reshape(page, {})
    fixture.store.save({ expectedRevision: revisionOf(fixture), main: null, fallback: null })
    await page.reload()
    await secret(page, 'main').fill(replacement)
    await save(page).click()
    await page.getByText(/Enter a model ID and an endpoint for the primary model/).waitFor()
    expect(writes).toEqual([])
    expect(await secret(page, 'main').inputValue()).toBe(replacement)
  }))

it('drops an activation readback that arrives after the deadline', () =>
  applied(async (page, fixture) => {
    await field(page, 'main model').fill('next-model')
    await save(page).click()
    await state(page, 'Saved').waitFor()
    await page.clock.install()
    await page.reload()
    await state(page, 'Saved').waitFor()
    let release = () => {}
    let held = false
    await page.route(configAddress, async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      held = true
      await new Promise<void>((done) => (release = done))
      // What a later commit would say.
      Object.assign(body, {
        configuration: 'configured',
        activation: 'idle',
        appliedRevision: body.savedRevision,
        applied: body.saved
      })
      await route.fulfill({ response, json: body }).catch(() => {})
    })
    await apply(page).click()
    await expect.poll(() => held).toBe(true)
    expect(fixture.restart).toHaveBeenCalled()
    await page.clock.fastForward(61_000)
    await state(page, 'Unknown').waitFor()
    release()
    await page.waitForTimeout(700)
    expect(await state(page, 'Unknown').count()).toBe(1)
  }))

it('withdraws everything on a refused credential and never repeats the write that met it', () =>
  applied(async (page, fixture) => {
    let posts = 0
    await page.route(configAddress + '/activate', (route) => {
      posts++
      return posts === 1 ? route.fulfill({ status: 401, json: { error: 'unauthorized' } }) : route.continue()
    })
    await field(page, 'main model').fill('next-model')
    await save(page).click()
    await state(page, 'Saved').waitFor()
    await apply(page).click()
    await page.getByText('The core refused the owner token.').waitFor()
    expect(await page.locator('.core-model').count()).toBe(0)
    expect(await page.getByText('next-model').count()).toBe(0)
    expect(await page.getByText('127.0.0.1:12345').count()).toBe(0)
    await page.getByPlaceholder('owner token').fill(fixture.token)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await state(page, 'Saved').waitFor()
    await page.waitForTimeout(500)
    expect(posts).toBe(1)
    expect(fixture.restart).not.toHaveBeenCalled()
  }))

it('asks again when the new credential is refused as well, and keeps the draft', () =>
  applied(async (page, fixture) => {
    let refuse = true
    let refusedReads = 0
    await page.route(configAddress, (route) => {
      if (!refuse) return route.continue()
      refusedReads++
      return route.fulfill({ status: 401, json: { error: 'unauthorized' } })
    })
    await field(page, 'main model').fill('next-model')
    await refocus(page)
    await page.getByPlaceholder('owner token').fill(fixture.token)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect.poll(() => refusedReads).toBeGreaterThan(1)
    await page.getByPlaceholder('owner token').waitFor()
    refuse = false
    await page.getByPlaceholder('owner token').fill(fixture.token)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect.poll(() => field(page, 'main model').inputValue()).toBe('next-model')
  }))

it('leaves a refused write unconfirmed until it has read again', () =>
  applied(async (page) => {
    await page.route(configAddress, (route) =>
      route.request().method() === 'PUT'
        ? route.fulfill({ status: 400, json: { error: 'model_config_invalid' } })
        : route.abort()
    )
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await page.getByText(/model_config_invalid/).waitFor()
    await state(page, 'Unknown').waitFor()
  }))

it('offers only Discard while both sessions changed the same role', () =>
  applied(async (page, fixture) => {
    await field(page, 'main effort').fill('low')
    fixture.store.save({ expectedRevision: revisionOf(fixture), main: { ...target, effort: 'high' }, fallback: null })
    await refocus(page)
    await page.getByText('Both sessions changed the same role.').waitFor()
    expect(await apply(page).count()).toBe(0)
    expect(await discardChanges(page).count()).toBe(0)
    await bar(page)
      .getByRole('button', { name: 'Review', ...exact })
      .waitFor()
    expect(await overwrite(page).count()).toBe(0)
    await discard(page).click()
    await expect.poll(() => apply(page).isDisabled()).toBe(false)
  }))

it('never reads status automatically from a core that does not advertise the cached answer', () =>
  applied(async (page) => {
    const status: string[] = []
    page.on('request', (request) => {
      if (request.url().includes('/model-status')) status.push(new URL(request.url()).pathname)
    })
    await page.reload()
    await state(page, 'Active').waitFor()
    await expect.poll(() => status).toEqual(['/owner-api/core/model-status/cached'])
    status.length = 0
    // The core is rolled back under the open page.
    await reshape(page, { read: (body) => delete body.cachedStatus })
    await refocus(page)
    await page.waitForTimeout(500)
    await page.reload()
    await state(page, 'Active').waitFor()
    await page.waitForTimeout(500)
    expect(status).toEqual([])
    expect(await page.getByRole('button', { name: 'Refresh status', ...exact }).isDisabled()).toBe(true)
  }))

it('keeps the editor and the draft under a malformed status answer', () =>
  applied(async (page, fixture) => {
    const revision = fixture.store.snapshot().appliedRevision
    await field(page, 'main effort').fill('low')
    await page.route('**/owner-api/core/model-status**', (route) => route.fulfill({ json: { revision } }))
    await page.getByRole('button', { name: 'Refresh status', ...exact }).click()
    await card(page, 'Primary Model').getByText('Status unavailable', exact).waitFor()
    expect(await field(page, 'main effort').inputValue()).toBe('low')
  }))

it('shows Unknown when the host settings read fails, first and while applying', async () => {
  const host = await hostFixture('pending')
  const browser = await chromium.launch()
  try {
    const page = await open(browser, host.origin, host.token)
    page.setDefaultTimeout(8_000)
    const address = '**/owner-api/settings/core_config'
    const unavailable = page.getByText('The host settings middleware is unavailable. Refresh to reconnect.')
    await page.route(address, (route) => route.abort())
    await page.reload()
    await unavailable.waitFor()
    await state(page, 'Unknown').waitFor()
    await page.unroute(address)
    await page.getByRole('button', { name: 'Refresh', ...exact }).click()
    const pending = page.getByRole('button', { name: 'Apply saved changes', ...exact })
    await state(page, 'Saved').waitFor()
    await page.route(address, (route) => route.abort())
    await pending.click()
    await unavailable.waitFor()
    // The page still waits for that activation, so it is not unknown yet.
    await state(page, 'Applying').waitFor()
    await barText(page, 'Applying changes').waitFor()
    expect(await pending.count()).toBe(0)
  } finally {
    await browser.close()
    host.server.closeAllConnections()
    host.server.close()
  }
})

it('ends a hanging save at the deadline and ignores what it answers later', () =>
  applied(async (page, fixture) => {
    await page.clock.install()
    await page.reload()
    await state(page, 'Active').waitFor()
    let release = () => {}
    let held = false
    await page.route(configAddress, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      held = true
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ status: 500, json: { error: 'internal' } }).catch(() => {})
    })
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await expect.poll(() => held).toBe(true)
    await page.clock.fastForward(61_000)
    await expect.poll(() => save(page).isDisabled()).toBe(false)
    expect(await field(page, 'main effort').inputValue()).toBe('low')
    release()
    await page.waitForTimeout(500)
    expect(await page.getByText(/internal error/).count()).toBe(0)
    expect(fixture.store.snapshot().saved?.main?.effort).toBe('')
  }))

const watcher = { provider: 'gemini' as const, model: 'fixture-watcher' }
const olderCore = (body: Answer) => {
  delete body.optionalRoles
  for (const pair of [body.saved, body.applied] as unknown as Record<string, unknown>[]) delete pair?.media
}

for (const theirs of ['another role', 'the same role'] as const)
  it(`keeps the baseline through a capability rollback when ${theirs} changed`, () =>
    applied(async (page, fixture) => {
      fixture.store.save({
        expectedRevision: revisionOf(fixture),
        main: target,
        fallback: { ...target, model: 'fixture-backup' },
        media: { ...watcher, apiKey: sentinel }
      })
      await page.reload()
      await toggle(page, 'Use a media model').click()
      const change: { read?: (body: Answer) => void } = { read: olderCore }
      const writes = await reshape(page, change)
      await refocus(page)
      await page.getByText(/An older core may be running/).waitFor()
      delete change.read
      fixture.store.save({
        expectedRevision: revisionOf(fixture),
        main: target,
        fallback: { ...target, model: 'their-backup' },
        ...(theirs === 'the same role' ? { media: { ...watcher, model: 'their-watcher' } } : {})
      })
      await refocus(page)
      if (theirs === 'the same role') {
        await page.getByText('Both sessions changed the same role.').waitFor()
        expect(await overwrite(page).count()).toBe(0)
        return
      }
      await overwrite(page).click()
      await expect.poll(() => writes.length).toBe(1)
      expect(writes[0]).toMatchObject({ media: null, fallback: { model: 'their-backup' } })
    }))

it('never rebases or saves over a revision that lost an offered role', () =>
  applied(async (page, fixture) => {
    fixture.store.save({ expectedRevision: revisionOf(fixture), main: target, fallback: null, media: watcher })
    await page.reload()
    await field(page, 'main effort').fill('low')
    fixture.store.save({ expectedRevision: revisionOf(fixture), main: target, fallback: null })
    const writes = await reshape(page, { read: olderCore })
    await refocus(page)
    await page.getByText(/An older core may be running/).waitFor()
    await discard(page).waitFor()
    expect(await overwrite(page).count()).toBe(0)
    expect(writes).toEqual([])
  }))

for (const action of ['save', 'apply'] as const)
  it(`never sends a ${action} again under a credential another tab stored`, () =>
    applied(async (page, fixture) => {
      await field(page, 'main model').fill('next-model')
      if (action === 'apply') {
        await save(page).click()
        await state(page, 'Saved').waitFor()
      }
      const before = revisionOf(fixture)
      const other = await page.context().newPage()
      // It only stores a credential. A request of its own would be refused and clear the one that this page sends.
      await other.route('**/owner-api/**', (route) => route.abort())
      await other.goto(fixture.origin + '/app/preview/system/appearance')
      let release = () => {}
      let sends = 0
      await page.route(action === 'save' ? configAddress : configAddress + '/activate', async (route) => {
        if (route.request().method() === 'GET') return route.continue()
        sends++
        await new Promise<void>((done) => (release = done))
        await route.continue()
      })
      // This request carries a credential that the other tab then replaces.
      await page.evaluate("localStorage.setItem('tolongai-token', 'replaced-credential')")
      await (action === 'save' ? save(page) : apply(page)).click()
      await expect.poll(() => sends).toBe(1)
      await other.evaluate(`localStorage.setItem('tolongai-token', ${JSON.stringify(fixture.token)})`)
      release()
      await page.getByText(/was not sent. Sign in and try again/).waitFor()
      await page.waitForTimeout(500)
      expect(sends).toBe(1)
      expect(revisionOf(fixture)).toBe(before)
      expect(fixture.restart).not.toHaveBeenCalled()
      expect(await page.getByText('Saved. Apply to activate it.').count()).toBe(action === 'apply' ? 1 : 0)
    }))

for (const request of ['save', 'status refresh'] as const)
  it(`does not send a refused ${request} again after sign-in`, () =>
    applied(async (page, fixture) => {
      let sends = 0
      const address = request === 'save' ? configAddress : '**/owner-api/core/model-status?refresh=1'
      await page.route(address, (route) => {
        if (request === 'save' && route.request().method() !== 'PUT') return route.continue()
        sends++
        return sends === 1 ? route.fulfill({ status: 401, json: { error: 'unauthorized' } }) : route.continue()
      })
      await field(page, 'main effort').fill('low')
      if (request === 'save') await save(page).click()
      else await page.getByRole('button', { name: 'Refresh status', ...exact }).click()
      await page.getByPlaceholder('owner token').fill(fixture.token)
      await page.getByRole('button', { name: 'Sign in' }).click()
      await page.getByText(/was not sent. Sign in and try again/).waitFor()
      await page.waitForTimeout(500)
      expect(sends).toBe(1)
      expect(await save(page).isDisabled()).toBe(false)
    }))

for (const action of ['save', 'apply'] as const)
  it(`releases the page at the one deadline when the recovery of a lost ${action} hangs`, () =>
    applied(async (page) => {
      await field(page, 'main model').fill('next-model')
      if (action === 'apply') {
        await save(page).click()
        await state(page, 'Saved').waitFor()
      }
      await page.clock.install()
      await page.reload()
      await state(page, action === 'apply' ? 'Saved' : 'Active').waitFor()
      if (action === 'save') await field(page, 'main effort').fill('low')
      let lose = () => {}
      let held = false
      let lost = false
      await page.route(configAddress + (action === 'apply' ? '/activate' : ''), async (route) => {
        if (route.request().method() === 'GET') {
          if (lost) return
          return route.continue()
        }
        held = true
        await new Promise<void>((done) => (lose = done))
        lost = true
        await route.abort()
      })
      if (action === 'apply') await page.route(configAddress, (route) => (lost ? undefined : route.continue()))
      await (action === 'save' ? save(page) : apply(page)).click()
      await expect.poll(() => held).toBe(true)
      await page.clock.fastForward(50_000)
      lose()
      await page.waitForTimeout(300)
      await page.clock.fastForward(11_000)
      await state(page, 'Unknown').waitFor()
      expect(await page.getByRole('button', { name: 'Refresh', ...exact }).isDisabled()).toBe(false)
      expect(await field(page, 'main model').isDisabled()).toBe(false)
    }))

it('starts no second wait when a lost activation answer is recovered late', () =>
  applied(async (page, fixture) => {
    await field(page, 'main model').fill('next-model')
    await save(page).click()
    await state(page, 'Saved').waitFor()
    await page.clock.install()
    await page.reload()
    await state(page, 'Saved').waitFor()
    let lose = () => {}
    let held = false
    await page.route(configAddress + '/activate', async (route) => {
      await route.fetch()
      held = true
      await new Promise<void>((done) => (lose = done))
      await route.abort()
    })
    await apply(page).click()
    await expect.poll(() => held).toBe(true)
    expect(fixture.restart).toHaveBeenCalled()
    await page.clock.fastForward(50_000)
    lose()
    await page.waitForTimeout(500)
    await page.clock.fastForward(11_000)
    await state(page, 'Unknown').waitFor()
  }))

it('calls the applied revision of an invalid store recorded until health confirms it runs', () =>
  applied(async (page, fixture) => {
    const id = revisionOf(fixture)!
    writeFileSync(join(fixture.root, 'standalone', 'revisions', id + '.json'), 'unreadable')
    await refocus(page)
    await page.getByText(/The core confirms that it still runs/).waitFor()
    // Its targets are withheld, which says nothing about a key or a model.
    const cards = page.locator('.core-model')
    await expect.poll(() => cards.getByText('Unavailable', exact).count()).toBe(2)
    expect(await cards.getByText(/Not configured|Not set|No key/).count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Refresh status' }).isDisabled()).toBe(true)
    await fixture.boot()
    await page.reload()
    await page.getByText(/The core has not confirmed that it runs/).waitFor()
    expect(await page.getByText(/still runs\./).count()).toBe(0)
  }))

it('asks for the media model ID before it sends an enabled media role', () =>
  applied(async (page) => {
    const writes = await reshape(page, {})
    await toggle(page, 'Use a media model').click()
    await save(page).click()
    await page.getByText('Enter a model ID for the media model before saving.').waitFor()
    expect(writes).toEqual([])
  }))

it('claims nothing for a host save whose answer was lost until a read succeeds', async () => {
  const host = await hostFixture()
  const browser = await chromium.launch()
  try {
    const page = await open(browser, host.origin, host.token)
    page.setDefaultTimeout(8_000)
    await state(page, 'Active').waitFor()
    await page.route('**/owner-api/settings/core_save', (route) => route.abort())
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    await field(page, 'main effort').fill('low')
    await page.getByRole('button', { name: 'Save routes' }).click()
    await state(page, 'Unknown').waitFor()
    expect(await page.getByText('The core runs the saved settings.').count()).toBe(0)
    expect(await page.getByText('Saved on the host.').count()).toBe(0)
    await page.getByRole('button', { name: 'Refresh', ...exact }).click()
    await state(page, 'Active').waitFor()
  } finally {
    await browser.close()
    host.server.closeAllConnections()
    host.server.close()
  }
})

it('claims nothing for a save answered under a replaced credential', () =>
  applied(async (page, fixture) => {
    let release = () => {}
    let held = false
    await page.route(configAddress, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      const response = await route.fetch()
      held = true
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ response })
    })
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await expect.poll(() => held).toBe(true)
    await page.evaluate("localStorage.setItem('tolongai-token', 'another-credential')")
    release()
    await page.waitForTimeout(700)
    expect(await page.getByText('Saved. Apply to activate it.').count()).toBe(0)
    expect(await page.getByText('The core did not answer.').count()).toBe(0)
    await page.getByPlaceholder('owner token').fill(fixture.token)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByText(/Check the saved state/).waitFor()
  }))

for (const action of ['save', 'apply'] as const)
  it(`stops waiting for a host ${action} that is never answered`, async () => {
    const host = await hostFixture(action === 'apply' ? 'pending' : 'current')
    const browser = await chromium.launch()
    try {
      const page = await open(browser, host.origin, host.token)
      page.setDefaultTimeout(8_000)
      await page.clock.install()
      await page.reload()
      await state(page, action === 'apply' ? 'Saved' : 'Active').waitFor()
      let held = false
      await page.route(`**/owner-api/settings/core_${action}`, () => {
        held = true
      })
      if (action === 'apply') await page.getByRole('button', { name: 'Apply saved changes', ...exact }).click()
      else {
        await page.getByRole('button', { name: 'Edit reply routes' }).click()
        await field(page, 'main effort').fill('low')
        await page.getByRole('button', { name: 'Save routes' }).click()
      }
      await expect.poll(() => held).toBe(true)
      await page.clock.fastForward(61_000)
      await state(page, 'Unknown').waitFor()
      expect(await page.getByRole('button', { name: 'Refresh', ...exact }).isDisabled()).toBe(false)
    } finally {
      await browser.close()
      host.server.closeAllConnections()
      host.server.close()
    }
  })

it('takes no key before there is a baseline, so none can follow an endpoint it was not typed for', () =>
  applied(async (page, fixture) => {
    let answer: 'invalid' | 'older' | 'current' = 'invalid'
    await reshape(page, {
      read: (body) => {
        if (answer === 'invalid') Object.assign(body, { configuration: 'invalid', saved: null, applied: null })
        if (answer === 'older') olderCore(body)
      }
    })
    await page.reload()
    await page.getByText(/cannot be read completely/).waitFor()
    answer = 'older'
    await refocus(page)
    await page.getByText(/An older core may be running/).waitFor()
    expect(await secret(page, 'main').isDisabled()).toBe(true)
    fixture.store.save({
      expectedRevision: revisionOf(fixture),
      main: { ...target, baseUrl: target.baseUrl + '/moved' },
      fallback: null
    })
    answer = 'current'
    await refocus(page)
    await expect.poll(() => secret(page, 'main').isDisabled()).toBe(false)
    expect(await secret(page, 'main').inputValue()).toBe('')
  }))

it('lets no host read that started before a lost save restore Active', async () => {
  const host = await hostFixture()
  const browser = await chromium.launch()
  try {
    const page = await open(browser, host.origin, host.token)
    page.setDefaultTimeout(8_000)
    await state(page, 'Active').waitFor()
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    await field(page, 'main effort').fill('low')
    let release = () => {}
    let held = false
    await page.route('**/owner-api/settings/core_config', async (route) => {
      if (held) return route.continue()
      const response = await route.fetch()
      held = true
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ response })
    })
    await page.getByRole('button', { name: 'Refresh', ...exact }).click()
    await expect.poll(() => held).toBe(true)
    await page.route('**/owner-api/settings/core_save', (route) => route.abort())
    await page.getByRole('button', { name: 'Save routes' }).click()
    await state(page, 'Unknown').waitFor()
    release()
    await page.waitForTimeout(700)
    expect(await state(page, 'Unknown').count()).toBe(1)
    expect(await page.getByText('The core runs the saved settings.').count()).toBe(0)
  } finally {
    await browser.close()
    host.server.closeAllConnections()
    host.server.close()
  }
})

it('counts the read of a successful host retry against the earlier refused save', async () => {
  const host = await hostFixture()
  const browser = await chromium.launch()
  try {
    const page = await open(browser, host.origin, host.token)
    page.setDefaultTimeout(8_000)
    await state(page, 'Active').waitFor()
    let sends = 0
    await page.route('**/owner-api/settings/core_save', (route) =>
      ++sends === 1 ? route.abort() : route.fulfill({ json: { ok: true } })
    )
    await page.route('**/owner-api/settings/core_config', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      await route.fulfill({ response, json: sends > 1 ? { ...body, state: 'pending' } : body })
    })
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    await field(page, 'main effort').fill('low')
    await page.getByRole('button', { name: 'Save routes' }).click()
    await state(page, 'Unknown').waitFor()
    await page.getByRole('button', { name: 'Save routes' }).click()
    await state(page, 'Saved').waitFor()
  } finally {
    await browser.close()
    host.server.closeAllConnections()
    host.server.close()
  }
})

/** A standalone page under a clock the test moves. */
const timed = (run: Parameters<typeof applied>[0]) =>
  applied(async (page, fixture) => {
    await page.clock.install()
    await page.reload()
    await state(page, 'Active').waitFor()
    await run(page, fixture)
  })

it('stays Unknown while a save is retried after a timeout', () =>
  timed(async (page) => {
    let sends = 0
    await page.route(configAddress, (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      sends++
    })
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await expect.poll(() => sends).toBe(1)
    await page.clock.fastForward(61_000)
    await state(page, 'Unknown').waitFor()
    await save(page).click()
    await expect.poll(() => sends).toBe(2)
    await page.waitForTimeout(500)
    expect(await state(page, 'Unknown').count()).toBe(1)
  }))

it('ignores a save answer that is handled after the deadline and before the timer', () =>
  timed(async (page) => {
    let release = () => {}
    let held = false
    await page.route(configAddress, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      const response = await route.fetch()
      held = true
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ response })
    })
    await secret(page, 'main').fill(replacement)
    await save(page).click()
    await expect.poll(() => held).toBe(true)
    // A suspended tab: the time has passed and no timer has run.
    await page.clock.setSystemTime(Date.now() + 120_000)
    release()
    await state(page, 'Unknown').waitFor()
    await page.waitForTimeout(500)
    expect(await page.getByText('Saved. Apply to activate it.').count()).toBe(0)
    expect(await secret(page, 'main').inputValue()).toBe(replacement)
  }))

it('shows Unknown, not Applying, while the recovery of a lost activation hangs', () =>
  applied(async (page) => {
    await field(page, 'main model').fill('next-model')
    await save(page).click()
    await state(page, 'Saved').waitFor()
    let lost = false
    await page.route(configAddress, (route) => (lost ? undefined : route.continue()))
    await page.route(configAddress + '/activate', async (route) => {
      await route.fetch()
      lost = true
      await route.abort()
    })
    await apply(page).click()
    await expect.poll(() => lost).toBe(true)
    await state(page, 'Unknown').waitFor()
    expect(await state(page, 'Applying').count()).toBe(0)
  }))

it('lets the owner edit while an accepted activation is pending, also after its deadline', () =>
  timed(async (page) => {
    await field(page, 'main model').fill('next-model')
    await save(page).click()
    await state(page, 'Saved').waitFor()
    await apply(page).click()
    await state(page, 'Applying').waitFor()
    await expect.poll(() => field(page, 'main model').isDisabled()).toBe(false)
    expect(await save(page).count()).toBe(0)
    await page.clock.fastForward(61_000)
    await state(page, 'Unknown').waitFor()
    expect(await field(page, 'main model').isDisabled()).toBe(false)
    expect(await save(page).count()).toBe(0)
  }))

it('does not claim that nothing runs when the revision pointer cannot be read', () =>
  applied(async (page, fixture) => {
    writeFileSync(join(fixture.root, 'standalone', 'models.json'), 'unreadable')
    await refocus(page)
    await page.getByText(/it is not known which revision runs/).waitFor()
    expect(await page.getByText('No revision runs yet.').count()).toBe(0)
  }))

it('adds no refusal notice from a status refresh that a newer one replaced', () =>
  applied(async (page, fixture) => {
    const other = await page.context().newPage()
    await other.goto(fixture.origin + '/app/preview/system/appearance')
    let release = () => {}
    let sends = 0
    await page.route('**/owner-api/core/model-status?refresh=1', async (route) => {
      if (++sends > 1) return route.continue()
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ status: 401, json: { error: 'unauthorized' } })
    })
    const button = page.getByRole('button', { name: 'Refresh status', ...exact })
    await button.click()
    await expect.poll(() => sends).toBe(1)
    await other.evaluate(
      `localStorage.setItem('tolongai-token', 'x'); localStorage.setItem('tolongai-token', ${JSON.stringify(fixture.token)})`
    )
    await button.click()
    await expect.poll(() => sends).toBe(2)
    await card(page, 'Primary Model').locator('.core-model-status p').first().waitFor()
    release()
    await page.waitForTimeout(700)
    expect(await page.getByText(/status check was not sent/).count()).toBe(0)
  }))

it('drops Active after a successful host save and gives up its read at the deadline', async () => {
  const host = await hostFixture()
  const browser = await chromium.launch()
  try {
    const page = await open(browser, host.origin, host.token)
    page.setDefaultTimeout(8_000)
    await page.clock.install()
    await page.reload()
    await state(page, 'Active').waitFor()
    let release = () => {}
    let saved = false
    let held = false
    await page.route('**/owner-api/settings/core_save', (route) => {
      saved = true
      return route.fulfill({ json: { ok: true } })
    })
    await page.route('**/owner-api/settings/core_config', async (route) => {
      if (!saved || held) return route.continue()
      const response = await route.fetch()
      held = true
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ response })
    })
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    await field(page, 'main effort').fill('low')
    await page.getByRole('button', { name: 'Save routes' }).click()
    await expect.poll(() => held).toBe(true)
    await state(page, 'Unknown').waitFor()
    expect(await page.getByText('The core runs the saved settings.').count()).toBe(0)
    await page.clock.fastForward(61_000)
    const refresh = page.getByRole('button', { name: 'Refresh', ...exact })
    await expect.poll(() => refresh.isDisabled()).toBe(false)
    // The read that began before the deadline ends no doubt.
    release()
    await page.waitForTimeout(700)
    expect(await state(page, 'Unknown').count()).toBe(1)
    await refresh.click()
    await state(page, 'Active').waitFor()
  } finally {
    await browser.close()
    host.server.closeAllConnections()
    host.server.close()
  }
})

/** A page of a host-managed installation with a clock the test moves. */
async function onHost(settings: 'current' | 'pending', test: (page: Page) => Promise<void>) {
  const host = await hostFixture(settings)
  const browser = await chromium.launch()
  try {
    const page = await open(browser, host.origin, host.token)
    page.setDefaultTimeout(8_000)
    await page.clock.install()
    await page.reload()
    await test(page)
  } finally {
    await browser.close()
    host.server.closeAllConnections()
    host.server.close()
  }
}

it('accepts no host read after the deadline when the tab was suspended', () =>
  onHost('current', async (page) => {
    await state(page, 'Active').waitFor()
    let release = () => {}
    let saved = false
    let held = false
    await page.route('**/owner-api/settings/core_save', (route) => {
      saved = true
      return route.fulfill({ json: { ok: true } })
    })
    await page.route('**/owner-api/settings/core_config', async (route) => {
      if (!saved || held) return route.continue()
      const response = await route.fetch()
      held = true
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ response })
    })
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    await field(page, 'main effort').fill('low')
    await page.getByRole('button', { name: 'Save routes' }).click()
    await expect.poll(() => held).toBe(true)
    // An edit made now would go with the form when the Save ends.
    expect(await field(page, 'fallback effort').isDisabled()).toBe(true)
    // The time has passed and no timer has run.
    await page.clock.setSystemTime(Date.now() + 90_000)
    release()
    await expect.poll(() => page.getByRole('button', { name: 'Refresh', ...exact }).isDisabled()).toBe(false)
    await page.waitForTimeout(300)
    expect(await state(page, 'Unknown').count()).toBe(1)
    expect(await state(page, 'Active').count()).toBe(0)
  }))

it('ends a host Apply that a newer save replaced or that the host never starts', () =>
  onHost('pending', async (page) => {
    let revision: string | undefined
    await page.route('**/owner-api/settings/core_config', async (route) => {
      const response = await route.fetch()
      const body = await response.json()
      await route.fulfill({ response, json: { ...body, ...(revision ? { revision } : {}) } })
    })
    const button = page.getByRole('button', { name: 'Apply saved changes' })
    await button.click()
    await state(page, 'Applying').waitFor()
    revision = 'newer-revision'
    await page.clock.fastForward(4_000)
    await state(page, 'Saved').waitFor()
    expect(await page.getByText(/Changes are active|did not report/).count()).toBe(0)

    // The host accepts this one and never reports that it applies.
    await button.click()
    await state(page, 'Applying').waitFor()
    await page.clock.runFor(70_000)
    await state(page, 'Unknown').waitFor()
    await page.getByText('The host did not report the result in 60 seconds. Refresh to read it again.').waitFor()
    await page.getByRole('button', { name: 'Refresh', ...exact }).click()
    await state(page, 'Saved').waitFor()
    await expect.poll(() => button.isDisabled()).toBe(false)
    expect(await page.getByText(/did not report/).count()).toBe(0)
  }))

/** Answers the settings read with this state from now on, or fails it. `hold` keeps the next answer back. */
async function scriptedHost(page: Page) {
  const patch: Record<string, unknown> = {}
  const script = { patch, fails: false, hold: false, held: 0, answers: 0, release: () => {} }
  await page.route('**/owner-api/settings/core_config', async (route) => {
    if (script.fails) return route.fulfill({ status: 503, json: { error: 'fixture' } })
    const response = await route.fetch()
    const json = { ...(await response.json()), ...script.patch }
    if (script.hold) {
      script.hold = false
      script.held++
      await new Promise<void>((done) => (script.release = done))
    }
    await route.fulfill({ response, json })
    script.answers++
  })
  return script
}
const refreshButton = (page: Page) => page.getByRole('button', { name: 'Refresh', ...exact })

it('credits a host Apply with no result that arrives after its deadline', () =>
  onHost('pending', async (page) => {
    const script = await scriptedHost(page)
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    await state(page, 'Applying').waitFor()
    // The host has said nothing for almost a minute when the last look at it starts.
    await page.clock.runFor(54_000)
    const patch = { state: 'current', revision: 'newer-revision' }
    Object.assign(script, { patch, hold: true })
    await page.clock.runFor(3_000)
    await expect.poll(() => script.held).toBe(1)
    await page.clock.runFor(8_000)
    script.release()
    await expect.poll(() => refreshButton(page).isDisabled()).toBe(false)
    await page.waitForTimeout(300)
    expect(await state(page, 'Unknown').count()).toBe(1)
    expect(await page.getByText('Changes are active.').count()).toBe(0)
    // Its revision is not shown either: the button still applies what the page read in time.
    let sent: unknown
    await page.route('**/owner-api/settings/core_apply', (route) => {
      sent = route.request().postDataJSON()
      return route.fulfill({ json: { ok: true } })
    })
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    await expect.poll(() => sent).toEqual({ revision: 'fixture-revision' })
  }))

it('returns the controls when a host that was applying stops answering', () =>
  onHost('pending', async (page) => {
    const script = await scriptedHost(page)
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    script.patch = { state: 'applying' }
    // It is followed past a minute for as long as it reports that it applies.
    for (let i = 0; i < 9; i++) {
      const { answers } = script
      await page.clock.runFor(9_000)
      // The clock jumps and the requests do not, so it goes on in small steps until the next look is answered.
      const look = async () => {
        await page.clock.runFor(1_000)
        return script.answers
      }
      await expect.poll(look, { timeout: 8_000 }).toBeGreaterThan(answers)
    }
    expect(await state(page, 'Applying').count()).toBe(1)
    script.fails = true
    await page.clock.runFor(70_000)
    await expect.poll(() => refreshButton(page).isDisabled()).toBe(false)
    expect(await state(page, 'Unknown').count()).toBe(1)
    Object.assign(script, { fails: false, patch: { state: 'current' } })
    await refreshButton(page).click()
    await state(page, 'Active').waitFor()
  }))

it('keeps every field of a host group closed while its Save is out', () =>
  onHost('current', async (page) => {
    let release = () => {}
    let sent: { changes?: unknown } = {}
    await page.route('**/owner-api/settings/core_save', async (route) => {
      sent = route.request().postDataJSON()
      await new Promise<void>((done) => (release = done))
      await route.fulfill({ json: { ok: true } })
    })
    await page.goto(page.url().replace('#models', '#core-config'))
    await page.locator('details').filter({ hasText: 'llm' }).first().locator('summary').click()
    await page.getByRole('button', { name: 'Edit configuration' }).click()
    await page.getByLabel('llm.main.effort', exact).fill('low')
    await page.getByRole('button', { name: 'Save configuration' }).click()
    await expect.poll(() => sent.changes).toEqual({ 'main.effort': 'low' })
    const form = page.locator('.core-edit-form')
    expect(await form.locator('input, textarea, [role=combobox]').count()).toBeGreaterThan(3)
    await expect.poll(() => form.locator('input:enabled, textarea:enabled, [role=combobox]:enabled').count()).toBe(0)
    release()
    await page.locator('.core-edit-form').waitFor({ state: 'detached' })
  }))

it('shows no running model from before an Apply until the core is read again', () =>
  onHost('pending', async (page) => {
    const script = await scriptedHost(page)
    let fails = false
    await page.route('**/owner-api/core/deployment-settings', (route) =>
      fails ? route.fulfill({ status: 503, json: { error: 'fixture' } }) : route.continue()
    )
    const cards = page.locator('.core-model')
    await expect.poll(() => cards.count()).toBe(2)
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    fails = true
    script.patch = { state: 'current' }
    await page.clock.runFor(4_000)
    await page.getByText('Changes are active.').waitFor()
    await page.getByText('Could not read the running core settings. Use Refresh to retry.').waitFor()
    expect(await cards.count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Refresh status' }).count()).toBe(0)
    // The editor of the saved settings does not depend on that read.
    await page.getByRole('button', { name: 'Edit reply routes' }).waitFor()
    fails = false
    await refreshButton(page).click()
    await expect.poll(() => cards.count()).toBe(2)
  }))

it('shows no running model after a host Apply whose answer was lost, until the core is read again', () =>
  onHost('pending', async (page) => {
    await scriptedHost(page)
    let reads = 0
    await page.route('**/owner-api/core/deployment-settings', (route) => {
      reads++
      return route.continue()
    })
    await page.route('**/owner-api/settings/core_apply', (route) => route.abort())
    await page.route('**/owner-api/settings/core_save', (route) => route.fulfill({ json: { ok: true } }))
    const cards = page.locator('.core-model')
    await expect.poll(() => cards.count()).toBe(2)
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    await state(page, 'Unknown').waitFor()
    // The host may have activated it, so what ran before is no longer known to run.
    await page.getByText('Which models run now is not known. Refresh to read the host again.').waitFor()
    expect(await cards.count()).toBe(0)
    reads = 0
    // A Save settles the file state only. The cards return with a read that started after it.
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    await field(page, 'main effort').fill('low')
    await page.getByRole('button', { name: 'Save routes' }).click()
    await state(page, 'Saved').waitFor()
    await expect.poll(() => cards.count()).toBe(2)
    expect(reads).toBe(1)
  }))

it('shows no running model from before an activation that another tab made', () =>
  onHost('current', async (page) => {
    await state(page, 'Active').waitFor()
    const cards = page.locator('.core-model')
    await expect.poll(() => cards.count()).toBe(2)
    const script = await scriptedHost(page)
    script.patch = { revision: 'newer-revision' }
    let fails = true
    await page.route('**/owner-api/core/deployment-settings', (route) =>
      fails ? route.fulfill({ status: 503, json: { error: 'fixture' } }) : route.continue()
    )
    await refreshButton(page).click()
    await page.getByText('Could not read the running core settings. Use Refresh to retry.').waitFor()
    await expect.poll(() => cards.count()).toBe(0)
    fails = false
    await refreshButton(page).click()
    await expect.poll(() => cards.count()).toBe(2)
  }))

it('does not call a file that was changed by hand Active before the core has restarted', () =>
  onHost('current', async (page) => {
    let activation = 'pending_restart'
    await page.route('**/owner-api/core/deployment-settings', async (route) => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...(await response.json()), activation } })
    })
    await refreshButton(page).click()
    await page.getByText(/^File changes await restart/).waitFor()
    await state(page, 'Saved').waitFor()
    await page.getByText('The installed file has changes that need a core restart.').waitFor()
    expect(await state(page, 'Active').count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Apply saved changes' }).count()).toBe(0)

    activation = 'current'
    await refreshButton(page).click()
    await state(page, 'Active').waitFor()
  }))

it('shows no running model that was read before the host first answered', () =>
  onHost('current', async (page) => {
    const cards = page.locator('.core-model')
    const script = await scriptedHost(page)
    script.fails = true
    await page.reload()
    // Without a word from the host, what the core runs is all there is to show.
    await expect.poll(() => cards.count()).toBe(2)
    Object.assign(script, { fails: false, patch: { revision: 'newer-revision' } })
    let fails = true
    await page.route('**/owner-api/core/deployment-settings', (route) =>
      fails ? route.fulfill({ status: 503, json: { error: 'fixture' } }) : route.continue()
    )
    await refreshButton(page).click()
    await page.getByText('Could not read the running core settings. Use Refresh to retry.').waitFor()
    await expect.poll(() => cards.count()).toBe(0)
    // Another revision arrives with this Refresh, and the running settings are read after it.
    script.patch = { revision: 'newest-revision' }
    fails = false
    await refreshButton(page).click()
    await expect.poll(() => cards.count()).toBe(2)
    expect(await page.getByText('Could not read the running core settings. Use Refresh to retry.').count()).toBe(0)
  }))

it('shows what a slow manual refresh found instead of the state before it', () =>
  onHost('current', async (page) => {
    await state(page, 'Active').waitFor()
    const script = await scriptedHost(page)
    Object.assign(script, { patch: { state: 'pending', revision: 'newer-revision' }, hold: true })
    await refreshButton(page).click()
    await expect.poll(() => script.held).toBe(1)
    await page.clock.fastForward(61_000)
    script.release()
    await state(page, 'Saved').waitFor()
    expect(await state(page, 'Active').count()).toBe(0)
  }))

it('says that changes are active only for the revision that the host confirmed', () =>
  onHost('pending', async (page) => {
    const script = await scriptedHost(page)
    const active = page.getByText('Changes are active.')
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    await state(page, 'Applying').waitFor()
    script.patch = { state: 'current' }
    await page.clock.fastForward(4_000)
    await active.waitFor()
    // Another tab saves: the shown revision is no longer the confirmed one.
    script.patch = { state: 'pending', revision: 'newer-revision' }
    await refreshButton(page).click()
    await state(page, 'Saved').waitFor()
    expect(await active.count()).toBe(0)
  }))

for (const action of ['save', 'apply'] as const)
  it(`does not send a refused host ${action} again after sign-in`, () =>
    onHost(action === 'apply' ? 'pending' : 'current', async (page) => {
      let sends = 0
      await page.route(`**/owner-api/settings/core_${action}`, (route) => {
        sends++
        return sends === 1
          ? route.fulfill({ status: 401, json: { error: 'unauthorized' } })
          : route.fulfill({ json: { ok: true } })
      })
      if (action === 'apply') await page.getByRole('button', { name: 'Apply saved changes' }).click()
      else {
        await page.getByRole('button', { name: 'Edit reply routes' }).click()
        await field(page, 'main effort').fill('low')
        await page.getByRole('button', { name: 'Save routes' }).click()
      }
      await page.getByPlaceholder('owner token').fill('fixture-owner')
      await page.getByRole('button', { name: 'Sign in' }).click()
      await page.getByText(/was not sent. Sign in and try again/).waitFor()
      await page.waitForTimeout(500)
      expect(sends).toBe(1)
      await state(page, 'Unknown').waitFor()
      // The typed route is still there to send again.
      if (action === 'save') expect(await field(page, 'main effort').inputValue()).toBe('low')
    }))

it('does not send a refused host status refresh again after sign-in', () =>
  onHost('current', async (page) => {
    let sends = 0
    await page.route('**/owner-api/core/model-status?refresh=1', (route) => {
      sends++
      return route.fulfill({ status: 401, json: { error: 'unauthorized' } })
    })
    await page.getByRole('button', { name: 'Refresh status', ...exact }).click()
    await page.getByPlaceholder('owner token').fill('fixture-owner')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByText('The status check was not sent. Sign in and try again.').waitFor()
    await page.waitForTimeout(500)
    expect(sends).toBe(1)
  }))

it('does not say that saved changes are waiting after a lost host Apply answer', () =>
  onHost('pending', async (page) => {
    await page.route('**/owner-api/settings/core_apply', (route) => route.abort())
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    await state(page, 'Unknown').waitFor()
    expect(await page.getByText(/Saved changes are waiting/).count()).toBe(0)
    await page.getByText('The last change is unconfirmed. Refresh to read the host again.').waitFor()
  }))

const priceHint = 'Optional USD per million tokens. Empty counts as 0, so the monthly cap can miss calls.'

it('marks every field of a role that is on as required or optional, in its description', () =>
  applied(async (page) => {
    for (const role of ['main', 'fallback']) {
      const described = (kind: 'textbox' | 'combobox', name: string, description: string) =>
        group(page, role).getByRole(kind, { name, description, exact: true }).waitFor()
      await described('combobox', 'API provider', 'Required')
      await described('textbox', 'Model ID', 'Required')
      await described('textbox', 'API endpoint', 'Required')
      await described('textbox', 'Normal effort', 'Optional Empty uses the model default.')
      await described('textbox', 'Deep effort', 'Optional Empty uses the normal effort.')
      for (const name of ['Input price', 'Output price', 'Cached price']) await described('textbox', name, priceHint)
      const key = secret(page, role)
      expect(await describedText(key)).toBe('Required Empty keeps the saved key. Never shown back.')
      await group(page, role)
        .getByRole('switch', { description: /^Enable only if the model accepts images/ })
        .waitFor()
    }
    // A role that is off asks for nothing.
    await toggle(page, 'Use a fallback model').click()
    expect(
      await group(page, 'fallback')
        .getByText(/^(Required|Optional)$/)
        .count()
    ).toBe(0)
    await toggle(page, 'Use a media model').click()
    const media = page.getByRole('group', { name: 'Media Model', ...exact })
    await media.getByRole('textbox', { name: 'Model ID', description: 'Required', exact: true }).waitFor()
    expect(await describedText(media.getByLabel('API key', exact))).toBe('Required Never shown back.')
  }))

it('marks the fields of the host route editor', () =>
  onHost('current', async (page) => {
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    const described = (kind: 'textbox' | 'combobox', name: string, description: string | RegExp) =>
      group(page, 'main').getByRole(kind, { name, description, exact: true }).waitFor()
    await described('combobox', 'API provider', 'Required Set its key, LLM_API_KEY, on the Credentials tab.')
    await described('textbox', 'Model ID', 'Required')
    await described('textbox', 'API endpoint', 'Required')
    await described('textbox', 'Normal effort', 'Optional Empty uses the model default.')
    await described('textbox', 'Deep effort', 'Optional Empty uses the normal effort.')
    await choice(page, 'main', 'Route').click()
    await page.getByRole('option', { name: 'AIRA router', exact: false }).waitFor()
  }))

const describedText = (control: ReturnType<Page['getByLabel']>) =>
  control.evaluate((el) =>
    (el.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id: string) => el.ownerDocument.getElementById(id)?.textContent ?? '')
      .join(' ')
  )

type Box = { y: number; height: number }
const clearOfBar = async (page: Page, control: ReturnType<Page['getByLabel']>) => {
  const field = (await control.boundingBox()) as Box
  const island = (await bar(page).boundingBox()) as Box
  return field.y + field.height <= island.y
}
const onBar = (page: Page) =>
  page.evaluate("document.activeElement === document.querySelector('.save-bar')") as Promise<boolean>

async function audit(page: Page) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze()
  return result.violations.map((row) => row.id + ' ' + row.nodes.map((node) => node.target).join(','))
}

for (const [size, viewport] of [
  ['desktop', desktop],
  ['phone', phone]
] as const)
  it(`walks the save bar through its states on ${size}, keeping the keyboard`, () =>
    applied(async (page, fixture) => {
      await page.setViewportSize(viewport)
      expect(await bar(page).count()).toBe(0)

      // Unsaved: Discard returns to the last saved revision, and the keyboard goes to the page.
      await field(page, 'main effort').fill('low')
      await barText(page, 'Unsaved changes').waitFor()
      expect(await apply(page).count()).toBe(0)
      expect(await page.getByRole('button', { name: 'Save revision', ...exact }).count()).toBe(1)
      await capture(page, `bar-unsaved-${size}-light`)
      expect(await audit(page)).toEqual([])
      await discardChanges(page).press('Enter')
      await bar(page).waitFor({ state: 'detached' })
      expect(await field(page, 'main effort').inputValue()).toBe('')
      await expect.poll(() => page.evaluate('document.activeElement.tagName')).toBe('H2')

      // Saved, not applied: the pressed button left with its state.
      await field(page, 'main effort').fill('low')
      await save(page).press('Enter')
      await barText(page, 'Saved, not applied').waitFor()
      expect(await save(page).count()).toBe(0)
      await expect.poll(() => onBar(page)).toBe(true)
      await page.keyboard.press('Tab')
      expect(await apply(page).evaluate((el) => el === el.ownerDocument.activeElement)).toBe(true)
      // The word of the save does not lie over the next step.
      const toast = (await page.locator('.owner-toast').first().boundingBox()) as Box
      expect(toast.y + toast.height).toBeLessThanOrEqual(((await bar(page).boundingBox()) as Box).y)
      await capture(page, `bar-saved-${size}-light`)

      // Applying: progress and no second action.
      await expect.poll(() => apply(page).isEnabled()).toBe(true)
      await apply(page).press('Enter')
      await barText(page, 'Applying changes').waitFor()
      expect(await bar(page).getByRole('button').count()).toBe(0)
      await expect.poll(() => onBar(page)).toBe(true)
      await capture(page, `bar-applying-${size}-light`)
      await expect.poll(() => fixture.restart.mock.calls.length).toBe(1)

      // Nothing pending: no bar.
      await fixture.boot()
      await state(page, 'Active').waitFor()
      await bar(page).waitFor({ state: 'detached' })

      await page.evaluate("localStorage.setItem('tolongai-theme', 'dark')")
      await page.reload()
      await state(page, 'Active').waitFor()
      await field(page, 'main model').fill('another-model')
      await barText(page, 'Unsaved changes').waitFor()
      await capture(page, `bar-unsaved-${size}-dark`)
      expect(await audit(page)).toEqual([])
      await save(page).click()
      await barText(page, 'Saved, not applied').waitFor()
      await capture(page, `bar-saved-${size}-dark`)
      expect(await page.locator('html').evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(viewport.width)
    }))

it('keeps the draft and says why in the bar when a save is refused or its answer is lost', () =>
  applied(async (page) => {
    await page.setViewportSize(phone)
    let answer: 'refused' | 'lost' = 'refused'
    await page.route(configAddress, (route) => {
      // A lost answer with no readback to settle it.
      if (answer === 'lost') return route.abort()
      if (route.request().method() !== 'PUT') return route.continue()
      return route.fulfill({ status: 400, json: { error: 'model_config_invalid' } })
    })
    await field(page, 'main model').fill('next-model')
    await secret(page, 'main').fill(replacement)
    await save(page).click()
    await bar(page)
      .getByText(/model_config_invalid/)
      .waitFor()
    expect(await page.getByText(/model_config_invalid/).count()).toBe(1)
    expect(await field(page, 'main model').inputValue()).toBe('next-model')
    expect(await secret(page, 'main').inputValue()).toBe(replacement)
    await capture(page, 'bar-refused-phone-light')

    answer = 'lost'
    await expect.poll(() => save(page).isEnabled()).toBe(true)
    await save(page).click()
    await state(page, 'Unknown').waitFor()
    await barText(page, 'Unsaved changes').waitFor()
    await bar(page).getByText('The last save is not confirmed.').waitFor()
    expect(await save(page).isDisabled()).toBe(true)
    expect(await field(page, 'main model').inputValue()).toBe('next-model')
    expect(await secret(page, 'main').inputValue()).toBe(replacement)
    await capture(page, 'bar-lost-phone-light')
  }))

it('never covers the field in hand, also when a keyboard shrinks a phone window', () =>
  applied(async (page) => {
    await page.setViewportSize(phone)
    // The last field of the form is at the bottom of the window when the first letter opens the bar.
    const last = page.getByRole('group', { name: 'Media Model', ...exact }).getByLabel('API key', exact)
    await toggle(page, 'Use a media model').click()
    await discardChanges(page).click()
    await toggle(page, 'Use a media model').click()
    const model = page
      .getByRole('group', { name: 'Media Model', ...exact })
      .getByRole('textbox', { name: 'Model ID', ...exact })
    await model.fill('fixture-gemini')
    await last.focus()
    await page.keyboard.type('synthetic')
    await expect.poll(() => clearOfBar(page, last)).toBe(true)
    await page.setViewportSize({ width: phone.width, height: 360 })
    await expect.poll(() => clearOfBar(page, last)).toBe(true)
    await capture(page, 'bar-keyboard-phone')
    // And at the end of the page nothing lies under the bar.
    await page.setViewportSize(phone)
    await page.evaluate("document.querySelectorAll('*').forEach((el) => (el.scrollTop = el.scrollHeight))")
    const end = page.locator('.core-settings > section').last()
    await expect.poll(() => clearOfBar(page, end)).toBe(true)
  }))

it('keeps the host Apply in the same bar', () =>
  onHost('pending', async (page) => {
    await barText(page, 'Saved, not applied').waitFor()
    expect(await page.getByRole('button', { name: 'Apply saved changes' }).count()).toBe(1)
    await page.setViewportSize(phone)
    await capture(page, 'bar-host-saved-phone-light')
    expect(await audit(page)).toEqual([])
    await expect.poll(() => page.getByRole('button', { name: 'Apply saved changes' }).isEnabled()).toBe(true)
    await page.getByRole('button', { name: 'Apply saved changes' }).press('Enter')
    await barText(page, 'Applying changes').waitFor()
    expect(await bar(page).getByRole('button').count()).toBe(0)
    await expect.poll(() => onBar(page)).toBe(true)
    await capture(page, 'bar-host-applying-phone-light')
  }))

// Saving and applying are two steps: no press that was meant for one of them does the other.
const middle = async (control: ReturnType<Page['getByRole']>) => {
  const box = (await control.boundingBox())!
  return [box.x + box.width / 2, box.y + box.height / 2] as const
}
const under = (page: Page, [x, y]: readonly [number, number]) =>
  page.evaluate(`document.elementFromPoint(${x}, ${y})?.textContent ?? ''`) as Promise<string>

it('does not apply with the second click of a double click on Discard changes', () =>
  applied(async (page, fixture) => {
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await barText(page, 'Saved, not applied').waitFor()
    await field(page, 'main deepEffort').fill('high')
    const point = await middle(discardChanges(page))
    await discardChanges(page).dblclick()
    // The hazard: Apply now stands where Discard stood.
    await expect.poll(() => under(page, point)).toContain('Apply saved revision')
    await page.waitForTimeout(800)
    expect(fixture.restart).not.toHaveBeenCalled()
    await apply(page).click()
    await expect.poll(() => fixture.restart.mock.calls.length).toBe(1)
  }))

it('does not apply with a second click or a slow double click on Save revision', () =>
  applied(async (page, fixture) => {
    await field(page, 'main effort').fill('low')
    const point = await middle(save(page))
    await page.mouse.click(...point)
    await expect.poll(() => under(page, point), { interval: 10 }).toContain('Apply saved revision')
    await page.mouse.click(...point)
    await page.waitForTimeout(800)
    expect(fixture.restart).not.toHaveBeenCalled()
    // A double click that is slower than the wait, as the system of the owner counts it.
    await page.mouse.move(...point)
    await page.mouse.down({ clickCount: 2 })
    await page.mouse.up({ clickCount: 2 })
    await page.waitForTimeout(300)
    expect(fixture.restart).not.toHaveBeenCalled()
    await apply(page).click()
    await expect.poll(() => fixture.restart.mock.calls.length).toBe(1)
  }))

it('does not take a held Enter through Save into Apply', () =>
  applied(async (page, fixture) => {
    await field(page, 'main effort').fill('low')
    await save(page).focus()
    await page.keyboard.down('Enter')
    await barText(page, 'Saved, not applied').waitFor()
    await page.keyboard.down('Enter')
    // Also when the keyboard reaches Apply while the key is still held.
    await page.keyboard.press('Tab')
    await expect.poll(() => apply(page).isEnabled()).toBe(true)
    await page.keyboard.down('Enter')
    await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
    await page.waitForTimeout(500)
    expect(fixture.restart).not.toHaveBeenCalled()
    await apply(page).press('Space')
    await expect.poll(() => fixture.restart.mock.calls.length).toBe(1)
  }))

it('does not take a host Apply in the moment it appears', () =>
  onHost('current', async (page) => {
    await state(page, 'Active').waitFor()
    let sends = 0
    page.on('request', (request) => {
      if (request.url().endsWith('/core_apply')) sends++
    })
    const script = await scriptedHost(page)
    script.patch = { state: 'pending', revision: 'newer-revision' }
    const button = page.getByRole('button', { name: 'Apply saved changes' })
    await refreshButton(page).click()
    await button.waitFor()
    await page.mouse.click(...(await middle(button)))
    await page.waitForTimeout(800)
    expect(sends).toBe(0)
    await button.click()
    await expect.poll(() => sends).toBe(1)
  }))

it('keeps Applying while a poll fails, then says that the activation is not confirmed', () =>
  applied(async (page) => {
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await state(page, 'Saved').waitFor()
    await page.clock.install()
    await page.reload()
    await state(page, 'Saved').waitFor()
    await apply(page).click()
    await state(page, 'Applying').waitFor()
    let failed = 0
    await page.route(configAddress, (route) => {
      failed++
      return route.abort()
    })
    await field(page, 'main deepEffort').fill('high')
    await expect.poll(() => failed, { timeout: 8_000 }).toBeGreaterThan(1)
    await barText(page, 'Applying changes').waitFor()
    expect(await state(page, 'Applying').count()).toBe(1)
    expect(await bar(page).getByRole('button').count()).toBe(0)
    expect(await page.getByText(/still runs/).count()).toBe(0)
    // An answer that never comes still ends as unknown.
    await page.clock.fastForward(61_000)
    await state(page, 'Unknown').waitFor()
    await bar(page).getByText('The activation is not confirmed.').waitFor()
    expect(await page.getByText('The last save is not confirmed.').count()).toBe(0)
  }))

it('says that the settings could not be read when only a read failed', () =>
  applied(async (page) => {
    await field(page, 'main effort').fill('low')
    await page.route(configAddress, (route) => route.abort())
    await refocus(page)
    await bar(page).getByText('The saved settings could not be read.').waitFor()
    expect(await page.getByText('The last save is not confirmed.').count()).toBe(0)
  }))

it('keeps Applying on the host page while its reads fail, then says Unknown', () =>
  onHost('pending', async (page) => {
    const script = await scriptedHost(page)
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    await state(page, 'Applying').waitFor()
    script.fails = true
    await page.clock.runFor(6_000)
    await page.getByText('The host settings middleware is unavailable. Refresh to reconnect.').waitFor()
    await barText(page, 'Applying changes').waitFor()
    expect(await state(page, 'Applying').count()).toBe(1)
    expect(await bar(page).getByRole('button').count()).toBe(0)
    await page.clock.runFor(70_000)
    await state(page, 'Unknown').waitFor()
    await barText(page, 'Saved, not confirmed').waitFor()
  }))

const announced = (page: Page, text: RegExp) =>
  page.locator('[role="status"]:not([aria-live="off"]), [role="alert"]').filter({ hasText: text }).count()

it('announces a save and a refusal once', () =>
  applied(async (page) => {
    let refuse = true
    await page.route(configAddress, (route) =>
      refuse && route.request().method() === 'PUT'
        ? route.fulfill({ status: 400, json: { error: 'model_config_invalid' } })
        : route.continue()
    )
    await field(page, 'main effort').fill('low')
    await save(page).click()
    await bar(page)
      .getByText(/model_config_invalid/)
      .waitFor()
    await page.waitForTimeout(500)
    expect(await announced(page, /model_config_invalid/)).toBe(1)
    expect(await page.locator('[role="status"] [role="alert"]').count()).toBe(0)
    refuse = false
    await save(page).click()
    await barText(page, 'Saved, not applied').waitFor()
    await page.locator('.owner-toast').getByText('Saved. Apply to activate it.').waitFor()
    expect(await announced(page, /saved/i)).toBe(1)
  }))
