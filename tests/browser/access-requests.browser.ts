import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { AxeBuilder } from '@axe-core/playwright'
import { type Browser, chromium, type Locator, type Page } from 'playwright'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { type AccessSite, accessSite } from '../support/access-site.js'

// Invented values only.
const PHONE = '1234567890'
const SECOND = '123456789012'
const THIRD = '12345678901'
const LID = '123456789098765'
const GROUP = '123456789012345@g.us'
const NAME = 'Sample\u202e Person'
const LONG = `Active\n+999 ${'w'.repeat(60)}`
const jid = (number: string) => number + '@s.whatsapp.net'
const secrets = [PHONE, SECOND, THIRD, LID, 'Sample Person', 'w'.repeat(20)]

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

async function site(options: Parameters<typeof accessSite>[0] = {}) {
  const core = await accessSite(options)
  closers.push(() => core.stop())
  return core
}

async function open(core: AccessSite, path = 'chats/requests', clock = false) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
  closers.push(() => context.close())
  const page = await context.newPage()
  if (clock) await page.clock.install()
  const requests: string[] = []
  const messages: string[] = []
  page.on('request', (request) => {
    const { pathname, search } = new URL(request.url())
    if (pathname.startsWith('/owner-api/') || pathname.startsWith('/api/')) requests.push(pathname + search)
  })
  page.on('console', (message) => messages.push(message.text()))
  page.on('pageerror', (error) => messages.push(error.message))
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === core.origin ? route.continue() : route.abort()
  )
  await page.goto(core.origin + '/app/preview/' + path)
  return { page, requests, messages }
}

