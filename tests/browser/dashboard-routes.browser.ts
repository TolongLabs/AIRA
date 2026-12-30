import { writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { AxeBuilder } from '@axe-core/playwright'
import { chromium } from 'playwright'
import { expect } from 'playwright/test'
import { it } from 'vitest'
import { stringify } from 'yaml'
import { DashboardSettingsStore, SettingsError } from '../../scripts/dashboard-settings-store.js'
import { ensureChat, setChatLabel } from '../../src/settings/chats.js'
import { queueModel, startApp } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

// Bounded Chromium journey over the dashboard routes (AIRA #369/370/371).
// Real production build (site/dist) through tests/support/app, loopback fake
// owner host, temp data dir per case, synthetic fixture targets. Chromium only,
// one focused case per area, no fake success: every assertion names an
// observable result. Failures fail; nothing is skipped.

const TOKEN = 'fixture-routes-token'
const ITEM_ID = 'vocab:架空/test'
const ENCODED_ITEM = encodeURIComponent(ITEM_ID)

function pathnameOf(url?: string): string {
  return (url ?? '/').split('?')[0] ?? '/'
}

function searchOf(url?: string): URLSearchParams {
  return new URLSearchParams((url ?? '').split('?')[1] ?? '')
}

async function readJson(request: import('node:http').IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  return JSON.parse(raw) as unknown
}

function json(response: import('node:http').ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
}

interface FixtureState {
  routerAvailable?: boolean
  failSettings: boolean
  failDashboard: boolean
  failCron: boolean
  failItemOnce: boolean
  failItemAlways: boolean
  settings: {
    search: { mode: string; modes: { id: string; label: string }[] }
    learning: {
      learning: string
      chats: number
      lessons: number
      style_rules: number
      calls_today: number
      day_cap: number
    }
    bindings: Record<string, unknown>
    markets: {
      watchlist: string[]
      alerts: { symbol: string; direction: string; level: number }[]
      default_target: string
      news_digest: { enabled: boolean; to: string[] }
    }
    tts: { enabled: boolean }
    models: Record<string, unknown>
    regions: { value: string; label: string }[]
  }
  dashboard: Record<string, unknown>
  cron: { jobs: Record<string, unknown>[]; archive: unknown[] }
  chats: { chats: Record<string, unknown>[] }
  libIndex: Record<string, unknown>
  libDetails: Record<string, Record<string, unknown>>
  graph: Record<string, unknown>
}

function baseState(): FixtureState {
  const now = Math.floor(Date.now() / 1000)
  return {
    failSettings: false,
    failDashboard: false,
    failCron: false,
    failItemOnce: false,
    failItemAlways: false,
    settings: {
      search: { mode: 'ddgs', modes: [{ id: 'ddgs', label: 'DDGS' }] },
      learning: { learning: 'on', chats: 0, lessons: 0, style_rules: 0, calls_today: 2, day_cap: 40 },
      bindings: {},
      markets: {
        watchlist: ['spx'],
        alerts: [{ symbol: 'spx', direction: 'below', level: 6000 }],
        default_target: 'whatsapp:fixture-group@g.us',
        news_digest: { enabled: false, to: [] }
      },
      tts: { enabled: false },
      models: {},
      regions: [{ value: 'sg', label: 'Singapore' }]
    },
    dashboard: {
      brain: { note: 1 },
      services: { Core: 'active', Gateway: 'active', 'Owner Service': 'active', Scheduler: 'active' },
      recent: [],
      markets: {
        quotes: {
          spx: { price: 6000.5, change_pct: 0.85, currency: 'USD', name: 'S&P 500', exchange: 'NASDAQ' }
        },
        news: {
          spx: {
            ts: now,
            items: [
              {
                title: 'Fixture market story',
                link: 'https://example.test/story',
                source: 'Fixture Wire',
                published: 'Mon, 16 Nov 2026 10:00:00 GMT',
                ts: now - 60
              }
            ]
          }
        }
      }
    },
    cron: {
      jobs: [
        {
          job_id: 'aira:fixture-owned',
          name: 'Fixture owned',
          schedule: '30 8 * * *',
          enabled: true,
          state: 'scheduled',
          next_run_at: '2026-12-01T08:30:00.000Z',
          prompt: '[AIRA-SCHEDULED v1 kind=other] owned routine',
          prompt_preview: 'owned routine',
          deliver: 'local',
          last_status: 'ok'
        },
        {
          job_id: 'fixture-morning',
          name: 'Morning check',
          schedule: '30 8 * * *',
          enabled: true,
          state: 'scheduled',
          next_run_at: '2026-12-01T08:30:00.000Z',
          prompt: 'Ask him how he slept',
          prompt_preview: 'Ask him how he slept',
          deliver: 'whatsapp:fixture-group@g.us',
          origin: { platform: 'whatsapp', chat_id: 'fixture-group@g.us', chat_name: 'Field Notes' }
        }
      ],
      archive: []
    },
    chats: {
      chats: [
        {
          target: 'whatsapp:fixture-group@g.us',
          jid: 'fixture-group@g.us',
          label: 'Field Notes',
          name: 'Field Notes',
          kind: 'group'
        }
      ]
    },
    libIndex: {
      counts: { vocab: 1, song: 1 },
      items: {
        vocab: [
          {
            id: ITEM_ID,
            type: 'vocab',
            title: '架空',
            sub: 'fiction · fantasy',
            owner: 'shared library',
            links: 1,
            reviewed: false,
            when: '2026-11-20'
          }
        ],
        song: [
          {
            id: 'song:lemon',
            type: 'song',
            title: 'Lemon',
            sub: 'a fixture song',
            owner: 'shared library',
            links: 1,
            when: '2026-11-19'
          }
        ]
      },
      types: ['vocab', 'song'],
      edges: 1
    },
    libDetails: {
      [ITEM_ID]: {
        item: {
          id: ITEM_ID,
          type: 'vocab',
          title: '架空',
          data: {
            gloss_en: 'fiction; fantasy',
            explanation: 'A fixture gloss for the routes test.',
            pos: 'noun'
          }
        },
        links: [{ id: 'song:lemon', type: 'song', title: 'Lemon', sub: 'a fixture song', rel: 'example', out: true }],
        prev: null,
        next: null,
        position: { at: 1, of: 1 }
      },
      ['song:lemon']: {
        item: { id: 'song:lemon', type: 'song', title: 'Lemon', data: {} },
        links: [{ id: ITEM_ID, type: 'vocab', title: '架空', sub: 'fiction · fantasy', rel: 'example', out: false }],
        prev: null,
        next: null,
        position: { at: 1, of: 1 }
      }
    },
    graph: {
      nodes: [
        { id: ITEM_ID, type: 'vocab', label: '架空', url: ITEM_ID },
        { id: 'song:lemon', type: 'song', label: 'Lemon', url: 'song:lemon' }
      ],
      edges: [{ s: ITEM_ID, t: 'song:lemon', r: 'example' }],
      counts: { vocab: 1, song: 1 }
    }
  }
}

async function startFixture(
  state: FixtureState,
  canonical = false
): Promise<{ origin: string; app: Awaited<ReturnType<typeof startApp>>['app']; close: () => Promise<void> }> {
  const root = tmpDir('dashboard-owner-config-')
  const config = testConfig((c) => {
    c.gateway.hostDataDir = '/synthetic/data'
    c.llm.transport = 'api'
    c.llm.main.provider = 'openai-compatible'
    c.llm.main.model = 'fixture-model'
    c.llm.main.baseUrl = 'https://fixture.invalid/v1'
  })
  writeFileSync(resolve(root, 'config.yml'), stringify(config))
  writeFileSync(resolve(root, '.env'), 'LLM_API_KEY=fictional-initial-value\n')
  const store = new DashboardSettingsStore(root, Buffer.from(TOKEN))
  const router = {
    available: false,
    status: 'Runner unavailable',
    legacy: { available: !!state.routerAvailable, status: state.routerAvailable ? 'Available' : 'Stopped' }
  }
  const host = createServer((request, response) => {
    void (async () => {
      if (request.headers['x-tolongai-token'] !== TOKEN) {
        json(response, 401, { error: 'Owner token required' })
        return
      }
      const path = pathnameOf(request.url)
      const query = searchOf(request.url)
      if (path === '/api/settings/core_config') {
        json(response, 200, store.snapshot(router))
        return
      }
      if (request.method === 'POST' && path === '/api/settings/core_save') {
        try {
          store.save((await readJson(request)) as Parameters<typeof store.save>[0], router)
          json(response, 200, store.snapshot(router))
        } catch (e) {
          json(response, e instanceof SettingsError ? e.status : 500, { error: 'Save refused' })
        }
        return
      }
      if (request.method === 'POST' && path === '/api/settings/core_apply') {
        const { revision } = (await readJson(request)) as { revision: string }
        await store.apply(revision, async () => {})
        json(response, 202, { state: 'applying' })
        return
      }
      if (request.method === 'GET' && path === '/api/settings') {
        if (state.failSettings) {
          json(response, 500, { error: 'settings down' })
          return
        }
        json(response, 200, state.settings)
        return
      }
      if (request.method === 'GET' && path === '/api/dashboard') {
        if (state.failDashboard) {
          json(response, 500, { error: 'dashboard down' })
          return
        }
        json(response, 200, state.dashboard)
        return
      }
      if (request.method === 'GET' && path === '/api/cron') {
        if (state.failCron) {
          json(response, 500, { error: 'cron down' })
          return
        }
        json(response, 200, state.cron)
        return
      }
      if (request.method === 'GET' && path === '/api/chats') {
        json(response, 200, state.chats)
        return
      }
      if (request.method === 'GET' && path === '/api/send') {
        json(response, 200, {
          recipients: [{ target: 'whatsapp:fixture-group@g.us', name: 'Field Notes', kind: 'group' }],
          files: [],
          folders: ['Desktop', 'taildrop'],
          recent: [],
          max_bytes: 104857600,
          max_message: 4000
        })
        return
      }
      if (request.method === 'GET' && path === '/api/graph') {
        json(response, 200, state.graph)
        return
      }
      if (request.method === 'GET' && path === '/api/library/index') {
        json(response, 200, state.libIndex)
        return
      }
      if (request.method === 'GET' && path === '/api/library/item') {
        if (state.failItemAlways || state.failItemOnce) {
          state.failItemOnce = false
          json(response, 500, { error: 'library item down' })
          return
        }
        const id = query.get('id') ?? ''
        const detail = state.libDetails[id]
        if (!detail) {
          json(response, 404, { error: 'not_found' })
          return
        }
        json(response, 200, detail)
        return
      }
      if (request.method === 'GET' && path === '/api/market/history') {
        const symbol = (query.get('symbol') ?? 'spx').toLowerCase()
        json(response, 200, {
          symbol,
          span: query.get('span') ?? '1m',
          points: [
            [1760000000, 5900],
            [1760086400, 6000.5]
          ],
          currency: 'USD',
          name: symbol === 'spx' ? 'S&P 500' : symbol.toUpperCase(),
          price: 6000.5
        })
        return
      }
      if (request.method === 'POST' && path === '/api/settings/markets') {
        const body = (await readJson(request)) as Record<string, unknown>
        const markets = state.settings.markets
        if (Array.isArray(body['watchlist'])) markets.watchlist = (body['watchlist'] as unknown[]).map(String)
        if (Array.isArray(body['alerts']))
          markets.alerts = (body['alerts'] as Record<string, unknown>[]).map((row) => ({
            symbol: String(row['symbol'] ?? ''),
            direction: String(row['direction'] ?? 'below'),
            level: Number(row['level'] ?? 0)
          }))
        if (typeof body['default_target'] === 'string') markets.default_target = body['default_target']
        json(response, 200, { markets: { watchlist: markets.watchlist, alerts: markets.alerts } })
        return
      }
      if (request.method === 'POST' && (path === '/api/market/quote' || path === '/api/market/news')) {
        json(response, 200, path.endsWith('quote') ? { quotes: {} } : { items: [] })
        return
      }
      json(response, 404, { error: 'not_found' })
    })().catch(() => {
      try {
        json(response, 500, { error: 'host_error' })
      } catch {
        // closed
      }
    })
  })
  await new Promise<void>((done) => host.listen(0, '127.0.0.1', done))
  const address = host.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture listener')
  const { app } = await startApp(queueModel([]), {
    env: {
      AIRA_OWNER_API_ORIGIN: 'http://127.0.0.1:' + address.port,
      AIRA_DASHBOARD_ENTRY: canonical ? 'dashboard' : ''
    },
    siteDir: resolve('site/dist')
  })
  const site = await app.listenSite(0, '127.0.0.1')
  const origin = 'http://127.0.0.1:' + site.port
  return {
    origin,
    app,
    close: async () => {
      host.closeAllConnections()
      await new Promise<void>((done) => host.close(() => done()))
    }
  }
}

const roleGroup = (page: import('playwright').Page, role: string) =>
  page.getByRole('group', { name: role === 'main' ? 'Primary Model' : 'Fallback Model', exact: true })
const routeOf = (page: import('playwright').Page, role: string) =>
  roleGroup(page, role).getByRole('combobox', { name: 'Route', exact: true })

async function auth(page: import('playwright').Page, origin: string): Promise<void> {
  await page.goto(origin + '/app/preview/overview')
  await page.getByPlaceholder('owner token').fill(TOKEN)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('heading', { name: 'Overview' }).waitFor()
}

it('library opaque id opens, graph focuses it, and a refused item recovers on retry', async () => {
  const state = baseState()
  const fixture = await startFixture(state)
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort()
    )
    const faults: string[] = []
    page.on('pageerror', (error) => faults.push(error.message))
    await auth(page, fixture.origin)

    // Cold deep link with an opaque id: colon, unicode and an encoded slash stay one segment.
    await page.goto(fixture.origin + '/app/preview/library/item/' + ENCODED_ITEM)
    await expect(page.getByRole('heading', { name: '架空' }).first()).toBeVisible()
    await expect(page.getByText('fiction; fantasy')).toBeVisible()
    const connections = page.getByRole('link', { name: 'View Connections' })
    await expect(connections).toBeVisible()
    expect(await connections.getAttribute('href')).toContain('focus=vocab')

    // Graph focuses the same entry from the cold link and offers the way back.
    await page.goto(fixture.origin + '/app/preview/library/graph?focus=' + ENCODED_ITEM)
    await expect(page.getByRole('heading', { name: '架空' })).toBeVisible()
    const openInLibrary = page.getByRole('link', { name: /open in the library/ })
    await expect(openInLibrary).toBeVisible()
    expect(await openInLibrary.getAttribute('href')).toContain(ENCODED_ITEM.split('%2F')[0] ?? 'vocab')

    // Refusal shows recovery UI, and a retry after the host recovers renders the entry.
    state.failItemOnce = true
    await page.goto(fixture.origin + '/app/preview/library/item/' + ENCODED_ITEM)
    await expect(page.getByRole('heading', { name: 'Could Not Load This Entry' })).toBeVisible()
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByRole('heading', { name: '架空' }).first()).toBeVisible()

    expect(faults).toEqual([])
    await context.close()
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('markets cold tabs render fixtures and an unavailable settings source offers retry', async () => {
  const state = baseState()
  const fixture = await startFixture(state)
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort()
    )
    const faults: string[] = []
    page.on('pageerror', (error) => faults.push(error.message))
    await auth(page, fixture.origin)

    await page.goto(fixture.origin + '/app/preview/markets/watchlist')
    await expect(page.getByRole('link', { name: 'Watchlist' })).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('listbox', { name: 'Followed instruments' })).toBeVisible()
    await expect(page.getByRole('option', { name: /SPX/ }).first()).toBeVisible()
    const grid = page.locator('.mkd-chart .recharts-cartesian-grid line').first()
    await expect(grid).toBeAttached()
    const gridStroke = () => grid.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).stroke)
    const originalStroke = await gridStroke()
    expect(originalStroke).not.toBe('none')
    const other = await context.newPage()
    await other.route('**/*', (route) =>
      new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort()
    )
    await other.goto(fixture.origin + '/app/preview/system/appearance')
    await other.getByRole('radio', { name: /Shrine Gate/ }).check()
    await other.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-appearance-palette', 'shrine-gate')
    await expect.poll(gridStroke).not.toBe(originalStroke)
    expect(await gridStroke()).not.toBe('none')
    await expect(page.locator('.mkd-up').first()).toHaveCSS('color', 'rgb(13, 70, 51)')
    await other.close()

    await page.goto(fixture.origin + '/app/preview/markets/alerts')
    await expect(page.getByRole('link', { name: 'Alerts and Delivery' })).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('heading', { name: 'Armed Alerts' })).toBeVisible()
    await expect(page.getByText('goes below')).toBeVisible()

    await page.goto(fixture.origin + '/app/preview/markets/news')
    await expect(page.getByRole('link', { name: 'News' })).toHaveAttribute('aria-current', 'page')
    await expect(page.getByText('Fixture market story')).toBeVisible()

    state.failSettings = true
    await page.goto(fixture.origin + '/app/preview/markets/alerts')
    await expect(page.getByText(/Alerts Unavailable/)).toBeVisible()
    state.failSettings = false
    await page.getByRole('button', { name: 'Retry' }).first().click()
    await expect(page.getByText('goes below')).toBeVisible()

    expect(faults).toEqual([])
    await context.close()
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('automations shows a managed routine read-only, and missing/failed lookups recover', async () => {
  const state = baseState()
  const fixture = await startFixture(state)
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort()
    )
    const faults: string[] = []
    page.on('pageerror', (error) => faults.push(error.message))
    await auth(page, fixture.origin)

    await page.goto(fixture.origin + '/app/preview/automations/notices')
    await expect(page).toHaveURL(fixture.origin + '/app/preview/automations/routines')
    const scheduledTab = page.getByRole('tab', { name: /Scheduled/ })
    await expect(scheduledTab).toHaveCSS('border-radius', '8px')
    await scheduledTab.focus()
    await scheduledTab.press('ArrowRight')
    await expect(page.getByRole('tab', { name: /Archive/ })).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('ArrowLeft')
    await expect(scheduledTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('link', { name: /Morning check/ }).first()).toBeVisible()
    await expect(page.getByRole('link', { name: /Fixture owned/ }).first()).toBeVisible()

    const ownedId = encodeURIComponent('aira:fixture-owned')
    await page.goto(fixture.origin + '/app/preview/automations/routines/' + ownedId)
    const detail = page.locator('.automations-detail')
    await expect(detail.getByText('Managed by AIRA')).toBeVisible()
    await expect(detail.getByText('owned routine', { exact: true })).toBeVisible()
    await expect(detail.getByRole('button', { name: 'edit' })).toHaveCount(0)

    await page.goto(fixture.origin + '/app/preview/automations/routines/fixture-morning')
    await expect(detail.locator('.automations-detail-prompt')).toHaveText('Ask him how he slept')
    await expect(detail.getByText(/goes to Field Notes/)).toBeVisible()

    await page.goto(fixture.origin + '/app/preview/automations/routines/no-such-job')
    await expect(page.getByText('This Routine Is Gone')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Back to routines' }).first()).toBeVisible()

    state.failCron = true
    await page.goto(fixture.origin + '/app/preview/automations/routines/fixture-morning')
    await expect(page.getByText('Routine Unavailable')).toBeVisible()
    state.failCron = false
    await page.getByRole('button', { name: 'Retry' }).first().click()
    await expect(detail.locator('.automations-detail-prompt')).toHaveText('Ask him how he slept')

    expect(faults).toEqual([])
    await context.close()
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('mixes textured palettes, previews safely, and restores a saved device appearance', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    await auth(page, fixture.origin)
    await page.evaluate(() => localStorage.setItem('aira-appearance', 'lattice'))
    const url = fixture.origin + '/app/preview/system/appearance'
    await page.goto(url)
    const palette = (name: string) => page.getByRole('radio', { name: new RegExp(name) })
    const finish = page.getByRole('combobox', { name: 'Texture' })
    const backdrop = page.locator('.dashboard-backdrop')
    await expect(palette('AIRA')).toBeChecked()
    await expect(finish).toHaveText('Lattice')
    await expect(backdrop).toHaveAttribute('data-palette', 'aira')
    await expect(page.getByRole('radio')).toHaveCount(21)
    const classicBackground = await backdrop.evaluate(
      (el) => el.ownerDocument.defaultView!.getComputedStyle(el).backgroundImage
    )
    const masks = await page
      .locator('.appearance-art:not([data-palette="aira"])')
      .evaluateAll((swatches) =>
        swatches.map((el) => el.ownerDocument.defaultView!.getComputedStyle(el, '::before').maskImage)
      )
    expect(masks).toHaveLength(20)
    expect(masks).not.toContain('none')
    expect(new Set(masks).size).toBe(20)
    await palette('AIRA').focus()
    await page.keyboard.press('ArrowRight')
    await expect(palette('Indigo Hour')).toBeChecked()
    await expect(finish).toHaveText('Hatching')
    await expect(backdrop).toHaveAttribute('data-palette', 'indigo-hour')
    await expect(backdrop).toHaveAttribute('data-finish', 'hatching')
    const coloredBackground = await backdrop.evaluate(
      (el) => el.ownerDocument.defaultView!.getComputedStyle(el).backgroundImage
    )
    expect(coloredBackground).not.toBe(classicBackground)
    await expect(page.locator('.appearance-swatch')).toHaveCSS('background-image', coloredBackground)
    await finish.click()
    await page.getByRole('option', { name: 'Fluted Glass', exact: true }).click()
    await expect(backdrop).toHaveAttribute('data-finish', 'fluted-glass')
    expect(await page.evaluate(() => localStorage.getItem('aira-appearance'))).toBe('lattice')
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(palette('AIRA')).toBeChecked()
    await expect(finish).toHaveText('Lattice')
    await palette('Indigo Hour').check()
    await finish.click()
    await page.getByRole('option', { name: 'Film Grain', exact: true }).click()
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    await page.reload()
    await expect(palette('Indigo Hour')).toBeChecked()
    await expect(finish).toHaveText('Film Grain')
    await expect(backdrop).toHaveAttribute('data-finish', 'film-grain')
    await screenshot(page, 'appearance-palette-light')
    const lightBackground = await backdrop.evaluate(
      (el) => el.ownerDocument.defaultView!.getComputedStyle(el).backgroundImage
    )
    const audit = async () => {
      const result = await new AxeBuilder({ page })
        .include('.appearance')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze()
      expect(result.violations.map((row) => row.id)).toEqual([])
    }
    await audit()
    await palette('Kelp Forest').check()
    await page.getByRole('link', { name: 'Overview', exact: true }).click()
    await expect(backdrop).toHaveAttribute('data-palette', 'indigo-hour')
    await expect(page.locator('html')).toHaveAttribute('data-appearance-palette', 'indigo-hour')
    await page.goto(url)
    await expect(palette('Indigo Hour')).toBeChecked()
    await page.evaluate(() => localStorage.setItem('tolongai-theme', 'dark'))
    await page.reload()
    await expect(palette('Indigo Hour')).toBeChecked()
    await expect(backdrop).toHaveAttribute('data-palette', 'indigo-hour')
    expect(
      await backdrop.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).backgroundImage)
    ).not.toBe(lightBackground)
    await audit()
    await screenshot(page, 'appearance-palette-dark')
    await page.setViewportSize({ width: 320, height: 704 })
    expect(await page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await palette('AIRA').check()
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    await palette('AIRA').focus()
    await page.keyboard.press('ArrowRight')
    await expect(palette('Indigo Hour')).toBeChecked()
    await expect(palette('Indigo Hour')).toBeFocused()
    const dock = page.locator('.appearance-actions')
    await expect
      .poll(async () => {
        const card = await palette('Indigo Hour').boundingBox()
        const bar = await dock.boundingBox()
        return !!card && !!bar && card.y + card.height + 3 <= bar.y
      })
      .toBe(true)
    await palette('Red Horizon').check()
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(backdrop).toHaveAttribute('data-palette', 'red-horizon')
    await page.setViewportSize({ width: 396, height: 704 })
    await page.locator('main').evaluate((el) => {
      el.scrollTop = 0
    })
    await page.reload()
    await expect(palette('Red Horizon')).toBeChecked()
    await screenshot(page, 'appearance-palette-phone')
    await palette('Moss Light').scrollIntoViewIfNeeded()
    await screenshot(page, 'appearance-palette-phone-gallery')
    await page.emulateMedia({ forcedColors: 'active' })
    await expect(backdrop).toHaveCSS('background-image', 'none')
    await finish.click()
    await page.keyboard.press('ArrowDown')
    const highlighted = page.locator('.dashboard-select-option[data-highlighted]')
    await expect(highlighted).toHaveCSS('outline-style', 'solid')
    await expect(highlighted).toHaveCSS('outline-width', '2px')
    await page.keyboard.press('Escape')
    await page.evaluate(() => localStorage.setItem('aira-appearance', '{"palette":"obsolete","finish":"stipple"}'))
    await page.reload()
    await expect(palette('AIRA')).toBeChecked()
    await expect(finish).toHaveText('Stipple')
    await page.evaluate(() => localStorage.setItem('aira-appearance', '{invalid-json'))
    await page.reload()
    await expect(palette('AIRA')).toBeChecked()
    await expect(finish).toHaveText('Plain')
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('keeps every desktop rail icon fixed through reveal, conceal, reversal and reduced motion', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 810 }, reducedMotion: 'no-preference' })
    await auth(page, fixture.origin)
    await page.goto(fixture.origin + '/app/preview/overview')
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible()
    const aside = page.locator('aside')
    await screenshot(page, 'rail-expanded')
    // A loaded runner can skip every frame of a short slide. At a tenth of the speed, one always lands inside it.
    const devtools = await page.context().newCDPSession(page)
    await devtools.send('Animation.enable')
    await devtools.send('Animation.setPlaybackRate', { playbackRate: 0.1 })
    const sample = (reverse = false) =>
      aside.evaluate(async (el, reverse) => {
        const view = el.ownerDocument.defaultView!
        const button = el.querySelector('button')!
        const icons = [
          ...el.querySelectorAll('.dashboard-mark, nav[aria-label="Main navigation"] a > svg, .dashboard-theme > svg')
        ]
        const label = el.querySelector('.dashboard-nav-label')!
        const measure = () => {
          const rail = el.getBoundingClientRect()
          const text = label.getBoundingClientRect()
          return {
            width: rail.width,
            right: rail.right,
            workspace: el.ownerDocument.querySelector('main')!.getBoundingClientRect().left,
            labelX: text.x,
            labelWidth: text.width,
            opacity: Number(view.getComputedStyle(label).opacity),
            icons: icons.map((icon) => {
              const r = icon.getBoundingClientRect()
              return [r.x + r.width / 2, r.y + r.height / 2]
            })
          }
        }
        const frames = [measure()]
        const initialWidth = frames[0]!.width
        const targetWidth = reverse ? initialWidth : initialWidth === 80 ? 248 : 80
        button.click()
        const start = view.performance.now()
        let reversed = false
        do {
          await new Promise<void>((done) => view.requestAnimationFrame(() => done()))
          const frame = measure()
          frames.push(frame)
          if (reverse && !reversed && frame.width > 82 && frame.width < 246) {
            button.click()
            reversed = true
          } else if (
            (!reverse || reversed) &&
            frame.width === targetWidth &&
            frame.opacity === (targetWidth === 80 ? 0 : 1)
          ) {
            break
          }
        } while (view.performance.now() - start < 10_000)
        return frames
      }, reverse)
    const collapse = await sample()
    await screenshot(page, 'rail-compact')
    const expand = await sample()
    const collapseAgain = await sample()
    const reversal = await sample(true)
    await devtools.detach()
    const anchor = collapse[0]!
    expect(anchor.width).toBe(248)
    expect(anchor.icons).toHaveLength(9)
    for (const frame of [...collapse, ...expand, ...collapseAgain, ...reversal]) {
      expect(Math.abs(frame.workspace - frame.right - 8)).toBeLessThanOrEqual(1)
      expect(Math.abs(frame.labelX - anchor.labelX)).toBeLessThanOrEqual(1)
      expect(Math.abs(frame.labelWidth - (frame.width - 80))).toBeLessThanOrEqual(1)
      frame.icons.forEach(([x, y], i) => {
        expect(Math.abs(x! - anchor.icons[i]![0]!)).toBeLessThanOrEqual(0.6)
        expect(Math.abs(y! - anchor.icons[i]![1]!)).toBeLessThanOrEqual(0.6)
      })
    }
    expect(collapse.at(-1)!.width).toBe(80)
    expect(collapse.at(-1)!.labelWidth).toBeLessThanOrEqual(1)
    expect(collapse.at(-1)!.opacity).toBe(0)
    expect(expand.at(-1)!.width).toBe(248)
    expect(expand.at(-1)!.labelWidth).toBeGreaterThan(100)
    expect(expand.at(-1)!.opacity).toBe(1)
    for (const frames of [collapse, expand]) {
      expect(frames.some(({ width }) => width > 82 && width < 246)).toBe(true)
      expect(frames.some(({ opacity }) => opacity > 0 && opacity < 1)).toBe(true)
    }
    const reversalPeak = Math.max(...reversal.map(({ width }) => width))
    expect(reversalPeak).toBeGreaterThan(82)
    expect(reversalPeak).toBeLessThan(246)
    expect(reversal.at(-1)!.width).toBe(80)
    expect(reversal.at(-1)!.opacity).toBe(0)
    await expect(page.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute('aria-expanded', 'false')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.getByRole('button', { name: 'Expand sidebar' }).click()
    await expect(page.getByRole('button', { name: /collapse sidebar/i })).toHaveAttribute('aria-expanded', 'true')
    expect((await aside.boundingBox())!.width).toBe(248)
    await expect(page.locator('aside nav a[aria-current="page"]')).toHaveAttribute('href', '/app/preview/overview')
    await page.setViewportSize({ width: 1000, height: 300 })
    const mode = aside.getByRole('button', { name: 'Switch to dark mode' })
    await mode.scrollIntoViewIfNeeded()
    const expandedMode = (await mode.locator('svg').boundingBox())!
    await aside.evaluate((el) => el.querySelector('button')!.click())
    await expect(aside.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute('aria-expanded', 'false')
    await mode.scrollIntoViewIfNeeded()
    await expect(mode).toBeInViewport()
    expect(Math.abs((await mode.locator('svg').boundingBox())!.x - expandedMode.x)).toBeLessThanOrEqual(0.6)
    await page.setViewportSize({ width: 396, height: 704 })
    await expect(page.getByRole('button', { name: 'Open navigation' })).toBeVisible()
    await page.getByRole('button', { name: 'Open navigation' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    const drawer = (await page.getByRole('dialog').boundingBox())!
    expect(drawer.x).toBeGreaterThanOrEqual(0)
    expect(drawer.x + drawer.width).toBeLessThanOrEqual(396)
    expect(drawer.y + drawer.height).toBeLessThanOrEqual(704)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Open navigation' })).toBeFocused()
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('retains recognizable Engraving detail through both frosted shells in Chromium', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await auth(page, fixture.origin)
    await page.goto(fixture.origin + '/app/preview/system/appearance')
    await page.getByRole('radio', { name: /Snow Country/ }).check()
    await page.getByRole('combobox', { name: 'Texture' }).click()
    await page.getByRole('option', { name: 'Engraving', exact: true }).click()
    await expect(page.locator('.dashboard-backdrop')).toHaveAttribute('data-finish', 'engraving')
    await page.addStyleTag({
      content: `
        [data-frost-probe] .dashboard-shell > :is(aside, main) > * { visibility: hidden !important; }
        [data-frost-probe='raw'] .dashboard-shell > :is(aside, main) {
          background: transparent !important; backdrop-filter: none !important;
        }
        [data-frost-probe='raw'] .dashboard-shell::before { backdrop-filter: none !important; }
        [data-frost-mask='off'] .dashboard-backdrop::before { opacity: 0 !important; }
      `
    })
    const root = page.locator('html')
    const capture = async (probe: 'raw' | 'glass', mask: 'on' | 'off') => {
      await root.evaluate(
        async (el, { probe, mask }) => {
          el.dataset.frostProbe = probe
          el.dataset.frostMask = mask
          const view = el.ownerDocument.defaultView!
          await new Promise<void>((done) => view.requestAnimationFrame(() => view.requestAnimationFrame(() => done())))
        },
        { probe, mask }
      )
      return (await page.screenshot({ clip: { x: 24, y: 620, width: 700, height: 90 } })).toString('base64')
    }
    const evidence: { mode: string; surface: string; retained: number; rawRms: number; minContrast: number }[] = []
    for (const mode of ['light', 'dark']) {
      if (mode === 'dark') await page.getByRole('button', { name: 'Switch to dark mode' }).click()
      await expect(root).toHaveAttribute('data-theme', mode)
      await screenshot(page, 'engraving-' + mode)
      const samples = [
        await capture('raw', 'on'),
        await capture('raw', 'off'),
        await capture('glass', 'on'),
        await capture('glass', 'off')
      ]
      await root.evaluate((el) => {
        delete el.dataset.frostProbe
        delete el.dataset.frostMask
      })
      const measurements = await root.evaluate(async (el, samples) => {
        const doc = el.ownerDocument
        const images = await Promise.all(
          samples.map(async (sample) => {
            const img = doc.createElement('img')
            img.src = 'data:image/png;base64,' + sample
            await img.decode()
            const canvas = doc.createElement('canvas')
            canvas.width = img.width
            canvas.height = img.height
            const ctx = canvas.getContext('2d')!
            ctx.drawImage(img, 0, 0)
            return ctx.getImageData(0, 0, img.width, img.height).data
          })
        )
        const luma = (pixels: Uint8ClampedArray, i: number) =>
          pixels[i]! * 0.2126 + pixels[i + 1]! * 0.7152 + pixels[i + 2]! * 0.0722
        const linear = Array.from({ length: 256 }, (_, channel) => {
          const x = channel / 255
          return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
        })
        const relativeLuma = (pixels: Uint8ClampedArray, i: number) =>
          linear[pixels[i]!]! * 0.2126 + linear[pixels[i + 1]!]! * 0.7152 + linear[pixels[i + 2]!]! * 0.0722
        const canvas = doc.createElement('canvas')
        canvas.width = canvas.height = 1
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = doc.defaultView!.getComputedStyle(el.querySelector('.appearance-hint')!).color
        ctx.fillRect(0, 0, 1, 1)
        const muted = relativeLuma(ctx.getImageData(0, 0, 1, 1).data, 0)
        return [
          [20, 200],
          [280, 660]
        ].map(([left, right]) => {
          let energy = 0
          let matched = 0
          let rawSum = 0
          let glassSum = 0
          let minContrast = Infinity
          for (let y = 0; y < 90; y++) {
            for (let x = left!; x < right!; x++) {
              const i = (y * 700 + x) * 4
              const raw = luma(images[0]!, i) - luma(images[1]!, i)
              const glass = luma(images[2]!, i) - luma(images[3]!, i)
              energy += raw * raw
              matched += raw * glass
              rawSum += raw
              glassSum += glass
              const background = relativeLuma(images[2]!, i)
              minContrast = Math.min(
                minContrast,
                (Math.max(muted, background) + 0.05) / (Math.min(muted, background) + 0.05)
              )
            }
          }
          // Center the differences so flat tint or the blurred mask's mean cannot count as texture.
          const count = 90 * (right! - left!)
          energy -= (rawSum * rawSum) / count
          matched -= (rawSum * glassSum) / count
          return { retained: matched / energy, rawRms: Math.sqrt(energy / count), minContrast }
        })
      }, samples)
      for (const [index, { retained, rawRms, minContrast }] of measurements.entries()) {
        const surface = index === 0 ? 'sidebar' : 'workspace'
        evidence.push({ mode, surface, retained, rawRms, minContrast })
      }
    }
    if (process.env.AIRA_REFINEMENT_SCREENS) console.log('Matched Engraving signal:', evidence)
    for (const { mode, surface, retained, rawRms, minContrast } of evidence) {
      expect(rawRms, `${mode} ${surface} raw Engraving`).toBeGreaterThan(1)
      expect(retained, `${mode} ${surface} retained texture signal`).toBeGreaterThanOrEqual(0.18)
      expect(retained, `${mode} ${surface} retained texture signal`).toBeLessThanOrEqual(0.34)
      expect(minContrast, `${mode} ${surface} worst pixel contrast for muted text`).toBeGreaterThanOrEqual(4.5)
    }
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('adapts glass frosting to the texture while keeping palette and solid modes independent', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    await auth(page, fixture.origin)
    await page.goto(fixture.origin + '/app/preview/system/appearance')
    const filter = (selector: string, pseudo?: string) =>
      page
        .locator(selector)
        .first()
        .evaluate((el, pseudo) => el.ownerDocument.defaultView!.getComputedStyle(el, pseudo).backdropFilter, pseudo)
    const opacity = () =>
      page.locator('.dashboard-shell > aside').evaluate((el) => {
        const doc = el.ownerDocument
        const canvas = doc.createElement('canvas')
        canvas.width = canvas.height = 1
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = doc.defaultView!.getComputedStyle(el).backgroundColor
        ctx.fillRect(0, 0, 1, 1)
        return ctx.getImageData(0, 0, 1, 1).data[3]
      })
    const cases = [
      ['AIRA', 'smooth', 5, 32],
      ['Moon Haze', 'fine', 8, 36],
      ['Red Horizon', 'geometric', 11, 42],
      ['Kyoto Dusk', 'screen', 10, 45],
      ['Kelp Forest', 'relief', 13, 40]
    ] as const
    for (const [palette, profile, blur, coverage] of cases) {
      await page.getByRole('radio', { name: new RegExp(palette) }).check()
      await screenshot(page, 'glass-' + profile)
      await expect(page.locator('html')).toHaveAttribute('data-glass-profile', profile)
      await expect.poll(() => filter('.dashboard-shell > aside')).toContain('blur(' + blur + 'px)')
      const asideFilter = await filter('.dashboard-shell > aside')
      await expect.poll(() => filter('.dashboard-shell', '::before')).toBe(asideFilter)
      await expect.poll(() => filter('.appearance-mini-rail')).toBe(asideFilter)
      await expect.poll(() => filter('.appearance-mini-workspace')).toBe(asideFilter)
      expect(await opacity()).toBeCloseTo(coverage * 2.55, 0)
    }
    const shellTint = () =>
      page
        .locator('html')
        .evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).getPropertyValue('--palette-shell'))
    const kelpTint = await shellTint()
    const texture = page.getByRole('combobox', { name: 'Texture' })
    await texture.click()
    await page.getByRole('option', { name: 'Film Grain', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-glass-profile', 'fine')
    await expect(page.getByRole('radio', { name: /Kelp Forest/ })).toBeChecked()
    expect(await shellTint()).toBe(kelpTint)
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-glass-profile', 'fine')
    await page.getByRole('button', { name: 'Switch to dark mode' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    expect(await opacity()).toBeCloseTo(40 * 2.55, 0)
    await screenshot(page, 'glass-fine-dark')
    await page.getByRole('switch', { name: 'Solid reading surfaces' }).click()
    await expect.poll(() => filter('.dashboard-shell', '::before')).toBe('none')
    expect(await filter('.dashboard-shell > aside')).toBe('none')
    expect(await filter('.appearance-mini-rail')).toBe('none')
    expect(await filter('.appearance-mini-workspace')).toBe('none')
    expect(await opacity()).toBe(255)
    await page.getByRole('switch', { name: 'Solid reading surfaces' }).click()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }]
    })
    await expect.poll(() => filter('.dashboard-shell', '::before')).toBe('none')
    expect(await filter('.appearance-mini-rail')).toBe('none')
    expect(await filter('.appearance-mini-workspace')).toBe('none')
    await cdp.send('Emulation.setEmulatedMedia', { features: [] })
    await cdp.detach()
    await page.emulateMedia({ forcedColors: 'active' })
    await expect.poll(() => filter('.dashboard-shell', '::before')).toBe('none')
    expect(await filter('.appearance-mini-rail')).toBe('none')
    expect(await filter('.appearance-mini-workspace')).toBe('none')
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('keeps all catalogue pairings frosted in both modes without changing their backdrop', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    await auth(page, fixture.origin)
    await page.goto(fixture.origin + '/app/preview/system/appearance')
    const pairs = await page
      .locator('.appearance-art')
      .evaluateAll((cards) =>
        cards
          .map((card) => ({ palette: card.getAttribute('data-palette')!, finish: card.getAttribute('data-finish')! }))
          .filter(({ palette }) => palette !== 'aira')
      )
    expect(pairs).toHaveLength(20)
    const profiles = [
      { name: 'smooth', blur: 5, strength: 1, finishes: ['plain', 'shader-gradient'] },
      {
        name: 'fine',
        blur: 8,
        strength: 0.6,
        finishes: ['lattice', 'stipple', 'crosshatch', 'hatching', 'film-grain', 'engraving', 'mezzotint']
      },
      {
        name: 'geometric',
        blur: 11,
        strength: 0.65,
        finishes: ['ring-halftone', 'triangle-dots', 'led-matrix', 'hex-dots', 'braille', 'diamond-dots', 'halftone']
      },
      {
        name: 'screen',
        blur: 10,
        strength: 0.75,
        finishes: ['digits', 'ascii', 'bayer-dither', 'pixel-dither', 'crt-scanlines']
      },
      {
        name: 'relief',
        blur: 13,
        strength: 0.7,
        finishes: ['contours', 'flow-lines', 'fluted-glass', 'wave-lines', 'contour-bands']
      }
    ]
    const additionalFinishes = profiles
      .flatMap(({ finishes }) => finishes)
      .filter((finish) => !pairs.some((pair) => pair.finish === finish))
      .map((finish) => ({ palette: 'indigo-hour', finish }))
    await page.goto(fixture.origin + '/app/preview/overview')
    for (const mode of ['light', 'dark']) {
      await page.evaluate((mode) => localStorage.setItem('tolongai-theme', mode), mode)
      await page.reload()
      await expect(page.locator('html')).toHaveAttribute('data-theme', mode)
      await expect(page.locator('.operations-board')).toBeVisible()
      for (const pair of [...pairs, ...additionalFinishes]) {
        await page.locator('html').evaluate((el, pair) => {
          const view = el.ownerDocument.defaultView!
          const value = JSON.stringify(pair)
          view.localStorage.setItem('aira-appearance', value)
          view.dispatchEvent(new view.StorageEvent('storage', { key: 'aira-appearance', newValue: value }))
        }, pair)
        const backdrop = page.locator('.dashboard-backdrop')
        await expect(backdrop).toHaveAttribute('data-palette', pair.palette)
        await expect(backdrop).toHaveAttribute('data-finish', pair.finish)
        const profile = profiles.find(({ finishes }) => finishes.includes(pair.finish))!
        await expect(page.locator('html')).toHaveAttribute('data-glass-profile', profile.name)
        const treatment = await page.locator('.dashboard-shell').evaluate((el) => {
          const view = el.ownerDocument.defaultView!
          const aside = el.querySelector('aside')!
          return {
            rail: view.getComputedStyle(aside).backdropFilter,
            canvas: view.getComputedStyle(el.querySelector('.dashboard-backdrop')!).backdropFilter
          }
        })
        expect(treatment.rail, pair.finish).toContain(`blur(${profile.blur}px)`)
        expect(treatment.rail, pair.finish).toContain(`opacity(${profile.strength})`)
        await expect
          .poll(() =>
            page
              .locator('.dashboard-shell')
              .evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el, '::before').backdropFilter)
          )
          .toBe(treatment.rail)
        expect(treatment.canvas).toBe('none')
        if (pairs.includes(pair)) await screenshot(page, 'palette-overview-' + mode + '-' + pair.palette)
      }
    }
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('themes glass, solid surfaces and controls with the active palette without showing attribution', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    await auth(page, fixture.origin)
    const url = fixture.origin + '/app/preview/system/appearance'
    await page.goto(url)
    const color = (selector: string) =>
      page
        .locator(selector)
        .first()
        .evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).backgroundColor)
    const main = 'main'
    const panel = '.appearance-preview'
    const field = '#appearance-texture'
    const active = 'aside .dashboard-active-pill'
    const surfaces = () => Promise.all([main, panel, field, active].map(color))
    const opacity = (selector: string) =>
      page
        .locator(selector)
        .first()
        .evaluate((el) => {
          const doc = el.ownerDocument
          const canvas = doc.createElement('canvas')
          canvas.width = canvas.height = 1
          const ctx = canvas.getContext('2d')!
          ctx.fillStyle = doc.defaultView!.getComputedStyle(el).backgroundColor
          ctx.fillRect(0, 0, 1, 1)
          return ctx.getImageData(0, 0, 1, 1).data[3]
        })
    const original = await surfaces()
    await page.getByRole('radio', { name: /Indigo Hour/ }).check()
    await expect(page.locator('.dashboard-backdrop')).toHaveAttribute('data-palette', 'indigo-hour')
    const indigoGlass = await surfaces()
    for (const [index, value] of indigoGlass.entries()) expect(value).not.toBe(original[index])
    expect(await opacity(main)).toBeLessThan(255)
    expect(await opacity(panel)).toBeLessThan(255)
    await screenshot(page, 'appearance-surfaces-light-glass')
    const solid = page.getByRole('switch', { name: 'Solid reading surfaces' })
    await solid.click()
    await expect(solid).toBeChecked()
    await expect(page.locator('html')).toHaveAttribute('data-surfaces', 'solid')
    const indigoSolid = await surfaces()
    expect(indigoSolid[0]).not.toBe(indigoSolid[1])
    expect(await opacity(main)).toBe(255)
    expect(await opacity(panel)).toBe(255)
    expect(indigoSolid[0]).not.toBe(indigoGlass[0])
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page.locator('html')).not.toHaveAttribute('data-appearance-palette')
    const airaSolid = await surfaces()
    expect(airaSolid[0]).not.toBe(indigoSolid[0])
    expect(airaSolid[0]).toBe('rgb(244, 248, 247)')
    await page.getByRole('radio', { name: /Red Horizon/ }).check()
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-appearance-palette', 'red-horizon')
    const redSolid = await surfaces()
    expect(redSolid[0]).not.toBe(airaSolid[0])
    expect(redSolid[1]).not.toBe(indigoSolid[1])
    await page.reload()
    await expect(page.getByRole('radio', { name: /Red Horizon/ })).toBeChecked()
    expect(await surfaces()).toEqual(redSolid)
    await page.getByRole('link', { name: 'Overview', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible()
    expect(await color(main)).toBe(redSolid[0])
    await expect(page.locator('.operations-board')).toBeVisible()
    await screenshot(page, 'overview-surfaces-light-solid')
    await page.goto(url)
    await expect(page.getByRole('radio', { name: /Red Horizon/ })).toBeChecked()
    await page.getByRole('button', { name: 'Switch to dark mode' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    const darkRed = await surfaces()
    expect(darkRed[0]).not.toBe(redSolid[0])
    expect(darkRed[0]).not.toBe(darkRed[1])
    expect(await opacity(main)).toBe(255)
    expect(await opacity(panel)).toBe(255)
    await screenshot(page, 'appearance-surfaces-dark-solid')
    await page.getByRole('combobox', { name: 'Texture' }).click()
    expect(await color('.dashboard-select-menu')).toBe(darkRed[1])
    await page.keyboard.press('ArrowDown')
    await expect(page.locator('.dashboard-select-option[data-highlighted]')).toHaveCSS('outline-width', '2px')
    await page.keyboard.press('Escape')
    await page.goto(fixture.origin + '/app/preview/system/health')
    await page.getByRole('button', { name: 'Restart Service', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    expect(await color('.dashboard-modal')).toBe(darkRed[1])
    await page.keyboard.press('Escape')
    await page.goto(url)
    await expect(page.getByRole('radio', { name: /Red Horizon/ })).toBeChecked()
    await page.getByRole('switch', { name: 'Solid reading surfaces' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-surfaces', 'glass')
    expect(await opacity(main)).toBeLessThan(255)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }]
    })
    await expect.poll(() => opacity(main)).toBe(255)
    await expect.poll(() => opacity(panel)).toBe(255)
    await cdp.send('Emulation.setEmulatedMedia', { features: [] })
    await cdp.detach()
    await expect(page.getByRole('link', { name: /textured gradients/i })).toHaveCount(0)
    await page.emulateMedia({ forcedColors: 'active' })
    await expect(page.locator('.dashboard-backdrop')).toHaveCSS('background-image', 'none')
    await expect(page.locator('html')).not.toHaveAttribute('data-appearance-palette')
    await page.emulateMedia({ forcedColors: 'none' })
    await expect(page.locator('html')).toHaveAttribute('data-appearance-palette', 'red-horizon')
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('keeps the palette reading roles above 4.5:1 in both modes for every gradient', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    await auth(page, fixture.origin)
    await page.goto(fixture.origin + '/app/preview/system/appearance')
    const palettes = await page
      .locator('input[name="appearance-palette"]')
      .evaluateAll((inputs) => inputs.map((input) => input.getAttribute('value')!).filter((id) => id !== 'aira'))
    expect(palettes).toHaveLength(20)
    for (const mode of ['light', 'dark']) {
      await page.evaluate((mode) => localStorage.setItem('tolongai-theme', mode), mode)
      await page.reload()
      for (const palette of palettes) {
        await page.locator('html').evaluate((el, palette) => {
          const view = el.ownerDocument.defaultView!
          const value = JSON.stringify({ palette, finish: 'plain' })
          view.localStorage.setItem('aira-appearance', value)
          // Exercise the same storage event the dashboard receives from another tab.
          view.dispatchEvent(new view.StorageEvent('storage', { key: 'aira-appearance', newValue: value }))
        }, palette)
        await expect(page.locator('html')).toHaveAttribute('data-appearance-palette', palette)
        const ratios = await page.locator('.dashboard-shell').evaluate((el) => {
          const doc = el.ownerDocument
          const probe = doc.createElement('span')
          el.append(probe)
          const canvas = doc.createElement('canvas')
          canvas.width = canvas.height = 1
          const ctx = canvas.getContext('2d')!
          const color = (token: string) => {
            probe.style.color = 'var(--' + token + ')'
            return doc.defaultView!.getComputedStyle(probe).color
          }
          const luminance = (...fills: string[]) => {
            ctx.clearRect(0, 0, 1, 1)
            for (const fill of fills) {
              ctx.fillStyle = fill
              ctx.fillRect(0, 0, 1, 1)
            }
            const channels = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map((channel) => {
              const x = channel / 255
              return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
            })
            return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722
          }
          const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
          const foregrounds = ['ink', 'muted', 'faint', 'accent', 'up', 'down', 'amber']
          const compare = (role: string, ...fills: string[]) =>
            foregrounds.map((foreground) => ({
              role: foreground + '/' + role,
              ratio: contrast(luminance(color(foreground)), luminance(...fills))
            }))
          const results = ['palette-shell', 'card', 'sunk', 'active'].flatMap((background) =>
            compare(background, color(background))
          )
          results.push({
            role: 'on-accent/accent',
            ratio: contrast(luminance(color('on-accent')), luminance(color('accent')))
          })
          // The plain finish has exactly five opaque tonal stops. Composite the
          // actual glass and pane fills over every stop, not just opaque tokens.
          const backdrop = el.querySelector('.dashboard-backdrop')!
          const gradient = doc.defaultView!.getComputedStyle(backdrop).backgroundImage
          const stops = gradient.match(/(?:color|rgba?)\([^)]*\)/g) ?? []
          for (const [index, stop] of stops.entries()) {
            results.push(...compare('glass-' + index, stop, color('glass')))
            results.push(...compare('tile-' + index, stop, color('glass'), color('tile')))
          }
          probe.remove()
          return results
        })
        expect(ratios.filter(({ role }) => role.startsWith('ink/glass-'))).toHaveLength(5)
        for (const { role, ratio } of ratios)
          expect(ratio, mode + ' ' + palette + ' ' + role).toBeGreaterThanOrEqual(4.5)
      }
    }
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('syncs applied palettes across tabs without overwriting an unsaved preview', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const other = await context.newPage()
    await auth(page, fixture.origin)
    const url = fixture.origin + '/app/preview/system/appearance'
    await page.goto(url)
    await other.goto(url)
    await other.getByRole('radio', { name: /Cedar Smoke/ }).check()
    await other.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(page.getByRole('radio', { name: /Cedar Smoke/ })).toBeChecked()
    await expect(page.locator('html')).toHaveAttribute('data-appearance-palette', 'cedar-smoke')
    await expect(page.getByRole('combobox', { name: 'Texture' })).toHaveText('Flow Lines')
    await page.getByRole('radio', { name: /Yuzu Grove/ }).check()
    await other.getByRole('radio', { name: /Moon Haze/ }).check()
    await other.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(page.getByRole('radio', { name: /Yuzu Grove/ })).toBeChecked()
    await expect(page.locator('.dashboard-backdrop')).toHaveAttribute('data-palette', 'yuzu-grove')
    await expect(page.locator('html')).toHaveAttribute('data-appearance-palette', 'yuzu-grove')
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page.getByRole('radio', { name: /Moon Haze/ })).toBeChecked()
    await expect(page.locator('html')).toHaveAttribute('data-appearance-palette', 'moon-haze')
    await expect(page.getByRole('combobox', { name: 'Texture' })).toHaveText('Film Grain')
    const yuzu = page.getByRole('radio', { name: /Yuzu Grove/ })
    await yuzu.check()
    await page.getByRole('button', { name: 'Apply', exact: true }).focus()
    await other.getByRole('radio', { name: /Yuzu Grove/ }).check()
    await other.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Apply', exact: true })).toHaveCount(0)
    await expect(yuzu).toBeFocused()
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('system health and appearance open on direct paths and appearance persists', async () => {
  const state = baseState()
  const fixture = await startFixture(state)
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort()
    )
    const faults: string[] = []
    page.on('pageerror', (error) => faults.push(error.message))
    await auth(page, fixture.origin)

    await page.goto(fixture.origin + '/app/preview/system/health')
    await expect(page.getByRole('heading', { name: 'Service Health' })).toBeVisible()
    await expect(page.getByText('Core', { exact: true })).toBeVisible()
    await expect(page.getByText('Gateway')).toBeVisible()
    await expect(page.getByText('active').first()).toBeVisible()

    for (const action of ['Restart Service', 'Stop Service']) {
      const trigger = page.getByRole('button', { name: action, exact: true })
      await trigger.click()
      const dialog = page.getByRole('dialog')
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(trigger).toBeFocused()
    }

    await page.goto(fixture.origin + '/app/preview/system/appearance')
    await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible()
    const texture = page.getByRole('combobox', { name: 'Texture' })
    await expect(texture).toBeVisible()
    await texture.click()
    await page.getByRole('option', { name: 'Lattice', exact: true }).click()
    await expect(page.locator('.dashboard-backdrop--lattice')).toBeVisible()
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    await expect(texture).toBeFocused()
    await page.reload()
    await expect(page.locator('.dashboard-backdrop--lattice')).toBeVisible()
    await expect(texture).toHaveText('Lattice')

    expect(faults).toEqual([])
    await context.close()
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('resolves a bookmarked Library fragment after the canonical HTTP redirect and preserves history', async () => {
  const fixture = await startFixture(baseState(), true)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort()
    )
    await auth(page, fixture.origin)
    await page.goto(fixture.origin + '/overview')
    await page.getByRole('heading', { name: 'Overview' }).waitFor()
    const old = fixture.origin + '/app/library.html?q=fiction#' + ENCODED_ITEM
    const canonical = fixture.origin + '/library/item/' + ENCODED_ITEM + '?q=fiction'
    await page.goto(old)
    await expect(page.getByText('fiction; fantasy')).toBeVisible()
    expect(page.url()).toBe(canonical)
    await page.reload()
    await expect(page.getByText('fiction; fantasy')).toBeVisible()
    await page.goBack()
    expect(page.url()).toBe(fixture.origin + '/overview')
    await page.goForward()
    await expect(page.getByText('fiction; fantasy')).toBeVisible()
    expect(page.url()).toBe(canonical)
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it.each([
  ['light', 1440, 810, 'light'],
  ['dark', 1440, 810, 'dark'],
  ['phone', 396, 704, 'light'],
  ['phone-dark', 396, 704, 'dark'],
  ['short', 900, 510, 'light'],
  ['intermediate', 1024, 768, 'light']
] as const)('matches Website workspace bounds on %s', async (name, width, height, theme) => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ reducedMotion: 'reduce' })
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort()
    )
    await auth(page, fixture.origin)
    const created = await page.request.post(fixture.origin + '/owner-api/core/characters', {
      headers: { 'x-tolongai-token': TOKEN },
      data: { id: 'workspace-persona', sourceId: 'example' }
    })
    expect(created.status()).toBe(201)
    const evidence = process.env.AIRA_DASHBOARD_EVIDENCE_DIR
    if (evidence) await mkdir(evidence, { recursive: true })
    const routes = [
      ['overview', 'Overview'],
      ['chats', 'Chat Directory'],
      ['chats/defaults', 'Chat Defaults'],
      ['chats/files', 'Send File'],
      ['characters', 'Character Studio'],
      ['library', 'Library'],
      ['automations/routines', 'Automations'],
      ['markets/watchlist', 'Markets'],
      ['system/health', 'System'],
      ['system/settings', 'System'],
      ['system/appearance', 'Appearance']
    ] as const

    await page.setViewportSize({ width, height })
    await page.evaluate('localStorage.setItem("tolongai-theme", ' + JSON.stringify(theme) + ')')
    for (const [route, title] of routes) {
      await page.goto(fixture.origin + '/app/preview/' + route)
      await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible()
      await expect(page.locator('.dashboard-backdrop')).toBeVisible()
      await expect(page.locator('.dashboard-view')).toBeVisible()
      if (evidence) {
        // Profile Files stays mounted, hidden and unread until its tab is opened.
        const loading = page.locator('.dashboard-view').getByText(/^Loading[^\n]*[….]$/)
        await expect(loading.filter({ visible: true })).toHaveCount(0)
      }
      await expect
        .poll(() => page.locator('html').evaluate((element) => element.scrollWidth), {
          message: route + ' exceeds the ' + name + ' viewport'
        })
        .toBeLessThanOrEqual(width)
      const workspace = page.locator('#workspace')
      const overflow = await workspace.evaluate((el) =>
        [...el.querySelectorAll('*')]
          .filter((child) => child.getBoundingClientRect().right > el.getBoundingClientRect().right + 1)
          .slice(0, 6)
          .map((child) =>
            [
              child.tagName,
              child.parentElement?.className,
              Math.round(child.getBoundingClientRect().x),
              Math.round(child.getBoundingClientRect().width),
              el.clientWidth
            ].join(':')
          )
          .join(', ')
      )
      expect(
        await workspace.evaluate((el) => el.scrollWidth - el.clientWidth),
        route + ' horizontal overflow: ' + overflow
      ).toBeLessThanOrEqual(1)
      const shellBounds = await page.locator('#workspace').boundingBox()
      expect(shellBounds!.height).toBe(height - (width <= 760 ? 72 : 16))
      expect(await page.locator('html').evaluate((el) => el.scrollHeight)).toBe(height)
      if (width > 760) {
        expect((await page.locator('.dashboard-shell > aside').boundingBox())!.height).toBe(shellBounds!.height)
      }
      if (route === 'overview') {
        const board = page.locator('.operations-board')
        await expect(board.locator('.unit-matrix li')).toHaveCount(4)
        const bounds = await board.boundingBox()
        expect(shellBounds!.width - bounds!.width).toBeLessThan(70)
        if (width > 760) expect(bounds!.y + bounds!.height).toBeGreaterThanOrEqual(height - 52)
      }
      if (route === 'characters') {
        const grid = page.locator('.studio-grid')
        await expect(grid.locator('.studio-art').first()).toBeVisible()
        const columns = await grid.evaluate(
          (el) => el.ownerDocument.defaultView!.getComputedStyle(el).gridTemplateColumns.split(' ').length
        )
        expect(columns).toBe(width === 1440 ? 5 : width === 396 ? 2 : 3)
        expect(
          await grid
            .locator('img')
            .first()
            .evaluate((el) => ('naturalWidth' in el ? Number(el.naturalWidth) : 0))
        ).toBeGreaterThan(0)
      }
      if (route === 'chats' && width === 1440) {
        const table = await page.locator('.selection-scroll').boundingBox()
        expect(Math.abs(table!.x - 296)).toBeLessThanOrEqual(2)
        expect(Math.abs(table!.y - 152)).toBeLessThanOrEqual(3)
      }
      if (route === 'system/appearance') {
        const swatches = page.locator('.appearance-art')
        await expect(swatches).toHaveCount(21)
        const first = await swatches.nth(0).boundingBox()
        const second = await swatches.nth(1).boundingBox()
        expect(first!.y).toBe(second!.y)
        expect(first!.height).toBeGreaterThan(48)
        await expect(page.locator('.appearance-swatch')).toBeVisible()
      }
      const expectedSelection = route.split('/')[0]
      await expect(page.locator('aside nav a[aria-current="page"]')).toHaveAttribute(
        'href',
        '/app/preview/' + expectedSelection
      )
      if (evidence) {
        await page.evaluate('document.fonts.ready.then(() => true)')
        await page.screenshot({
          path: resolve(evidence, route.replaceAll('/', '-') + '-' + name + '.png'),
          animations: 'disabled'
        })
      }
    }
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('reads measured traffic and provisions the selected chat with portraits and attached files', async () => {
  const state = baseState()
  state.dashboard.services = { Core: 'active', Gateway: 'inactive' }
  const fixture = await startFixture(state)
  const browser = await chromium.launch()
  try {
    const chat = ensureChat(fixture.app.storage, { waId: 'fixture-group@g.us', type: 'group' })
    setChatLabel(fixture.app.storage, { chatId: chat.chatId, label: 'Fixture Group', actor: 'fixture' })
    let total = 0
    fixture.app.storage.tx((db) => {
      const insert = db.prepare(
        "INSERT INTO inbound_message(chat_id,mid,sender_id,state,received_at,closed_at) VALUES(?,?,?,'dropped',?,?)"
      )
      for (let ago = 0; ago < 80; ago++) {
        const when = new Date(Date.now() - ago * 86400000).toISOString()
        const count = (ago * 7 + 3) % 17
        for (let i = 0; i < count; i++) {
          insert.run(chat.chatId, 'fixture-in-' + total++, 's_fixture', when, when)
        }
      }
    })
    const page = await browser.newPage({ viewport: { width: 1440, height: 810 } })
    await auth(page, fixture.origin)
    await expect(page.locator('.insight-health')).toHaveAttribute('data-tone', 'attention')
    const chatSurface = await page
      .locator('.insight-chats')
      .evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).background)
    await expect(page.locator('.insight-health')).toHaveCSS('background', chatSurface)
    await expect(page.getByText('Inactive', { exact: true })).toBeVisible()
    await expect(page.locator('.traffic-summary strong')).toHaveText(String(total))
    const cells = page.locator('.traffic-grid button')
    expect(
      await cells.evaluateAll(
        (nodes) =>
          new Set(nodes.map((node) => node.ownerDocument.defaultView!.getComputedStyle(node).backgroundColor)).size
      )
    ).toBeGreaterThanOrEqual(4)
    const first = await cells.nth(0).boundingBox()
    const second = await cells.nth(1).boundingBox()
    expect(first!.y + first!.height).toBeLessThan(second!.y)
    const nextWeek = await cells.nth(7).boundingBox()
    expect(nextWeek!.y).toBeCloseTo(first!.y, 0)
    expect(nextWeek!.x).toBeGreaterThan(first!.x + first!.width)
    expect(first!.width).toBeCloseTo(first!.height, 0)
    const tip = page.getByRole('tooltip')
    for (const cell of [cells.first(), cells.nth(7), cells.last()]) {
      await cell.hover()
      await expect(tip).toBeVisible()
      const count = (await cell.getAttribute('aria-label'))!.split('(UTC), ')[1]!
      await expect(tip).toContainText(count)
      await expect(tip).toContainText('(UTC)')
      await expect(tip).toHaveCSS('background-color', 'rgb(23, 55, 49)')
      const tipBox = await tip.boundingBox()
      expect(tipBox!.y + tipBox!.height).toBeLessThanOrEqual(first!.y)
    }
    await cells.last().focus()
    await cells.last().press('Home')
    await expect(cells.first()).toBeFocused()
    await cells.first().press('ArrowRight')
    await expect(cells.nth(7)).toBeFocused()
    await expect(tip).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(tip).toHaveCount(0)
    await cells.nth(7).click()
    await expect(tip).toBeVisible()
    await page.getByRole('heading', { name: 'Activity', exact: true }).click()
    await expect(tip).toHaveCount(0)
    const strip = page.getByRole('grid', { name: 'Chat reply status' })
    await strip.focus()
    await strip.press('End')
    await expect(page.getByRole('tooltip')).toContainText('Fixture Group')
    await strip.press('Escape')
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    await screenshot(page, 'traffic')
    await page.goto(fixture.origin + '/app/preview/chats')
    await expect(page.locator('.directory-avatar svg')).toHaveCount(2)
    for (const width of [1440, 396]) {
      await page.setViewportSize({ width, height: 810 })
      for (const avatar of await page.locator('.directory-avatar').all()) {
        const box = await avatar.boundingBox()
        const icon = await avatar.locator('svg').boundingBox()
        expect(box!.width).toBe(box!.height)
        expect(icon!.x + icon!.width / 2).toBeCloseTo(box!.x + box!.width / 2, 0)
        expect(icon!.y + icon!.height / 2).toBeCloseTo(box!.y + box!.height / 2, 0)
      }
    }
    await page.setViewportSize({ width: 1440, height: 810 })
    await page.getByRole('link', { name: 'Fixture Group', exact: true }).click()
    await expect(page.locator('.persona-portrait').first()).toHaveAttribute('src', /\.svg$/)
    await page.getByRole('tab', { name: 'Access' }).click()
    await page.locator('.portrait-upload input').setInputFiles(resolve('site/public/dashboard/field-light.webp'))
    await expect(page.locator('.portrait-upload img')).toHaveAttribute('src', /^data:image\/webp/)
    await expect(page.locator('.chat-context .directory-avatar img')).toBeVisible()
    await page.getByRole('button', { name: 'Edit who may write' }).click()
    await page.getByRole('radio', { name: 'Only listed senders' }).check()
    await page.getByRole('button', { name: 's_fixture +', exact: true }).click()
    await page.getByLabel('Add a sender id').fill('s_first, s_second')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    await page.getByRole('button', { name: 'Confirm save' }).click()
    await expect(page.getByText(/Only 3 listed senders/)).toBeVisible()
    await page.getByRole('tab', { name: 'Send Message' }).click()
    await page.getByText('Attachment', { exact: true }).first().click()
    await page
      .locator('input[type=file]')
      .setInputFiles({ name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') })
    await page.getByRole('button', { name: 'Review and send' }).click()
    await expect(page.getByRole('group', { name: 'confirm the send' })).toContainText('Field Notes')
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await screenshot(page, 'attachments')
    await page.goto(fixture.origin + '/app/preview/chats')
    await expect(page.locator('.directory-avatar img')).toBeVisible()
  } finally {
    await browser.close()
    await fixture.close()
  }
})
async function screenshot(page: import('playwright').Page, name: string) {
  const dir = process.env.AIRA_REFINEMENT_SCREENS
  if (dir) {
    await mkdir(dir, { recursive: true })
    await page.screenshot({ path: resolve(dir, name + '.png'), animations: 'disabled' })
  }
}
it('creates personas from the catalogue, keeps section drafts and uses the local WhatsApp simulator', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 810 },
      permissions: ['clipboard-read', 'clipboard-write']
    })
    const page = await context.newPage()
    await auth(page, fixture.origin)
    for (let i = 0; i < 16; i++) {
      const r = await page.request.post(fixture.origin + '/owner-api/core/characters', {
        headers: { 'x-tolongai-token': TOKEN },
        data: { id: 'fixture-' + String(i).padStart(2, '0'), sourceId: 'example' }
      })
      expect(r.status()).toBe(201)
    }
    await page.goto(fixture.origin + '/app/preview/characters')
    await expect(page.locator('.studio-card')).toHaveCount(15)
    await expect(page.locator('.studio-card-link[href$="/example/edit"]')).toHaveCount(0)
    await page.getByRole('button', { name: 'Next page' }).click()
    await expect(page.locator('.studio-card')).toHaveCount(1)
    await expect(page.locator('.studio-card-link[href$="/example/edit"]')).toHaveCount(0)
    await page.setViewportSize({ width: 396, height: 704 })
    await page.getByRole('button', { name: 'Previous page' }).click()
    await expect(page.locator('.studio-card')).toHaveCount(6)
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('link', { name: /Manual/ })).toHaveAttribute('href', /characters\/new$/)
    await expect(dialog.getByRole('link', { name: /Import/ })).toHaveAttribute('href', /characters\/import$/)
    await expect(dialog.locator('img')).toHaveCount(3)
    await screenshot(page, 'create-phone')
    await dialog.getByRole('button', { name: /Agent/ }).click()
    await expect(dialog.getByRole('textbox')).toHaveAttribute('readonly', '')
    await expect(dialog.getByRole('textbox')).toHaveValue(/privateInstructions/)
    await expect(dialog.getByRole('textbox')).toHaveValue(/aira pack check/)
    for (const agent of ['Claude', 'ChatGPT', 'Gemini']) {
      const link = dialog.getByRole('link', { name: 'Open ' + agent + ' in a new tab' })
      await expect(link).toHaveAttribute('target', '_blank')
      await expect.poll(() => link.locator('img').evaluate((el) => el.naturalWidth)).toBeGreaterThan(0)
    }
    await page.setViewportSize({ width: 1440, height: 810 })
    await screenshot(page, 'agent-prompt-desktop')
    await page.setViewportSize({ width: 396, height: 704 })
    await dialog.getByRole('button', { name: 'Copy Prompt' }).click()
    expect(await page.evaluate('navigator.clipboard.readText()')).toBe(await dialog.getByRole('textbox').inputValue())
    await expect(dialog.locator('.owner-toast-layer:popover-open')).toContainText('Prompt copied.')
    await expect(dialog.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
    const toast = dialog.locator('.owner-toast')
    await expect
      .poll(() =>
        toast.evaluate((el) => {
          const box = el.getBoundingClientRect()
          const wrapper = el.parentElement!
          if (
            Number(el.ownerDocument.defaultView!.getComputedStyle(el).opacity) < 0.95 ||
            Number(el.ownerDocument.defaultView!.getComputedStyle(wrapper).opacity) < 0.95
          )
            return false
          el.style.pointerEvents = 'auto'
          const top = el.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
          el.style.removeProperty('pointer-events')
          return top !== null && el.contains(top)
        })
      )
      .toBe(true)
    await screenshot(page, 'agent-prompt-phone')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Open navigation' }).click()
    await expect(page.locator('dialog:modal .owner-toast-layer:popover-open')).toBeVisible()
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 1440, height: 810 })
    await page.goto(fixture.origin + '/app/preview/characters/fixture-00/edit')
    await page.getByLabel('Display name').fill('Fixture Draft')
    await page.getByLabel('Private instructions (optional)').fill('A fictional private direction.')
    await page.locator('.portrait-upload input').setInputFiles(resolve('site/public/dashboard/field-dark.webp'))
    await expect(page.locator('.portrait-sample')).toHaveAttribute('src', /^data:image\/webp/)
    await page.getByRole('link', { name: 'Fixed Lines', exact: true }).click()
    await expect(page.getByLabel('Display name')).toHaveCount(0)
    await page.getByRole('link', { name: 'Identity', exact: true }).click()
    await expect(page.getByLabel('Display name')).toHaveValue('Fixture Draft')
    await expect(page.getByLabel('Private instructions (optional)')).toHaveValue('A fictional private direction.')
    await screenshot(page, 'persona-editor')
    const [sim] = await Promise.all([
      context.waitForEvent('page'),
      page.getByRole('button', { name: 'Preview Conversation' }).click()
    ])
    await expect(sim.locator('.wa-head')).toContainText('Fixture Draft')
    await sim.getByRole('textbox', { name: 'Try a message' }).fill('Fixture hello')
    await sim.getByRole('button', { name: 'Send preview message' }).click()
    await expect(sim.locator('.wa-turn .wa-bubble')).toHaveCount(2)
    await sim.getByRole('button', { name: 'Turn details' }).click()
    await expect(sim.getByText('Estimated prompt')).toBeVisible()
    await sim.getByText('Fixed Lines', { exact: true }).click()
    await expect(sim.getByText('agents.finished.1', { exact: true })).toBeVisible()
    await screenshot(sim, 'simulator')
    await sim.close()
    await page.getByLabel('Display name').fill('Example')
    await page.getByLabel('Private instructions (optional)').fill('')
    await page.goto(fixture.origin + '/app/preview/system/settings#files')
    await page.getByRole('combobox', { name: 'Character pack' }).click()
    await page.getByRole('option', { name: /fixture-00/ }).click()
    await page.getByRole('button', { name: 'lines.yml' }).click()
    const editor = page.getByRole('textbox', { name: 'lines.yml content' })
    await expect(editor).toHaveValue(/^feedback:/m)
    const old = await editor.inputValue()
    await editor.fill(old.replace(/^feedback:.*$/m, 'feedback: Fixture feedback'))
    await page.getByRole('button', { name: 'Save Changes' }).click()
    await expect(page.getByText('Profile file saved.')).toBeVisible()
    await expect(editor).toContainText('Fixture feedback')
    await screenshot(page, 'profile-files')
    await page.goto(fixture.origin + '/app/preview/characters/simulator')
    await expect(page.getByLabel('Try a message')).toBeVisible()
    const personaMenu = page.getByRole('combobox', { name: 'Saved persona' })
    await personaMenu.click()
    await page.getByRole('option', { name: /fixture-00/ }).click()
    await expect(personaMenu).toContainText('fixture-00')
    await page.goto(fixture.origin + '/app/preview/characters/import')
    const fileField = page.getByLabel('Upload a typed pack document')
    await fileField.setInputFiles({
      name: 'upload.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{"card":{},"moods":{},"lines":{}}')
    })
    await expect(page.getByRole('alert')).toContainText('value types')
    const example = await (
      await page.request.get(fixture.origin + '/owner-api/core/characters/example/studio', {
        headers: { 'x-tolongai-token': TOKEN }
      })
    ).json()
    const imported = { card: { ...example.card, id: 'fixture-import' }, moods: example.moods, lines: example.lines }
    await fileField.setInputFiles({
      name: 'upload.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(imported))
    })
    await expect(page.getByRole('region', { name: 'Pack id', exact: true }).getByRole('textbox')).toHaveValue(
      'fixture-import'
    )
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('keeps System tabs and device appearance usable on desktop and phone', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 810 } })
    await auth(page, fixture.origin)
    for (const [hash, heading] of [
      ['models', 'Primary Model'],
      ['core-config', 'Core Configuration'],
      ['credentials', 'Core Credentials'],
      ['providers', 'Web Search'],
      ['markets', 'The Default Watchlist'],
      ['voice', 'Voice Notes'],
      ['home', 'Home Assistant'],
      ['files', 'card.yml']
    ]) {
      await page.goto(fixture.origin + '/app/preview/system/settings#' + hash)
      await expect(page.getByRole('heading', { name: heading, exact: true }).first()).toBeVisible()
      if (hash === 'models') {
        await expect(page.getByRole('heading', { name: 'Fallback Model' })).toBeVisible()
        await expect(page.getByRole('heading', { name: 'Local Models' })).toHaveCount(0)
      }
      if (hash === 'core-config') {
        await page.getByRole('searchbox', { name: 'Filter core configuration' }).fill('memory.recallTokenBudget')
        await expect(page.locator('.core-groups details')).toHaveCount(1)
        await expect(page.getByText('recallTokenBudget', { exact: true })).toBeVisible()
      }
      if (hash === 'credentials') await expect(page.getByText('LLM_FALLBACK_API_KEY', { exact: true })).toBeVisible()
      await screenshot(page, 'settings-' + hash)
      await page.setViewportSize({ width: 396, height: 704 })
      expect(await page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth), hash).toBeLessThanOrEqual(1)
      await page.setViewportSize({ width: 1440, height: 810 })
    }
    await page.goto(fixture.origin + '/app/preview/system/appearance')
    await page.getByRole('combobox', { name: 'Texture' }).click()
    await page.getByRole('option', { name: 'Contours', exact: true }).click()
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    const diffusion = () =>
      page
        .locator('.dashboard-shell')
        .evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el, '::before').backdropFilter)
    expect(await diffusion()).toContain('blur(')
    const glow = page.getByRole('switch', { name: 'Cursor glow' })
    await glow.focus()
    await glow.press('Space')
    await expect(glow).not.toBeChecked()
    await page.getByRole('switch', { name: 'Solid reading surfaces' }).click()
    await expect.poll(diffusion).toBe('none')
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-glow', 'off')
    await expect(page.locator('html')).toHaveAttribute('data-surfaces', 'solid')
    await expect(page.getByRole('combobox', { name: 'Texture' })).toHaveText('Contours')
    expect(await page.getByRole('button', { name: /use default/i }).count()).toBe(0)
    await screenshot(page, 'appearance')
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('edits host configuration and write-only credentials and disables the unavailable Claude router for either role', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 396, height: 704 } })
    await auth(page, fixture.origin)
    await page.goto(fixture.origin + '/app/preview/system/settings#credentials')
    await page.getByRole('button', { name: 'Replace LLM_API_KEY', exact: true }).click()
    const secret = page.getByLabel('New LLM_API_KEY', { exact: true })
    await expect(secret).toHaveValue('')
    await expect(secret).toHaveAttribute('type', 'password')
    await secret.fill('fictional-browser-input')
    await page.getByRole('button', { name: 'Save credential', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Apply saved changes' })).toBeVisible()
    await page.reload()
    await page.getByRole('button', { name: 'Replace LLM_API_KEY', exact: true }).click()
    await expect(secret).toHaveValue('')
    await page.goto(fixture.origin + '/app/preview/system/settings#core-config')
    await page.getByRole('searchbox').fill('memory.recallTokenBudget')
    await page.getByRole('button', { name: 'Edit configuration' }).click()
    await page.getByLabel('memory.recallTokenBudget', { exact: true }).fill('877')
    await page.getByRole('button', { name: 'Save configuration' }).click()
    await expect(page.getByText('877', { exact: true })).toBeVisible()
    await page.goto(fixture.origin + '/app/preview/system/settings#models')
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    for (const role of ['main', 'fallback']) {
      await routeOf(page, role).click()
      await expect(page.getByRole('option', { name: /AIRA router/ })).toBeDisabled()
      await page.keyboard.press('Escape')
    }
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    await expect(page.getByText('Changes are active.', { exact: true })).toBeVisible()
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('configures Treg discovery and web fallback separately without returning the token', async () => {
  const fixture = await startFixture(baseState())
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 396, height: 704 } })
    await auth(page, fixture.origin)
    await page.goto(fixture.origin + '/app/preview/system/settings#core-config')
    const filter = page.getByRole('searchbox')
    await filter.fill('Treg')
    await expect(page.getByRole('button', { name: 'Edit configuration' })).toHaveCount(2)
    await page.getByRole('link', { name: 'TREG_TOKEN' }).first().click()
    await page.getByRole('button', { name: 'Set TREG_TOKEN' }).click()
    const token = page.getByLabel('New TREG_TOKEN')
    await expect(token).toHaveAttribute('type', 'password')
    await token.fill('fictional-treg-input')
    await page.getByRole('button', { name: 'Save credential' }).click()
    await expect(page.getByRole('button', { name: 'Replace TREG_TOKEN' })).toBeVisible()
    await page.goto(fixture.origin + '/app/preview/system/settings#core-config')
    await filter.fill('search.privacy')
    await page.getByRole('button', { name: 'Edit configuration' }).click()
    const privacy = page.getByRole('combobox', { name: 'search.privacy', exact: true })
    await expect(privacy).toHaveText('Balanced')
    await privacy.click()
    await page.getByRole('option', { name: 'Strict' }).click()
    const cooldown = page.getByRole('spinbutton', { name: 'search.tregCooldownSeconds' })
    await expect(cooldown).toHaveValue('60')
    await cooldown.fill('120')
    await page.getByRole('button', { name: 'Save configuration' }).click()
    await expect(page.getByText('strict', { exact: true })).toBeVisible()
    for (const field of ['social.discovery', 'search.fallback']) {
      await filter.fill(field)
      await page.getByRole('button', { name: 'Edit configuration' }).click()
      const select = page.getByRole('combobox', { name: field, exact: true })
      await expect(select).toHaveText('Off')
      await select.click()
      await page.getByRole('option', { name: 'Treg (free)' }).click()
      await page.getByRole('button', { name: 'Save configuration' }).click()
      await expect(page.getByText('treg', { exact: true })).toBeVisible()
    }
    await page.getByRole('button', { name: 'Apply saved changes' }).click()
    await expect(page.getByText('Changes are active.', { exact: true })).toBeVisible()
    await page.reload()
    await filter.fill('Treg')
    await expect(page.getByText('treg', { exact: true })).toHaveCount(2)
    await expect(page.getByText('120', { exact: true })).toBeVisible()
    await filter.fill('search.privacy')
    await expect(page.getByText('strict', { exact: true })).toBeVisible()
    await expect(page.locator('body')).not.toContainText('fictional-treg-input')
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('moves the available local AIRA router from primary to fallback in one saved edit', async () => {
  const fixture = await startFixture({ ...baseState(), routerAvailable: true })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await auth(page, fixture.origin)
    await page.goto(fixture.origin + '/app/preview/system/settings#models')
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    await routeOf(page, 'main').click()
    await page.getByRole('option', { name: /AIRA router/ }).click()
    await page.getByRole('button', { name: 'Save routes' }).click()
    await expect(page.getByText('Saved on the host.', { exact: true })).toBeVisible()
    await page.reload()
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    await expect(routeOf(page, 'main')).toContainText('AIRA router')
    await routeOf(page, 'main').click()
    await page.getByRole('option', { name: 'Model API', exact: true }).click()
    await roleGroup(page, 'main').getByRole('textbox', { name: 'Model ID', exact: true }).fill('fixture-model')
    await routeOf(page, 'fallback').click()
    await page.getByRole('option', { name: /AIRA router/ }).click()
    await page.getByRole('button', { name: 'Save routes' }).click()
    await expect(page.getByRole('button', { name: 'Edit reply routes' })).toBeVisible()
    await page.reload()
    await page.getByRole('button', { name: 'Edit reply routes' }).click()
    await expect(routeOf(page, 'fallback')).toContainText('AIRA router')
  } finally {
    await browser.close()
    await fixture.close()
  }
})

