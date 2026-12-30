import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { AxeBuilder } from '@axe-core/playwright'
import { type Browser, chromium, type Locator, type Page } from 'playwright'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { codePath } from '../../site/src/dashboard/whatsapp-pairing-state.js'
import { type App, createApp } from '../../src/app.js'
import { createLogger } from '../../src/records/logger.js'
import { answerSchema, loadBundleRegistry } from '../../src/whatsapp/protocol.js'
import { queueModel, startApp } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

// Invented values only: the matrices are patterns no scanner reads, and the accounts are not real.
const ACCOUNT = '1234567890'
const OTHER = '123456789'
const matrix = (step: number) => Array.from({ length: 441 }, (_, at) => (at % step ? '0' : '1')).join('')
const FIRST = matrix(3)
const SECOND = matrix(5)
const desktop = { width: 1440, height: 810 }

/** The managed runtime, played through the real link routes with the link credential. Every link call is here. */
function fakeRuntime(core: Installation) {
  const token = readFileSync(join(core.root, 'standalone', 'whatsapp-link.token'), 'utf8').trim()
  const runtimeId = randomUUID()
  let seq = 0
  const state = {
    phase: 'idle',
    account: null as string | null,
    answer: answerSchema.parse({ desired: 'idle', attemptId: null, generation: 0 })
  }
  let timer: NodeJS.Timeout | undefined
  async function post(path: 'sync' | 'event', body: Record<string, unknown>) {
    const response = await fetch(`http://127.0.0.1:${core.ports.gateway}/v3/aira/link/${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        schemaVersion: 3,
        runtimeId,
        ...(path === 'sync' ? { seq: ++seq, capabilities: ['admission'] } : {}),
        ...body
      })
    })
    expect(response.ok, `link ${path} ${response.status}`).toBe(true)
    return response
  }
  // One at a time, as the real runtime sends them: a later one overtaking an earlier one would be refused.
  let last: Promise<unknown> = Promise.resolve()
  function sync(): Promise<void> {
    const next = last.catch(() => undefined).then(syncOnce)
    last = next
    return next
  }
  async function syncOnce() {
    const response = await post('sync', {
      bundleId: loadBundleRegistry().id,
      buildSha: 'unknown',
      // While it is asked to pair, a runtime reports that bridge and its attempt.
      phase: state.answer.desired === 'pair' ? 'pairing' : state.phase,
      session: state.answer.attemptId,
      // An account is reported with the attempt and generation of the bridge that showed it.
      account: state.account && {
        id: state.account,
        attemptId: state.answer.attemptId,
        generation: state.answer.generation
      },
      connected: state.account !== null,
      attemptId: state.answer.attemptId,
      generation: state.answer.generation
    })
    state.answer = answerSchema.parse(await response.json())
  }
  async function event(body: Record<string, unknown>) {
    await sync()
    const { attemptId, generation } = state.answer
    await post('event', { attemptId, generation, ...body })
  }
  function silence() {
    clearInterval(timer)
    timer = undefined
  }
  async function run() {
    silence()
    await sync()
    timer = setInterval(() => void sync().catch(() => undefined), 1000)
  }
  closers.push(silence)
  let codes = 0
  return {
    state,
    sync,
    run,
    silence,
    // A code counts only after a synchronization that reported this pairing bridge.
    code: async (modules: string, ttlMs = 60_000) => {
      await sync()
      await event({ type: 'code', ordinal: ++codes, size: 21, modules, expiresInMs: ttlMs })
    },
    // The pairing process has ended: no bridge runs until the account is confirmed.
    linked: async (account = ACCOUNT) => {
      await event({ type: 'linked', account })
      state.answer = { ...state.answer, desired: 'idle' }
      state.phase = 'paired'
    },
    connected: async (account = ACCOUNT) => {
      state.phase = 'running'
      state.account = account
      await sync()
    }
  }
}

let browser: Browser
const closers: (() => unknown)[] = []
beforeAll(async () => {
  browser = await chromium.launch()
})
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})
afterAll(async () => {
  await browser.close()
})

/** A standalone installation whose clock can be moved, and everything it logs. */
async function installation() {
  const root = tmpDir('aira-browser-pairing-')
  const logs: string[] = []
  const clock = { offset: 0 }
  const config = testConfig((value) => {
    value.storage.path = root
    value.storage.minFreeMb = 2
    value.storage.criticalFreeMb = 1
    value.gateway.hostDataDir = root
  })
  const ports = { site: 0, gateway: 0 }
  let app: App | undefined
  async function stop() {
    await app?.close()
    app = undefined
  }
  // The monotonic clock jumps past the ten seconds after a start, in which the core leases nothing to a runtime.
  let jump = 0
  async function start() {
    app = await createApp({
      config,
      env: { AIRA_INSTALL_MODE: 'standalone' },
      siteDir: resolve('site/dist'),
      clients: { main: queueModel([]) },
      now: () => new Date(Date.now() + clock.offset),
      monotonic: () => performance.now() + jump,
      logger: createLogger({ level: 'debug', module: 'test', sink: (line) => logs.push(line) })
    })
    ports.gateway = (await app.listen(ports.gateway, '127.0.0.1')).port
    ports.site = (await app.listenSite(ports.site, '127.0.0.1')).port
    app.completeStartup()
    jump += 11_000
  }
  await start()
  closers.push(stop)
  const origin = `http://127.0.0.1:${ports.site}`
  const token = readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim()
  async function view() {
    const response = await fetch(origin + '/owner-api/core/whatsapp', { headers: { 'x-tolongai-token': token } })
    return (await response.json()) as { state: string; attemptId: string | null; generation: number }
  }
  return { root, logs, clock, ports, origin, token, view, start, stop }
}
type Installation = Awaited<ReturnType<typeof installation>>

/** The computed style, read in the page. */
const style = (target: Locator, property: 'fill' | 'outlineStyle') =>
  target.evaluate((element, name) => {
    const view = globalThis as unknown as { getComputedStyle(of: unknown): Record<string, string> }
    return view.getComputedStyle(element)[name]
  }, property)
const pane = (page: Page) => page.getByRole('region', { name: 'WhatsApp Connection', exact: true })
const title = (page: Page, name: string) => pane(page).getByRole('heading', { level: 3, name, exact: true }).waitFor()
const code = (page: Page) => pane(page).getByRole('img', { name: 'WhatsApp Pairing Code', exact: true })
const drawn = (page: Page) => code(page).locator('path').getAttribute('d')
const spoken = (page: Page) => pane(page).locator('p.sr-only[role="status"]')
const paneHeading = (page: Page) => pane(page).getByRole('heading', { level: 2, name: 'WhatsApp Connection' })
const refocus = (page: Page) => page.evaluate("window.dispatchEvent(new Event('focus'))")
const focused = (page: Page) =>
  expect.poll(() => paneHeading(page).evaluate((element) => element === element.ownerDocument.activeElement)).toBe(true)

/** Opens Service Health, recording every request a standalone page must not make. */
async function open(core: Installation, page?: Page) {
  if (!page) {
    const context = await browser.newContext({ viewport: desktop, reducedMotion: 'reduce' })
    closers.push(() => context.close())
    page = await context.newPage()
  }
  const hostRequests: string[] = []
  const console: string[] = []
  page.on('console', (message) => console.push(message.text()))
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== core.origin) return route.abort()
    const host = url.pathname.startsWith('/owner-api/') && !url.pathname.startsWith('/owner-api/core/')
    if (host || url.pathname.startsWith('/api/')) {
      hostRequests.push(url.pathname)
      return route.abort()
    }
    return route.continue()
  })
  await page.goto(core.origin + '/app/preview/system/health')
  return { page, hostRequests, console }
}

