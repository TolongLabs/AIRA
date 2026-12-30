import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { chromium, type Page } from 'playwright'
import { expect } from 'playwright/test'
import { it } from 'vitest'
import { ensureChat, ensureSubject, setChatLabel, setChatStatus } from '../../src/settings/chats.js'
import { queueModel, startApp } from '../support/app.js'

const token = 'fixture-admin'
async function snapshot(page: Page, file: string) {
  const dir = process.env.AIRA_DASHBOARD_EVIDENCE_DIR
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await page.screenshot({ path: resolve(dir, file + '.png'), animations: 'disabled', fullPage: true })
}

it('manages agent access on the signed-in dashboard through confirmation and cancellation', async () => {
  const host = createServer((request, response) => {
    if (request.headers['x-tolongai-token'] !== token) return response.writeHead(401).end('{}')
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ markets: {}, jobs: [], services: { Core: 'active' }, brain: { note: 1 }, recent: [] }))
  })
  await new Promise<void>((done) => host.listen(0, '127.0.0.1', done))
  const address = host.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture listener')
  try {
    const { app } = await startApp(queueModel([]), {
      siteDir: resolve('site/dist'),
      env: { AIRA_OWNER_API_ORIGIN: 'http://127.0.0.1:' + address.port }
    })
    function add(name: string, id: string) {
      const waId = id + '@lid'
      const { chatId } = ensureChat(app.storage, { waId, type: 'dm' })
      setChatLabel(app.storage, { chatId, label: name, actor: 'fixture' })
      setChatStatus(app.storage, { chatId, status: 'active', actor: 'fixture' })
      return ensureSubject(app.storage, waId)
    }
    const id = add('Owner fixture', 'owner')
    add('Review fixture', 'review')
    const quiet = add('Quiet fixture', 'quiet')
    function ask(subject: string) {
      app.storage.tx((db) =>
        db
          .prepare(
            `INSERT OR REPLACE INTO agent_request SELECT subject_id,chat_id,'pending',?,NULL
            FROM identity JOIN chat USING(wa_id) WHERE subject_id=?`
          )
          .run(new Date().toISOString(), subject)
      )
    }
    ask(id)
    const origin = 'http://127.0.0.1:' + (await app.listenSite(0, '127.0.0.1')).port
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
      )
      page.setDefaultTimeout(8000)
      await page.goto(origin + '/app/preview/automations/routines')
      await page.getByPlaceholder('owner token').fill(token)
      await page.getByRole('button', { name: 'Sign in' }).click()
      await page.getByRole('link', { name: 'Agents (1)', exact: true }).click()
      const table = page.getByRole('table', { name: 'Agent access' })
      const row = table.getByRole('row').filter({ hasText: 'Owner fixture' })
      await expect(row).toContainText('Requested access')
      // Someone who never asked is not listed, and a table with no bulk action has no checkboxes.
      await expect(table).not.toContainText('Review fixture')
      await expect(table.getByRole('checkbox')).toHaveCount(0)
      await page.route(
        '**/owner-api/core/agents/people/*',
        (route) => route.fulfill({ status: 400, json: { error: 'pack_lines_missing' } }),
        { times: 1 }
      )
      await row.getByRole('button', { name: 'Approve' }).click()
      await expect(page.getByRole('alert')).toContainText('Add agent lines')
      await expect(row).toContainText('Requested access')
      await row.getByRole('button', { name: 'Approve' }).click()
      await expect(page.getByText(/Add agent lines/)).toHaveCount(0)
      await expect(row).toContainText('Allowed')
      await expect(page.getByRole('link', { name: 'Agents', exact: true })).toBeVisible()
      const other = table.getByRole('row').filter({ hasText: 'Quiet fixture' })
      const refresh = page.getByRole('button', { name: 'Refresh', exact: true })
      ask(quiet)
      await refresh.click()
      // A decision on a request that changed meanwhile is refused.
      await expect(other).toBeVisible()
      app.storage.tx((db) =>
        db.prepare('UPDATE agent_request SET requested_at=?').run(new Date(Date.now() - 3600000).toISOString())
      )
      await other.getByRole('button', { name: 'Decline' }).click()
      await expect(page.getByRole('alert')).toContainText('This request has changed')
      ask(quiet)
      await refresh.click()
      await expect(page.getByRole('alert')).toHaveCount(0)
      // Deciding on the only match must leave the search that the empty table mentions.
      const search = page.getByRole('searchbox', { name: 'Search people' })
      await search.fill('Quiet')
      await other.getByRole('button', { name: 'Decline' }).click()
      await expect(other).toHaveCount(0)
      await expect(page.getByText(/Clear the search/)).toBeVisible()
      await search.fill('')
      ask(quiet)
      await refresh.click()
      await other.getByRole('button', { name: 'Block' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Block', exact: true }).click()
      await expect(other).toContainText('Blocked')
      await other.getByRole('button', { name: 'Unblock' }).click()
      await expect(other).toHaveCount(0)
      const at = new Date().toISOString()
      app.storage.tx((db) => {
        db.prepare("INSERT INTO agent_client VALUES ('app','registered','codex','[]',?,?)").run(at, at)
        db.prepare(
          "INSERT INTO agent_connection VALUES ('machine',?,'app','hidden-machine','codex','https://test.invalid/mcp','active',NULL,?,?,NULL)"
        ).run(id, at, at)
        db.prepare("INSERT INTO agent_alias VALUES ('alias@lid',?,1,?)").run(id, at)
      })
      await page.getByRole('button', { name: 'Refresh', exact: true }).click()
      await expect(row).toContainText('1 machine · 1 app')
      await expect(table).not.toContainText('hidden-machine')
      await expect(table).not.toContainText('@lid')
      await snapshot(page, 'agents-desktop')
      const dialog = page.getByRole('dialog')
      async function action(label: string) {
        await row.getByRole('button', { name: label }).click()
        await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
        await dialog.getByRole('button', { name: label, exact: true }).click()
        await expect(dialog).toHaveCount(0)
      }
      await action('Clear Conflict')
      await expect(row).not.toContainText('Identity conflict')
      await row.getByRole('button', { name: 'Disconnect All' }).click()
      await page.keyboard.press('Escape')
      await expect(row).toContainText('1 machine')
      await page.route(
        '**/owner-api/core/agents/people/*',
        (route) => route.fulfill({ status: 500, json: { error: 'internal' } }),
        { times: 1 }
      )
      await row.getByRole('button', { name: 'Disconnect All' }).click()
      await dialog.getByRole('button', { name: 'Disconnect All', exact: true }).click()
      await expect(dialog.getByRole('alert')).toContainText('Reload to check the current value')
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(row).toContainText('1 machine')
      await action('Disconnect All')
      await expect(row).toContainText('0 machines')
      await page.setViewportSize({ width: 375, height: 812 })
      await snapshot(page, 'agents-mobile')
      await action('Remove')
      await expect(row).toHaveCount(0)
      ask(id)
      await page.getByRole('button', { name: 'Refresh', exact: true }).click()
      await expect(row).toContainText('Requested access')
      const query = page.getByRole('searchbox', { name: 'Search people' })
      await query.fill('no such fixture')
      await expect(page.getByText(/No matching people/)).toBeVisible()
      await query.clear()
      await page.reload()
      await expect(row).toContainText('Requested access')
      await checkDirectory(page)
      expect(errors).toEqual([])
    } finally {
      await browser.close()
    }
  } finally {
    await new Promise((resolve) => host.close(resolve))
  }
}, 90000)

