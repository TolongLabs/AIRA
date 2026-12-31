import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { AxeBuilder } from '@axe-core/playwright'
import { chromium, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { ACTIVATION_REFUSALS } from '../../src/api/chat-activation.js'
import { createApp } from '../../src/app.js'
import { createLogger } from '../../src/records/logger.js'
import { ensureChat, setChatLabel, setChatStatus } from '../../src/settings/chats.js'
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
    await page.getByRole('link', { name: 'Host Settings', exact: true }).waitFor()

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

    // The per-chat picker stages the same preview and writes nothing. One write then turns replies on.
    await page.goto(settings(third.chatId) + '#character')
    const unwritten = changes()
    const radio = page.getByRole('radio', { name: new RegExp('^' + STARTER) })
    await radio.click()
    await expect.poll(() => radio.isChecked()).toBe(true)
    expect(stored(third.chatId)).toEqual({ status: 'pending', character: undefined })
    expect(changes()).toBe(unwritten)
    await page.getByRole('tab', { name: 'Access' }).click()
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
    await block.getByText('This chat changed since the preview', { exact: false }).waitFor()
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
    await alert.getByText('That character was not loaded.').waitFor()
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
    // The list opens on the current value, so the keyboard and the highlight start together.
    await expect.poll(() => page.locator(':focus').textContent()).toContain('sample')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await expect.poll(global).toEqual({ value: '"other"', changes: before.changes + 1 })

    // Enter on a focused option chooses that option, not the highlighted first one.
    await expect.poll(() => trigger.isEnabled()).toBe(true)
    await trigger.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('option').filter({ hasText: 'sample · uploaded' }).focus()
    await page.keyboard.press('Enter')
    await expect.poll(global).toEqual({ value: '"sample"', changes: before.changes + 2 })

    // A read that a newer one replaced is dropped, also when the newer one fails, with no new warning.
    await page.goto(`${origin}/app/preview/chats/${chat.chatId}/settings#access`)
    await page.getByLabel(/^Label for /).waitFor()
    const late = gate()
    let reads = 0
    await page.route(CHATS, async (route) => {
      if (reads++) return route.fulfill(down)
      const response = await route.fetch()
      await late.opened
      await route.fulfill({ response })
    })
    const label = page.getByLabel(/^Label for /)
    await label.fill('Label B')
    await label.press('Enter')
    await expect.poll(() => reads).toBe(1)
    await expect.poll(() => label.isEnabled()).toBe(true)
    await label.fill('Label C')
    await label.press('Enter')
    await expect.poll(() => reads).toBe(2)
    late.open()
    await page.waitForTimeout(800)
    expect(await label.inputValue()).toBe('Label C')
    expect(await page.getByText('could not refresh', { exact: false }).count()).toBe(0)
    await page.unroute(CHATS)

    // A filter that matches every option moves the highlight to the first one, which comes into view.
    for (let i = 0; i < 10; i++) addPack(dataDir, 'z' + i)
    setSetting(app.storage, { level: 'global', scope: '', key: 'character', value: 'z9', actor: 'fixture' })
    await page.goto(origin + '/app/preview/chats/defaults')
    await trigger.click()
    const highlighted = page.locator('[role="option"][data-active="true"]')
    await highlighted.filter({ hasText: 'z9 · ' }).waitFor()
    await page.getByLabel('filter the list').fill('u')
    await highlighted.filter({ hasText: 'other · ' }).waitFor()
    const outer = (await page.getByRole('listbox').boundingBox())!
    const inner = (await highlighted.boundingBox())!
    expect(inner.y).toBeGreaterThanOrEqual(outer.y - 1)
    expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height + 1)

    // A long list on a host keeps one scrolling box, with the note about the rest inside it.
    for (let i = 0; i < 55; i++) addPack(dataDir, 'pack' + String(i).padStart(2, '0'))
    await page.reload()
    await trigger.click()
    const list = page.getByRole('listbox')
    await list.getByText('keep typing to narrow it', { exact: false }).waitFor({ timeout: 8_000 })
    const measured = await list.evaluate((node) => ({
      height: node.getBoundingClientRect().height,
      // Nothing of the panel sits under the box, apart from its own edge.
      under: node.parentElement!.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom,
      scrolls: node.scrollHeight > node.clientHeight
    }))
    expect(measured.height).toBe(288)
    expect(measured.under).toBeLessThanOrEqual(5)
    expect(measured.scrolls).toBe(true)
  } finally {
    await browser.close()
    owner.closeAllConnections()
    await new Promise<void>((done) => owner.close(() => done()))
  }
}, 120_000)

/** A standalone installation with its owner signed in, for one journey. */
async function standalone() {
  const root = tmpDir('aira-browser-activation-')
  const app = await createApp({
    config: testConfig((value) => {
      value.storage.path = root
      value.storage.minFreeMb = 2
      value.storage.criticalFreeMb = 1
      value.gateway.hostDataDir = root
    }),
    env: { AIRA_INSTALL_MODE: 'standalone' },
    siteDir: resolve('site/dist'),
    clients: { main: queueModel([]) },
    logger: createLogger({ level: 'error', module: 'test', sink: () => undefined })
  })
  await app.listen(0, '127.0.0.1')
  const site = await app.listenSite(0, '127.0.0.1')
  app.completeStartup()
  const origin = `http://127.0.0.1:${site.port}`
  const chat = ensureChat(app.storage, { waId: 'fixture-activation', type: 'dm' })
  setChatLabel(app.storage, { chatId: chat.chatId, label: 'Fixture Chat', actor: 'fixture' })
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
  await page.goto(origin + '/app/preview/overview')
  await page.getByPlaceholder('owner token').fill(readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim())
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('link', { name: 'Host Settings', exact: true }).waitFor()
  const block = page.getByRole('region', { name: 'Activate with a Character' })
  return {
    app,
    root,
    origin,
    page,
    block,
    chat,
    settings: `${origin}/app/preview/chats/${chat.chatId}/settings`,
    approve: block.getByRole('button', { name: 'Turn replies on', exact: true }),
    status: () =>
      app.storage.read((db) => db.prepare('SELECT status FROM chat WHERE chat_id = ?').pluck().get(chat.chatId)),
    async choose(hint: string) {
      await block.getByRole('button', { name: /^Character, / }).click()
      await page.getByRole('option').filter({ hasText: hint }).click()
    },
    async close() {
      await browser.close()
      await app.close()
    }
  }
}

function gate() {
  let open = () => {}
  const opened = new Promise<void>((done) => {
    open = done
  })
  return { open, opened }
}

it('does not take a read that began before the activation answer as its readback', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    const answer = gate()
    const readback = gate()
    let answered = false
    await page.route('**/owner-api/core/chats/*/status', async (route) => {
      await answer.opened
      answered = true
      await route.continue()
    })
    await page.route('**/owner-api/core/chats', async (route) => {
      if (answered) await readback.opened
      await route.continue()
    })
    await approve.click()
    // A label save reloads the chat while the activation is still unanswered.
    const label = page.getByLabel('Label for Fixture Chat')
    await label.fill('Fixture Renamed')
    await label.press('Enter')
    await page.getByLabel('Label for Fixture Renamed').waitFor()
    answer.open()
    await block.getByText('Refreshing this chat…').waitFor()
    expect(await approve.isDisabled()).toBe(true)
    expect(await page.getByText('Replies Off', { exact: false }).count()).toBe(0)
    readback.open()
    await block.waitFor({ state: 'hidden' })
    await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor()
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps a refusal until both reads succeed and the owner chooses again', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    addPack(at.root, 'sample')
    await page.goto(at.settings + '#access')
    await at.choose('sample · uploaded')
    rmSync(join(at.root, 'characters', 'sample'), { recursive: true })
    await approve.click()
    const refusal = block.getByRole('alert')
    await refusal.getByText('That character was not loaded.').waitFor()

    const held = gate()
    await page.route('**/owner-api/core/characters', async (route) => {
      await held.opened
      await route.fulfill({ status: 500, json: { error: 'internal' } })
    })
    await refusal.getByRole('button', { name: 'Reload', exact: true }).click()
    // Running, then failed: the refusal and its preview stay, and no other choice or approval is taken.
    await refusal.getByText('That character was not loaded.').waitFor()
    const picker = block.getByRole('button', { name: /^Character, / })
    expect(await picker.isDisabled()).toBe(true)
    expect(await approve.isDisabled()).toBe(true)
    held.open()
    await block.getByText('could not refresh', { exact: false }).waitFor()
    expect(await picker.isDisabled()).toBe(true)
    expect(await block.locator('dd').nth(1).textContent()).toBe('sample')
    await refusal.getByText('That character was not loaded.').waitFor()
    expect(await approve.isDisabled()).toBe(true)

    await page.unroute('**/owner-api/core/characters')
    await refusal.getByRole('button', { name: 'Reload', exact: true }).click()
    await refusal.getByText('Choose a character again.', { exact: false }).waitFor()
    expect(await approve.isDisabled()).toBe(true)
    await at.choose('example · built in')
    await refusal.waitFor({ state: 'hidden' })
    expect(await approve.isEnabled()).toBe(true)
    expect(at.status()).toBe('pending')
  } finally {
    await at.close()
  }
}, 120_000)

