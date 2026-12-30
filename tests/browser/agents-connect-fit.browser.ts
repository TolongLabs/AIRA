import { chromium, type Page } from 'playwright'
import { expect } from 'playwright/test'
import { it } from 'vitest'
import type { Client } from '../../src/agents/clients.js'
import { consentPage, errorPage, pagePolicy, waitingPage } from '../../src/agents/connect-page.js'

const url = 'https://sign-in.invalid/'
const sizes = [
  [1440, 810],
  [2560, 1080],
  [1920, 400],
  [1440, 300],
  [1280, 640],
  [1024, 600],
  [960, 540],
  [844, 390],
  [768, 1024],
  [720, 405],
  [719, 500],
  [560, 900],
  [480, 480],
  [396, 704],
  [375, 812],
  [320, 568],
  [280, 653],
  [240, 320]
] as const

async function open(page: Page, source: Client['source'] = 'registered') {
  const client: Client = { id: 'fixture', app: 'codex', redirects: [], source }
  const state = { status: 'waiting', left: 600, http: 200 }
  await page.route(url + '**', async (route) => {
    const { pathname } = new URL(route.request().url())
    if (pathname === '/oauth/connect') return route.fulfill({ json: { code: 'K7M4' } })
    if (pathname === '/oauth/connect/status')
      return route.fulfill({
        status: state.http,
        json: { ...state, name: 'Example Owner', machine: 'W'.repeat(64), csrf: 'x' }
      })
    return route.fulfill({
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': pagePolicy('fit') },
      body:
        pathname === '/error'
          ? errorPage('fit')
          : pathname === '/waiting'
            ? waitingPage('fit', 'login', 'K7M4', 'codex')
            : consentPage('fit', client, 'request', 'token', 'login', 'https://fixture.workers.dev')
    })
  })
  await page.goto(url)
  // Resolves only when the page policy lets both embedded fonts load.
  expect(
    await page.evaluate(`Promise.all(['Outfit', 'Geist Mono'].map((f) => document.fonts.load('16px "' + f + '"')))
    .then((faces) => faces.every(([face]) => face?.status === 'loaded'))`)
  ).toBe(true)
  return state
}

/** Returns what is wrong with the visible view at this size, or an empty list. */
function problems(page: Page) {
  return page.evaluate<string[]>(`(() => {
    const found = []
    for (const box of [document.documentElement, document.body]) {
      box.scrollTo(9999, 9999)
      if (box.scrollTop || box.scrollLeft) found.push('scrolls ' + box.tagName)
    }
    for (const element of document.querySelectorAll('main *')) {
      const box = element.getBoundingClientRect()
      if (!box.width || !box.height || element.closest('svg')) continue
      if (box.top < -1 || box.left < -1 || box.bottom > innerHeight + 1 || box.right > innerWidth + 1)
        found.push('outside the window: ' + element.tagName + ' ' + element.textContent.slice(0, 30))
    }
    return found
  })()`)
}

async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height })
  await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
}

async function everySize(page: Page, view: string) {
  for (const [width, height] of sizes) {
    await resize(page, width, height)
    expect(await problems(page), `${view} at ${width}x${height}`).toEqual([])
  }
}

it('fits every sign-in view in any window without scrolling', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const state = await open(page)
    for (const [width, height] of sizes) {
      await resize(page, width, height)
      const at = `consent at ${width}x${height}`
      expect(await problems(page), at).toEqual([])
      // Nobody can agree before seeing what AIRA gets, where it goes, how long it stays and the warning.
      const seen = (await page.locator('#consent').innerText()).replace(/\s+/g, ' ')
      for (const part of [
        /names?.*status.*short messages/i,
        /your( own)? DM/i,
        /24 hours/,
        /30 days/,
        /sensitive/,
        /Cloudflare/
      ])
        expect(seen, at).toMatch(part)
    }

    const back = page.getByRole('button', { name: 'Back' })
    const next = page.getByRole('button', { name: 'Next' })
    for (const [width, height] of sizes) {
      await resize(page, width, height)
      const at = `details at ${width}x${height}`
      const summarized = await page.locator('#consent .summary').isVisible()
      await page.getByRole('button', { name: 'Privacy Details' }).click()
      const seen = new Set<string>()
      for (let turn = 0; ; turn++) {
        expect(turn, at).toBeLessThan(10)
        expect(await problems(page), at).toEqual([])
        for (const text of await page.locator('.details li:visible').allTextContents()) seen.add(text)
        if (!(await next.isVisible())) break
        await next.click()
      }
      // Whatever the size, nobody loses a disclosure.
      const all = [...seen].join(' ')
      for (const part of [
        'cannot open your session',
        'own words and shortens long messages',
        'AI provider gets a message only when you reply “explain this”',
        'names, projects, computers, apps, status and times',
        'seven silent days',
        '30 more days',
        'stay for a year',
        'WhatsApp keeps',
        'backups after you delete',
        'history',
        'strongest protection'
      ])
        expect(all, at).toContain(part)
      expect(seen.size, at).toBe(summarized ? 7 : 10)
      while (await back.isVisible()) await back.click()
      await expect(page.getByRole('button', { name: 'Privacy Details' })).toBeFocused()
    }

    await page.getByRole('checkbox').check()
    await page.getByRole('button', { name: 'Connect', exact: true }).click()
    await expect(page.locator('#approval code')).toHaveText('link K7M4')
    await everySize(page, 'send code')
    state.status = 'claimed'
    await expect(page.locator('#approval code')).toHaveText('yes K7M4')
    await everySize(page, 'confirm')
    state.status = 'approved'
    await expect(page.getByRole('button', { name: 'Finish' })).toBeVisible()
    await everySize(page, 'finish')
    await page.goto(url + 'error')
    await everySize(page, 'error')
    for (const status of ['expired', 'denied']) {
      state.status = status
      await page.goto(url)
      await page.getByRole('checkbox').check()
      await page.getByRole('button', { name: 'Connect', exact: true }).click()
      await expect(page.locator('#' + status)).toBeVisible()
      await everySize(page, status)
    }
  } finally {
    await browser.close()
  }
})