async function signIn(page: Page, core: AccessSite) {
  await page.getByPlaceholder('owner token').fill(core.token)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

const row = (page: Page, number: string) => page.getByRole('article', { name: '+' + number, exact: true })
const section = (page: Page, title: string) =>
  page.locator('section', { has: page.getByRole('heading', { name: title, exact: true }) })
/** The one dialog that decides. Everything behind it is hidden from the accessibility tree. */
const dialog = (page: Page, name?: string) =>
  name ? page.getByRole('dialog', { name, exact: true }) : page.getByRole('dialog')
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const focusedText = (page: Page) => page.evaluate('document.activeElement?.textContent ?? ""') as Promise<string>
const decisions = (requests: string[]) => requests.filter((path) => path.startsWith('/owner-api/core/access/'))
const refocus = (page: Page) => page.evaluate("window.dispatchEvent(new Event('focus'))")

async function press(page: Page, target: Locator) {
  await expect.poll(() => target.isEnabled()).toBe(true)
  await target.focus()
  await page.keyboard.press('Enter')
}

/** The whole way of one decision without a character: the button of the row, then the one of the dialog. */
async function decide(page: Page, scope: Locator, name: string) {
  await press(page, button(scope, name))
  await press(page, button(dialog(page), name))
}

const states = (core: AccessSite) =>
  Object.fromEntries(core.access.list().requests.map((each) => [each.identity.address, each.state]))

/** Every text the live region has held. */
async function listen(page: Page) {
  await page.locator('main [role="status"].sr-only').waitFor({ state: 'attached' })
  await page.evaluate(`
    window.said = []
    const region = document.querySelector('main [role="status"].sr-only')
    new MutationObserver((records) => {
      for (const { addedNodes } of records) for (const node of addedNodes) window.said.push(node.textContent)
    }).observe(region, { childList: true, subtree: true })
  `)
}
const said = (page: Page) => page.evaluate('window.said') as Promise<string[]>

async function choose(page: Page, scope: Locator) {
  await press(page, scope.getByRole('button', { name: /^Character, / }))
  await press(page, scope.getByRole('option', { name: /sample · uploaded/ }))
}

async function capture(page: Page, name: string) {
  const folder = process.env.AIRA_DASHBOARD_EVIDENCE_DIR
  if (!folder) return
  await mkdir(folder, { recursive: true })
  await page.screenshot({ path: resolve(folder, name + '.png'), animations: 'disabled', fullPage: true })
}

it('decides every request by keyboard and keeps numbers and names on the screen alone', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: NAME })
  core.report({ address: jid(SECOND), name: LONG })
  core.report({ address: jid(THIRD) })
  core.report({ address: LID + '@lid', name: PHONE })
  const { page, requests, messages } = await open(core, 'chats')
  await signIn(page, core)

  const link = page.getByRole('link', { name: 'Requests 4', exact: true })
  await link.waitFor()
  await press(page, link)
  await row(page, PHONE).waitFor()
  await listen(page)
  expect(await page.title()).toBe('Requests · AIRA')
  expect(await page.getByRole('heading', { level: 2 }).allTextContents()).toEqual([
    'Waiting for Your Decision',
    'Approved Chats',
    'Declined and Blocked'
  ])
  await section(page, 'Approved Chats').getByText('No Chat Is Approved.').waitFor()
  await section(page, 'Declined and Blocked').getByText('No Chat Is Declined or Blocked.').waitFor()

  // The number is the heading. The name is one quoted line with no direction control left in it.
  await row(page, PHONE).getByText('Name on WhatsApp: “Sample Person”').waitFor()
  await row(page, SECOND)
    .getByText(`Name on WhatsApp: “Active +999 ${'w'.repeat(60)}”`)
    .waitFor()
  expect(await row(page, SECOND).locator('bdi').getAttribute('dir')).toBe('auto')
  await row(page, THIRD).getByText('Name on WhatsApp: Not given').waitFor()
  const unverified = page.getByRole('article', { name: 'Number Not Verified', exact: true })
  await unverified.getByText(/WhatsApp has not confirmed which number/).waitFor()
  expect(await button(unverified, 'Approve DM').isDisabled()).toBe(true)
  expect(await button(unverified, 'Decline').isEnabled()).toBe(true)
  expect(await button(unverified, 'Block').isEnabled()).toBe(true)
  for (const term of ['First Message', 'Last Message', 'Expires', 'State'])
    await row(page, PHONE).getByText(term, { exact: true }).waitFor()

  // The review takes focus, writes nothing and returns focus.
  await press(page, button(row(page, PHONE), 'Approve DM'))
  const review = dialog(page, 'Approve This Private Chat')
  await review.waitFor()
  await expect.poll(() => focusedText(page)).toBe('Approve This Private Chat')
  await review
    .getByText('Only this private chat is approved. Nothing is sent, and earlier messages stay unanswered.', {
      exact: true
    })
    .waitFor()
  expect(await button(review, 'Approve DM').isDisabled()).toBe(true)
  await press(page, button(review, 'Cancel'))
  await review.waitFor({ state: 'detached' })
  await expect.poll(() => focusedText(page)).toBe('Approve DM')
  await press(page, button(row(page, PHONE), 'Approve DM'))
  await choose(page, review)
  const preview = review.locator('dl')
  await preview.getByText('sample', { exact: true }).waitFor()
  await preview.getByText('Uploaded', { exact: true }).waitFor()
  expect(decisions(requests)).toEqual([])
  await capture(page, 'requests-review')

  // Active is said only once the core says it.
  const release = core.hold()
  await press(page, button(review, 'Approve DM'))
  await expect.poll(() => core.access.list().requests[0]!.state).toBe('activating')
  await review.waitFor({ state: 'detached' })
  await refocus(page)
  await row(page, PHONE).getByText('Activating', { exact: true }).waitFor()
  expect(await row(page, PHONE).getByText('Active', { exact: true }).count()).toBe(0)
  expect(await row(page, PHONE).getByRole('button').count()).toBe(0)
  release()
  const approved = section(page, 'Approved Chats').getByRole('article', { name: '+' + PHONE, exact: true })
  await approved.getByText('Active', { exact: true }).waitFor()
  await approved.getByText(/Ask the contact to send a new message/).waitFor()
  await expect.poll(() => focusedText(page)).toBe('+' + PHONE)
  expect(decisions(requests)).toHaveLength(1)

  // Revoke asks once more and names its effect.
  await press(page, button(approved, 'Revoke'))
  const revoke = dialog(page, 'Revoke This Approval?')
  await revoke.getByText('+' + PHONE, { exact: true }).waitFor()
  await revoke.getByText('Name on WhatsApp: “Sample Person”').waitFor()
  await revoke.getByText(/New replies stop. One reply that was already on its way can still arrive/).waitFor()
  await expect.poll(() => focusedText(page)).toBe('Revoke This Approval?')
  await page.keyboard.press('Escape')
  await revoke.waitFor({ state: 'detached' })
  await expect.poll(() => focusedText(page)).toBe('Revoke')
  expect(decisions(requests)).toHaveLength(1)
  await press(page, button(approved, 'Revoke'))
  await press(page, button(revoke, 'Revoke'))
  await row(page, PHONE).waitFor({ state: 'detached' })

  await press(page, button(row(page, THIRD), 'Decline'))
  const decline = dialog(page, 'Decline This Chat?')
  await decline.getByText('Requests from this chat are paused for 24 hours.').waitFor()
  await press(page, button(decline, 'Decline'))
  const refused = section(page, 'Declined and Blocked')
  await refused
    .getByRole('article', { name: '+' + THIRD, exact: true })
    .getByText('Declined')
    .waitFor()

  await press(page, button(row(page, SECOND), 'Block'))
  const block = dialog(page, 'Block This Number?')
  await block.getByText('The block lasts until you lift it, also after a new link.').waitFor()
  await press(page, button(block, 'Block'))
  const blocked = refused.getByRole('article', { name: '+' + SECOND, exact: true })
  await blocked.getByText('Blocked', { exact: true }).waitFor()
  await press(page, button(blocked, 'Unblock'))
  const unblock = dialog(page, 'Unblock This Chat?')
  await unblock.getByText('Nothing is approved. A new message makes a new request.').waitFor()
  await press(page, button(unblock, 'Unblock'))
  await blocked.getByText('Unblocked', { exact: true }).waitFor()
  // The confirmed result shows at once. The button goes with the next read, and is off until then.
  await expect.poll(() => blocked.getByRole('button').count()).toBe(0)

  expect(await said(page)).toEqual([
    'Approved. Ask the contact to send a new message.',
    'Approval revoked.',
    'Declined. This chat is paused for 24 hours.',
    'Blocked.',
    'Unblocked. Nothing is approved.'
  ])
  expect(decisions(requests).map((path) => path.split('/').at(-1))).toEqual([
    'approve',
    'revoke',
    'decline',
    'block',
    'unblock'
  ])
  const exposed = JSON.stringify([
    page.url(),
    await page.title(),
    await page.evaluate('JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state])'),
    requests,
    messages,
    core.logs
  ])
  for (const secret of secrets) expect(exposed, secret).not.toContain(secret)
}, 120_000)