it('closes an open picker when activation disables it', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    const answer = gate()
    await page.route('**/owner-api/core/chats/*/status', async (route) => {
      await answer.opened
      await route.continue()
    })
    await block.getByRole('button', { name: /^Character, / }).click()
    await page.getByRole('listbox').waitFor()
    await approve.click()
    await page.getByRole('listbox').waitFor({ state: 'hidden', timeout: 5_000 })
    answer.open()
  } finally {
    await at.close()
  }
}, 120_000)

it('applies the starter rule to the Studio import and simulator lists', async () => {
  const at = await standalone()
  try {
    const { page } = at
    addPack(at.root, 'sample')
    const options = () => page.getByRole('option').allTextContents()
    await page.goto(at.origin + '/app/preview/characters/import')
    await page.getByRole('combobox', { name: 'Source pack' }).click()
    await page.getByRole('option', { name: 'Example (sample)', exact: true }).waitFor()
    expect(await options()).toEqual(['Pick a pack…', 'Example (sample)', STARTER])
    await page.keyboard.press('Escape')
    await page.goto(at.origin + '/app/preview/characters/simulator')
    await page.getByRole('combobox', { name: 'Saved persona' }).click()
    await page.getByRole('option', { name: STARTER, exact: true }).waitFor()
    expect(await options()).toEqual(['Example (sample)', STARTER])
  } finally {
    await at.close()
  }
}, 120_000)

type Fixture = Awaited<ReturnType<typeof standalone>>

/** An active chat bound to the starter, and what is stored as its own character. */
function answering(at: Fixture) {
  const chatId = at.chat.chatId
  setSetting(at.app.storage, { level: 'chat', scope: chatId, key: 'character', value: 'example', actor: 'fixture' })
  setChatStatus(at.app.storage, { chatId, status: 'active', actor: 'fixture' })
  return () =>
    at.app.storage.read((db) =>
      db
        .prepare("SELECT value FROM setting WHERE level = 'chat' AND scope = ? AND key = 'character'")
        .pluck()
        .get(chatId)
    )
}

const elsewhere = (at: Fixture) => {
  const chatId = at.chat.chatId
  return {
    language: (value: string) =>
      setSetting(at.app.storage, { level: 'chat', scope: chatId, key: 'language', value, actor: 'fixture' }),
    off: () => setChatStatus(at.app.storage, { chatId, status: 'pending', actor: 'fixture' })
  }
}

it('stages a conflicting character draft, and writes nothing, once another tab turned replies off', async () => {
  const at = await standalone()
  try {
    const { page, block } = at
    addPack(at.root, 'sample')
    const character = answering(at)
    const other = elsewhere(at)
    await page.goto(at.settings + '#character')
    const radio = page.getByRole('radio', { name: /sample$/ })
    await radio.waitFor()
    other.language('ms')
    await radio.click()
    const apply = page.getByRole('button', { name: 'Apply my draft', exact: true })
    await apply.waitFor()
    other.off()
    await page.getByRole('tab', { name: 'Access' }).click()
    await renameChat(page, 'Fixture Chat', 'Fixture Renamed')
    await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor({ state: 'hidden' })
    await apply.click()
    await apply.waitFor({ state: 'hidden' })
    await page.getByRole('tab', { name: 'Access' }).click()
    await block.locator('dd').nth(1).getByText('sample', { exact: true }).waitFor()
    expect(character()).toBe('"example"')
    expect(at.status()).toBe('pending')
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps a conflicting clear that wrote nothing, and says why, once another tab turned replies off', async () => {
  const at = await standalone()
  try {
    const { page } = at
    // Clearing an active chat's own character needs one to inherit.
    setSetting(at.app.storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'fixture' })
    const character = answering(at)
    const other = elsewhere(at)
    await page.goto(at.settings + '#character')
    const clear = page.getByRole('button', { name: 'Use Defaults', exact: true })
    await clear.waitFor()
    other.language('ms')
    await clear.click()
    const apply = page.getByRole('button', { name: 'Apply my draft', exact: true })
    await apply.waitFor()
    other.off()
    await page.getByRole('tab', { name: 'Access' }).click()
    await renameChat(page, 'Fixture Chat', 'Fixture Renamed')
    await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor({ state: 'hidden' })
    await apply.click()
    await page.getByText('its character was not cleared', { exact: false }).waitFor()
    expect(character()).toBe('"example"')
    // Nothing was written, so the draft stays until the owner discards it.
    await page.waitForTimeout(500)
    expect(await apply.count()).toBe(1)
    await page.getByRole('button', { name: 'Discard draft', exact: true }).click()
    await apply.waitFor({ state: 'hidden' })
  } finally {
    await at.close()
  }
}, 120_000)

it('writes no character from a tab that has not seen replies turned off', async () => {
  const at = await standalone()
  try {
    const { page, block } = at
    addPack(at.root, 'sample')
    const character = answering(at)
    await page.goto(at.settings + '#character')
    const radio = page.getByRole('radio', { name: /sample$/ })
    await radio.waitFor()
    elsewhere(at).off()
    await radio.click()
    await page.getByText('Nothing is saved until you turn replies on', { exact: false }).waitFor()
    expect(character()).toBe('"example"')
    await page.getByRole('tab', { name: 'Access' }).click()
    await block.locator('dd').nth(1).getByText('sample', { exact: true }).waitFor()
    expect(await at.approve.isEnabled()).toBe(true)
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps the block while the answer is late, although another read already shows the chat active', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    const answer = gate()
    await page.route('**/owner-api/core/chats/*/status', async (route) => {
      const response = await route.fetch()
      await answer.opened
      await route.fulfill({ response })
    })
    await approve.click()
    const label = page.getByLabel('Label for Fixture Chat')
    await label.fill('Fixture Renamed')
    await label.press('Enter')
    await page.getByLabel('Label for Fixture Renamed').waitFor()
    const toggle = page.getByRole('switch', { name: 'Replies in this chat' })
    expect(await block.count()).toBe(1)
    expect(await toggle.count()).toBe(0)
    await page.route('**/owner-api/core/chats', (route) => route.fulfill({ status: 500, json: { error: 'internal' } }))
    answer.open()
    await block.getByText('could not refresh', { exact: false }).waitFor()
    await block.getByRole('button', { name: 'Retry', exact: true }).waitFor()
    expect(await toggle.count()).toBe(0)
  } finally {
    await at.close()
  }
}, 120_000)

it('requires a reload and a new choice after every refusal the server can give', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    for (const [code, status] of Object.entries(ACTIVATION_REFUSALS)) {
      await page.route('**/owner-api/core/chats/*/status', (route) => route.fulfill({ status, json: { error: code } }))
      await approve.click()
      const refusal = block.getByRole('alert')
      const reload = refusal.getByRole('button', { name: 'Reload', exact: true })
      await reload.waitFor({ timeout: 5_000 }).catch(() => expect.fail(code + ' offers no Reload'))
      expect(await approve.isDisabled(), code).toBe(true)
      await reload.click()
      await refusal.getByText('Choose a character again.', { exact: false }).waitFor()
      expect(await approve.isDisabled(), code).toBe(true)
      await at.choose('example · built in')
      await refusal.waitFor({ state: 'hidden' })
      await page.unroute('**/owner-api/core/chats/*/status')
    }
    expect(at.status()).toBe('pending')
  } finally {
    await at.close()
  }
}, 120_000)