async function signIn(page: Page, token: string) {
  await page.getByPlaceholder('owner token').fill(token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await paneHeading(page).waitFor()
}

/** Reaches a control with Tab alone and activates it with Enter. */
async function press(page: Page, name: string, scope = pane(page)) {
  const button = scope.getByRole('button', { name, exact: true })
  await button.waitFor()
  const active = () => button.evaluate((element) => element === element.ownerDocument.activeElement)
  for (let tab = 0; tab < 80 && !(await active()); tab++) await page.keyboard.press('Tab')
  expect(await active(), `${name} is reachable by keyboard`).toBe(true)
  expect(await style(button, 'outlineStyle')).toMatch(/^(solid|auto)$/)
  await page.keyboard.press('Enter')
}

/** Screenshots are taken only of states that show no code. */
async function capture(page: Page, name: string) {
  const folder = process.env.AIRA_DASHBOARD_EVIDENCE_DIR
  if (!folder) return
  expect(await code(page).count()).toBe(0)
  await mkdir(folder, { recursive: true })
  await page.screenshot({ path: resolve(folder, name + '.png'), animations: 'disabled', fullPage: true })
}

async function fits(page: Page, width: number) {
  expect(await page.locator('html').evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(width)
  const box = (await pane(page).boundingBox())!
  expect(box.x + box.width).toBeLessThanOrEqual(width)
}

it('pairs, confirms and unlinks by keyboard, and keeps the code inside its drawing', async () => {
  const core = await installation()
  const { page, hostRequests, console } = await open(core)
  // Listening from before anything is paired: a download at any step counts.
  const downloads: string[] = []
  page.on('download', (download) => downloads.push(download.url()))
  await signIn(page, core.token)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: core.origin })

  await title(page, 'Prepare the WhatsApp Runtime')
  for (const command of ['aira whatsapp prepare --dry-run', 'aira whatsapp prepare --apply'])
    await pane(page).getByText(command, { exact: true }).waitFor()
  await press(page, 'Copy', pane(page).locator('code', { hasText: '--dry-run' }).locator('xpath=..'))
  await expect.poll(() => page.evaluate('navigator.clipboard.readText()')).toBe('aira whatsapp prepare --dry-run')
  await capture(page, 'pairing-absent')

  const runtime = fakeRuntime(core)
  await runtime.run()
  await press(page, 'Check Again')
  await title(page, 'Link a Dedicated Account')
  await focused(page)
  await pane(page).getByText('WhatsApp can restrict automated accounts.', { exact: false }).waitFor()
  expect(await pane(page).getByRole('listitem').count()).toBe(4)
  await capture(page, 'pairing-prepared')

  await press(page, 'Show Code')
  await title(page, 'Scan This Code with the Bot Phone')
  await focused(page)
  await expect.poll(() => spoken(page).textContent()).toMatch(/^(3 minutes|2 minutes \d+ seconds) left to scan\.$/)
  await pane(page)
    .getByText(/^Time left: /)
    .waitFor()
  await runtime.code(FIRST, 5000)
  await code(page).waitFor()
  expect(await drawn(page)).toBe(codePath(21, FIRST))
  expect(await code(page).getAttribute('viewBox')).toBe('-4 -4 29 29')

  // A replacement is drawn once the shown code has expired.
  await runtime.code(SECOND)
  await expect.poll(() => drawn(page), { timeout: 15_000 }).toBe(codePath(21, SECOND))

  // A reload resumes the same attempt.
  const attempt = await core.view()
  await page.reload()
  await title(page, 'Scan This Code with the Bot Phone')
  await code(page).waitFor()
  expect(await core.view()).toMatchObject({ attemptId: attempt.attemptId, generation: attempt.generation })

  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => localStorage.setItem('tolongai-theme', value), theme)
    for (const [width, height] of [
      [1440, 810],
      [396, 704],
      [320, 704]
    ] as const) {
      await page.setViewportSize({ width, height })
      await page.reload()
      await code(page).waitFor()
      for (const forcedColors of ['none', 'active'] as const) {
        await page.emulateMedia({ forcedColors })
        const box = (await code(page).boundingBox())!
        expect(box.width, `${theme} ${width} ${forcedColors}`).toBeGreaterThanOrEqual(240)
        expect(Math.abs(box.width - box.height)).toBeLessThanOrEqual(1)
        const fill = (selector: string) => style(code(page).locator(selector), 'fill')
        expect(await fill('rect')).toBe('rgb(255, 255, 255)')
        expect(await fill('path')).toBe('rgb(0, 0, 0)')
        await fits(page, width)
      }
      await page.emulateMedia({ forcedColors: 'none' })
    }
    const audit = await new AxeBuilder({ page })
      .include('section[aria-labelledby]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    expect(audit.violations.map((row) => row.id)).toEqual([])
  }
  await page.setViewportSize(desktop)

  const exposed = async () =>
    JSON.stringify([
      page.url(),
      await page.title(),
      await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }])),
      await page.locator('body').ariaSnapshot(),
      await page.evaluate('navigator.clipboard.readText()'),
      console,
      core.logs,
      downloads
    ])
  for (const sentinel of [FIRST, SECOND, codePath(21, SECOND)]) expect(await exposed()).not.toContain(sentinel)
  // The path is the drawing itself; the module string never reaches the document.
  for (const sentinel of [FIRST, SECOND]) expect(await page.content()).not.toContain(sentinel)

  await runtime.linked()
  await title(page, 'Is This the Bot’s Number?')
  await pane(page)
    .getByText('+' + ACCOUNT, { exact: true })
    .waitFor()
  expect(await code(page).count()).toBe(0)
  expect(await spoken(page).textContent()).toBe('')
  const leaked = async () => {
    const places = JSON.stringify([
      page.url(),
      await page.title(),
      await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }])),
      await page.evaluate('navigator.clipboard.readText()'),
      console,
      core.logs,
      downloads
    ])
    return [ACCOUNT, OTHER].filter((account) => places.includes(account))
  }
  expect(await leaked()).toEqual([])
  await capture(page, 'pairing-linked')
  await press(page, 'Confirm +' + ACCOUNT)
  await title(page, 'Account Linked')
  await focused(page)
  await pane(page).getByText('Offline', { exact: true }).waitFor()
  // Setup Progress above follows without a focus change.
  await page.getByRole('listitem').filter({ hasText: 'WhatsApp Route: Done' }).waitFor()
  await pane(page)
    .getByText(/AIRA stays silent until you allow a chat/)
    .waitFor()

  await runtime.connected()
  await refocus(page)
  await pane(page).getByText('Online', { exact: true }).waitFor()
  expect(await leaked()).toEqual([])
  await capture(page, 'pairing-ready')
  for (const width of [396, 320]) {
    await page.setViewportSize({ width, height: 704 })
    await fits(page, width)
  }
  await capture(page, 'pairing-ready-320')
  await page.setViewportSize(desktop)

  await page.goto(core.origin + '/app/preview/overview')
  const board = page.locator('.operations-board')
  const route = board.locator('.unit-matrix li', { hasText: 'WhatsApp Route' })
  await expect.poll(() => route.getAttribute('data-state')).toBe('active')

  runtime.silence()
  await page.goto(core.origin + '/app/preview/system/health')
  await pane(page).getByText('Online', { exact: true }).waitFor()
  await expect
    .poll(
      async () => {
        await refocus(page)
        return pane(page).getByText('Offline', { exact: true }).count()
      },
      { timeout: 20_000, interval: 1000 }
    )
    .toBe(1)

  await press(page, 'Unlink')
  const dialog = page.getByRole('dialog', { name: 'Unlink This WhatsApp Account?' })
  await dialog.getByText(/Remove the device under Linked devices/).waitFor()
  await page.keyboard.press('Enter')
  await dialog.waitFor({ state: 'hidden' })
  expect((await core.view()).state).toBe('ready')
  await press(page, 'Unlink')
  await press(page, 'Unlink', dialog)
  await title(page, 'Account Unlinked')
  await dialog.waitFor({ state: 'hidden' })
  await focused(page)
  await pane(page)
    .getByText('You unlinked the account. Remove the device under Linked devices on the phone.', { exact: true })
    .waitFor()
  expect(await leaked()).toEqual([])
  expect(downloads).toEqual([])
  await capture(page, 'pairing-unlinked')
  for (const sentinel of [FIRST, SECOND]) expect(await exposed()).not.toContain(sentinel)
  expect(hostRequests).toEqual([])
}, 120_000)