it('words a refusal, holds an unknown result and never repeats or invents a decision', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page, requests } = await open(core)
  await signIn(page, core)
  await row(page, PHONE).waitFor()
  await listen(page)
  const posts = () => requests.filter((path) => path.startsWith('/owner-api/core/access/')).length
  const decline = button(row(page, PHONE), 'Decline')
  const approve = button(row(page, PHONE), 'Approve DM')

  // A lost answer and a 5xx are unknown: nothing is offered until a later read succeeds.
  for (const failure of ['lost', 'unavailable'] as const) {
    await page.route('**/owner-api/core/access/*/decline', (route) =>
      failure === 'lost' ? route.abort() : route.fulfill({ status: 503, json: { error: 'access_unavailable' } })
    )
    await page.route('**/owner-api/core/access', (route) => route.fulfill({ status: 500, json: {} }))
    await decide(page, row(page, PHONE), 'Decline')
    await row(page, PHONE)
      .getByText(/The result is not confirmed/)
      .waitFor()
    await page.getByRole('alert').getByText('The Requests Could Not Be Read.', { exact: false }).waitFor()
    for (const name of ['Approve DM', 'Decline', 'Block'])
      expect(await button(row(page, PHONE), name).isDisabled()).toBe(true)
    await page.unroute('**/owner-api/core/access')
    await press(page, button(page, 'Retry'))
    await expect.poll(() => decline.isEnabled()).toBe(true)
    await page.unroute('**/owner-api/core/access/*/decline')
  }
  expect(posts()).toBe(2)

  // A truncated or malformed 200 is a failed read, never an empty list.
  for (const body of ['{"policyRevision":"p","requests":[', '{"requests":[]}', '{}']) {
    await page.route('**/owner-api/core/access', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body })
    )
    await refocus(page)
    await page.getByRole('alert').waitFor()
    expect(await decline.isDisabled()).toBe(true)
    expect(await page.getByText('No Chat Is Waiting.').count()).toBe(0)
    await page.unroute('**/owner-api/core/access')
    await refocus(page)
    await page.getByRole('alert').waitFor({ state: 'detached' })
  }

  // A malformed 200 answer to a decision is not a success.
  await page.route('**/owner-api/core/access/*/decline', (route) => route.fulfill({ status: 200, json: {} }))
  await decide(page, row(page, PHONE), 'Decline')
  await expect.poll(() => said(page).then((texts) => texts.at(-1))).toBe('The result is not confirmed.')
  await page.unroute('**/owner-api/core/access/*/decline')

  // A character refusal keeps the choice, reads again and asks for a new one.
  await press(page, approve)
  const review = dialog(page, 'Approve This Private Chat')
  await choose(page, review)
  await page.route('**/owner-api/core/access/*/approve', (route) =>
    route.fulfill({ status: 409, json: { error: 'stale_character' } })
  )
  const before = posts()
  await press(page, button(review, 'Approve DM'))
  await row(page, PHONE)
    .getByText(/That character changed since you chose it/)
    .waitFor()
  expect(posts()).toBe(before + 1)
  await press(page, approve)
  await review.getByText(/That character changed since you chose it/).waitFor()
  await review.getByRole('button', { name: /^Character, Example/ }).waitFor()
  await page.waitForTimeout(600)
  expect(await button(review, 'Approve DM').isDisabled()).toBe(true)
  await page.unroute('**/owner-api/core/access/*/approve')
  await choose(page, review)
  await expect.poll(() => button(review, 'Approve DM').isEnabled()).toBe(true)
  await press(page, button(review, 'Cancel'))

  // Another tab decided first: the refusal stays, the fresh row shows and nothing is sent again.
  await press(page, decline)
  const shown = core.access.list()
  core.access.decline(shown.requests[0]!.requestId, {
    nonce: shown.requests[0]!.nonce,
    policyRevision: shown.policyRevision
  })
  const sent = posts()
  await press(page, button(dialog(page), 'Decline'))
  await section(page, 'Declined and Blocked')
    .getByText(/took too long/)
    .waitFor()
  await row(page, PHONE).getByText('Declined', { exact: true }).waitFor()
  expect(posts()).toBe(sent + 1)
}, 120_000)

it('withdraws every number and name while a refused credential waits', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page } = await open(core)
  await signIn(page, core)
  await press(page, button(row(page, PHONE), 'Block'))
  await dialog(page).waitFor()
  await page.route('**/owner-api/core/access', (route) => route.fulfill({ status: 401, json: {} }))
  await refocus(page)
  await page.getByPlaceholder('owner token').waitFor()
  const body = (await page.locator('body').textContent())!
  for (const secret of [PHONE, 'Sample']) expect(body).not.toContain(secret)
  await page.unroute('**/owner-api/core/access')
  await signIn(page, core)
  await row(page, PHONE).waitFor()
}, 120_000)

it('reads again every 30 seconds while it is visible, and not while it is hidden', async () => {
  const core = await site()
  const { page, requests } = await open(core, 'chats/requests', true)
  await signIn(page, core)
  await page.getByText('No Chat Is Waiting.').waitFor()
  core.report({ address: jid(PHONE) })
  await page.clock.fastForward(30_000)
  await row(page, PHONE).waitFor()
  await page.evaluate(`
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  `)
  const before = requests.length
  await page.clock.fastForward(90_000)
  await new Promise((done) => setTimeout(done, 500))
  expect(requests).toHaveLength(before)
}, 120_000)