// Only these layout fixtures replace owner data. The access and consent tests use the real site API.
async function checkDirectory(page: Page) {
  const refresh = page.getByRole('button', { name: 'Refresh', exact: true })
  const table = page.getByRole('table', { name: 'Agent access' })
  const rows = table.locator('tbody tr')
  const time = '2030-01-02T03:04:05Z'
  const longName = 'עמוד ' + 'VeryLongDisplayName'.repeat(6) + ' 🛠️'
  const fixture = {
    status: {
      listener: true,
      publicUrl: 'https://' + 'fixture.'.repeat(12) + 'invalid',
      adapterSeenAt: time,
      capabilities: { send: true, groups: true, mentions: true, resolveLid: true },
      packsMissingLines: ['sample_'.repeat(16)]
    },
    people: Array.from({ length: 1000 }, (_, i) => ({
      subjectId: 's_test' + i,
      name: i === 0 ? longName : 'Synthetic ' + i,
      allowed: true,
      conflicted: true,
      machines: 1234,
      apps: 3,
      connections: 1234,
      lastUsedAt: time,
      request: null
    }))
  }
  let count = 0
  await page.route('**/owner-api/core/agents', (route) =>
    route.fulfill({ json: { ...fixture, people: fixture.people.slice(0, count) } })
  )
  await refresh.click()
  await expect(page.getByText(/Nobody has asked yet/)).toBeVisible()
  count = 1
  await refresh.click()
  await expect(table).toContainText(longName)
  await expect(rows).toHaveCount(1)
  await page.locator('html').evaluate((element) => element.setAttribute('dir', 'rtl'))
  await page.setViewportSize({ width: 320, height: 700 })
  async function fits() {
    const overflowing = await page
      .locator(
        '.agent-access, .agent-access .selection-scroll, .agent-access .agent-actions,.agent-access .system-facts'
      )
      .evaluateAll((nodes) =>
        nodes.filter((n) => n.scrollWidth > n.clientWidth + 1).map((n) => [n.className, n.scrollWidth, n.clientWidth])
      )
    expect(overflowing).toEqual([])
  }
  await fits()
  await rows.getByRole('button', { name: 'Remove' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  expect(await dialog.evaluate((n) => n.scrollWidth <= n.clientWidth + 1)).toBe(true)
  await page.keyboard.press('Escape')
  await page.locator('html').evaluate((element) => element.setAttribute('dir', 'ltr'))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('button', { name: 'Switch to dark mode' }).click()
  count = 1000
  await refresh.click()
  await expect(rows).toHaveCount(20)
  await fits()
  await snapshot(page, 'agents-dark')
  await page.locator('html').evaluate((element) => element.setAttribute('style', 'zoom: 2'))
  await fits()
  await page.locator('html').evaluate((element) => element.removeAttribute('style'))
  await page.getByRole('button', { name: 'Next page' }).click()
  await expect(rows.first()).toContainText('Synthetic 20')
  await page.getByRole('searchbox', { name: 'Search people' }).fill('Synthetic 999')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Synthetic 999')
}
