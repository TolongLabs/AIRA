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
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const focusedText = (page: Page) => page.evaluate('document.activeElement?.textContent ?? ""') as Promise<string>
const refocus = (page: Page) => page.evaluate("window.dispatchEvent(new Event('focus'))")

async function press(page: Page, target: Locator) {
  await expect.poll(() => target.isEnabled()).toBe(true)
  await target.focus()
  await page.keyboard.press('Enter')
}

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

/** A click, and a second one in the very frame in which `ready` holds for the button that is then under the pointer. */
async function twice(page: Page, target: Locator, ready: string, part = 0.5) {
  const box = (await target.boundingBox())!
  const [x, y] = [box.x + box.width / 2, box.y + box.height * part]
  await page.evaluate(`
    window.second = false
    const under = () => document.elementFromPoint(${x}, ${y})?.closest('button')
    const start = under()
    const watch = () => {
      const now = under()
      if (now && window.first && !now.disabled && ${ready}) {
        window.second = true
        now.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      } else requestAnimationFrame(watch)
    }
    start.addEventListener('click', () => (window.first = true), { once: true })
    requestAnimationFrame(watch)
  `)
  await page.mouse.click(x, y)
  await expect.poll(() => page.evaluate('window.second')).toBe(true)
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
  const decisions = () => requests.filter((path) => path.startsWith('/owner-api/core/access/'))
  await press(page, button(row(page, PHONE), 'Approve DM'))
  const review = row(page, PHONE).getByRole('group', { name: 'Approve This Private Chat' })
  await review.waitFor()
  expect(await focusedText(page)).toBe('Approve This Private Chat')
  await review
    .getByText('Only this private chat is approved. Nothing is sent, and earlier messages stay unanswered.', {
      exact: true
    })
    .waitFor()
  expect(await button(review, 'Approve DM').isDisabled()).toBe(true)
  await press(page, button(review, 'Cancel'))
  await review.waitFor({ state: 'detached' })
  expect(await focusedText(page)).toBe('Approve DM')
  await press(page, button(row(page, PHONE), 'Approve DM'))
  await choose(page, review)
  const preview = review.locator('dl')
  await preview.getByText('sample', { exact: true }).waitFor()
  await preview.getByText('Uploaded', { exact: true }).waitFor()
  expect(decisions()).toEqual([])
  await capture(page, 'requests-review')

  // Active is said only once the core says it.
  const release = core.hold()
  await press(page, button(review, 'Approve DM'))
  await expect.poll(() => core.access.list().requests[0]!.state).toBe('activating')
  await refocus(page)
  await row(page, PHONE).getByText('Activating', { exact: true }).waitFor()
  expect(await row(page, PHONE).getByText('Active', { exact: true }).count()).toBe(0)
  expect(await button(row(page, PHONE), 'Approve DM').count()).toBe(1)
  expect(await button(row(page, PHONE), 'Approve DM').isDisabled()).toBe(true)
  release()
  const approved = section(page, 'Approved Chats').getByRole('article', { name: '+' + PHONE, exact: true })
  await approved.getByText('Active', { exact: true }).waitFor()
  await approved.getByText(/Ask the contact to send a new message/).waitFor()
  await expect.poll(() => focusedText(page)).toBe('+' + PHONE)
  expect(decisions()).toHaveLength(1)

  // Revoke asks once more and names its effect.
  await press(page, button(approved, 'Revoke'))
  const revoke = approved.getByRole('group', { name: 'Revoke This Approval?' })
  await revoke.getByText(/New replies stop. One reply that was already on its way can still arrive/).waitFor()
  expect(await focusedText(page)).toBe('Cancel')
  await page.keyboard.press('Enter')
  await revoke.waitFor({ state: 'detached' })
  expect(await focusedText(page)).toBe('Revoke')
  expect(decisions()).toHaveLength(1)
  await press(page, button(approved, 'Revoke'))
  await press(page, button(revoke, 'Revoke'))
  await row(page, PHONE).waitFor({ state: 'detached' })

  // Decline acts at once; its pause is named beside it.
  await row(page, THIRD).getByText('Decline pauses requests from this chat for 24 hours.').waitFor()
  await press(page, button(row(page, THIRD), 'Decline'))
  const refused = section(page, 'Declined and Blocked')
  await refused
    .getByRole('article', { name: '+' + THIRD, exact: true })
    .getByText('Declined')
    .waitFor()

  await press(page, button(row(page, SECOND), 'Block'))
  const block = row(page, SECOND).getByRole('group', { name: 'Block This Number?' })
  await block.getByText('The block lasts until you lift it, also after a new link.').waitFor()
  expect(await focusedText(page)).toBe('Cancel')
  await press(page, button(block, 'Block'))
  const blocked = refused.getByRole('article', { name: '+' + SECOND, exact: true })
  await blocked.getByText('Blocked', { exact: true }).waitFor()
  await blocked.getByText('Unblock approves nothing. A new message makes a new request.').waitFor()
  await press(page, button(blocked, 'Unblock'))
  await blocked.getByText('Unblocked', { exact: true }).waitFor()
  expect(await blocked.getByRole('button').count()).toBe(0)

  expect(await said(page)).toEqual([
    'Approved. Ask the contact to send a new message.',
    'Approval revoked.',
    'Declined. This chat is paused for 24 hours.',
    'Blocked.',
    'Unblocked. Nothing is approved.'
  ])
  expect(decisions().map((path) => path.split('/').at(-1))).toEqual([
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
    await press(page, decline)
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
  await press(page, decline)
  await expect.poll(() => said(page).then((texts) => texts.at(-1))).toBe('The result is not confirmed.')
  await page.unroute('**/owner-api/core/access/*/decline')

  // A character refusal keeps the choice, reads again and asks for a new one.
  await press(page, approve)
  const review = row(page, PHONE).getByRole('group', { name: 'Approve This Private Chat' })
  await choose(page, review)
  await page.route('**/owner-api/core/access/*/approve', (route) =>
    route.fulfill({ status: 409, json: { error: 'stale_character' } })
  )
  const before = posts()
  await press(page, button(review, 'Approve DM'))
  await row(page, PHONE)
    .getByText(/That character changed since you chose it/)
    .waitFor()
  await review.getByRole('button', { name: /^Character, Example/ }).waitFor()
  expect(await button(review, 'Approve DM').isDisabled()).toBe(true)
  expect(posts()).toBe(before + 1)
  await page.unroute('**/owner-api/core/access/*/approve')
  await choose(page, review)
  await expect.poll(() => button(review, 'Approve DM').isEnabled()).toBe(true)
  await press(page, button(review, 'Cancel'))

  // Another tab decided first: the refusal stays, the fresh row shows and nothing is sent again.
  const shown = core.access.list()
  core.access.decline(shown.requests[0]!.requestId, {
    nonce: shown.requests[0]!.nonce,
    policyRevision: shown.policyRevision
  })
  const sent = posts()
  await press(page, decline)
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
  await row(page, PHONE).waitFor()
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
      await press(page, button(row(page, PHONE), 'Approve DM'))
      await choose(page, row(page, PHONE))
      await press(page, button(row(page, SECOND), 'Block'))
      const overflow = await page.evaluate(
        `[...document.querySelectorAll('html, #workspace, #workspace article, #workspace article *')]
          .filter((element) => !element.closest('.sr-only'))
          .map((element) => element.getBoundingClientRect().right)
          .reduce((most, right) => Math.max(most, right), document.documentElement.scrollWidth)`
      )
      expect(overflow, `${theme} ${width}`).toBeLessThanOrEqual(width)
      await capture(page, `requests-${theme}-${width}`)
    }
    const audit = await new AxeBuilder({ page })
      .include('#workspace')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    expect(audit.violations.map((violation) => violation.id)).toEqual([])
  }
}, 120_000)