it('words each ending, announces the remaining time and drops the code on a hidden page', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const { page, hostRequests } = await open(core)
  await signIn(page, core.token)

  await press(page, 'Show Code')
  await title(page, 'Scan This Code with the Bot Phone')
  await runtime.code(FIRST)
  await code(page).waitFor()
  await press(page, 'Cancel')
  await title(page, 'Linking Was Cancelled')
  await focused(page)
  await pane(page).getByText('You cancelled linking. No account was kept.', { exact: true }).waitFor()
  expect(await code(page).count()).toBe(0)

  await press(page, 'New Code')
  await title(page, 'Scan This Code with the Bot Phone')
  await runtime.code(FIRST)
  await code(page).waitFor()
  let requests = 0
  page.on('request', (request) => {
    if (request.url().includes('/whatsapp')) requests++
  })
  await page.evaluate(`
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  `)
  await code(page).waitFor({ state: 'detached' })
  const before = requests
  await page.waitForTimeout(2500)
  expect(requests).toBe(before)
  await page.evaluate(`
    delete document.visibilityState
    document.dispatchEvent(new Event('visibilitychange'))
  `)
  await code(page).waitFor()
  await press(page, 'Cancel')
  await title(page, 'Linking Was Cancelled')

  // An attempt with 32 seconds left, then past its end.
  core.clock.offset = -148_000
  await runtime.sync()
  await press(page, 'New Code')
  await title(page, 'Scan This Code with the Bot Phone')
  await expect.poll(() => spoken(page).textContent()).toMatch(/^3[12] seconds left to scan\.$/)
  await expect.poll(() => spoken(page).textContent(), { timeout: 10_000 }).toBe('30 seconds left to scan.')
  core.clock.offset = 60_000
  await title(page, 'The Code Expired')
  await focused(page)
  expect(await spoken(page).textContent()).toBe('The time to scan has ended.')
  await pane(page).getByText('The code was not scanned in time. Ask for a new code.', { exact: true }).waitFor()
  await capture(page, 'pairing-expired')
  core.clock.offset = 0
  await runtime.sync()

  await press(page, 'New Code')
  await title(page, 'Scan This Code with the Bot Phone')
  await runtime.linked()
  await press(page, 'Confirm +' + ACCOUNT)
  await title(page, 'Account Linked')
  await runtime.connected(OTHER)
  await refocus(page)
  await title(page, 'Linking Failed')
  await pane(page).getByText('WhatsApp reported a different account. The runtime stopped.', { exact: true }).waitFor()
  expect(hostRequests).toEqual([])
}, 120_000)

it('shows the current state after a stale action, a damaged record and a stopped core', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const first = await open(core)
  await signIn(first.page, core.token)
  await title(first.page, 'Link a Dedicated Account')
  const second = await open(core, await first.page.context().newPage())
  await title(second.page, 'Link a Dedicated Account')
  const changed = (page: Page) =>
    pane(page).getByText('This changed elsewhere. The current state is shown.', { exact: true }).waitFor()
  let pairs = 0
  second.page.on('request', (request) => {
    if (request.url().endsWith('/whatsapp/pair')) pairs++
  })

  // A refusal the owner routes may add is worded like the others, and nothing is repeated.
  await first.page.route('**/owner-api/core/whatsapp/pair', (route) =>
    route.fulfill({ status: 409, json: { error: 'hermes_route_active' } })
  )
  await press(first.page, 'Show Code')
  await pane(first.page).getByText('A Hermes profile is attached. Disconnect it first.', { exact: false }).waitFor()
  await pane(first.page).getByText('This changed elsewhere. The current state is shown.', { exact: true }).waitFor()
  await title(first.page, 'Link a Dedicated Account')
  await first.page.unroute('**/owner-api/core/whatsapp/pair')

  await press(first.page, 'Show Code')
  await title(first.page, 'Scan This Code with the Bot Phone')
  await press(second.page, 'Show Code')
  await changed(second.page)
  await pane(second.page).getByText('The WhatsApp connection changed in another session.', { exact: false }).waitFor()
  await title(second.page, 'Scan This Code with the Bot Phone')
  expect(pairs).toBe(1)
  expect((await core.view()).generation).toBe(1)

  await runtime.linked()
  await title(first.page, 'Is This the Bot’s Number?')
  await title(second.page, 'Is This the Bot’s Number?')
  await press(first.page, 'Cancel')
  await title(first.page, 'Linking Was Cancelled')
  await press(second.page, 'Confirm +' + ACCOUNT)
  await changed(second.page)
  await title(second.page, 'Linking Was Cancelled')
  await second.page.close()

  // A stopped core: the code goes, and Retry reads the restarted core.
  const page = first.page
  await press(page, 'New Code')
  await title(page, 'Scan This Code with the Bot Phone')
  await runtime.code(FIRST)
  await code(page).waitFor()
  runtime.silence()
  await core.stop()
  await pane(page).getByRole('alert').getByText('The Core Did Not Answer', { exact: true }).waitFor()
  expect(await code(page).count()).toBe(0)
  await capture(page, 'pairing-core-stopped')
  await core.start()
  await press(page, 'Retry')
  await title(page, 'Linking Failed')
  await pane(page).getByText('The core restarted during linking. Ask for a new code.', { exact: true }).waitFor()

  await core.stop()
  const record = join(core.root, 'standalone', 'whatsapp.json')
  writeFileSync(record, '{ not json')
  await core.start()
  await refocus(page)
  const damaged = pane(page).getByRole('alert')
  await damaged.getByText('The private WhatsApp state is damaged or was replaced.', { exact: false }).waitFor()
  await damaged.getByText(/restore standalone\/whatsapp\.json and standalone\/whatsapp-link\.token/).waitFor()
  expect(await pane(page).getByRole('button').count()).toBe(0)
  expect(readFileSync(record, 'utf8')).toBe('{ not json')
  await capture(page, 'pairing-damaged')

  // The Overview keeps its card and says so on that one unit.
  await page.goto(core.origin + '/app/preview/overview')
  const units = page.locator('.operations-board .unit-matrix li')
  await units.filter({ hasText: 'WhatsApp Route' }).getByText('Unavailable', { exact: true }).waitFor()
  expect(await units.count()).toBe(3)
  expect(first.hostRequests).toEqual([])
  expect(second.hostRequests).toEqual([])
}, 120_000)

/** Holds the answers to one route until they are released, each with what the core said when it was asked. */
async function hold(page: Page, path: string) {
  const waiting: (() => Promise<void>)[] = []
  await page.route('**/owner-api/core/' + path, async (route) => {
    const response = await route.fetch()
    waiting.push(() => route.fulfill({ response }))
  })
  return {
    count: () => waiting.length,
    async release() {
      await page.unroute('**/owner-api/core/' + path)
      for (const answer of waiting.splice(0)) await answer()
    }
  }
}
const number = (page: Page, account: string) => pane(page).getByText('+' + account, { exact: true })
const buttons = (page: Page) => pane(page).getByRole('button')