it.each(['light', 'dark'] as const)('keeps text readable in the %s theme', async (colorScheme) => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ colorScheme, viewport: { width: 1440, height: 810 } })
    await open(page, 'document')
    await expect(page.getByRole('textbox')).toHaveValue(/\w/)
    // The approved desktop design is one column at this size.
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'full')
    await resize(page, 396, 704)
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'compact')
    const ratios = await page.evaluate<number[]>(`(() => {
      const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      const luminance = (color) => {
        canvas.fillStyle = color
        canvas.fillRect(0, 0, 1, 1)
        const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((value) => {
          const part = value / 255
          return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      return [['input[type=text]'], ['button[type=submit]'], ['.copy'], ['.code code', '.code']].map(([text, fill]) => {
        const ink = getComputedStyle(document.querySelector(text)).webkitTextFillColor
        const paper = getComputedStyle(document.querySelector(fill ?? text)).backgroundColor
        const pair = [luminance(ink), luminance(paper)]
        return (Math.max(...pair) + 0.05) / (Math.min(...pair) + 0.05)
      })
    })()`)
    expect(ratios).toHaveLength(4)
    for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5)
  } finally {
    await browser.close()
  }
})

it('recovers from faults, stops at the deadline and stays quiet between changes', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const state = await open(page)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const connect = page.getByRole('button', { name: 'Connect', exact: true })
    const alert = page.locator('#error')
    await page.route(url + 'oauth/connect', (route) => route.fulfill({ status: 503, json: {} }), { times: 1 })
    await page.getByRole('checkbox').check()
    await connect.click()
    await expect(alert).toHaveText('AIRA did not answer. Try again.')
    await connect.click()
    const live = page.locator('#status')
    await expect(live).toHaveText('Waiting for your message')
    await expect(alert).toBeEmpty()
    await page.evaluate(
      `new MutationObserver((list) => (window.writes = (window.writes ?? 0) + list.length)).observe(document.getElementById('status'), { childList: true, characterData: true, subtree: true })`
    )
    await page.waitForTimeout(2700)
    expect(await page.evaluate('window.writes ?? 0')).toBe(0)
    state.http = 503
    await expect(live).toHaveText('Cannot check. Retrying…')
    await expect(page.locator('#expired')).toBeHidden()
    state.http = 200
    state.status = 'approved'
    await page.route(url + 'oauth/finish', (route) => route.fulfill({ status: 400, json: {} }))
    await page.getByRole('button', { name: 'Finish' }).click()
    await expect(alert).toBeVisible()
    await expect(alert).toHaveText('Cannot connect. Start a new login in your agent.')

    // This page has no consent form. An outage must not keep a dead code on screen.
    state.status = 'waiting'
    state.left = 4
    await page.goto(url + 'waiting')
    await expect(page.locator('#clock')).toHaveText(/^Expires in 0:0[1-4]$/)
    await expect(page.locator('#clock')).toHaveText(/^Expires in 0:0[12]$/)
    state.http = 503
    await expect(page.locator('#expired')).toBeVisible({ timeout: 15000 })

    // Going back must ask for consent again.
    state.http = 200
    await page.goto(url)
    await page.getByRole('checkbox').check()
    await page.goto(url + 'error')
    await page.goBack()
    await expect(page.getByRole('checkbox')).not.toBeChecked()
    expect(errors).toEqual([])
  } finally {
    await browser.close()
  }
})

it('never outlives the server deadline and leaves the copy button alone', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.addInitScript(`Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } })`)
    const state = await open(page)
    let polls = 0
    // Each answer spends two seconds on its way back.
    await page.route(url + 'oauth/connect/status*', async (route) => {
      polls++
      const left = state.left
      await new Promise((done) => setTimeout(done, 2000))
      await route.fulfill({ json: { status: state.status, left } })
    })
    state.left = 5
    const started = Date.now()
    await page.goto(url + 'waiting')
    await expect(page.locator('#expired')).toBeVisible({ timeout: 8000 })
    expect(Date.now() - started).toBeLessThan(6500)
    const before = polls
    await page.waitForTimeout(1500)
    expect(polls).toBe(before)

    // A claim without a copy changes nothing live. A late reset must not clear a newer confirmation.
    await page.unroute(url + 'oauth/connect/status*')
    state.left = 600
    await page.goto(url + 'waiting')
    const copy = page.locator('#approval .copy')
    await expect(page.locator('#approval code')).toHaveText('link K7M4')
    await page.evaluate(
      `new MutationObserver((list) => (window.writes = (window.writes ?? 0) + list.length)).observe(document.querySelector('#approval .copy'), { childList: true, characterData: true, subtree: true })`
    )
    state.status = 'claimed'
    await expect(page.locator('#approval code')).toHaveText('yes K7M4')
    expect(await page.evaluate('window.writes ?? 0')).toBe(0)
    await copy.click()
    await page.waitForTimeout(1500)
    await copy.click()
    await page.waitForTimeout(1000)
    await expect(copy).toHaveText('Copied', { timeout: 1 })
    await expect(copy).toHaveText('Copy')
  } finally {
    await browser.close()
  }
})