it('reviews a group for mentions only, and offers nothing while groups are unsupported', async () => {
  const core = await site()
  const GROUP = '123456789012345@g.us'
  core.join({ address: GROUP, name: NAME })
  const { page, requests, messages } = await open(core)
  await signIn(page, core)
  const article = page.getByRole('article', { name: 'Group …012345', exact: true })
  await article.getByText('Name on WhatsApp: “Sample Person”').waitFor()
  for (const term of ['First Seen', 'Last Seen', 'Expires', 'State'])
    await article.getByText(term, { exact: true }).waitFor()
  await article.getByText('Decline keeps AIRA silent in this group for 24 hours and does not leave it.').waitFor()
  await listen(page)

  await press(page, button(article, 'Approve Mentions'))
  const review = article.getByRole('group', { name: 'Approve Mentions in This Group' })
  await review.waitFor()
  expect(await focusedText(page)).toBe('Approve Mentions in This Group')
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
    .include('#workspace')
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

it('approves no later membership with a key that was held over the change', async () => {
  const core = await site()
  const GROUP = '123456789012345@g.us'
  core.join({ address: GROUP, name: NAME })
  const { page, requests } = await open(core)
  await signIn(page, core)
  const article = page.getByRole('article', { name: 'Group …012345', exact: true })
  await press(page, button(article, 'Approve Mentions'))
  const review = article.getByRole('group', { name: 'Approve Mentions in This Group' })
  await choose(page, review)
  await expect.poll(() => button(review, 'Approve Mentions').isEnabled()).toBe(true)
  await button(review, 'Approve Mentions').focus()
  await page.keyboard.down('Space')
  // The account joins the group again: the request keeps its id and is another membership.
  core.join({ address: GROUP, name: NAME })
  const read = page.waitForResponse((response) => response.url().endsWith('/owner-api/core/access'))
  await refocus(page)
  await (await read).finished()
  await review
    .getByText(/changed since you opened this review/)
    .waitFor({ timeout: 3000 })
    .catch(() => undefined)
  await page.keyboard.up('Space')
  await page.waitForTimeout(300)
  const decisions = () => requests.filter((path) => path.startsWith('/owner-api/core/access/'))
  expect(decisions()).toEqual([])
  expect(core.access.list().requests[0]!.state).toBe('requested')

  // The choice is still there, and a new review approves the membership on the screen.
  await review.locator('dl').getByText('sample', { exact: true }).waitFor()
  expect(await button(review, 'Approve Mentions').count()).toBe(0)
  await press(page, button(review, 'Review Again'))
  expect(await focusedText(page)).toBe('Approve Mentions in This Group')
  await press(page, button(review, 'Approve Mentions'))
  await expect.poll(() => core.access.list().requests[0]!.state).toBe('active')
  expect(decisions()).toHaveLength(1)
}, 120_000)

it('declines one request with a double click, also when the next one moves under the pointer', async () => {
  const core = await site()
  core.report({ address: jid(PHONE), name: 'Sample' })
  core.report({ address: jid(SECOND), name: 'Sample' })
  const { page } = await open(core)
  await signIn(page, core)
  await row(page, SECOND).waitFor()
  const first = button(row(page, PHONE), 'Decline')
  await first.scrollIntoViewIfNeeded()
  await twice(page, first, `now !== start && now.closest('article').textContent.includes('${SECOND}')`)
  await page.waitForTimeout(700)
  const states = () => Object.fromEntries(core.access.list().requests.map((r) => [r.identity.address, r.state]))
  expect(states()).toEqual({ [jid(PHONE)]: 'declined', [jid(SECOND)]: 'requested' })
  // A click of its own still counts.
  await button(row(page, SECOND), 'Decline').click()
  await expect.poll(() => states()[jid(SECOND)]).toBe('declined')
}, 120_000)

it('revokes no second chat when the page scrolls back under the pointer', async () => {
  const core = await site()
  for (const number of [PHONE, SECOND]) core.report({ address: jid(number), name: 'Sample' })
  const { page } = await open(core)
  await page.setViewportSize({ width: 1440, height: 420 })
  await signIn(page, core)
  for (const number of [PHONE, SECOND]) {
    await press(page, button(row(page, number), 'Approve DM'))
    const review = row(page, number).getByRole('group')
    await choose(page, review)
    await press(page, button(review, 'Approve DM'))
    await expect.poll(() => core.access.list().requests.filter((r) => r.state === 'active').length).toBeGreaterThan(0)
    await button(row(page, number), 'Revoke').waitFor()
  }
  const confirm = (number: string) => button(row(page, number).getByRole('group'), 'Revoke')
  for (const number of [PHONE, SECOND]) await press(page, button(row(page, number), 'Revoke'))
  await confirm(PHONE).waitFor()
  // The lower chat is revoked while the page stands at its end, so the shorter page moves the upper one down.
  const [upper, lower] =
    (await confirm(PHONE).boundingBox())!.y < (await confirm(SECOND).boundingBox())!.y
      ? [PHONE, SECOND]
      : [SECOND, PHONE]
  await confirm(lower!).scrollIntoViewIfNeeded()
  const toEnd = () =>
    page.evaluate(`
      for (const e of [document.scrollingElement, ...document.querySelectorAll('main, main *')])
        if (e.scrollHeight > e.clientHeight) e.scrollTop = 1e6
    `)
  await toEnd()
  await page.waitForTimeout(700)
  // A taller window also scrolls the page back, without a change of the list. Nothing is decided in that frame.
  const before = (await confirm(upper!).boundingBox())!.y
  await page.evaluate(`
    window.grown = false
    const look = () => {
      const button = [...document.querySelectorAll('main article [role="group"] button')].find(
        (each) => each.textContent === 'Revoke' && each.closest('article').textContent.includes('+${upper}')
      )
      if (Math.abs(button.getBoundingClientRect().y - ${before}) <= 2) return requestAnimationFrame(look)
      window.grown = true
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    }
    requestAnimationFrame(look)
  `)
  await page.setViewportSize({ width: 1440, height: 520 })
  await expect.poll(() => page.evaluate('window.grown')).toBe(true)
  await page.waitForTimeout(700)
  expect(core.access.list().requests.map((request) => request.state)).toEqual(['active', 'active'])
  await page.setViewportSize({ width: 1440, height: 420 })
  await toEnd()
  await page.waitForTimeout(700)
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  await page.route('**/owner-api/core/access/*/revoke', async (route) => {
    await held
    await route.continue()
  })
  await confirm(lower!).click()
  // The focus has scrolled to the heading by now. The owner goes back to the end before the answer arrives.
  await page.waitForTimeout(300)
  await toEnd()
  await page.waitForTimeout(700)
  const { y } = (await confirm(lower!).boundingBox())!
  await page.evaluate(`
    window.second = false
    const watch = () => {
      const button = [...document.querySelectorAll('main article [role="group"] button')].find(
        (each) => each.textContent === 'Revoke' && each.closest('article').textContent.includes('+${upper}')
      )
      if (Math.abs(button.getBoundingClientRect().y - ${y}) > 2) return requestAnimationFrame(watch)
      window.second = true
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    }
    requestAnimationFrame(watch)
  `)
  release()
  await expect.poll(() => page.evaluate('window.second')).toBe(true)
  await page.waitForTimeout(700)
  const states = () => Object.fromEntries(core.access.list().requests.map((r) => [r.identity.address, r.state]))
  expect(states()).toEqual({ [jid(upper!)]: 'active', [jid(lower!)]: 'revoked' })
  await confirm(upper!).click()
  await expect.poll(() => states()[jid(upper!)]).toBe('revoked')
}, 120_000)

for (const action of ['Decline', 'Block'] as const) {
  it(`sends no ${action} for a later membership with a key that was held over the change`, async () => {
    const core = await site()
    const GROUP = '123456789012345@g.us'
    core.join({ address: GROUP, name: NAME })
    const { page, requests } = await open(core)
    await signIn(page, core)
    const article = page.getByRole('article', { name: 'Group …012345', exact: true })
    await article.waitFor()
    if (action === 'Block') await press(page, button(article, 'Block'))
    const target = action === 'Block' ? button(article.getByRole('group'), 'Block') : button(article, 'Decline')
    await target.focus()
    await page.keyboard.down('Space')
    core.join({ address: GROUP, name: NAME })
    const read = page.waitForResponse((response) => response.url().endsWith('/owner-api/core/access'))
    await refocus(page)
    await (await read).finished()
    await page.waitForTimeout(200)
    await page.keyboard.up('Space')
    await page.waitForTimeout(300)
    const decisions = () => requests.filter((path) => path.startsWith('/owner-api/core/access/'))
    expect(decisions()).toEqual([])
    await press(page, target)
    await expect.poll(() => core.access.list().requests[0]!.state).toBe(action === 'Block' ? 'blocked' : 'declined')
  }, 120_000)
}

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

it('shows the list again when a late refusal overtakes the read after a new sign-in', async () => {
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
  await press(page, button(row(page, PHONE), 'Decline'))
  await refocus(page)
  await page.getByPlaceholder('owner token').waitFor()
  await signIn(page, core)
  await expect.poll(() => asked).toBeGreaterThan(1)
  await page.waitForTimeout(300)
  decision.release()
  await page.waitForTimeout(300)
  read.release()
  await row(page, PHONE).waitFor({ timeout: 10_000 })
}, 120_000)

it('approves no later membership with the second click after a refused approval', async () => {
  const core = await site()
  const GROUP = '123456789012345@g.us'
  core.join({ address: GROUP, name: NAME })
  const { page, requests } = await open(core)
  await signIn(page, core)
  const article = page.getByRole('article', { name: 'Group …012345', exact: true })
  await press(page, button(article, 'Approve Mentions'))
  const review = article.getByRole('group', { name: 'Approve Mentions in This Group' })
  await choose(page, review)
  const confirm = button(review, 'Approve Mentions')
  await expect.poll(() => confirm.isEnabled()).toBe(true)
  await confirm.scrollIntoViewIfNeeded()
  await page.waitForTimeout(600)
  // The page does not know yet that the group was joined again, so the first click is refused.
  core.join({ address: GROUP, name: NAME })
  // The refusal above moves the new button down by most of its height, so the pointer stands near the lower edge.
  await twice(page, confirm, `now !== start && now.textContent === 'Approve Mentions'`, 0.9)
  await page.waitForTimeout(700)
  const decisions = () => requests.filter((path) => path.startsWith('/owner-api/core/access/'))
  expect(decisions()).toHaveLength(1)
  expect(core.access.list().requests[0]!.state).toBe('requested')
  // The owner has read the refusal, and a click of its own decides.
  await confirm.click()
  await expect.poll(() => core.access.list().requests[0]!.state).toBe('active')
}, 120_000)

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
  await press(page, button(row(page, PHONE), 'Decline'))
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
  await press(page, button(first, 'Approve Mentions'))
  await choose(page, first)
  await press(page, button(second, 'Block'))
  await second.getByRole('group', { name: 'Block This Group?' }).waitFor()
  const overflow = await page.evaluate(
    `[...document.querySelectorAll('html, #workspace, #workspace article, #workspace article *')]
      .filter((element) => !element.closest('.sr-only'))
      .map((element) => element.getBoundingClientRect().right)
      .reduce((most, right) => Math.max(most, right), document.documentElement.scrollWidth)`
  )
  expect(overflow).toBeLessThanOrEqual(320)
  await capture(page, 'requests-group-320')
}, 120_000)