it('takes no state from a bad answer and no action after an unknown result until a later read', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const { page } = await open(core)
  await signIn(page, core.token)
  await title(page, 'Link a Dedicated Account')

  await page.route('**/owner-api/core/whatsapp', (route) => route.fulfill({ json: { state: 'ready' } }))
  await refocus(page)
  await pane(page).getByRole('alert').getByText('WhatsApp Status Unavailable', { exact: true }).waitFor()
  expect(await buttons(page).allTextContents()).toEqual(['Retry'])
  await page.unroute('**/owner-api/core/whatsapp')
  await press(page, 'Retry')
  await title(page, 'Link a Dedicated Account')

  let pairs = 0
  const unknown = pane(page).getByText(/The result of that action is unknown\./)
  for (const answer of [
    { status: 500, json: { error: 'internal' } },
    { status: 202, body: '{"schemaVersion":1,"state":"awaiting' },
    null
  ]) {
    await page.route('**/owner-api/core/whatsapp/pair', (route) => {
      pairs++
      return answer ? route.fulfill(answer) : route.abort()
    })
    const reads = await hold(page, 'whatsapp')
    await press(page, 'Show Code')
    await unknown.waitFor()
    await expect.poll(reads.count).toBeGreaterThan(0)
    const before = pairs
    const show = buttons(page).filter({ hasText: 'Show Code' })
    expect(await show.getAttribute('aria-disabled')).toBe('true')
    await show.press('Enter')
    await page.waitForTimeout(300)
    expect(pairs).toBe(before)
    await reads.release()
    await expect.poll(() => show.getAttribute('aria-disabled')).not.toBe('true')
    await unknown.waitFor()
    await page.unroute('**/owner-api/core/whatsapp/pair')
  }
  expect(pairs).toBe(3)

  // A read sent before an action never replaces what the action returned.
  await press(page, 'Show Code')
  await title(page, 'Scan This Code with the Bot Phone')
  await runtime.linked()
  await title(page, 'Is This the Bot’s Number?')
  const older = await hold(page, 'whatsapp')
  await refocus(page)
  await expect.poll(older.count).toBeGreaterThan(0)
  await page.unroute('**/owner-api/core/whatsapp')
  await press(page, 'Confirm +' + ACCOUNT)
  await title(page, 'Account Linked')
  await older.release()
  await page.waitForTimeout(500)
  await title(page, 'Account Linked')
}, 90_000)

it('withdraws the number and the code from a refused credential, and no pending answer restores them', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const { page } = await open(core)
  await signIn(page, core.token)
  const refuse = () =>
    page.route('**/owner-api/core/whatsapp', (route) => route.fulfill({ status: 401, json: { error: 'refused' } }))
  const signAgain = async () => {
    await page.unroute('**/owner-api/core/whatsapp')
    await page.getByPlaceholder('owner token').fill(core.token)
    await page.getByRole('button', { name: 'Sign in' }).click()
  }

  await press(page, 'Show Code')
  await title(page, 'Scan This Code with the Bot Phone')
  await runtime.code(FIRST)
  await code(page).waitFor()
  await refuse()
  await page.getByPlaceholder('owner token').waitFor()
  await code(page).waitFor({ state: 'detached' })
  expect(await pane(page).getByRole('heading', { level: 3 }).count()).toBe(0)
  await signAgain()
  await code(page).waitFor()

  await runtime.linked()
  await number(page, ACCOUNT).waitFor()
  const older = await hold(page, 'whatsapp')
  await refocus(page)
  await expect.poll(older.count).toBeGreaterThan(0)
  await page.unroute('**/owner-api/core/whatsapp')
  await refuse()
  await refocus(page)
  await page.getByPlaceholder('owner token').waitFor()
  await number(page, ACCOUNT).waitFor({ state: 'detached' })
  await older.release()
  await page.waitForTimeout(500)
  expect(await number(page, ACCOUNT).count()).toBe(0)
  await signAgain()
  await number(page, ACCOUNT).waitFor()
}, 90_000)

it('never confirms or cancels an attempt other than the one shown', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const first = await open(core)
  await signIn(first.page, core.token)
  await press(first.page, 'Show Code')
  await title(first.page, 'Scan This Code with the Bot Phone')
  await runtime.linked()
  await title(first.page, 'Is This the Bot’s Number?')
  const second = await open(core, await first.page.context().newPage())
  await number(second.page, ACCOUNT).waitFor()

  /** The first tab drops the shown attempt and links another account. */
  async function replace(account: string) {
    await refocus(first.page)
    await press(first.page, 'Cancel')
    await press(first.page, 'New Code')
    await title(first.page, 'Scan This Code with the Bot Phone')
    await runtime.linked(account)
    await number(first.page, account).waitFor()
  }
  const changed = () =>
    pane(second.page).getByText('This changed elsewhere. The current state is shown.', { exact: true }).waitFor()

  await replace(OTHER)
  await press(second.page, 'Confirm +' + ACCOUNT)
  await changed()
  await number(second.page, OTHER).waitFor()
  expect((await core.view()).state).toBe('linked_unapproved')

  // The same question about another attempt takes the focused control away, so Enter confirms nothing.
  const confirm = buttons(second.page).filter({ hasText: 'Confirm' })
  await confirm.focus()
  await replace(ACCOUNT)
  await refocus(second.page)
  await number(second.page, ACCOUNT).waitFor()
  await focused(second.page)
  await second.page.keyboard.press('Enter')
  await second.page.waitForTimeout(300)
  expect((await core.view()).state).toBe('linked_unapproved')

  await replace(OTHER)
  await press(second.page, 'Cancel')
  await changed()
  await number(second.page, OTHER).waitFor()
  expect((await core.view()).state).toBe('linked_unapproved')
}, 90_000)

it('treats an action that is never answered as unknown, and refuses an unlink that another tab overtook', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const first = await open(core)
  await signIn(first.page, core.token)
  await title(first.page, 'Link a Dedicated Account')

  // Without a bound, the pane would hold back every read for as long as the request hangs.
  await first.page.route('**/owner-api/core/whatsapp/pair', () => undefined)
  await press(first.page, 'Show Code')
  await pane(first.page)
    .getByText(/The result of that action is unknown\./)
    .waitFor({ timeout: 25_000 })
  await first.page.unroute('**/owner-api/core/whatsapp/pair')
  await first.page.route('**/owner-api/core/whatsapp', () => undefined)
  await refocus(first.page)
  await pane(first.page).getByRole('button', { name: 'Retry', exact: true }).waitFor({ timeout: 25_000 })
  await first.page.unroute('**/owner-api/core/whatsapp')
  await press(first.page, 'Retry')

  await press(first.page, 'Show Code')
  await title(first.page, 'Scan This Code with the Bot Phone')
  await runtime.linked()
  await press(first.page, 'Confirm +' + ACCOUNT)
  await title(first.page, 'Account Linked')
  const second = await open(core, await first.page.context().newPage())
  await title(second.page, 'Account Linked')

  // An Unlink with an unknown result leaves the keyboard somewhere in the pane.
  await first.page.route('**/owner-api/core/whatsapp/unlink', (route) => route.fulfill({ status: 500, json: {} }))
  await press(first.page, 'Unlink')
  await press(first.page, 'Unlink', unlinkDialog(first.page))
  await unlinkDialog(first.page).waitFor({ state: 'hidden' })
  await pane(first.page)
    .getByText(/This is the state now\./)
    .waitFor()
  await expect
    .poll(() => pane(first.page).evaluate((element) => element.contains(element.ownerDocument.activeElement)))
    .toBe(true)
  await first.page.unroute('**/owner-api/core/whatsapp/unlink')

  const unlink = async (page: Page) => {
    await press(page, 'Unlink')
    await press(page, 'Unlink', page.getByRole('dialog', { name: 'Unlink This WhatsApp Account?' }))
  }
  await unlink(first.page)
  await title(first.page, 'Account Unlinked')
  const generation = (await core.view()).generation
  await unlink(second.page)
  await title(second.page, 'Account Unlinked')
  await pane(second.page).getByText('This changed elsewhere. The current state is shown.', { exact: true }).waitFor()
  expect((await core.view()).generation).toBe(generation)
}, 90_000)