for (const lost of ['a 500 answer', 'a dropped connection'] as const) {
  it(`calls a committed activation unconfirmed after ${lost}, until the chat is read again`, async () => {
    const at = await standalone()
    try {
      const { page, block, approve } = at
      await page.goto(at.settings + '#access')
      await at.choose('example · built in')
      await page.route('**/owner-api/core/chats/*/status', async (route) => {
        await route.fetch()
        if (lost === 'a 500 answer') await route.fulfill({ status: 500, json: { error: 'internal' } })
        else await route.abort('connectionreset')
      })
      const chats = '**/owner-api/core/chats'
      await page.route(chats, (route) => route.fulfill({ status: 500, json: { error: 'internal' } }))
      await approve.click()
      await block.getByText('not confirmed', { exact: false }).waitFor()
      const retry = block.getByRole('button', { name: 'Retry', exact: true })
      await retry.waitFor()
      expect(await approve.isDisabled()).toBe(true)
      expect(await page.getByText('Replies Off', { exact: false }).count()).toBe(0)
      expect(at.status()).toBe('active')
      await page.unroute(chats)
      await retry.click()
      await block.waitFor({ state: 'hidden' })
      await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor()
    } finally {
      await at.close()
    }
  }, 120_000)
}

it('allows another activation after an unknown result only once a later read succeeded', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    await page.route('**/owner-api/core/chats/*/status', (route) => route.abort('connectionreset'))
    const readback = gate()
    await page.route('**/owner-api/core/chats', async (route) => {
      await readback.opened
      await route.continue()
    })
    await approve.click()
    await block.getByText('not confirmed', { exact: false }).waitFor()
    expect(await approve.isDisabled()).toBe(true)
    readback.open()
    await block.getByText('not confirmed', { exact: false }).waitFor({ state: 'hidden' })
    await expect.poll(() => approve.isEnabled()).toBe(true)
    expect(at.status()).toBe('pending')
  } finally {
    await at.close()
  }
}, 120_000)

const STATUS = '**/owner-api/core/chats/*/status'
const SETTINGS = '**/owner-api/core/settings'
const CHATS = '**/owner-api/core/chats'
const down = { status: 500, json: { error: 'internal' } }
/** A 200 answer cut off inside its body. */
const truncated = { status: 200, contentType: 'application/json', body: '{"cha' }

async function renameChat(page: Page, from: string, to: string) {
  const label = page.getByLabel('Label for ' + from)
  await label.fill(to)
  await label.press('Enter')
  await page.getByLabel('Label for ' + to).waitFor()
}

it('keeps a late refusal and its preview on a chat that another tab activated', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    addPack(at.root, 'sample')
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    const answer = gate()
    await page.route(STATUS, async (route) => {
      // The other tab wins the race; this write is then really refused, and its answer is slow.
      answering(at)
      const response = await route.fetch()
      await answer.opened
      await route.fulfill({ response })
    })
    await approve.click()
    await renameChat(page, 'Fixture Chat', 'Fixture Renamed')
    const header = page.locator('.chat-context small')
    expect(await header.textContent()).toBe('Direct Chat · Replies Not Confirmed')
    answer.open()
    const refusal = block.getByRole('alert')
    await refusal
      .getByText('Another session had already turned replies on.', { exact: false })
      .waitFor({ timeout: 8_000 })
    expect(await block.locator('dd').nth(1).textContent()).toBe('example')
    expect(await page.getByRole('switch', { name: 'Replies in this chat' }).count()).toBe(0)
    expect(await header.textContent()).toBe('Direct Chat · Replies Not Confirmed')
    await refusal.getByRole('button', { name: 'Reload', exact: true }).click()
    await block.waitFor({ state: 'hidden' })
    await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor()
    expect(await header.textContent()).toBe('Direct Chat · Replies On')
  } finally {
    await at.close()
  }
}, 120_000)

it('takes a truncated readback as a failed read, not as a deleted chat', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    await page.route(CHATS, (route) => route.fulfill(truncated))
    await approve.click()
    await block.getByText('could not refresh', { exact: false }).waitFor({ timeout: 8_000 })
    expect(await page.getByText('Chat No Longer Exists.').count()).toBe(0)
    expect(await page.getByText('Replies are on', { exact: false }).count()).toBe(0)
    await page.unroute(CHATS)
    await block.getByRole('button', { name: 'Retry', exact: true }).click()
    await page.getByText('Replies are on for this chat.').waitFor()
    await block.waitFor({ state: 'hidden' })
  } finally {
    await at.close()
  }
}, 120_000)

for (const [name, answer] of [
  ['a truncated answer', truncated],
  ['a 200 answer of the wrong shape', { status: 200, json: {} }],
  ['a 300 answer', { status: 300, json: { error: 'unexpected' } }]
] as const) {
  it(`calls an activation unconfirmed after ${name}`, async () => {
    const at = await standalone()
    try {
      const { page, block, approve } = at
      await page.goto(at.settings + '#access')
      await at.choose('example · built in')
      await page.route(STATUS, (route) => route.fulfill(answer))
      await page.route(CHATS, (route) => route.fulfill(down))
      await approve.click()
      await block.getByText('not confirmed', { exact: false }).waitFor({ timeout: 8_000 })
      expect(await approve.isDisabled()).toBe(true)
    } finally {
      await at.close()
    }
  }, 120_000)
}

it('keeps what the status reread returned when a newer read fails first', async () => {
  const at = await standalone()
  try {
    const { page, block } = at
    addPack(at.root, 'sample')
    const character = answering(at)
    await page.goto(at.settings + '#character')
    const radio = page.getByRole('radio', { name: /sample$/ })
    await radio.waitFor()
    elsewhere(at).off()
    const reread = gate()
    let reads = 0
    await page.route(CHATS, async (route) => {
      if (reads++) return route.fulfill(down)
      const response = await route.fetch()
      await reread.opened
      await route.fulfill({ response })
    })
    await radio.click()
    await expect.poll(() => reads).toBe(1)
    await page.getByPlaceholder('auto').fill('ms')
    await page.getByRole('button', { name: 'Save language', exact: true }).click()
    await expect.poll(() => reads).toBe(2)
    reread.open()
    await expect.poll(() => radio.isChecked(), { timeout: 8_000 }).toBe(true)
    await page.getByText('Nothing is saved until you turn replies on', { exact: false }).waitFor({ timeout: 8_000 })
    expect(await page.getByText(/Replies On/).count()).toBe(0)
    expect(character()).toBe('"example"')
    await page.getByRole('tab', { name: 'Access' }).click()
    expect(await block.locator('dd').nth(1).textContent()).toBe('sample')
    await block.getByText('could not refresh', { exact: false }).waitFor()
    expect(await at.approve.isDisabled()).toBe(true)
  } finally {
    await at.close()
  }
}, 120_000)

it('previews the current character after a finished activation, not the one it activated', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    addPack(at.root, 'sample')
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    await approve.click()
    await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor()
    const chatId = at.chat.chatId
    setSetting(at.app.storage, { level: 'chat', scope: chatId, key: 'character', value: 'sample', actor: 'fixture' })
    elsewhere(at).off()
    await renameChat(page, 'Fixture Chat', 'Fixture Renamed')
    await block.locator('dd').nth(1).getByText('sample', { exact: true }).waitFor({ timeout: 8_000 })
    expect(await block.getByRole('alert').count()).toBe(0)
    expect(await approve.isEnabled()).toBe(true)
  } finally {
    await at.close()
  }
}, 120_000)

for (const gone of ['other', 'sample'])
  it(`keeps focus and highlight on one option when a reload removes ${gone}, with sample focused`, async () => {
    const at = await standalone()
    try {
      const { page, block } = at
      addPack(at.root, 'other')
      addPack(at.root, 'sample')
      await page.goto(at.settings + '#access')
      await at.choose('sample · uploaded')
      await page.route(CHATS, (route) => route.fulfill(down))
      await renameChatOnly(page, 'Fixture Chat', 'Fixture Renamed')
      await block.getByText('could not refresh', { exact: false }).waitFor()
      await page.unroute(CHATS)
      const held = gate()
      await page.route('**/owner-api/core/characters', async (route) => {
        await held.opened
        await route.continue()
      })
      await block.getByRole('button', { name: 'Reload', exact: true }).click()
      await block.getByRole('button', { name: /^Character, / }).click()
      const option = (id: string) => page.getByRole('option').filter({ hasText: id + ' · ' })
      await expect.poll(() => option('sample').evaluate((node) => node === node.ownerDocument.activeElement)).toBe(true)
      rmSync(join(at.root, 'characters', gone), { recursive: true })
      held.open()
      await option(gone).waitFor({ state: 'hidden' })
      // One option is highlighted, and it is the one with the focus, so Enter takes what is shown.
      await expect.poll(() => page.locator('[role="option"][data-active="true"]:focus').count()).toBe(1)
      expect(await page.locator('[role="option"][data-active="true"]').count()).toBe(1)
      if (gone === 'other') expect(await option('sample').getAttribute('data-active')).toBe('true')
    } finally {
      await at.close()
    }
  }, 120_000)