it('shows the capability notice outside the managed runtime and asks for no requests', async () => {
  for (const options of [{ mode: 'legacy' as const }, { hermes: true }]) {
    const core = await site(options)
    core.report({ address: jid(PHONE), name: 'Sample' })
    const { page, requests } = await open(core)
    // A host page needs no request to know that it has none, so no sign-in is asked for.
    if (options.hermes) await signIn(page, core)
    await page.getByText(/Requests Is Not Available on This Installation/).waitFor()
    // Health only, read again after sign-in.
    if (options.hermes) expect([...new Set(requests)]).toEqual(['/owner-api/core/health'])
    else expect(requests).toEqual([])
    await page.goto(core.origin + '/app/preview/chats')
    if (!options.hermes) await signIn(page, core)
    await page.getByRole('searchbox', { name: 'Search chats' }).waitFor()
    // Long enough for the directory's own reads, which a link would come from.
    await page.waitForTimeout(1500)
    expect(await page.getByRole('link', { name: /^Requests/ }).count()).toBe(0)
    expect(requests.filter((path) => path.includes('/access'))).toEqual([])
  }
}, 120_000)

/** The right edge of the widest thing on the page or in its dialog. */
const widest = (page: Page) =>
  page.evaluate(
    `[...document.querySelectorAll('html, #workspace, #workspace article, #workspace article *, [role="dialog"], [role="dialog"] *')]
      .filter((element) => !element.closest('.sr-only'))
      .map((element) => element.getBoundingClientRect().right)
      .reduce((most, right) => Math.max(most, right), document.documentElement.scrollWidth)`
  ) as Promise<number>

it('fits narrow phones in both themes, with the review and a confirmation open', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: LONG })
  core.report({ address: jid(SECOND), name: 'w'.repeat(80) })
  const { page } = await open(core)
  await signIn(page, core)
  await row(page, PHONE).waitFor()
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => localStorage.setItem('tolongai-theme', value), theme)
    for (const width of [320, 396]) {
      await page.setViewportSize({ width, height: 704 })
      await page.reload()
      await row(page, SECOND).waitFor()
      expect(await widest(page), `${theme} ${width}`).toBeLessThanOrEqual(width)
      await press(page, button(row(page, SECOND), 'Block'))
      await dialog(page).waitFor()
      expect(await widest(page), `${theme} ${width} block`).toBeLessThanOrEqual(width)
      await press(page, button(dialog(page), 'Cancel'))
      await press(page, button(row(page, PHONE), 'Approve DM'))
      await choose(page, dialog(page))
      expect(await widest(page), `${theme} ${width} review`).toBeLessThanOrEqual(width)
      await capture(page, `requests-${theme}-${width}`)
    }
    const audit = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    expect(audit.violations.map((violation) => violation.id)).toEqual([])
  }
}, 120_000)

it('keeps a number whole on a tablet and its red action readable in the dark theme', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: NAME })
  const { page } = await open(core)
  await signIn(page, core)
  await row(page, PHONE).waitFor()
  await page.evaluate(() => localStorage.setItem('tolongai-theme', 'dark'))
  for (const width of [768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 704 })
    await page.reload()
    await row(page, PHONE).waitFor()
    expect(await widest(page), `${width}`).toBeLessThanOrEqual(width)
    const lines = (await page.evaluate(`(() => {
      const title = document.querySelector('.request h3')
      return title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight)
    })()`)) as number
    expect(lines, `${width}`).toBeLessThan(1.5)
  }
  const ratio = (await page.evaluate(`(() => {
    const tile = document.querySelector('.request')
    const probe = tile.appendChild(document.createElement('p'))
    probe.className = 'text-down'
    const channels = (color) => color.match(/[\\d.]+/g).map(Number)
    const light = (color) => {
      const [r, g, b] = channels(color).map((v) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const ground = getComputedStyle(tile).backgroundColor
    const text = getComputedStyle(probe).color
    probe.remove()
    if (channels(ground).length !== 3) return 'the tile is not solid: ' + ground
    return (light(text) + 0.05) / (light(ground) + 0.05)
  })()`)) as number
  expect(ratio).toBeGreaterThanOrEqual(4.5)
}, 120_000)

it('reviews a group for mentions only, and offers nothing while groups are unsupported', async () => {
  const core = await site()
  core.join({ address: GROUP, name: NAME })
  const { page, requests, messages } = await open(core)
  await signIn(page, core)
  const article = page.getByRole('article', { name: 'Group …012345', exact: true })
  await article.getByText('Name on WhatsApp: “Sample Person”').waitFor()
  for (const term of ['First Seen', 'Last Seen', 'Expires', 'State'])
    await article.getByText(term, { exact: true }).waitFor()
  await press(page, button(article, 'Decline'))
  await dialog(page, 'Decline This Group?')
    .getByText('AIRA stays silent in this group for 24 hours and does not leave it.')
    .waitFor()
  await press(page, button(dialog(page), 'Cancel'))
  await listen(page)

  await press(page, button(article, 'Approve Mentions'))
  const review = dialog(page, 'Approve Mentions in This Group')
  await review.waitFor()
  await expect.poll(() => focusedText(page)).toBe('Approve Mentions in This Group')
  const effect = (name: string) =>
    `${name} will answer in this group. Every current and future member can ask by mentioning AIRA. ` +
    'Everyone in the group can read the replies. No private chat is approved. Nothing is sent now, and earlier ' +
    'messages stay unanswered.'
  await review.getByText(effect('The character you choose'), { exact: true }).waitFor()
  await choose(page, review)
  const name = (await review.locator('dl dd').first().textContent())!
  await review.getByText(effect(name), { exact: true }).waitFor()
  await capture(page, 'requests-group-review')
  const audit = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze()
  expect(audit.violations.map((violation) => violation.id)).toEqual([])
  await press(page, button(review, 'Approve Mentions'))
  const approved = section(page, 'Approved Chats').getByRole('article', { name: 'Group …012345', exact: true })
  await approved.getByText('Active', { exact: true }).waitFor()
  await approved.getByText(/Ask a member to mention AIRA in a new message/).waitFor()
  expect(await said(page)).toEqual(['Approved. Ask a member to mention AIRA in a new message.'])

  core.groups(false)
  await refocus(page)
  await article.getByText('The WhatsApp runtime does not support groups now.').waitFor()
  await article.getByText('Unavailable', { exact: true }).waitFor()
  expect(await article.getByText('Active', { exact: true }).count()).toBe(0)
  expect(await article.getByText(/Ask a member to mention AIRA/).count()).toBe(0)
  // Ending access never waits for the runtime.
  expect(await article.getByRole('button').allTextContents()).toEqual(['Revoke'])

  core.groups(true)
  core.unverified(GROUP)
  await refocus(page)
  const ended = section(page, 'Approved Chats').getByRole('article', { name: 'Group …012345', exact: true })
  await ended.getByText(/AIRA could not confirm that it is still in this group/).waitFor()
  await ended.getByText('Revoked', { exact: true }).waitFor()
  expect(await ended.getByRole('button').count()).toBe(0)

  const exposed = JSON.stringify([page.url(), await page.title(), requests, messages, core.logs])
  for (const secret of ['123456789012345', 'Sample Person']) expect(exposed, secret).not.toContain(secret)
}, 120_000)