const unlinkDialog = (page: Page) => page.getByRole('dialog', { name: 'Unlink This WhatsApp Account?' })

/** A standalone page with a pairing under way, and the runtime behind it. */
async function scanning() {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const opened = await open(core)
  await signIn(opened.page, core.token)
  await press(opened.page, 'Show Code')
  await title(opened.page, 'Scan This Code with the Bot Phone')
  return { core, runtime, page: opened.page }
}

/** Another owner client. */
async function owner(core: Installation, path: string, body: unknown) {
  const response = await fetch(core.origin + '/owner-api/core/whatsapp/' + path, {
    method: 'POST',
    headers: { 'x-tolongai-token': core.token, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  expect(response.ok).toBe(true)
}

it('never draws a code whose answer arrived after its expiry', async () => {
  const { runtime, page } = await scanning()
  let late = 0
  await page.route('**/owner-api/core/whatsapp/code', async (route) => {
    const response = await route.fetch()
    if (response.ok()) await new Promise((done) => setTimeout(done, 4000))
    await route.fulfill({ response })
    if (response.ok()) late++
  })
  await runtime.code(FIRST, 3000)
  await expect.poll(() => late, { timeout: 10_000 }).toBe(1)
  for (let look = 0; look < 10; look++) {
    expect(await code(page).count()).toBe(0)
    await page.waitForTimeout(100)
  }
}, 60_000)

it('turns to the damaged view from a code request or an action, and setup reads again', async () => {
  for (const through of ['code', 'unlink'] as const) {
    const { core, runtime, page } = await scanning()
    if (through === 'unlink') {
      await runtime.linked()
      await press(page, 'Confirm +' + ACCOUNT)
      await title(page, 'Account Linked')
      await page.getByRole('listitem').filter({ hasText: 'WhatsApp Route: Done' }).waitFor()
    } else await runtime.code(FIRST, 2000)
    // The state read stalls, so only the refused request can tell.
    const reads = await hold(page, 'whatsapp')
    runtime.silence()
    writeFileSync(join(core.root, 'standalone', 'whatsapp.json'), '{ not json')
    if (through === 'unlink') {
      await press(page, 'Unlink')
      await press(page, 'Unlink', unlinkDialog(page))
    } else {
      // The request after the shown code has expired is refused.
      await page.route('**/owner-api/core/whatsapp/code', (route) =>
        route.fulfill({ status: 503, json: { error: 'whatsapp_unavailable' } })
      )
    }
    await pane(page)
      .getByRole('alert')
      .getByText('The private WhatsApp state is damaged or was replaced.', { exact: false })
      .waitFor({ timeout: 8000 })
    expect(await buttons(page).count()).toBe(0)
    expect(await number(page, ACCOUNT).count()).toBe(0)
    expect(await code(page).count()).toBe(0)
    if (through === 'unlink')
      await page.getByRole('listitem').filter({ hasText: 'WhatsApp Route: Not Done' }).waitFor({ timeout: 5000 })
    await reads.release()
  }
}, 90_000)

it('tells every view when an action settles, also after the pane has gone', async () => {
  const { runtime, page } = await scanning()
  await runtime.linked()
  let release: () => void = () => {}
  const released = new Promise<void>((done) => (release = done))
  await page.route('**/owner-api/core/whatsapp/confirm', async (route) => {
    await released
    await route.continue()
  })
  await press(page, 'Confirm +' + ACCOUNT)
  // While it is out, no other action is offered as usable.
  for (const button of await buttons(page).all())
    await expect.poll(() => button.getAttribute('aria-disabled')).toBe('true')
  await page.getByRole('link', { name: 'Overview', exact: true }).click()
  const strip = page.getByRole('region', { name: 'Setup', exact: true })
  await strip.getByText('0 of 5 Steps Done', { exact: true }).waitFor()
  release()
  await strip.getByText('1 of 5 Steps Done', { exact: true }).waitFor({ timeout: 8000 })
}, 60_000)

it('announces a new attempt anew, and closes the Unlink question when another client removes the link', async () => {
  const { core, runtime, page } = await scanning()
  const first = await core.view()
  await owner(core, 'cancel', { attemptId: first.attemptId })
  core.clock.offset = -148_000
  await runtime.sync()
  await refocus(page)
  await press(page, 'New Code')
  await expect.poll(() => spoken(page).textContent(), { timeout: 10_000 }).toBe('30 seconds left to scan.')
  const hidden = (state: 'hidden' | 'visible') =>
    page.evaluate(
      state === 'hidden'
        ? `Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
           document.dispatchEvent(new Event('visibilitychange'))`
        : `delete document.visibilityState
           document.dispatchEvent(new Event('visibilitychange'))`
    )
  await hidden('hidden')
  const short = await core.view()
  await owner(core, 'cancel', { attemptId: short.attemptId })
  core.clock.offset = 0
  await runtime.sync()
  await owner(core, 'pair', { expectedGeneration: short.generation })
  await hidden('visible')
  await expect.poll(() => spoken(page).textContent()).toMatch(/^(3 minutes|2 minutes \d+ seconds) left to scan\.$/)

  await runtime.linked()
  await press(page, 'Confirm +' + ACCOUNT)
  await title(page, 'Account Linked')
  await press(page, 'Unlink')
  await unlinkDialog(page).waitFor()
  await owner(core, 'unlink', { expectedGeneration: (await core.view()).generation })
  await refocus(page)
  await unlinkDialog(page).waitFor({ state: 'hidden' })
  await title(page, 'Account Unlinked')
  await focused(page)
}, 90_000)

/** The measured boxes of the panes named by their headings. */
async function boxes(page: Page, names: string[]) {
  await page.locator('.system-health .workspace-loading').first().waitFor({ state: 'detached' })
  return Promise.all(
    names.map(async (name) => {
      const section = page.locator('.system-health > section').filter({
        has: page.getByRole('heading', { level: 2, name, exact: true })
      })
      return (await section.boundingBox())!
    })
  )
}
type Box = Awaited<ReturnType<typeof boxes>>[number]
const below = (upper: Box, lower: Box) => {
  expect(lower.y).toBeGreaterThanOrEqual(upper.y + upper.height)
  expect(Math.abs(lower.x - upper.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(lower.width - upper.width)).toBeLessThanOrEqual(1)
}

it('keeps the Hermes route below the pairing pane at every width', async () => {
  const core = await installation()
  const { page } = await open(core)
  await signIn(page, core.token)
  await title(page, 'Prepare the WhatsApp Runtime')
  for (const [width, height] of [
    [1440, 810],
    [761, 704],
    [396, 704],
    [320, 704]
  ] as const) {
    await page.setViewportSize({ width, height })
    const [setup, pairing, hermes, diagnostics] = (await boxes(page, [
      'Setup Progress',
      'WhatsApp Connection',
      'Hermes Route',
      'Core Diagnostics'
    ])) as [Box, Box, Box, Box]
    below(setup, pairing)
    // The wide layout puts Hermes straight under pairing. The phone stack keeps it under, after the rest.
    if (width > 760) below(pairing, hermes)
    else expect(hermes.y).toBeGreaterThanOrEqual(pairing.y + pairing.height)
    if (width > 760) expect(diagnostics.x).toBeGreaterThanOrEqual(setup.x + setup.width)
  }
}, 60_000)

const held = 'No account is waiting for confirmation.'

/** Sends a route's request on, and holds its answer until released. */
async function delay(page: Page, path: string) {
  let release: () => void = () => {}
  let answered = false
  const released = new Promise<void>((done) => (release = done))
  await page.route('**/owner-api/core/' + path, async (route) => {
    const response = await route.fetch()
    answered = true
    await released
    await route.fulfill({ response })
  })
  return { answered: () => answered, release: () => release() }
}
const disabled = (page: Page, name: string) =>
  expect.poll(() => buttons(page).filter({ hasText: name }).getAttribute('aria-disabled')).toBe('true')

it('keeps the fake runtime code alive across its heartbeats', async () => {
  const { runtime, page } = await scanning()
  await runtime.code(FIRST)
  await code(page).waitFor()
  await page.waitForTimeout(2500)
  await page.reload()
  await code(page).waitFor({ timeout: 8000 })
}, 60_000)

it('lets damage outrank an action that is out', async () => {
  const { core, runtime, page } = await scanning()
  await runtime.linked()
  const confirm = await delay(page, 'whatsapp/confirm')
  await press(page, 'Confirm +' + ACCOUNT)
  await expect.poll(confirm.answered).toBe(true)
  runtime.silence()
  writeFileSync(join(core.root, 'standalone', 'whatsapp.json'), '{ not json')
  await refocus(page)
  const damaged = pane(page)
    .getByRole('alert')
    .getByText(/damaged or was replaced/)
  await damaged.waitFor({ timeout: 5000 })
  expect(await number(page, ACCOUNT).count()).toBe(0)
  // The late success was made before the damage was known.
  const reads = await hold(page, 'whatsapp')
  confirm.release()
  await page.waitForTimeout(500)
  expect(await damaged.count()).toBe(1)
  expect(await buttons(page).count()).toBe(0)
  expect(await number(page, ACCOUNT).count()).toBe(0)
  await reads.release()
}, 60_000)

it('keeps one action and its unresolved result across leaving and coming back', async () => {
  const { runtime, page } = await scanning()
  await runtime.linked()
  await title(page, 'Is This the Bot’s Number?')
  let cancels = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/whatsapp/cancel')) cancels++
  })
  let release: () => void = () => {}
  const released = new Promise<void>((done) => (release = done))
  let settled = false
  await page.route('**/owner-api/core/whatsapp/confirm', async (route) => {
    await released
    await route.fulfill({ status: 500, json: { error: 'internal' } })
    settled = true
  })
  const leave = async () => {
    await page.getByRole('link', { name: 'Overview', exact: true }).click()
    await page.locator('.operations-board').waitFor()
  }
  const back = async () => {
    await page.getByRole('link', { name: 'System', exact: true }).click()
    await paneHeading(page).waitFor()
  }
  await press(page, 'Confirm +' + ACCOUNT)
  await leave()
  await back()
  await disabled(page, 'Cancel')
  await buttons(page).filter({ hasText: 'Cancel' }).press('Enter')
  await page.waitForTimeout(300)
  expect(cancels).toBe(0)
  await leave()
  release()
  await expect.poll(() => settled).toBe(true)
  const reads = await hold(page, 'whatsapp')
  await back()
  await pane(page)
    .getByText(/The result of that action is unknown\./)
    .waitFor()
  await reads.release()
  await pane(page)
    .getByText(/This is the state now\./)
    .waitFor()
}, 60_000)

it('shows a refusal at once and keeps it through a failed read', async () => {
  const { runtime, page } = await scanning()
  await runtime.linked()
  await title(page, 'Is This the Bot’s Number?')
  await page.route('**/owner-api/core/whatsapp/confirm', (route) =>
    route.fulfill({ status: 409, json: { error: 'not_linked' } })
  )
  const reads = await hold(page, 'whatsapp')
  const current = pane(page).getByText(/The current state is shown/)
  await press(page, 'Confirm +' + ACCOUNT)
  await pane(page).getByText(held, { exact: false }).waitFor({ timeout: 5000 })
  await disabled(page, 'Confirm')
  expect(await current.count()).toBe(0)
  await page.unroute('**/owner-api/core/whatsapp')
  await page.route('**/owner-api/core/whatsapp', (route) => route.abort())
  await refocus(page)
  await pane(page).getByRole('button', { name: 'Retry', exact: true }).waitFor()
  await pane(page).getByText(held, { exact: false }).waitFor()
  expect(await current.count()).toBe(0)
  await page.unroute('**/owner-api/core/whatsapp')
  await refocus(page)
  await current.waitFor()
  await pane(page).getByText(held, { exact: false }).waitFor()
  await reads.release()
}, 60_000)

it('names a refused address and never blames the owner token for it', async () => {
  const core = await installation()
  const { page } = await open(core)
  await signIn(page, core.token)
  await title(page, 'Prepare the WhatsApp Runtime')
  await page.route('**/owner-api/core/whatsapp', (route) =>
    route.fulfill({ status: 403, json: { error: 'origin_refused' } })
  )
  await refocus(page)
  const alert = pane(page).getByRole('alert')
  await alert.getByText('The Core Refused This Address', { exact: true }).waitFor({ timeout: 5000 })
  await alert.getByText('This page is not on the core’s own address.', { exact: false }).waitFor()
  expect(await alert.getByText(/Owner Token/).count()).toBe(0)
}, 60_000)

it('asks for no code after the attempt expired, and drops the answer that is out', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const { page } = await open(core)
  await signIn(page, core.token)
  await title(page, 'Link a Dedicated Account')
  // Five seconds are left of the attempt. The state is not read again, and one code answer stays out.
  core.clock.offset = -175_000
  await runtime.sync()
  let requests = 0
  let release: () => void = () => {}
  const released = new Promise<void>((done) => (release = done))
  await page.route('**/owner-api/core/whatsapp/code', async (route) => {
    requests++
    await released
    await route.fulfill({ status: 409, json: { error: 'code_pending' } })
  })
  await press(page, 'Show Code')
  await title(page, 'Scan This Code with the Bot Phone')
  const reads = await hold(page, 'whatsapp')
  await expect.poll(() => requests).toBe(1)
  await pane(page).getByText('Time left: 0 seconds', { exact: true }).waitFor({ timeout: 10_000 })
  release()
  await page.waitForTimeout(2500)
  expect(await code(page).count()).toBe(0)
  expect(requests).toBe(1)
  await reads.release()
}, 60_000)

it('announces another attempt even when the words are the same', async () => {
  const core = await installation()
  const { page } = await open(core)
  await signIn(page, core.token)
  await title(page, 'Prepare the WhatsApp Runtime')
  let attempt = 'first-attempt'
  let generation = 1
  await page.route('**/owner-api/core/whatsapp/code', (route) =>
    route.fulfill({ status: 409, json: { error: 'code_pending' } })
  )
  await page.route('**/owner-api/core/whatsapp', (route) =>
    route.fulfill({
      headers: { date: 'Tue, 01 Jan 2030 00:00:00 GMT' },
      json: {
        schemaVersion: 1,
        state: 'awaiting_scan',
        reason: null,
        generation,
        attemptId: attempt,
        expiresAt: '2030-01-01T00:01:41.000Z',
        online: false,
        account: null
      }
    })
  )
  await refocus(page)
  await expect.poll(() => spoken(page).textContent()).toBe('1 minute 40 seconds left to scan.')
  await spoken(page).evaluate((element) => {
    const view = globalThis as unknown as {
      MutationObserver: new (seen: () => void) => { observe(of: unknown, what: object): void }
      spokenChanges: number
    }
    view.spokenChanges = 0
    new view.MutationObserver(() => view.spokenChanges++).observe(element, {
      childList: true,
      characterData: true,
      subtree: true
    })
  })
  attempt = 'second-attempt'
  generation = 2
  await refocus(page)
  await expect.poll(() => page.evaluate('globalThis.spokenChanges')).toBeGreaterThan(0)
  expect(await spoken(page).textContent()).toBe('1 minute 40 seconds left to scan.')
}, 60_000)

/** Answers every state read with an open attempt that ends so many seconds after it was served. */
const scanningFor = (page: Page, seconds: number) =>
  page.route('**/owner-api/core/whatsapp', (route) =>
    route.fulfill({
      headers: { date: 'Tue, 01 Jan 2030 00:00:00 GMT' },
      json: {
        schemaVersion: 1,
        state: 'awaiting_scan',
        reason: null,
        generation: 1,
        attemptId: 'fixture-attempt',
        expiresAt: new Date(Date.parse('2030-01-01T00:00:01.000Z') + seconds * 1000).toISOString(),
        online: false,
        account: null
      }
    })
  )

it('shows why the code cannot be read, and asks again only on Retry', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const { page } = await open(core)
  await signIn(page, core.token)
  let requests = 0
  await page.route('**/owner-api/core/whatsapp/code', (route) => {
    requests++
    return route.fulfill({ status: 403, json: { error: 'origin_refused' } })
  })
  await press(page, 'Show Code')
  await pane(page)
    .getByRole('alert')
    .getByText('This page is not on the core’s own address.', { exact: false })
    .waitFor({ timeout: 8000 })
  await page.waitForTimeout(2500)
  expect(requests).toBe(1)
  await pane(page).getByRole('button', { name: 'Cancel', exact: true }).waitFor()
  await page.unroute('**/owner-api/core/whatsapp/code')
  await runtime.code(FIRST)
  await press(page, 'Retry')
  await code(page).waitFor()
}, 60_000)