it('keeps the starter in view when the uploaded packs fill the list', async () => {
  const at = await standalone()
  try {
    const { page } = at
    for (let i = 0; i < 50; i++) addPack(at.root, 'pack' + String(i).padStart(2, '0'))
    await page.goto(at.settings + '#access')
    await at.block.getByRole('button', { name: /^Character, / }).click()
    await page.getByRole('option').filter({ hasText: 'example · built in' }).waitFor({ timeout: 8_000 })
    expect(await page.getByRole('option').count()).toBe(50)
    await page.goto(at.origin + '/app/preview/chats/defaults')
    await page.getByRole('button', { name: /^character, / }).click()
    await page.getByRole('option', { name: new RegExp('^' + STARTER) }).waitFor({ timeout: 8_000 })
  } finally {
    await at.close()
  }
}, 120_000)
/** Saves a label without waiting for the chat to be read back. */
async function renameChatOnly(page: Page, from: string, to: string) {
  const label = page.getByLabel('Label for ' + from)
  await label.fill(to)
  await label.press('Enter')
}

for (const [name, answer, refused] of [
  ['a 409 cut off inside its body', { status: 409, contentType: 'application/json', body: '{"er' }, false],
  ['a 429 the server list does not hold', { status: 429, json: { error: 'slow_down' } }, true]
] as const) {
  it(`takes ${name} as ${refused ? 'a refusal that keeps its preview' : 'an unknown result'}`, async () => {
    const at = await standalone()
    try {
      const { page, block, approve } = at
      addPack(at.root, 'sample')
      await page.goto(at.settings + '#access')
      await at.choose('example · built in')
      await page.route(STATUS, (route) => route.fulfill(answer))
      await page.route(CHATS, (route) => route.fulfill(down))
      await approve.click()
      const alert = block.getByRole('alert')
      await alert.getByText(refused ? 'slow_down' : 'not confirmed', { exact: false }).waitFor({ timeout: 8_000 })
      expect(await block.getByRole('button', { name: /^Character, / }).isDisabled()).toBe(true)
      expect(await approve.isDisabled()).toBe(true)
    } finally {
      await at.close()
    }
  }, 120_000)
}

it('keeps a conflict draft while the preview takes no choice', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    addPack(at.root, 'sample')
    const character = answering(at)
    const other = elsewhere(at)
    await page.goto(at.settings + '#character')
    const radio = page.getByRole('radio', { name: /sample$/ })
    await radio.waitFor()
    other.language('ms')
    await radio.click()
    const apply = page.getByRole('button', { name: 'Apply my draft', exact: true })
    await apply.waitFor()
    other.off()
    await page.getByRole('tab', { name: 'Access' }).click()
    await renameChat(page, 'Fixture Chat', 'Fixture Renamed')
    const answer = gate()
    await page.route(STATUS, async (route) => {
      await answer.opened
      await route.abort('connectionreset')
    })
    await approve.click()
    await expect.poll(() => apply.isDisabled(), { timeout: 8_000 }).toBe(true)
    await page.route(CHATS, (route) => route.fulfill(down))
    answer.open()
    await block.getByText('not confirmed', { exact: false }).waitFor()
    await block.getByRole('button', { name: 'Retry', exact: true }).waitFor()
    expect(await apply.isDisabled()).toBe(true)
    expect(character()).toBe('"example"')
  } finally {
    await at.close()
  }
}, 120_000)

it('reports a failed refresh on an active chat and offers Retry', async () => {
  const at = await standalone()
  try {
    const { page } = at
    answering(at)
    await page.goto(at.settings + '#access')
    await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor()
    await page.route(CHATS, (route) => route.fulfill(down))
    await renameChatOnly(page, 'Fixture Chat', 'Fixture Renamed')
    const alert = page.getByRole('alert').filter({ hasText: 'could not refresh' })
    await alert.waitFor({ timeout: 8_000 })
    await page.unroute(CHATS)
    await alert.getByRole('button', { name: 'Retry', exact: true }).click()
    await alert.waitFor({ state: 'hidden' })
    await page.getByLabel('Label for Fixture Renamed').waitFor()
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps the option highlighted at opening when a reload puts another before it', async () => {
  const at = await standalone()
  try {
    const { page, block } = at
    for (let i = 0; i < 9; i++) addPack(at.root, 'pack' + i)
    await page.goto(at.settings + '#access')
    await block.getByRole('button', { name: /^Character, / }).waitFor()
    await page.route(CHATS, (route) => route.fulfill(down))
    await renameChatOnly(page, 'Fixture Chat', 'Fixture Renamed')
    await block.getByText('could not refresh', { exact: false }).waitFor()
    await page.unroute(CHATS)
    const held = gate()
    await page.route('**/owner-api/core/characters', async (route) => {
      await held.opened
      await route.continue()
    })
    await block.getByRole('button', { name: 'Reload', exact: true }).click()
    await block.getByRole('button', { name: /^Character, / }).click()
    const highlighted = page.locator('[role="option"][data-active="true"]')
    expect(await highlighted.textContent()).toContain('pack0 · ')
    addPack(at.root, 'aaa')
    held.open()
    await page.getByRole('option').filter({ hasText: 'aaa · ' }).waitFor()
    expect(await highlighted.textContent()).toContain('pack0 · ')
  } finally {
    await at.close()
  }
}, 120_000)

for (const width of [1440, 320]) {
  it(`keeps the starter at the visible foot of a long list at ${width} px, clear of the focused option`, async () => {
    const at = await standalone()
    try {
      const { page, block } = at
      for (let i = 0; i < 50; i++) addPack(at.root, 'pack' + String(i).padStart(2, '0'))
      await page.setViewportSize({ width, height: 704 })
      await page.goto(at.settings + '#access')
      await block.getByRole('button', { name: /^Character, / }).click()
      const list = page.getByRole('listbox')
      const starter = page.getByRole('option').filter({ hasText: 'example · built in' })
      await starter.waitFor()
      const box = async (target: typeof list) => (await target.boundingBox())!
      const within = async () => {
        const [outer, inner] = [await box(list), await box(starter)]
        expect(inner.y).toBeGreaterThanOrEqual(outer.y - 1)
        expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height + 1)
      }
      await within()
      // Walk down past the fold: the focused option stays above the starter.
      for (let i = 0; i < 48; i++) await page.keyboard.press('ArrowDown')
      const focused = page.locator('[role="option"][data-active="true"]')
      await within()
      const [current, foot] = [await box(focused), await box(starter)]
      expect(current.y + current.height).toBeLessThanOrEqual(foot.y + 1)
      expect(current.y).toBeGreaterThanOrEqual((await box(list)).y - 1)
    } finally {
      await at.close()
    }
  }, 120_000)
}

it('ignores a character choice that a newer one overtook while the status was reread', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    addPack(at.root, 'other')
    addPack(at.root, 'sample')
    const character = answering(at)
    await page.goto(at.settings + '#character')
    const older = page.getByRole('radio', { name: /sample$/ })
    const newer = page.getByRole('radio', { name: /other$/ })
    await older.waitFor()
    elsewhere(at).off()
    const reread = gate()
    let reads = 0
    await page.route(CHATS, async (route) => {
      if (reads++) return route.continue()
      const response = await route.fetch()
      await reread.opened
      await route.fulfill({ response })
    })
    await older.click()
    await expect.poll(() => reads).toBe(1)
    await page.getByPlaceholder('auto').fill('ms')
    await page.getByRole('button', { name: 'Save language', exact: true }).click()
    await page.getByText('Nothing is saved until you turn replies on', { exact: false }).waitFor()
    await newer.click()
    await expect.poll(() => newer.isChecked()).toBe(true)
    await page.getByRole('tab', { name: 'Access' }).click()
    // The older read is still out.
    expect(await approve.isDisabled()).toBe(true)
    reread.open()
    await expect.poll(() => approve.isEnabled(), { timeout: 8_000 }).toBe(true)
    expect(await block.locator('dd').nth(1).textContent()).toBe('other')
    expect(character()).toBe('"example"')
  } finally {
    await at.close()
  }
}, 120_000)