const groupRow = (page: Page) => page.getByRole('article', { name: 'Group …012345', exact: true })

for (const action of ['Approve Mentions', 'Decline', 'Block'] as const) {
  it(`sends no ${action} for a later membership with a key that was held over the change`, async () => {
    const core = await site()
    core.join({ address: GROUP, name: NAME })
    const { page, requests } = await open(core)
    await signIn(page, core)
    await press(page, button(groupRow(page), action))
    if (action === 'Approve Mentions') await choose(page, dialog(page))
    const target = button(dialog(page), action)
    await expect.poll(() => target.isEnabled()).toBe(true)
    await target.focus()
    await page.keyboard.down('Space')
    // The account joins the group again: the request keeps its id and is another membership.
    core.join({ address: GROUP, name: NAME })
    await refocus(page)
    await dialog(page)
      .getByText(/changed since you opened it/)
      .waitFor()
    await page.keyboard.up('Space')
    await page.waitForTimeout(700)
    expect(decisions(requests)).toEqual([])
    expect(await target.count()).toBe(0)
    await capture(page, `requests-changed-${action.split(' ')[0]!.toLowerCase()}`)

    // A choice is still there, and a new review decides on the membership on the screen.
    if (action === 'Approve Mentions') await dialog(page).locator('dl').getByText('sample', { exact: true }).waitFor()
    await press(page, button(dialog(page), 'Review Again'))
    expect(await page.evaluate('document.activeElement.closest("[role=dialog]") !== null')).toBe(true)
    await press(page, target)
    const state = { 'Approve Mentions': 'active', Decline: 'declined', Block: 'blocked' }[action]
    await expect.poll(() => core.access.list().requests[0]!.state).toBe(state)
    expect(decisions(requests)).toHaveLength(1)
  }, 120_000)
}

it('decides nothing with a double click on a button of the list', async () => {
  const core = await site()
  for (const number of [PHONE, SECOND]) core.report({ address: jid(number), name: 'Sample' })
  const { page, requests } = await open(core)
  await signIn(page, core)
  const opener = button(row(page, PHONE), 'Decline')
  await opener.waitFor()
  // The window is so low that the dialog lies over the button, with its own buttons at any height of the list.
  for (const height of [810, 520, 420, 360]) {
    await page.setViewportSize({ width: 700, height })
    for (const name of ['Decline', 'Block']) {
      await button(row(page, PHONE), name).scrollIntoViewIfNeeded()
      await button(row(page, PHONE), name).dblclick()
      await dialog(page).waitFor()
      await page.waitForTimeout(100)
      await page.keyboard.press('Escape')
      await dialog(page).waitFor({ state: 'detached' })
    }
  }
  expect(decisions(requests)).toEqual([])
  // The button waits visibly, also where the click lands exactly on it.
  await opener.click()
  const confirm = button(dialog(page), 'Decline')
  expect(await confirm.isDisabled()).toBe(true)
  await confirm.click({ force: true })
  await page.waitForTimeout(200)
  expect(decisions(requests)).toEqual([])
  await confirm.click()
  await expect.poll(() => states(core)).toEqual({ [jid(PHONE)]: 'declined', [jid(SECOND)]: 'requested' })
}, 120_000)

it('decides once with a double click in the dialog, whatever lies behind it', async () => {
  const core = await site()
  const { page, requests } = await open(core)
  const numbers = [PHONE, SECOND, THIRD]
  for (const number of numbers) core.report({ address: jid(number), name: 'Sample' })
  await page.setViewportSize({ width: 700, height: 420 })
  await signIn(page, core)
  for (const [index, number] of numbers.entries()) {
    await button(row(page, number), 'Decline').click()
    const confirm = button(dialog(page), 'Decline')
    await expect.poll(() => confirm.isEnabled()).toBe(true)
    await confirm.dblclick()
    await expect.poll(() => states(core)[jid(number)]).toBe('declined')
    await page.waitForTimeout(700)
    // At most the second click has opened the dialog of what lay behind.
    expect(decisions(requests)).toHaveLength(index + 1)
    await page.keyboard.press('Escape')
    await dialog(page).waitFor({ state: 'detached' })
  }
}, 120_000)