it('keeps the shared picker out of form submission and takes the option the keyboard shows', async () => {
  const state = baseState()
  const markets = state.settings.markets as { watchlist: string[] }
  markets.watchlist = ['spx', 'ndx', 'dji']
  const fixture = await startFixture(state)
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    await auth(page, fixture.origin)
    const trigger = page.getByRole('button', { name: /^which symbol, / })
    const list = page.getByRole('listbox', { name: 'which symbol' })
    const open = async () => {
      await page.goto(fixture.origin + '/app/preview/markets/alerts')
      await trigger.waitFor()
      await page.evaluate("window.submits = 0; document.addEventListener('submit', () => { window.submits++ }, true)")
    }
    const submits = () => page.evaluate('window.submits')

    await open()
    await trigger.click()
    await expect(list).toBeVisible()
    await trigger.click()
    await trigger.focus()
    await page.keyboard.press('Enter')
    await expect(list).toBeVisible()
    expect(await submits()).toBe(0)
    const audit = await new AxeBuilder({ page }).include('form').analyze()
    expect(audit.violations.map((row) => row.id)).toEqual([])
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('option', { name: 'NDX', exact: true })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(trigger).toHaveAccessibleName('which symbol, NDX')
    await expect(trigger).toBeFocused()
    expect(await submits()).toBe(0)

    // A long list is filtered from its search field, which names the highlighted option.
    markets.watchlist = ['spx', 'ndx', 'dji', 'aaa', 'bbb', 'ccc', 'ddd', 'eee', 'fff', 'ggg']
    await open()
    await trigger.click()
    const search = page.getByRole('textbox', { name: 'filter the list' })
    await expect(search).toBeFocused()
    await page.keyboard.press('ArrowDown')
    const highlighted = await page.getByRole('option', { name: 'NDX', exact: true }).getAttribute('id')
    await expect(search).toHaveAttribute('aria-activedescendant', highlighted!)
    await page.keyboard.press('Enter')
    await expect(trigger).toHaveAccessibleName('which symbol, NDX')
    // The pointer moves the focus with the highlight, from the search field and from a tabbed option.
    const option = (name: string) => page.getByRole('option', { name, exact: true })
    await trigger.click()
    await option('DJI').hover()
    await expect(search).toHaveAttribute('aria-activedescendant', (await option('DJI').getAttribute('id'))!)
    await page.keyboard.press('Enter')
    await expect(trigger).toHaveAccessibleName('which symbol, DJI')
    await trigger.click()
    await page.keyboard.press('Tab')
    await option('BBB').hover()
    await expect(option('BBB')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(trigger).toHaveAccessibleName('which symbol, BBB')

    markets.watchlist = ['spx', 'ndx', 'dji']
    await open()
    await trigger.click()
    await expect(option('SPX')).toBeFocused()
    await option('DJI').hover()
    await expect(option('DJI')).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(option('NDX')).toBeFocused()
    await option('DJI').hover()
    await page.keyboard.press('Enter')
    await expect(trigger).toHaveAccessibleName('which symbol, DJI')

    markets.watchlist = ['spx', 'ndx', 'dji', 'aaa', 'bbb', 'ccc', 'ddd', 'eee', 'fff', 'ggg']
    await open()
    await trigger.click()
    await search.fill('no such symbol')
    await page.keyboard.press('Enter')
    expect(await submits()).toBe(0)
  } finally {
    await browser.close()
    await fixture.close()
  }
})