it('words a refusal so that it stays true once a reload shows the chat pending again', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    await page.route(STATUS, async (route) => {
      answering(at)
      const response = await route.fetch()
      await route.fulfill({ response })
    })
    await approve.click()
    const refusal = block.getByRole('alert')
    await refusal.getByRole('button', { name: 'Reload', exact: true }).waitFor()
    elsewhere(at).off()
    await refusal.getByRole('button', { name: 'Reload', exact: true }).click()
    await refusal.getByText('Choose a character again.', { exact: false }).waitFor()
    expect(await page.locator('.chat-context small').textContent()).toBe('Direct Chat · Replies Off')
    expect(await refusal.locator('p').textContent()).toMatch(
      /^Another session had already turned replies on\.( Reference \S+)? Choose a character again\.$/
    )
  } finally {
    await at.close()
  }
}, 120_000)

/** An active chat on the Character tab whose pick of `sample` met a change made elsewhere. */
async function conflicted(at: Fixture) {
  const { page } = at
  addPack(at.root, 'sample')
  const character = answering(at)
  await page.goto(at.settings + '#character')
  const radio = page.getByRole('radio', { name: /sample$/ })
  await radio.waitFor()
  elsewhere(at).language('ms')
  await radio.click()
  const apply = page.getByRole('button', { name: 'Apply my draft', exact: true })
  await apply.or(page.getByRole('button', { name: 'Reload to compare', exact: true })).waitFor()
  return { apply, character }
}

it('keeps a character draft when another setting is saved', async () => {
  const at = await standalone()
  try {
    const { page } = at
    const { apply } = await conflicted(at)
    await page.getByPlaceholder('auto').fill('en')
    await page.getByRole('button', { name: 'Save language', exact: true }).click()
    await page.getByText('Saved for this chat.').waitFor()
    await apply.waitFor({ timeout: 8_000 })
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps a draft whose pack is gone, says why and offers Discard', async () => {
  const at = await standalone()
  try {
    const { page } = at
    const { apply, character } = await conflicted(at)
    rmSync(join(at.root, 'characters', 'sample'), { recursive: true })
    await page.getByRole('tab', { name: 'Access' }).click()
    await page.route(CHATS, (route) => route.fulfill(down))
    await renameChatOnly(page, 'Fixture Chat', 'Fixture Renamed')
    const failed = page.getByRole('alert').filter({ hasText: 'could not refresh' })
    await failed.waitFor()
    await page.unroute(CHATS)
    await failed.getByRole('button', { name: 'Retry', exact: true }).click()
    await failed.waitFor({ state: 'hidden' })
    await page.getByRole('tab', { name: 'Character' }).click()
    await page
      .getByRole('radio', { name: /other$|Example/ })
      .first()
      .waitFor()
    await page.getByRole('radio', { name: /sample$/ }).waitFor({ state: 'hidden' })
    await page
      .getByText('That character is no longer loaded, so this draft cannot be applied.')
      .waitFor({ timeout: 8_000 })
    expect(await apply.isDisabled()).toBe(true)
    await page.getByRole('button', { name: 'Discard draft', exact: true }).click()
    await apply.waitFor({ state: 'hidden' })
    expect(character()).toBe('"example"')
  } finally {
    await at.close()
  }
}, 120_000)

it('reports a failed refresh on a tab of a pending chat that does not show the block', async () => {
  const at = await standalone()
  try {
    const { page } = at
    await page.goto(at.settings + '#character')
    await page.getByPlaceholder('auto').waitFor()
    await page.route(CHATS, (route) => route.fulfill(down))
    await page.getByPlaceholder('auto').fill('ms')
    await page.getByRole('button', { name: 'Save language', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: 'could not refresh' }).waitFor({ timeout: 8_000 })
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps the highlighted option in a cut list and in view', async () => {
  const at = await standalone()
  try {
    const { page, block } = at
    for (let i = 0; i < 49; i++) addPack(at.root, 'pack' + String(i).padStart(2, '0'))
    await page.goto(at.settings + '#access')
    await at.choose('pack48 · ')
    const trigger = block.getByRole('button', { name: /^Character, / })
    const highlighted = page.locator('[role="option"][data-active="true"]')
    const inView = () =>
      expect
        .poll(async () => {
          const outer = (await page.getByRole('listbox').boundingBox())!
          const inner = (await highlighted.boundingBox())!
          return inner.y >= outer.y - 1 && inner.y + inner.height <= outer.y + outer.height + 1
        })
        .toBe(true)
    // In view after opening.
    await trigger.click()
    await highlighted.filter({ hasText: 'pack48 · ' }).waitFor()
    await inView()
    await trigger.click()
    await page.route(CHATS, (route) => route.fulfill(down))
    await renameChatOnly(page, 'Fixture Chat', 'Fixture Renamed')
    await block.getByText('could not refresh', { exact: false }).waitFor()
    await page.unroute(CHATS)
    const held = gate()
    await page.route('**/owner-api/core/characters', async (route) => {
      await held.opened
      await route.continue()
    })
    await block.getByRole('button', { name: 'Reload', exact: true }).click()
    await trigger.click()
    addPack(at.root, 'aaa')
    held.open()
    // And after an update that puts the highlighted one past the cut.
    await page.getByRole('option').filter({ hasText: 'aaa · ' }).waitFor()
    await highlighted.filter({ hasText: 'pack48 · ' }).waitFor({ timeout: 8_000 })
    await inView()
    await page.getByRole('option').filter({ hasText: 'example · built in' }).waitFor()
    await page.keyboard.press('Enter')
    expect(await block.locator('dd').nth(1).textContent()).toBe('pack48')
  } finally {
    await at.close()
  }
}, 120_000)

it('lets no late answer of an earlier save discard the draft of a later one', async () => {
  const at = await standalone()
  try {
    const { page } = at
    answering(at)
    await page.goto(at.settings + '#character')
    const field = page.getByPlaceholder('auto')
    await field.waitFor()
    const first = gate()
    let writes = 0
    await page.route(SETTINGS, async (route) => {
      if (writes++) return route.continue()
      const response = await route.fetch()
      await first.opened
      await route.fulfill({ response })
    })
    const save = page.getByRole('button', { name: 'Save language', exact: true })
    await field.fill('en')
    await save.click()
    await expect.poll(() => writes).toBe(1)
    // The language controls stay live, so a second save is sent against the same revision and refused.
    await field.fill('ms')
    await save.click()
    const draft = page.getByText('Your draft for language: "ms"')
    await draft.waitFor()
    first.open()
    await page.getByText('Saved for this chat.').waitFor()
    await expect.poll(() => field.inputValue()).toBe('en')
    expect(await draft.count()).toBe(1)
  } finally {
    await at.close()
  }
}, 120_000)

it('lets a character action of a page that was left neither write nor speak', async () => {
  const at = await standalone()
  try {
    const { page } = at
    addPack(at.root, 'other')
    addPack(at.root, 'sample')
    const character = answering(at)
    await page.goto(at.settings + '#character')
    await page.getByRole('radio', { name: /other$/ }).waitFor()
    const held = [gate(), gate()]
    let reads = 0
    let hold = true
    await page.route(CHATS, async (route) => {
      const mine = hold ? reads++ : -1
      const response = await route.fetch()
      await held[mine]?.opened
      await route.fulfill({ response })
    })
    const writes: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'PUT') writes.push(request.postData() ?? '')
    })
    await page.getByRole('radio', { name: /other$/ }).click()
    await expect.poll(() => reads).toBe(1)
    // Leave within the app and come back: the old page is gone, its read is still out.
    hold = false
    await page.getByRole('link', { name: 'Chat Directory', exact: true }).first().click()
    await page.getByRole('radio', { name: /sample$/ }).waitFor({ state: 'hidden' })
    await page.goBack()
    await page.getByRole('radio', { name: /sample$/ }).waitFor()
    hold = true
    await page.getByRole('radio', { name: /sample$/ }).click()
    await expect.poll(() => reads).toBe(2)
    held[0]!.open()
    await page.waitForTimeout(500)
    expect(writes).toEqual([])
    held[1]!.open()
    await expect.poll(character).toBe('"sample"')
    expect(writes).toHaveLength(1)
    await page.getByText('Saved for this chat.').waitFor()
  } finally {
    await at.close()
  }
}, 120_000)