it('approves nothing with the second click on a character, chosen again or not', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page, requests } = await open(core)
  await signIn(page, core)
  await press(page, button(row(page, PHONE), 'Approve DM'))
  const approve = button(dialog(page), 'Approve DM')
  const picker = dialog(page).getByRole('button', { name: /^Character, / })
  for (let round = 0; round < 2; round++) {
    if (round) await expect.poll(() => approve.isEnabled()).toBe(true)
    await picker.click()
    const option = dialog(page).getByRole('option', { name: /sample · uploaded/ })
    await option.waitFor()
    // The list pushes the button down while it is open, and it is no target there either.
    expect(await approve.isDisabled()).toBe(true)
    await option.click()
    // Where the list ends, its button can lie under the pointer.
    const box = (await approve.boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await page.waitForTimeout(150)
    expect(decisions(requests)).toEqual([])
    expect(await dialog(page).count()).toBe(1)
  }
  await press(page, approve)
  await expect.poll(() => states(core)[jid(PHONE)]).toBe('active')
}, 120_000)

it('counts only the time that the dialog was visible', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page } = await open(core)
  await signIn(page, core)
  await press(page, button(row(page, PHONE), 'Decline'))
  const confirm = button(dialog(page), 'Decline')
  await expect.poll(() => confirm.isEnabled()).toBe(true)
  const turn = (state: string) =>
    page.evaluate(`
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => '${state}' })
      document.dispatchEvent(new Event('visibilitychange'))
    `)
  await turn('hidden')
  await page.waitForTimeout(700)
  await turn('visible')
  expect(await confirm.isDisabled()).toBe(true)
  await expect.poll(() => confirm.isEnabled()).toBe(true)
}, 120_000)

it('explains a waiting button inside the dialog, and closes it when the request expires', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page, requests } = await open(core)
  await signIn(page, core)
  await row(page, PHONE).waitFor()
  await listen(page)
  await press(page, button(row(page, PHONE), 'Decline'))
  const confirm = button(dialog(page), 'Decline')
  await expect.poll(() => confirm.isEnabled()).toBe(true)
  await page.route('**/owner-api/core/access', (route) => route.fulfill({ status: 500, json: {} }))
  await refocus(page)
  await dialog(page)
    .getByText(/requests could not be read/)
    .waitFor()
  // Said and offered once, not behind the dialog as well.
  expect(await page.locator('main [role="alert"], [role="dialog"] [role="alert"]').count()).toBe(1)
  expect(await confirm.isDisabled()).toBe(true)
  await page.unroute('**/owner-api/core/access')
  // The next list says that the request ends in a moment.
  let expiresAt = ''
  await page.route('**/owner-api/core/access', async (route) => {
    const response = await route.fetch()
    const list = (await response.json()) as { requests: { expiresAt: string }[] }
    expiresAt ||= new Date(Date.now() + 2500).toISOString()
    for (const each of list.requests) each.expiresAt = expiresAt
    await route.fulfill({ response, json: list })
  })
  await button(dialog(page), 'Retry').click()
  await expect.poll(() => confirm.isEnabled()).toBe(true)
  await dialog(page).waitFor({ state: 'detached', timeout: 8000 })
  await expect.poll(() => said(page)).toEqual(['The request expired. Nothing was decided.'])
  await expect.poll(() => focusedText(page)).toBe('+' + PHONE)
  expect(decisions(requests)).toEqual([])
}, 120_000)

it('closes the dialog of a request that expires while no read succeeds', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page, requests } = await open(core, 'chats/requests', true)
  await page.route('**/owner-api/core/access', async (route) => {
    const response = await route.fetch()
    if (response.status() !== 200) return route.fulfill({ response })
    const list = (await response.json()) as { requests: { expiresAt: string }[] }
    for (const each of list.requests) each.expiresAt = new Date(Date.now() + 90_000).toISOString()
    await route.fulfill({ response, json: list })
  })
  await signIn(page, core)
  await press(page, button(row(page, PHONE), 'Decline'))
  await dialog(page).waitFor()
  await page.unroute('**/owner-api/core/access')
  await page.route('**/owner-api/core/access', (route) => route.fulfill({ status: 500, json: {} }))
  await listen(page)
  await page.clock.fastForward(95_000)
  await dialog(page).waitFor({ state: 'detached', timeout: 5000 })
  await expect.poll(() => said(page)).toEqual(['The request expired. Nothing was decided.'])
  expect(decisions(requests)).toEqual([])
}, 120_000)

it('tells two chats without a number apart, also in the words of the dialog', async () => {
  const core = await site()
  core.report({ address: LID + '@lid' })
  core.report({ address: '12345678901234@lid' })
  const { page } = await open(core)
  await signIn(page, core)
  const rows = page.getByRole('article', { name: 'Number Not Verified', exact: true })
  await expect.poll(() => rows.count()).toBe(2)
  const seen = new Set<string>()
  for (const index of [0, 1]) {
    const reference = (await rows
      .nth(index)
      .locator('p')
      .filter({ hasText: /^Reference: / })
      .textContent())!
    seen.add(reference)
    await press(page, button(rows.nth(index), 'Block'))
    const described = (await page.evaluate(`(() => {
      const id = document.querySelector('[role="dialog"]').getAttribute('aria-describedby')
      return document.getElementById(id).textContent
    })()`)) as string
    expect(described).toContain(reference)
    expect(described).toContain('Number Not Verified')
    await press(page, button(dialog(page), 'Cancel'))
  }
  expect(seen.size).toBe(2)
}, 120_000)

