import { readFileSync, rmSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { AxeBuilder } from '@axe-core/playwright'
import { chromium, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { createApp } from '../../src/app.js'
import { createLogger } from '../../src/records/logger.js'
import { ensureChat, setChatLabel } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { queueModel, startApp } from '../support/app.js'
import { addPack, testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

const STARTER = 'Example · starter'

it('offers the bundled starter in every standalone picker and activates one chat with one write', async () => {
  const root = tmpDir('aira-browser-starter-')
  const model = queueModel([])
  const app = await createApp({
    config: testConfig((value) => {
      value.storage.path = root
      value.storage.minFreeMb = 2
      value.storage.criticalFreeMb = 1
      value.gateway.hostDataDir = root
    }),
    env: { AIRA_INSTALL_MODE: 'standalone' },
    siteDir: resolve('site/dist'),
    clients: { main: model },
    logger: createLogger({ level: 'error', module: 'test', sink: () => undefined })
  })
  await app.listen(0, '127.0.0.1')
  const site = await app.listenSite(0, '127.0.0.1')
  app.completeStartup()
  const origin = `http://127.0.0.1:${site.port}`
  const token = readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim()
  const first = ensureChat(app.storage, { waId: 'fixture-starter-one', type: 'dm' })
  const second = ensureChat(app.storage, { waId: 'fixture-starter-two', type: 'dm' })
  const third = ensureChat(app.storage, { waId: 'fixture-starter-three', type: 'dm' })
  const fourth = ensureChat(app.storage, { waId: 'fixture-starter-four', type: 'dm' })
  for (const [chatId, label] of [
    [fourth.chatId, 'Fixture Four'],
    [first.chatId, 'Fixture One'],
    [second.chatId, 'Fixture Two'],
    [third.chatId, 'Fixture Three']
  ] as const)
    setChatLabel(app.storage, { chatId, label, actor: 'fixture' })
  const changes = () => app.storage.read((db) => db.prepare('SELECT COUNT(*) FROM setting_change').pluck().get())
  const stored = (chatId: string) =>
    app.storage.read((db) => ({
      status: db.prepare('SELECT status FROM chat WHERE chat_id = ?').pluck().get(chatId),
      character: db
        .prepare("SELECT value FROM setting WHERE level = 'chat' AND scope = ? AND key = 'character'")
        .pluck()
        .get(chatId)
    }))
  const settings = (chatId: string) => `${origin}/app/preview/chats/${chatId}/settings`
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    await page.goto(origin + '/app/preview/overview')
    await page.getByPlaceholder('owner token').fill(token)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByRole('link', { name: 'System Settings', exact: true }).waitFor()

    const block = page.getByRole('region', { name: 'Activate with a Character' })
    const pick = async (target: Page, hint: string) => {
      await block.getByRole('button', { name: /^Character, / }).click()
      await target.getByRole('option').filter({ hasText: hint }).click()
    }

    await page.goto(origin + '/app/preview/characters')
    await page.locator('.studio-card-name', { hasText: STARTER }).waitFor()

    await page.goto(settings(first.chatId) + '#character')
    await page.getByRole('group', { name: 'Choose a character' }).getByText(STARTER, { exact: true }).waitFor()

    await page.goto(origin + '/app/preview/chats/defaults')
    await page.getByRole('button', { name: /^character, / }).click()
    await page.getByRole('option', { name: new RegExp('^' + STARTER) }).waitFor()

    await page.goto(origin + '/app/preview/chats')
    const replies = (name: string) =>
      page
        .getByRole('row')
        .filter({ has: page.getByRole('link', { name, exact: true }) })
        .locator('.directory-replies')
    const select = (name: string) => page.getByRole('checkbox', { name: 'Select ' + name, exact: true })

    // Bulk Activate on a chat without a character is refused and writes nothing.
    await select('Fixture Two').check()
    const before = changes()
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Activate', exact: true }).click()
    await page.getByRole('button', { name: 'Confirm Activate', exact: true }).click()
    await page.getByText('Activate: 0 succeeded, 1 failed', { exact: false }).waitFor()
    await page.getByText('Fixture Two: missing_character', { exact: true }).waitFor()
    expect(await replies('Fixture Two').textContent()).toBe('Pending')
    expect(stored(second.chatId)).toEqual({ status: 'pending', character: undefined })
    expect(changes()).toBe(before)

    await page.reload()
    await select('Fixture One').check()
    await page.getByRole('button', { name: 'Assign Persona', exact: true }).click()
    await page.getByRole('combobox', { name: 'Persona to assign' }).click()
    await page.getByRole('option', { name: STARTER, exact: true }).waitFor()

    // The per-chat picker saves the starter. The preview preselects it, and one write turns replies on.
    await page.goto(settings(third.chatId) + '#character')
    await page.getByRole('radio', { name: new RegExp('^' + STARTER) }).click()
    await page.getByText('Saved for this chat.').waitFor()
    expect(stored(third.chatId)).toEqual({ status: 'pending', character: '"example"' })
    await page.goto(settings(third.chatId) + '#access')
    await block.getByRole('button', { name: 'Character, ' + STARTER, exact: true }).waitFor()
    expect(await block.locator('dd').nth(1).textContent()).toBe('example')
    expect(await page.getByRole('switch', { name: 'Replies in this chat' }).count()).toBe(0)
    await page.getByRole('button', { name: 'Turn replies on', exact: true }).click()
    await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor()
    expect(stored(third.chatId)).toEqual({ status: 'active', character: '"example"' })
    await page.goto(origin + '/app/preview/chats')
    expect(await replies('Fixture Three').textContent()).toBe('Active')
    expect(await replies('Fixture One').textContent()).toBe('Pending')

    // Choosing only previews.
    await page.goto(settings(first.chatId) + '#access')
    await pick(page, 'example · built in')
    const preview = block.locator('dl')
    await preview.waitFor()
    await block.getByRole('heading', { name: 'Activate with a Character', exact: true }).waitFor()
    await block.getByText('Choose Who Answers This Chat', { exact: true }).waitFor()
    await block.getByRole('button', { name: 'Character, ' + STARTER, exact: true }).waitFor()
    expect(await preview.locator('dd').allTextContents()).toEqual(['Example', 'example', 'en', 'Built in'])
    expect(stored(first.chatId)).toEqual({ status: 'pending', character: undefined })
    const audit = await new AxeBuilder({ page })
      .include('section[aria-labelledby]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    expect(audit.violations.map((row) => row.id)).toEqual([])
    await page.setViewportSize({ width: 396, height: 704 })
    expect(
      await block.evaluate(
        (element) =>
          'scrollWidth' in element &&
          'clientWidth' in element &&
          Number(element.scrollWidth) <= Number(element.clientWidth)
      )
    ).toBe(true)
    for (const part of await block.locator('h3, p, dt, dd, button').all()) {
      const box = (await part.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(396)
    }
    const folder = process.env.AIRA_DASHBOARD_EVIDENCE_DIR
    if (folder) {
      await mkdir(folder, { recursive: true })
      await block.screenshot({ path: resolve(folder, 'standalone-activation-396.png'), animations: 'disabled' })
    }
    await page.setViewportSize({ width: 1440, height: 810 })

    await page.getByRole('button', { name: 'Turn replies on', exact: true }).click()
    await block.waitFor({ state: 'hidden' })
    expect(stored(first.chatId)).toEqual({ status: 'active', character: '"example"' })
    expect(stored(second.chatId)).toEqual({ status: 'pending', character: undefined })
    await page.goto(origin + '/app/preview/chats')
    expect(await replies('Fixture One').textContent()).toBe('Active')
    expect(await replies('Fixture Two').textContent()).toBe('Pending')

    // A later save reloads newer settings: the preview must be reviewed again.
    const approve = page.getByRole('button', { name: 'Turn replies on', exact: true })
    await page.goto(settings(fourth.chatId) + '#access')
    await pick(page, 'example · built in')
    setSetting(app.storage, { level: 'chat', scope: fourth.chatId, key: 'language', value: 'ms', actor: 'fixture' })
    const label = page.getByLabel('Label for Fixture Four')
    await label.fill('Fixture Renamed')
    await label.press('Enter')
    await block.getByText('settings changed since the preview', { exact: false }).waitFor()
    expect(await approve.isDisabled()).toBe(true)
    expect(stored(fourth.chatId)).toEqual({ status: 'pending', character: undefined })
    await pick(page, 'example · built in')
    expect(await approve.isDisabled()).toBe(false)

    // The write lands but the readback fails: the old pending state is not shown as current.
    const chatList = '**/owner-api/core/chats'
    await page.route(chatList, (route) => route.fulfill({ status: 500, json: { error: 'internal' } }))
    await approve.click()
    const failed = block.getByRole('alert')
    await failed.getByText('could not refresh', { exact: false }).waitFor()
    expect(stored(fourth.chatId)).toEqual({ status: 'active', character: '"example"' })
    expect(await approve.isDisabled()).toBe(true)
    expect(await page.getByText('Replies Off', { exact: false }).count()).toBe(0)
    await page.unroute(chatList)
    await failed.getByRole('button', { name: 'Retry', exact: true }).click()
    await block.waitFor({ state: 'hidden' })
    await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor()

    // A pack removed between the preview and the approval.
    addPack(root, 'sample')
    await page.goto(settings(second.chatId) + '#access')
    await page.reload()
    await pick(page, 'sample · uploaded')
    expect(await preview.locator('dd').nth(1).textContent()).toBe('sample')
    rmSync(join(root, 'characters', 'sample'), { recursive: true })
    await page.getByRole('button', { name: 'Turn replies on', exact: true }).click()
    const alert = block.getByRole('alert')
    await alert.getByText('That character is not loaded.').waitFor()
    expect(await preview.locator('dd').nth(1).textContent()).toBe('sample')
    expect(stored(second.chatId)).toEqual({ status: 'pending', character: undefined })
    await page.getByRole('button', { name: 'Reload', exact: true }).click()
    await alert.getByText('Choose a character again.', { exact: false }).waitFor()
    expect(await preview.locator('dd').nth(1).textContent()).toBe('sample')
    expect(await page.getByRole('button', { name: 'Turn replies on', exact: true }).isDisabled()).toBe(true)
    expect(stored(second.chatId)).toEqual({ status: 'pending', character: undefined })
    expect(model.requests).toHaveLength(0)
  } finally {
    await browser.close()
    await app.close()
  }
}, 120_000)

it('keeps the bundled starter out of the chat picker and Chat Defaults on a host', async () => {
  const owner = createServer((request, response) => {
    const fixtures: Record<string, unknown> = {
      '/api/dashboard': { services: { Core: 'active' }, brain: {}, recent: [] },
      '/api/cron': { jobs: [] },
      '/api/settings': { markets: {} }
    }
    const value = fixtures[request.url ?? '']
    const refused = request.url === '/api/settings' && request.headers['x-tolongai-token'] !== 'fixture-owner'
    response.writeHead(refused ? 401 : value ? 200 : 404, { 'content-type': 'application/json' })
    response.end(JSON.stringify(refused ? {} : (value ?? {})))
  })
  await new Promise<void>((done) => owner.listen(0, '127.0.0.1', done))
  const address = owner.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture listener')
  const dataDir = tmpDir('aira-browser-host-')
  addPack(dataDir, 'sample')
  addPack(dataDir, 'other')
  const browser = await chromium.launch()
  try {
    const { app } = await startApp(queueModel([]), {
      dataDir,
      env: { AIRA_OWNER_API_ORIGIN: 'http://127.0.0.1:' + address.port },
      siteDir: resolve('site/dist')
    })
    setSetting(app.storage, { level: 'global', scope: '', key: 'character', value: 'sample', actor: 'fixture' })
    const chat = ensureChat(app.storage, { waId: 'fixture-host', type: 'dm' })
    const site = await app.listenSite(0, '127.0.0.1')
    const origin = 'http://127.0.0.1:' + site.port
    const page = await browser.newPage({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    await page.goto(origin + '/app/preview/overview')
    await page.getByPlaceholder('owner token').fill('fixture-owner')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByPlaceholder('owner token').waitFor({ state: 'hidden' })

    await page.goto(`${origin}/app/preview/chats/${chat.chatId}/settings#character`)
    const choices = page.getByRole('group', { name: 'Choose a character' })
    await choices.waitFor()
    expect(await choices.locator('small').allTextContents()).toEqual(['other', 'sample'])

    await page.goto(origin + '/app/preview/chats/defaults')
    await page.getByRole('button', { name: /^character, / }).click()
    await page.getByRole('option').filter({ hasText: 'sample · uploaded' }).waitFor()
    expect(await page.getByRole('option').filter({ hasText: 'example · built in' }).count()).toBe(0)
    expect(await page.getByText('· starter').count()).toBe(0)

    await page.reload()
    const trigger = page.getByRole('button', { name: /^character, / })
    const global = () =>
      app.storage.read((db) => ({
        value: db.prepare("SELECT value FROM setting WHERE level = 'global' AND key = 'character'").pluck().get(),
        changes: db.prepare('SELECT COUNT(*) FROM setting_change').pluck().get() as number
      }))
    const before = global()
    await trigger.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('listbox').waitFor()
    expect(global()).toEqual(before)
    await page.keyboard.press('Enter')
    await expect.poll(global).toEqual({ value: '"other"', changes: before.changes + 1 })

    // Enter on a focused option chooses that option, not the highlighted first one.
    await expect.poll(() => trigger.isEnabled()).toBe(true)
    await trigger.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('option').filter({ hasText: 'sample · uploaded' }).focus()
    await page.keyboard.press('Enter')
    await expect.poll(global).toEqual({ value: '"sample"', changes: before.changes + 2 })
  } finally {
    await browser.close()
    owner.closeAllConnections()
    await new Promise<void>((done) => owner.close(() => done()))
  }
}, 120_000)
