import { chromium, type Page } from 'playwright'
import { expect } from 'playwright/test'
import { it } from 'vitest'
import type { Client } from '../../src/agents/clients.js'
import { consentPage } from '../../src/agents/connect-page.js'

const url = 'https://sign-in.invalid/'
const policy =
  "default-src 'none'; connect-src 'self'; font-src data:; style-src 'nonce-fit'; script-src 'nonce-fit'; form-action 'self'"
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
  const state = { status: 'waiting' }
  await page.route(url + '**', async (route) => {
    const { pathname } = new URL(route.request().url())
    if (pathname === '/oauth/connect') return route.fulfill({ json: { code: 'K7M4' } })
    if (pathname === '/oauth/connect/status')
      return route.fulfill({ json: { ...state, name: 'Example Owner', machine: 'W'.repeat(64), csrf: 'x' } })
    return route.fulfill({
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': policy },
      body: consentPage('fit', client, 'request', 'token', 'login', 'https://fixture.workers.dev')
    })
  })
  await page.goto(url)
  await page.evaluate('document.fonts.ready.then(() => true)')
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
    await everySize(page, 'consent')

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
      expect(seen.size, at).toBe(summarized ? 6 : 9)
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