it('keeps the list out of reach while a dialog is open, also when the list moves', async () => {
  const core = await site()
  for (const number of [PHONE, SECOND]) core.report({ address: jid(number), name: 'Sample' })
  const { page, requests } = await open(core)
  await signIn(page, core)
  const other = await button(row(page, SECOND), 'Decline').boundingBox()
  await press(page, button(row(page, PHONE), 'Block'))
  const confirm = button(dialog(page), 'Block')
  await expect.poll(() => confirm.isEnabled()).toBe(true)
  await page.mouse.click(other!.x + 4, other!.y + 4)
  expect(await dialog(page, 'Block This Number?').count()).toBe(1)
  const before = await confirm.boundingBox()
  core.report({ address: jid(THIRD), name: 'Sample' })
  await refocus(page)
  await expect.poll(() => page.locator('main article').count()).toBe(3)
  // The dialog stands where it stood, still ready, for the same chat.
  expect(await confirm.boundingBox()).toEqual(before)
  expect(await confirm.isEnabled()).toBe(true)
  await page.mouse.click(before!.x + before!.width / 2, before!.y + before!.height / 2)
  await expect.poll(() => states(core)[jid(PHONE)]).toBe('blocked')
  expect(states(core)).toMatchObject({ [jid(SECOND)]: 'requested', [jid(THIRD)]: 'requested' })
  expect(decisions(requests)).toHaveLength(1)
}, 120_000)

it('closes the dialog when another tab has decided, and leaves Escape to an open character list', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page, requests } = await open(core)
  await signIn(page, core)
  await row(page, PHONE).waitFor()
  await listen(page)
  await press(page, button(row(page, PHONE), 'Approve DM'))
  await press(page, dialog(page).getByRole('button', { name: /^Character, / }))
  await dialog(page).getByRole('option').first().waitFor()
  await page.keyboard.press('Escape')
  await dialog(page).getByRole('option').first().waitFor({ state: 'detached' })
  expect(await dialog(page).count()).toBe(1)
  // Once the focus has left the list, Escape is the dialog's again.
  await press(page, dialog(page).getByRole('button', { name: /^Character, / }))
  await dialog(page).getByRole('option').first().waitFor()
  await button(dialog(page), 'Cancel').focus()
  await page.keyboard.press('Escape')
  await dialog(page).waitFor({ state: 'detached' })
  await press(page, button(row(page, PHONE), 'Approve DM'))
  const { requests: rows, policyRevision } = core.access.list()
  core.access.decline(rows[0]!.requestId, { nonce: rows[0]!.nonce, policyRevision })
  await refocus(page)
  await dialog(page).waitFor({ state: 'detached' })
  await expect.poll(() => said(page)).toEqual(['The request changed. Nothing was decided.'])
  await expect.poll(() => focusedText(page)).toBe('+' + PHONE)
  expect(decisions(requests)).toEqual([])
}, 120_000)

it('blames the address and not the sign-in when the core refuses the address', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page } = await open(core)
  await signIn(page, core)
  await row(page, PHONE).waitFor()
  await page.route('**/owner-api/core/access', (route) =>
    route.fulfill({ status: 403, json: { error: 'host_not_allowed' } })
  )
  await refocus(page)
  const alert = page.getByRole('alert')
  await alert.getByText(/refused the address/).waitFor()
  expect(await alert.textContent()).not.toMatch(/credential|sign in/i)
  expect(await row(page, PHONE).count()).toBe(0)
  await page.unroute('**/owner-api/core/access')
  await button(alert as never, 'Retry').click()
  await row(page, PHONE).waitFor()
}, 120_000)

for (const first of ['refusal', 'read'] as const) {
  it(`keeps the list of a new sign-in when a late refusal arrives, the ${first} first`, async () => {
    const core = await site()
    core.report({ address: jid(PHONE), name: 'Sample' })
    const { page } = await open(core)
    await signIn(page, core)
    await row(page, PHONE).waitFor()
    const gate = () => {
      let release = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      return { held, release: () => release() }
    }
    const decision = gate()
    const read = gate()
    let asked = 0
    await page.route('**/owner-api/core/access/*/decline', async (route) => {
      await decision.held
      await route.fulfill({ status: 403, json: { error: 'host_not_allowed' } })
    })
    await page.route('**/owner-api/core/access', async (route) => {
      asked++
      if (asked === 1) return route.fulfill({ status: 401, json: { error: 'owner_token_required' } })
      await read.held
      await route.continue()
    })
    await decide(page, row(page, PHONE), 'Decline')
    await refocus(page)
    await page.getByPlaceholder('owner token').waitFor()
    await signIn(page, core)
    await expect.poll(() => asked).toBeGreaterThan(1)
    await page.waitForTimeout(300)
    const [one, two] = first === 'refusal' ? [decision, read] : [read, decision]
    // An extra read of the late refusal could fail and withdraw what the sign-in brings.
    const reads = asked
    one.release()
    await page.waitForTimeout(300)
    two.release()
    await page.waitForTimeout(700)
    expect(asked).toBe(reads)
    await row(page, PHONE).waitFor({ timeout: 10_000 })
    expect(await page.getByRole('alert').count()).toBe(0)
    expect(await button(row(page, PHONE), 'Decline').isEnabled()).toBe(true)
  }, 120_000)
}

it('says that a decision was refused with its sign-in, and sends it to nobody afterwards', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page, requests } = await open(core)
  await signIn(page, core)
  await row(page, PHONE).waitFor()
  await listen(page)
  await page.route('**/owner-api/core/access/**', (route) =>
    route.fulfill({ status: 401, json: { error: 'owner_token_required' } })
  )
  await decide(page, row(page, PHONE), 'Decline')
  await page.getByPlaceholder('owner token').waitFor()
  await expect.poll(() => said(page).then((texts) => texts.at(-1))).toContain('the decision was not sent')
  const region = page.locator('main [role="status"].sr-only')
  await page.waitForTimeout(300)
  expect(await region.textContent()).toContain('the decision was not sent')
  await page.unroute('**/owner-api/core/access/**')
  await signIn(page, core)
  await row(page, PHONE).waitFor()
  expect(requests.filter((path) => path.startsWith('/owner-api/core/access/'))).toHaveLength(1)
  expect(core.access.list().requests[0]!.state).toBe('requested')
}, 120_000)