it('takes a cut-off 403 for a refused address and moves focus on to damaged state', async () => {
  const core = await installation()
  const { page } = await open(core)
  await signIn(page, core.token)
  await title(page, 'Prepare the WhatsApp Runtime')
  const answer = async (status: number, body: string) => {
    await page.unroute('**/owner-api/core/whatsapp')
    await page.route('**/owner-api/core/whatsapp', (route) =>
      route.fulfill({ status, contentType: 'application/json', body })
    )
  }
  const alert = pane(page).getByRole('alert')
  await answer(403, '{"err')
  await refocus(page)
  await alert.getByText('The Core Refused This Address', { exact: true }).waitFor({ timeout: 5000 })
  expect(await alert.getByText(/Owner Token/).count()).toBe(0)
  const retry = pane(page).getByRole('button', { name: 'Retry', exact: true })
  await retry.focus()
  await answer(503, '{"error":"whatsapp_unavailable"}')
  await page.keyboard.press('Enter')
  await alert.getByText(/damaged or was replaced/).waitFor()
  await focused(page)
}, 60_000)

it('announces the end of the countdown once', async () => {
  const core = await installation()
  const { page } = await open(core)
  await signIn(page, core.token)
  await title(page, 'Prepare the WhatsApp Runtime')
  await page.route('**/owner-api/core/whatsapp/code', (route) =>
    route.fulfill({ status: 409, json: { error: 'code_pending' } })
  )
  await scanningFor(page, 4)
  await refocus(page)
  await expect.poll(() => spoken(page).textContent(), { timeout: 10_000 }).toBe('The time to scan has ended.')
  await spoken(page).evaluate((element) => {
    const view = globalThis as unknown as {
      MutationObserver: new (seen: () => void) => { observe(of: unknown, what: object): void }
      spokenChanges: number
    }
    view.spokenChanges = 0
    new view.MutationObserver(() => view.spokenChanges++).observe(element, {
      childList: true,
      characterData: true,
      subtree: true
    })
  })
  await page.unroute('**/owner-api/core/whatsapp')
  await page.route('**/owner-api/core/whatsapp', (route) =>
    route.fulfill({
      json: {
        schemaVersion: 1,
        state: 'expired',
        reason: 'timeout',
        generation: 1,
        attemptId: 'fixture-attempt',
        expiresAt: null,
        online: false,
        account: null
      }
    })
  )
  await refocus(page)
  await title(page, 'The Code Expired')
  await page.waitForTimeout(500)
  expect(await page.evaluate('globalThis.spokenChanges')).toBe(0)
  expect(await spoken(page).textContent()).toBe('The time to scan has ended.')
}, 60_000)