it('draws a platform switch the chat did not report as off and unavailable', async () => {
  const at = await standalone()
  try {
    const { page } = at
    let omitted = ''
    await page.route(CHATS, async (route) => {
      const response = await route.fetch()
      const body = (await response.json()) as { chats: { settings: Record<string, unknown> }[] }
      for (const chat of body.chats) {
        omitted ||= Object.keys(chat.settings).find((key) => key.startsWith('social.platforms.'))!
        delete chat.settings[omitted]
      }
      await route.fulfill({ response, json: body })
    })
    await page.goto(at.settings + '#features')
    const group = page.getByRole('group', { name: 'Social post platforms' })
    await group.waitFor()
    const row = group.locator(':scope > div').filter({ hasText: 'This chat did not report this switch.' })
    await row.waitFor({ timeout: 8_000 })
    const toggle = row.getByRole('switch')
    expect(await toggle.isChecked()).toBe(false)
    expect(await toggle.isDisabled()).toBe(true)
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps the first clear a stale page refused to write as a draft to inherit', async () => {
  const at = await standalone()
  try {
    const { page } = at
    setSetting(at.app.storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'fixture' })
    const character = answering(at)
    await page.goto(at.settings + '#character')
    const clear = page.getByRole('button', { name: 'Use Defaults', exact: true })
    await clear.waitFor()
    elsewhere(at).off()
    await clear.click()
    await page.getByText('its character was not cleared', { exact: false }).waitFor()
    await page.getByText('Your draft for character: Inherit').waitFor({ timeout: 8_000 })
    expect(character()).toBe('"example"')
    await page.getByRole('button', { name: 'Discard draft', exact: true }).click()
    await page.getByText('Your draft for character: Inherit').waitFor({ state: 'hidden' })
  } finally {
    await at.close()
  }
}, 120_000)

it('says nothing about a write that answers after its page was left', async () => {
  const at = await standalone()
  try {
    const { page } = at
    addPack(at.root, 'sample')
    const character = answering(at)
    await page.goto(at.settings + '#character')
    const answer = gate()
    let sent = 0
    await page.route(SETTINGS, async (route) => {
      const response = await route.fetch()
      sent++
      await answer.opened
      await route.fulfill({ response })
    })
    await page.getByRole('radio', { name: /sample$/ }).click()
    await expect.poll(() => sent).toBe(1)
    await page.getByRole('link', { name: 'Chat Directory', exact: true }).first().click()
    await page.getByRole('radio', { name: /sample$/ }).waitFor({ state: 'hidden' })
    answer.open()
    await page.waitForTimeout(800)
    expect(await page.getByText('this chat', { exact: false }).count()).toBe(0)
    // What was written stays.
    expect(character()).toBe('"sample"')
  } finally {
    await at.close()
  }
}, 120_000)

it('brings no draft back once a newer draft of the same key was discarded', async () => {
  const at = await standalone()
  try {
    const { page } = at
    answering(at)
    await page.goto(at.settings + '#character')
    const field = page.getByPlaceholder('auto')
    await field.waitFor()
    elsewhere(at).language('fr')
    const first = gate()
    let writes = 0
    await page.route(SETTINGS, async (route) => {
      const response = await route.fetch()
      if (!writes++) await first.opened
      await route.fulfill({ response })
    })
    const save = page.getByRole('button', { name: 'Save language', exact: true })
    await field.fill('en')
    await save.click()
    await expect.poll(() => writes).toBe(1)
    await field.fill('ms')
    await save.click()
    await page.getByText('Your draft for language: "ms"').waitFor()
    await page.getByRole('button', { name: 'Discard draft', exact: true }).click()
    first.open()
    await page.waitForTimeout(800)
    expect(await page.getByText('Your draft for language', { exact: false }).count()).toBe(0)
  } finally {
    await at.close()
  }
}, 120_000)

it('leaves the list and the scroll of a long picker alone when the pointer moves', async () => {
  const at = await standalone()
  try {
    const { page, block } = at
    for (let i = 0; i < 59; i++) addPack(at.root, 'pack' + String(i).padStart(2, '0'))
    await page.goto(at.settings + '#access')
    const trigger = block.getByRole('button', { name: /^Character, / })
    await trigger.click()
    await page.getByLabel('filter the list').fill('pack58 · ')
    await page.getByRole('option').filter({ hasText: 'pack58 · ' }).click()
    await trigger.click()
    const list = page.getByRole('listbox')
    await page.locator('[role="option"][data-active="true"]').filter({ hasText: 'pack58 · ' }).waitFor()
    // Scroll an ordinary option half out of the top, then move the pointer onto what is left of it.
    await list.evaluate((node) => {
      node.scrollTop = 520
    })
    const box = (await list.boundingBox())!
    const state = () =>
      list.evaluate((node) => ({
        top: node.scrollTop,
        options: [...node.querySelectorAll('[role="option"]')].map((option) => option.textContent)
      }))
    const before = await state()
    await page.mouse.move(box.x + 40, box.y + 3)
    await page.mouse.move(box.x + 60, box.y + 4)
    await page.waitForTimeout(300)
    expect(await state()).toEqual(before)
  } finally {
    await at.close()
  }
}, 120_000)

it('says nothing about a profile image that is saved after its page was left', async () => {
  const at = await standalone()
  try {
    const { page } = at
    await page.goto(at.settings + '#access')
    const answer = gate()
    let sent = 0
    await page.route('**/owner-api/core/chats/*/profile-image', async (route) => {
      if (route.request().method() === 'GET') return route.continue()
      sent++
      await answer.opened
      await route.fulfill({ status: 200, json: {} })
    })
    const image = { name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from('fixture') }
    await page.locator('.portrait-upload input[type="file"]').setInputFiles(image)
    await expect.poll(() => sent).toBe(1)
    await page.getByRole('link', { name: 'Chat Directory', exact: true }).first().click()
    await page.locator('.portrait-upload').waitFor({ state: 'hidden' })
    answer.open()
    await page.waitForTimeout(800)
    expect(await page.getByText('Profile image', { exact: false }).count()).toBe(0)
  } finally {
    await at.close()
  }
}, 120_000)

it('applies no character draft once the id it chose is another pack', async () => {
  const at = await standalone()
  try {
    const { page } = at
    addPack(at.root, 'sample')
    addPack(at.root, 'example')
    const chatId = at.chat.chatId
    setSetting(at.app.storage, { level: 'chat', scope: chatId, key: 'character', value: 'sample', actor: 'fixture' })
    setChatStatus(at.app.storage, { chatId, status: 'active', actor: 'fixture' })
    await page.goto(at.settings + '#character')
    const radio = page.getByRole('radio', { name: /example$/ })
    await radio.waitFor()
    elsewhere(at).language('ms')
    await radio.click()
    const apply = page.getByRole('button', { name: 'Apply my draft', exact: true })
    await apply.waitFor()
    // The uploaded pack goes, and the bundled starter takes its id.
    rmSync(join(at.root, 'characters', 'example'), { recursive: true })
    await apply.click()
    await page.getByText('That character changed since you chose it', { exact: false }).waitFor({ timeout: 8_000 })
    expect(await apply.isDisabled()).toBe(true)
    const stored = at.app.storage.read((db) =>
      db.prepare("SELECT value FROM setting WHERE scope = ? AND key = 'character'").pluck().get(chatId)
    )
    expect(stored).toBe('"sample"')
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps a preview, and says who answers, when another session turns replies on', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    addPack(at.root, 'sample')
    await page.goto(at.settings + '#access')
    await at.choose('sample · uploaded')
    answering(at)
    await renameChat(page, 'Fixture Chat', 'Fixture Renamed')
    const notice = block.getByRole('alert')
    await notice
      .getByText('This chat turned replies on since your preview. It answers as Example (example) now.')
      .waitFor({ timeout: 8_000 })
    expect(await block.locator('dd').nth(1).textContent()).toBe('sample')
    expect(await approve.isDisabled()).toBe(true)
    expect(await block.getByRole('button', { name: /^Character, / }).isDisabled()).toBe(true)
    await notice.getByRole('button', { name: 'Dismiss', exact: true }).click()
    await block.waitFor({ state: 'hidden' })
    await page.getByRole('switch', { name: 'Replies in this chat' }).waitFor()
  } finally {
    await at.close()
  }
}, 120_000)