it('fits a narrow phone with a group review and the group block confirmation', async () => {
  const core = await site()
  core.join({ address: '123456789012345@g.us', name: 'w'.repeat(80) })
  core.join({ address: '1234567890123456@g.us', name: LONG })
  const { page } = await open(core)
  await signIn(page, core)
  await page.setViewportSize({ width: 320, height: 704 })
  const first = page.getByRole('article', { name: 'Group …012345', exact: true })
  const second = page.getByRole('article', { name: 'Group …123456', exact: true })
  await press(page, button(second, 'Block'))
  await dialog(page, 'Block This Group?').waitFor()
  expect(await widest(page)).toBeLessThanOrEqual(320)
  await press(page, button(dialog(page), 'Cancel'))
  await press(page, button(first, 'Approve Mentions'))
  await choose(page, dialog(page))
  expect(await widest(page)).toBeLessThanOrEqual(320)
  await capture(page, 'requests-group-320')
}, 120_000)

it('shows on the row that a revoke was stored although the next read failed', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page } = await open(core)
  await signIn(page, core)
  await press(page, button(row(page, PHONE), 'Approve DM'))
  await choose(page, dialog(page))
  await press(page, button(dialog(page), 'Approve DM'))
  await row(page, PHONE).getByText('Active', { exact: true }).waitFor()
  await press(page, button(row(page, PHONE), 'Revoke'))
  await page.route('**/owner-api/core/access', (route) => route.fulfill({ status: 500, json: {} }))
  await press(page, button(dialog(page), 'Revoke'))
  await page.getByRole('alert').getByText('The requests could not be read.', { exact: false }).waitFor()
  await row(page, PHONE).getByText('Revoked', { exact: true }).waitFor({ timeout: 5000 })
  const note = row(page, PHONE).getByText('Approval revoked. The list has not been read again.', { exact: true })
  expect(await note.isVisible()).toBe(true)
  expect(await row(page, PHONE).getByText('Active', { exact: true }).count()).toBe(0)
  expect(await button(row(page, PHONE), 'Revoke').isDisabled()).toBe(true)
  await capture(page, 'requests-revoke-unread')
}, 120_000)

it('frees a row whose decision is never answered, after a new read and without sending again', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page, requests } = await open(core, 'chats/requests', true)
  await signIn(page, core)
  await row(page, PHONE).waitFor()
  await page.route('**/owner-api/core/access/*/decline', () => undefined)
  await decide(page, row(page, PHONE), 'Decline')
  await row(page, PHONE).getByText('Sending your decision…').waitFor()
  await page.route('**/owner-api/core/access', (route) => route.fulfill({ status: 500, json: {} }))
  await page.clock.fastForward(46_000)
  await row(page, PHONE)
    .getByText(/The result is not confirmed/)
    .waitFor({ timeout: 5000 })
  expect(await button(row(page, PHONE), 'Decline').isDisabled()).toBe(true)
  await page.unroute('**/owner-api/core/access')
  await press(page, button(page, 'Retry'))
  await expect.poll(() => button(row(page, PHONE), 'Decline').isEnabled()).toBe(true)
  expect(decisions(requests)).toHaveLength(1)
}, 120_000)

it('names the chosen character on a refused approval of a chat that was declined meanwhile', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page } = await open(core)
  await signIn(page, core)
  await press(page, button(row(page, PHONE), 'Approve DM'))
  await choose(page, dialog(page))
  const name = (await dialog(page).locator('dl dd').first().textContent())!
  await expect.poll(() => button(dialog(page), 'Approve DM').isEnabled()).toBe(true)
  const { requests: rows, policyRevision } = core.access.list()
  core.access.decline(rows[0]!.requestId, { nonce: rows[0]!.nonce, policyRevision })
  await press(page, button(dialog(page), 'Approve DM'))
  await row(page, PHONE).getByText('Declined', { exact: true }).waitFor()
  await row(page, PHONE).getByText(`Character you chose: ${name}`, { exact: true }).waitFor({ timeout: 5000 })
  expect(await row(page, PHONE).textContent()).not.toMatch(/decide again/)
}, 120_000)

it('opens a renewed request at once from its row, and shows that the decision button waits', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  const { page } = await open(core)
  await signIn(page, core)
  await press(page, button(row(page, PHONE), 'Decline'))
  await expect.poll(() => button(dialog(page), 'Decline').isEnabled()).toBe(true)
  // A routine renewal: the same request under another nonce.
  await page.route('**/owner-api/core/access', async (route) => {
    const response = await route.fetch()
    const list = (await response.json()) as { requests: { nonce: string }[] }
    for (const each of list.requests) each.nonce = 'renewed'
    await route.fulfill({ response, json: list })
  })
  await refocus(page)
  await button(dialog(page), 'Review Again').click()
  const waiting = button(dialog(page), 'Decline')
  expect(await waiting.isDisabled()).toBe(true)
  const shade = await page.evaluate(
    `getComputedStyle(document.querySelector('[role="dialog"] button:disabled')).opacity`
  )
  expect(Number(shade)).toBeLessThan(1)
  await button(dialog(page), 'Cancel').click()
  await button(row(page, PHONE), 'Block').click()
  await dialog(page, 'Block This Number?').waitFor({ timeout: 1000 })
}, 120_000)