it('reads on until a confirmed runtime is online, and no longer', async () => {
  const { runtime, page } = await scanning()
  await runtime.linked()
  await press(page, 'Confirm +' + ACCOUNT)
  await pane(page).getByText('Offline', { exact: true }).waitFor()
  await runtime.connected()
  // No focus change and no action.
  await pane(page).getByText('Online', { exact: true }).waitFor({ timeout: 8000 })
  let reads = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/core/whatsapp')) reads++
  })
  await page.waitForTimeout(6000)
  expect(reads).toBe(0)
}, 60_000)

it('never sends a refused action again after sign-in, and says that it was not sent', async () => {
  const { core, runtime, page } = await scanning()
  await runtime.linked()
  await title(page, 'Is This the Bot’s Number?')
  let confirms = 0
  await page.route('**/owner-api/core/whatsapp/confirm', (route) => {
    confirms++
    return confirms === 1 ? route.fulfill({ status: 401, json: { error: 'owner_token_required' } }) : route.continue()
  })
  await press(page, 'Confirm +' + ACCOUNT)
  await page.getByPlaceholder('owner token').fill(core.token)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await pane(page)
    .getByText('The action was not sent. Sign in and try again.', { exact: true })
    .waitFor({ timeout: 8000 })
  await title(page, 'Is This the Bot’s Number?')
  await page.waitForTimeout(1000)
  expect(confirms).toBe(1)
  expect((await core.view()).state).toBe('linked_unapproved')
  await press(page, 'Confirm +' + ACCOUNT)
  await title(page, 'Account Linked')
}, 60_000)

it('keeps a valid code and drops an expired one whatever the browser clock says', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  for (const skew of [3_600_000, -3_600_000]) {
    const context = await browser.newContext({ viewport: desktop, reducedMotion: 'reduce' })
    closers.push(() => context.close())
    await context.addInitScript(`{ const real = Date.now.bind(Date); Date.now = () => real() + ${skew} }`)
    const { page } = await open(core, await context.newPage())
    await signIn(page, core.token)
    await press(page, skew > 0 ? 'Show Code' : 'New Code')
    await title(page, 'Scan This Code with the Bot Phone')
    await runtime.code(skew > 0 ? FIRST : SECOND, 6000)
    await code(page).waitFor({ timeout: 4000 })
    await expect
      .poll(() =>
        pane(page)
          .getByText(/^Time left: /)
          .textContent()
      )
      .toMatch(/: (3|2) minutes/)
    // No newer code arrives, so the drawing has to go on time.
    await code(page).waitFor({ state: 'detached', timeout: 9000 })
    await press(page, 'Cancel')
    await title(page, 'Linking Was Cancelled')
    await page.close()
  }
}, 90_000)