for (const way of ['a choice in Access', 'an activation'] as const) {
  it(`settles a character draft by ${way}`, async () => {
    const at = await standalone()
    try {
      const { page, approve } = at
      const { apply } = await conflicted(at)
      elsewhere(at).off()
      await page.getByRole('tab', { name: 'Access' }).click()
      await renameChat(page, 'Fixture Chat', 'Fixture Renamed')
      await approve.waitFor()
      await apply.waitFor()
      if (way === 'an activation') await approve.click()
      else await at.choose('sample · uploaded')
      await apply.waitFor({ state: 'hidden', timeout: 8_000 })
    } finally {
      await at.close()
    }
  }, 120_000)
}

it('calls a setting write with an unreadable answer unconfirmed, and keeps the draft', async () => {
  const at = await standalone()
  try {
    const { page } = at
    const { apply } = await conflicted(at)
    await page.route(SETTINGS, async (route) => {
      await route.fetch()
      await route.fulfill(truncated)
    })
    await apply.click()
    await page.getByText('The save result is not confirmed.', { exact: false }).first().waitFor({ timeout: 8_000 })
    expect(await page.getByText('Nothing changed.').count()).toBe(0)
    // The fresh read shows what was written, and the draft is the owner's to discard.
    await expect.poll(() => page.getByRole('radio', { name: /sample$/ }).isChecked()).toBe(true)
    expect(await apply.count()).toBe(1)

    await page.goto(at.origin + '/app/preview/chats/defaults')
    const global = page.getByRole('button', { name: /^character, / })
    await global.click()
    await page.getByRole('option').filter({ hasText: 'sample · uploaded' }).click()
    await page.getByText('The save result is not confirmed.', { exact: false }).first().waitFor({ timeout: 8_000 })
    expect(await page.getByText('Nothing changed.').count()).toBe(0)
    // The uploaded pack is named "Example"; the starter would read "Example · starter".
    await expect.poll(() => global.textContent()).toBe('Example')
  } finally {
    await at.close()
  }
}, 120_000)

it('applies no character draft to a pack that changes while the draft is applied', async () => {
  const at = await standalone()
  try {
    const { page } = at
    const { apply, character } = await conflicted(at)
    const card = join(at.root, 'characters', 'sample', 'card.yml')
    // Studio saves in another tab after the page has verified the pack, and before the write.
    await page.route(CHATS, async (route) => {
      writeFileSync(card, readFileSync(card, 'utf8') + '# edited elsewhere\n')
      await route.continue()
    })
    await apply.click()
    await page.getByText(/^That character changed since you chose it, so this draft/).waitFor({ timeout: 8_000 })
    expect(await apply.isDisabled()).toBe(true)
    expect(character()).toBe('"example"')
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps the preview when a lost answer reads back another character', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    addPack(at.root, 'sample')
    await page.goto(at.settings + '#access')
    await at.choose('example · built in')
    const chatId = at.chat.chatId
    await page.route(STATUS, async (route) => {
      setSetting(at.app.storage, { level: 'chat', scope: chatId, key: 'character', value: 'sample', actor: 'fixture' })
      setChatStatus(at.app.storage, { chatId, status: 'active', actor: 'fixture' })
      await route.abort()
    })
    await approve.click()
    const notice = block.getByRole('alert')
    await notice
      .getByText('This chat turned replies on since your preview. It answers as Example (sample) now.')
      .waitFor({ timeout: 8_000 })
    expect(await block.locator('dd').nth(1).textContent()).toBe('example')
    await notice.getByRole('button', { name: 'Dismiss', exact: true }).click()
    await block.waitFor({ state: 'hidden' })
  } finally {
    await at.close()
  }
}, 120_000)

it('calls a sender write with a lost answer unconfirmed, and reads the chat again', async () => {
  const at = await standalone()
  try {
    const { page } = at
    answering(at)
    const chatId = at.chat.chatId
    setSetting(at.app.storage, {
      level: 'chat',
      scope: chatId,
      key: 'allowedSenders',
      value: ['one'],
      actor: 'fixture'
    })
    await page.goto(at.settings + '#access')
    await page.getByRole('button', { name: 'Edit who may write', exact: true }).click()
    await page.getByRole('radio', { name: 'Allow everyone', exact: true }).check()
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    // The core commits, and the connection drops before the receipt arrives.
    await page.route(SETTINGS, async (route) => {
      await route.fetch()
      await route.abort()
    })
    await page.getByRole('button', { name: 'Confirm save', exact: true }).click()
    await page.getByText('The save result is not confirmed. Your draft is kept', { exact: false }).waitFor()
    await page.getByText('Everyone in this direct chat may write.').waitFor({ timeout: 8_000 })
    expect(await page.getByText('The core refused it.', { exact: false }).count()).toBe(0)
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps a clear that was never sent because the status could not be read', async () => {
  const at = await standalone()
  try {
    const { page } = at
    setSetting(at.app.storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'fixture' })
    const character = answering(at)
    await page.goto(at.settings + '#character')
    const clear = page.getByRole('button', { name: 'Use Defaults', exact: true })
    await clear.waitFor()
    await page.route(CHATS, (route) => route.fulfill(down))
    await clear.click()
    await page.getByText('Your draft for character: Inherit').waitFor({ timeout: 8_000 })
    // No other session changed anything.
    await page.getByRole('heading', { name: 'Unsaved Draft', exact: true }).waitFor()
    expect(character()).toBe('"example"')
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps the last good Chat Defaults when a save and its readback are cut off', async () => {
  const at = await standalone()
  try {
    const { page } = at
    addPack(at.root, 'sample')
    await page.goto(at.origin + '/app/preview/chats/defaults')
    const global = page.getByRole('button', { name: /^character, / })
    await global.click()
    await page.getByRole('option').first().waitFor()
    await page.route(SETTINGS + '**', async (route) => {
      if (route.request().method() === 'PUT') await route.fetch()
      await route.fulfill(truncated)
    })
    const reread = page.waitForResponse((res) => res.request().method() === 'GET' && res.url().includes('/settings?'))
    await page.getByRole('option').filter({ hasText: 'sample · uploaded' }).click()
    await page.getByText('The save result is not confirmed.', { exact: false }).first().waitFor({ timeout: 8_000 })
    await reread
    await page.getByText('Could not refresh. Showing the last loaded values.', { exact: false }).waitFor()
    await global.waitFor()
    await page.unroute(SETTINGS + '**')
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await page.getByText('Could not refresh.', { exact: false }).waitFor({ state: 'hidden' })
    await expect.poll(() => global.textContent()).toBe('Example')
  } finally {
    await at.close()
  }
}, 120_000)

it('applies no default character draft to a pack edited since it was chosen', async () => {
  const at = await standalone()
  try {
    const { page } = at
    addPack(at.root, 'sample')
    const stored = () =>
      at.app.storage.read((db) =>
        db.prepare("SELECT value FROM setting WHERE level = 'global' AND key = 'character'").pluck().get()
      )
    await page.goto(at.origin + '/app/preview/chats/defaults')
    const global = page.getByRole('button', { name: /^character, / })
    await global.click()
    await page.getByRole('option').first().waitFor()
    setSetting(at.app.storage, { level: 'global', scope: '', key: 'language', value: 'ms', actor: 'fixture' })
    await page.getByRole('option').filter({ hasText: 'sample · uploaded' }).click()
    await page.getByRole('button', { name: 'Reload to compare', exact: true }).click()
    const card = join(at.root, 'characters', 'sample', 'card.yml')
    writeFileSync(card, readFileSync(card, 'utf8') + '# edited elsewhere\n')
    await page.getByRole('button', { name: 'Apply my draft', exact: true }).click()
    await page.getByText('That character changed since you chose it', { exact: false }).waitFor({ timeout: 8_000 })
    expect(await page.getByRole('button', { name: 'Apply my draft', exact: true }).isDisabled()).toBe(true)
    expect(stored()).toBeUndefined()
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps the preview when a lost answer reads back the same id at another revision', async () => {
  const at = await standalone()
  try {
    const { page, block, approve } = at
    addPack(at.root, 'sample')
    await page.goto(at.settings + '#access')
    await at.choose('sample · uploaded')
    const chatId = at.chat.chatId
    const card = join(at.root, 'characters', 'sample', 'card.yml')
    await page.route(STATUS, async (route) => {
      writeFileSync(card, readFileSync(card, 'utf8') + '# edited elsewhere\n')
      setSetting(at.app.storage, { level: 'chat', scope: chatId, key: 'character', value: 'sample', actor: 'fixture' })
      setChatStatus(at.app.storage, { chatId, status: 'active', actor: 'fixture' })
      await route.abort()
    })
    await approve.click()
    await block
      .getByRole('alert')
      .getByText('This chat turned replies on since your preview. It answers as Example (sample) now.')
      .waitFor({ timeout: 8_000 })
  } finally {
    await at.close()
  }
}, 120_000)

it('counts a lost assignment as not confirmed, and keeps the rows when the reread is cut off', async () => {
  const at = await standalone()
  try {
    const { page } = at
    await page.goto(at.origin + '/app/preview/chats')
    await page.getByRole('checkbox', { name: 'Select Fixture Chat', exact: true }).check()
    await page.getByRole('button', { name: 'Assign Persona', exact: true }).click()
    await page.getByRole('combobox', { name: 'Persona to assign' }).click()
    await page.getByRole('option', { name: STARTER, exact: true }).click()
    await page.route(SETTINGS, async (route) => {
      await route.fetch()
      await route.abort()
    })
    await page.route(CHATS, (route) => route.fulfill(truncated))
    await page.getByRole('button', { name: 'Confirm Assign Persona', exact: true }).click()
    await page.getByText('Assign Persona: 0 succeeded, 1 not confirmed', { exact: false }).waitFor()
    expect(await page.getByRole('checkbox', { name: 'Select Fixture Chat', exact: true }).isChecked()).toBe(true)
    await page.unroute(CHATS)
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await page.getByText('Could not reload persona assignments.', { exact: false }).waitFor({ state: 'hidden' })
  } finally {
    await at.close()
  }
}, 120_000)

it('lets the sender editor follow its draft applied from the page', async () => {
  const at = await standalone()
  try {
    const { page } = at
    answering(at)
    const chatId = at.chat.chatId
    setSetting(at.app.storage, {
      level: 'chat',
      scope: chatId,
      key: 'allowedSenders',
      value: ['one'],
      actor: 'fixture'
    })
    await page.goto(at.settings + '#access')
    await page.getByRole('button', { name: 'Edit who may write', exact: true }).click()
    await page.getByRole('radio', { name: 'Allow everyone', exact: true }).check()
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    elsewhere(at).language('ms')
    await page.getByRole('button', { name: 'Confirm save', exact: true }).click()
    const refused = page.getByText('The core refused it.', { exact: false })
    await refused.waitFor()
    await page.getByRole('button', { name: 'Reload to compare', exact: true }).click()
    await page.getByRole('button', { name: 'Apply my draft', exact: true }).click()
    await refused.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: 'Edit who may write', exact: true }).waitFor()
    await page.getByText('Everyone in this direct chat may write.').waitFor()
  } finally {
    await at.close()
  }
}, 120_000)