it('shows no pane and requests no runtime route on a legacy installation', async () => {
  const host = createServer((request, response) => {
    const body = request.url === '/api/dashboard' ? { services: { 'AIRA Core': 'active' }, brain: {} } : {}
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((done) => host.listen(0, '127.0.0.1', done))
  closers.push(() => host.close())
  const { app } = await startApp(queueModel([]), {
    env: { AIRA_OWNER_API_ORIGIN: `http://127.0.0.1:${(host.address() as AddressInfo).port}` },
    siteDir: resolve('site/dist')
  })
  const origin = `http://127.0.0.1:${(await app.listenSite(0, '127.0.0.1')).port}`
  const context = await browser.newContext({ viewport: desktop, reducedMotion: 'reduce' })
  closers.push(() => context.close())
  const page = await context.newPage()
  const requests: string[] = []
  page.on('request', (request) => requests.push(request.url()))
  // One model role, so that the host layout's full-width row is on the page too.
  await page.route('**/owner-api/core/health', (route) =>
    route.fulfill({
      json: { status: 'ready', activeTurns: 0, roles: { main: { configured: true, breakerOpen: false } } }
    })
  )
  await page.goto(origin + '/app/preview/system/health')
  await page.getByPlaceholder('owner token').fill('fixture-owner')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Host Settings', exact: true }).waitFor()
  await page.getByRole('heading', { name: 'Service Health' }).first().waitFor()
  await page.waitForTimeout(1500)
  expect(await paneHeading(page).count()).toBe(0)
  expect(await page.getByRole('heading', { name: 'Hermes Route' }).count()).toBe(0)
  const names = ['Service Health', 'Core Diagnostics', 'Model Roles', 'Deployment Configuration']
  const [services, diagnostics, roles, config] = (await boxes(page, names)) as [Box, Box, Box, Box]
  expect(diagnostics.x).toBeGreaterThanOrEqual(services.x + services.width)
  expect(Math.abs(diagnostics.y - services.y)).toBeLessThanOrEqual(1)
  below(diagnostics, config)
  expect(roles.y).toBeGreaterThanOrEqual(Math.max(services.y + services.height, config.y + config.height))
  expect(Math.abs(roles.x - services.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(roles.x + roles.width - (config.x + config.width))).toBeLessThanOrEqual(1)
  await page.setViewportSize({ width: 396, height: 704 })
  const stacked = (await boxes(page, names)) as [Box, Box, Box, Box]
  below(stacked[0], stacked[1])
  below(stacked[1], stacked[2])
  below(stacked[2], stacked[3])
  await refocus(page)
  await page.goto(origin + '/app/preview/overview')
  await page.locator('.operations-board').waitFor()
  await page.waitForTimeout(1500)
  expect(requests.filter((url) => url.includes('whatsapp'))).toEqual([])
}, 60_000)

/** Fails the next state read, once. */
async function loseOneRead(page: Page) {
  let lost = false
  await page.route('**/owner-api/core/whatsapp', (route) => {
    if (lost) return route.fallback()
    lost = true
    return route.fulfill({ status: 500, json: { error: 'internal' } })
  })
  return () => expect.poll(() => lost, { timeout: 8000 }).toBe(true)
}

it('keeps looking for an online runtime across one failed read', async () => {
  const { runtime, page } = await scanning()
  await runtime.linked()
  await press(page, 'Confirm +' + ACCOUNT)
  await pane(page).getByText('Offline', { exact: true }).waitFor()
  const failed = await loseOneRead(page)
  await failed()
  await runtime.connected()
  // No focus change and no action.
  await pane(page).getByText('Online', { exact: true }).waitFor({ timeout: 12_000 })
}, 60_000)

it('keeps reading a scan across one failed read', async () => {
  const { runtime, page } = await scanning()
  await runtime.code(FIRST)
  await code(page).waitFor()
  const failed = await loseOneRead(page)
  await failed()
  await page.waitForTimeout(500)
  await code(page).waitFor({ timeout: 8000 })
}, 60_000)

it('drops the code at its expiry also when the timer fires early', async () => {
  const core = await installation()
  const runtime = fakeRuntime(core)
  await runtime.run()
  const context = await browser.newContext({ viewport: desktop, reducedMotion: 'reduce' })
  closers.push(() => context.close())
  const early = await context.newPage()
  // Timers of a few seconds fire early, and the one-second look can be stopped, so that only the expiry timer is left.
  await early.addInitScript(`
    const later = window.setTimeout.bind(window)
    const every = window.setInterval.bind(window)
    window.setTimeout = (run, ms, ...rest) => later(run, ms > 1500 && ms < 20000 ? ms - 400 : ms, ...rest)
    window.setInterval = (run, ms, ...rest) => every(() => window.still || run(), ms, ...rest)
  `)
  const { page } = await open(core, early)
  await signIn(page, core.token)
  await press(page, 'Show Code')
  await title(page, 'Scan This Code with the Bot Phone')
  await runtime.code(FIRST, 8000)
  await code(page).waitFor()
  await page.evaluate('window.still = true')
  await expect.poll(() => code(page).count(), { timeout: 10_000 }).toBe(0)
}, 60_000)

it('does not announce an attempt again after a failed read', async () => {
  const core = await installation()
  const { page } = await open(core)
  await signIn(page, core.token)
  await title(page, 'Prepare the WhatsApp Runtime')
  await page.route('**/owner-api/core/whatsapp/code', (route) =>
    route.fulfill({ status: 409, json: { error: 'code_pending' } })
  )
  await scanningFor(page, 100)
  await refocus(page)
  await expect.poll(() => spoken(page).textContent()).toBe('1 minute 40 seconds left to scan.')
  await spoken(page).evaluate((element) => {
    const view = globalThis as unknown as {
      MutationObserver: new (seen: () => void) => { observe(of: unknown, what: object): void }
      spokenChanges: number
    }
    view.spokenChanges = 0
    new view.MutationObserver(() => view.spokenChanges++).observe(element, {
      childList: true,
      characterData: true,
      subtree: true
    })
  })
  const failed = await loseOneRead(page)
  await refocus(page)
  await failed()
  await pane(page).getByRole('button', { name: 'Retry', exact: true }).waitFor()
  await refocus(page)
  await title(page, 'Scan This Code with the Bot Phone')
  await page.waitForTimeout(1500)
  expect(await page.evaluate('globalThis.spokenChanges')).toBe(0)
}, 60_000)

it('shows the refused address on Overview when the pairing read alone is refused', async () => {
  const core = await installation()
  const { page } = await open(core)
  await signIn(page, core.token)
  await page.route('**/owner-api/core/whatsapp', (route) =>
    route.fulfill({ status: 403, json: { error: 'origin_refused' } })
  )
  await page.goto(core.origin + '/app/preview/overview')
  await page.getByText('The Core Refused This Address').first().waitFor({ timeout: 8000 })
}, 60_000)

it('keeps counting and announcing while every state read fails', async () => {
  const core = await installation()
  const { page } = await open(core)
  await signIn(page, core.token)
  await title(page, 'Prepare the WhatsApp Runtime')
  await page.route('**/owner-api/core/whatsapp/code', (route) =>
    route.fulfill({ status: 409, json: { error: 'code_pending' } })
  )
  await scanningFor(page, 36)
  await refocus(page)
  await expect.poll(() => spoken(page).textContent()).toBe('36 seconds left to scan.')
  await page.unroute('**/owner-api/core/whatsapp')
  await page.route('**/owner-api/core/whatsapp', (route) => route.fulfill({ status: 500, json: { error: 'internal' } }))
  await pane(page).getByRole('button', { name: 'Retry', exact: true }).waitFor()
  await pane(page)
    .getByText(/^Time left: /)
    .waitFor()
  await expect.poll(() => spoken(page).textContent(), { timeout: 12_000 }).toBe('30 seconds left to scan.')
  await expect.poll(() => spoken(page).textContent(), { timeout: 40_000 }).toBe('The time to scan has ended.')
}, 90_000)