/** Opens the Character picker while the characters read of a Reload is still held. */
async function pickerWithHeldReload(at: Fixture) {
  const { page, block } = at
  await page.goto(at.settings + '#access')
  await block.getByRole('button', { name: /^Character, / }).waitFor()
  await page.route(CHATS, (route) => route.fulfill(down))
  await renameChatOnly(page, 'Fixture Chat', 'Fixture Renamed')
  await block.getByText('could not refresh', { exact: false }).waitFor()
  await page.unroute(CHATS)
  const held = gate()
  await page.route('**/owner-api/core/characters', async (route) => {
    await held.opened
    await route.continue()
  })
  await block.getByRole('button', { name: 'Reload', exact: true }).click()
  await block.getByRole('button', { name: /^Character, / }).click()
  return held
}

it('clears the filter when a reload leaves too few options for the search field', async () => {
  const at = await standalone()
  try {
    const { page } = at
    for (let i = 0; i < 9; i++) addPack(at.root, 'pack' + i)
    const held = await pickerWithHeldReload(at)
    const filter = page.getByLabel('filter the list')
    await filter.fill('pack8')
    await expect.poll(() => page.getByRole('option').count()).toBe(1)
    for (let i = 3; i < 9; i++) rmSync(join(at.root, 'characters', 'pack' + i), { recursive: true })
    held.open()
    await filter.waitFor({ state: 'hidden' })
    await expect.poll(() => page.getByRole('option').count(), { timeout: 8_000 }).toBe(4)
  } finally {
    await at.close()
  }
}, 120_000)

it('keeps the hovered option listed when a reload inserts options before the cut', async () => {
  const at = await standalone()
  try {
    const { page } = at
    for (let i = 0; i < 49; i++) addPack(at.root, 'pack' + String(i).padStart(2, '0'))
    const held = await pickerWithHeldReload(at)
    const hovered = page.getByRole('option').filter({ hasText: 'pack47 · ' })
    await hovered.hover()
    await expect.poll(() => hovered.getAttribute('data-active')).toBe('true')
    addPack(at.root, 'aaa')
    addPack(at.root, 'aab')
    held.open()
    await page.getByRole('option').filter({ hasText: 'aab · ' }).waitFor()
    expect(await hovered.count()).toBe(1)
    expect(await hovered.getAttribute('data-active')).toBe('true')
  } finally {
    await at.close()
  }
}, 120_000)

it('refuses a direct choice on an active chat once the chosen pack changed', async () => {
  const at = await standalone()
  try {
    const { page } = at
    addPack(at.root, 'sample')
    const character = answering(at)
    await page.goto(at.settings + '#character')
    const radio = page.getByRole('radio', { name: /sample$/ })
    await radio.waitFor()
    const card = join(at.root, 'characters', 'sample', 'card.yml')
    writeFileSync(card, readFileSync(card, 'utf8') + '# edited elsewhere\n')
    await radio.click()
    await page.getByText('That character changed since you chose it', { exact: false }).waitFor({ timeout: 8_000 })
    expect(character()).toBe('"example"')
  } finally {
    await at.close()
  }
}, 120_000)

it('writes no character for a chat that a fresh read no longer lists', async () => {
  const at = await standalone()
  try {
    const { page } = at
    addPack(at.root, 'sample')
    const character = answering(at)
    await page.goto(at.settings + '#character')
    const radio = page.getByRole('radio', { name: /sample$/ })
    await radio.waitFor()
    await page.route(CHATS, (route) => route.fulfill({ status: 200, json: { chats: [] } }))
    await radio.click()
    await page.getByText('That chat is no longer listed, so nothing was changed.').waitFor({ timeout: 8_000 })
    expect(character()).toBe('"example"')
  } finally {
    await at.close()
  }
}, 120_000)

for (const action of ['Assign Persona', 'Activate'] as const)
  it(`counts a bulk ${action} with an unreadable answer as not confirmed`, async () => {
    const at = await standalone()
    try {
      const { page } = at
      setSetting(at.app.storage, { level: 'global', scope: '', key: 'character', value: 'example', actor: 'fixture' })
      await page.goto(at.origin + '/app/preview/chats')
      const row = page.getByRole('checkbox', { name: 'Select Fixture Chat', exact: true })
      await row.check()
      // Assign Persona is the island's own button. Activate is in the review of the selection.
      await page.getByRole('button', { name: action === 'Activate' ? 'Review' : action, exact: true }).click()
      if (action === 'Activate') await page.getByRole('dialog').getByRole('button', { name: action }).click()
      else {
        await page.getByRole('combobox', { name: 'Persona to assign' }).click()
        await page.getByRole('option', { name: STARTER, exact: true }).click()
      }
      await page.route(action === 'Activate' ? STATUS : SETTINGS, async (route) => {
        await route.fetch()
        await route.fulfill(truncated)
      })
      await page.getByRole('button', { name: 'Confirm ' + action, exact: true }).click()
      await page.getByText(action + ': 0 succeeded, 1 not confirmed', { exact: false }).waitFor({ timeout: 8_000 })
      expect(await row.isChecked()).toBe(true)
    } finally {
      await at.close()
    }
  }, 120_000)
