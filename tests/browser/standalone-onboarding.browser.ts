import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { AxeBuilder } from '@axe-core/playwright'
import { chromium } from 'playwright'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { type App, createApp } from '../../src/app.js'
import { createStandaloneModelStore } from '../../src/config/standalone-models.js'
import { createLogger } from '../../src/records/logger.js'
import { queueModel } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

it('walks standalone setup, saves private credentials and verifies activation after a restart', async () => {
  const root = tmpDir('aira-browser-standalone-')
  const restart = vi.fn()
  const model = queueModel([])
  const apps: App[] = []
  async function boot(port = 0) {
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
      onActivationRequested: restart,
      logger: createLogger({ level: 'error', module: 'test', sink: () => undefined })
    })
    apps.push(app)
    const gateway = await app.listen(0, '127.0.0.1')
    const site = await app.listenSite(port, '127.0.0.1')
    app.completeStartup()
    return { app, port: site.port, gatewayPort: gateway.port }
  }
  const cold = await boot()
  const origin = `http://127.0.0.1:${cold.port}`
  const token = readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim()
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    async function capture(name: string) {
      const folder = process.env.AIRA_DASHBOARD_EVIDENCE_DIR
      if (!folder) return
      await mkdir(folder, { recursive: true })
      await page.screenshot({ path: resolve(folder, name + '.png'), animations: 'disabled' })
    }
    async function choose(provider: string) {
      await page.locator('#standalone-main-provider').click()
      await page.getByRole('option', { name: provider, exact: true }).click()
    }
    const hostRequests: string[] = []
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname.startsWith('/owner-api/') && !url.pathname.startsWith('/owner-api/core/')) {
        hostRequests.push(url.pathname)
        return route.abort()
      }
      return route.continue()
    })
    await page.goto(origin + '/app/preview/overview')
    await page.getByPlaceholder('owner token').fill(token)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByText('Configure the Main Model', { exact: true }).waitFor()
    await capture('standalone-setup')
    await page.goto(origin + '/app/preview/system/health')
    await page.getByText('aira attach-hermes --profile default --dry-run', { exact: true }).waitFor()
    await page.goto(origin + '/app/preview/overview')
    await page.getByRole('link', { name: 'Host Settings', exact: true }).click()
    const secret = 'synthetic-onboarding-key-canary'
    const mediaSecret = 'synthetic-onboarding-media-canary'
    await choose('OpenAI-Compatible')
    await page.locator('#standalone-main-model').fill('fixture-model')
    await page.locator('#standalone-main-base').fill('http://127.0.0.1:12345/v1')
    const images = page.getByRole('switch', { name: 'Send images to the main model' })
    expect(await images.getAttribute('aria-checked')).toBe('false')
    await images.click()
    expect(await images.getAttribute('aria-checked')).toBe('true')
    await page.locator('#standalone-main-model').fill('another-model')
    expect(await images.getAttribute('aria-checked')).toBe('false')
    await page.locator('#standalone-main-model').fill('fixture-model')
    await images.click()
    await page.locator('#standalone-main-key').fill(secret)
    await page.getByRole('switch', { name: 'Use a media model' }).click()
    await page.locator('#standalone-media-model').fill('fixture-gemini-model')
    await page.locator('#standalone-media-key').fill(mediaSecret)
    await page.getByRole('button', { name: 'Save revision' }).click()
    await page.getByText('Saved, waiting to apply', { exact: true }).waitFor()
    expect(await page.locator('#standalone-main-key').inputValue()).toBe('')
    expect(await page.locator('#standalone-media-key').inputValue()).toBe('')
    expect(await page.content()).not.toContain(secret)
    expect(await page.content()).not.toContain(mediaSecret)
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(secret)
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(mediaSecret)
    await page.getByRole('button', { name: 'Apply saved revision' }).click()
    await expect.poll(() => restart.mock.calls.length).toBe(1)
    await cold.app.close()
    const applied = await boot(cold.port)
    await page.getByText('Running the saved revision.').waitFor()
    expect(await page.getByText('gemini · fixture-gemini-model · key saved', { exact: true }).count()).toBe(2)
    expect(await images.getAttribute('aria-checked')).toBe('true')
    expect(
      await page.getByText('openai-compatible · fixture-model · key saved · images on', { exact: true }).count()
    ).toBe(2)
    await capture('standalone-models')
    expect(model.requests).toHaveLength(0)
    await page.setViewportSize({ width: 320, height: 704 })
    expect(await page.locator('html').evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(320)
    const audit = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    expect(audit.violations.map((row) => row.id)).toEqual([])
    const modelField = page.locator('#standalone-main-model')
    await modelField.fill('edited-model')
    expect(await images.getAttribute('aria-checked')).toBe('false')
    await modelField.fill('fixture-model')
    expect(await images.getAttribute('aria-checked')).toBe('true')
    await choose('Anthropic')
    expect(await images.getAttribute('aria-checked')).toBe('true')
    await images.click()
    await page.getByRole('switch', { name: 'Keep the saved key for the new endpoint', exact: true }).click()
    await page.getByRole('button', { name: 'Save revision' }).click()
    await page.getByText('anthropic · fixture-model · key saved · images off', { exact: true }).waitFor()
    await modelField.fill('edited-model')
    expect(await images.getAttribute('aria-checked')).toBe('true')
    await modelField.fill('fixture-model')
    expect(await images.getAttribute('aria-checked')).toBe('false')
    await modelField.fill('edited-model')
    await page.getByRole('button', { name: 'Save revision' }).click()
    await page.getByText('anthropic · edited-model · key saved', { exact: true }).waitFor()
    await page.getByRole('switch', { name: 'Remove the saved media key on save' }).click()
    await page.getByRole('button', { name: 'Save revision' }).click()
    await page.getByText('gemini · fixture-gemini-model · no key', { exact: true }).waitFor()
    expect(await images.getAttribute('aria-checked')).toBe('false')
    await page.getByRole('switch', { name: 'Use a media model' }).click()
    await page.getByRole('button', { name: 'Save revision' }).click()
    await page.getByText('gemini · fixture-gemini-model · no key', { exact: true }).waitFor({ state: 'hidden' })
    expect(await images.getAttribute('aria-checked')).toBe('false')
    await page.goto(origin + '/app/preview/markets')
    await page.getByText(/capability_unavailable/).waitFor()
    await page.goto(origin + '/app/preview/characters')
    await page.getByText('Example · starter', { exact: true }).first().waitFor()
    await page.goto(origin + '/app/preview/chats/defaults')
    await page.getByText(/Standalone supports text replies only/).waitFor()
    expect(await page.getByText('Send a sticker with replies', { exact: true }).count()).toBe(0)
    expect(await page.getByRole('switch', { name: 'Reports' }).count()).toBe(0)
    const photos = page.getByRole('switch', { name: /^Send Web Photos\b/ })
    expect(await photos.count()).toBe(0)

    // Synthetic negotiation changes only the authenticated capability. No WhatsApp account or send is used.
    const gatewayToken = readFileSync(join(root, 'standalone', 'gateway.token'), 'utf8').trim()
    const gatewayPost = (path: string, body: unknown) =>
      fetch(`http://127.0.0.1:${applied.gatewayPort}/v2/aira/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    const attach = (capabilities: string[]) =>
      gatewayPost('attach-check', {
        schemaVersion: 2,
        adapterVersion: 'hermes-v0.23.4',
        profile: 'fixture',
        action: 'connect',
        capabilities,
        deadlineMs: Date.now() + 10_000
      })
    const documentRoute = await attach(['text', 'document'])
    expect(documentRoute.status).toBe(200)
    const routeId = z.object({ hermes: z.object({ routeId: z.uuid() }) }).parse(await documentRoute.json())
      .hermes.routeId
    await page.reload()
    await page.getByText(/Standalone supports text and report documents/).waitFor()
    await page.getByRole('switch', { name: 'Reports' }).waitFor()
    expect(await page.getByRole('switch', { name: 'Media watching' }).count()).toBe(0)
    await capture('standalone-report-defaults')
    await gatewayPost('turn', {
      schemaVersion: 2,
      routeId,
      profile: 'fixture',
      platform: 'whatsapp',
      kind: 'dm',
      chat: 'fixture-browser',
      sender: 'fixture-browser',
      mid: 'fixture-pending',
      text: 'hello'
    })
    const chatResponse = await fetch(origin + '/owner-api/core/chats', { headers: { 'x-tolongai-token': token } })
    const chats = z.object({ chats: z.array(z.object({ chatId: z.string() })) }).parse(await chatResponse.json()).chats
    expect(chats).toHaveLength(1)
    await page.goto(origin + '/app/preview/chats/' + chats[0]!.chatId + '/settings#features')
    await page.getByRole('switch', { name: 'Reports' }).waitFor()
    expect(await page.getByRole('switch', { name: 'Media watching' }).count()).toBe(0)
    expect(
      (await attach(['text', 'document', 'receive-image', 'receive-audio', 'receive-video', 'receive-pdf'])).status
    ).toBe(200)
    await page.reload()
    await page.getByRole('switch', { name: 'Media watching' }).waitFor()
    expect(await page.getByRole('switch', { name: 'Reminders' }).count()).toBe(0)
    expect(await photos.count()).toBe(0)
    expect(
      (
        await attach([
          'text',
          'document',
          'receive-image',
          'receive-audio',
          'receive-video',
          'receive-pdf',
          'scheduler'
        ])
      ).status
    ).toBe(200)
    await page.reload()
    await page.getByRole('switch', { name: 'Reminders' }).waitFor()
    expect((await attach(['text'])).status).toBe(200)
    await page.reload()
    await page.getByRole('switch', { name: 'Reports' }).waitFor({ state: 'hidden' })
    await page.getByRole('switch', { name: 'Media watching' }).waitFor({ state: 'hidden' })
    await page.getByRole('switch', { name: 'Reminders' }).waitFor({ state: 'hidden' })

    // Exercise the protected health contract independently of the photo transport's app wiring.
    const healthPath = '/owner-api/core/health'
    const health = await fetch(origin + healthPath, { headers: { 'x-tolongai-token': token } })
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ capabilities: { outboundPhotos: false } })
    let outboundPhotos: boolean | undefined
    await page.route('**' + healthPath, async (route) => {
      const response = await route.fetch()
      expect(response.status()).toBe(200)
      const body = await response.json()
      body.capabilities.reportDocuments = true
      body.capabilities.inboundMedia = outboundPhotos !== true
      if (outboundPhotos === undefined) delete body.capabilities.outboundPhotos
      else body.capabilities.outboundPhotos = outboundPhotos
      await route.fulfill({ response, json: body })
    })
    const featuresUrl = page.url()
    const defaultsUrl = origin + '/app/preview/chats/defaults'
    for (const url of [featuresUrl, defaultsUrl]) {
      for (const capability of [undefined, false, true]) {
        outboundPhotos = capability
        if (page.url() === url) await page.reload()
        else await page.goto(url)
        await page.getByRole('switch', { name: 'Reports' }).waitFor()
        await photos.waitFor({ state: capability === true ? 'visible' : 'hidden' })
        expect(await page.getByRole('switch', { name: 'Media watching' }).count()).toBe(capability === true ? 0 : 1)
        expect(await page.getByRole('switch', { name: /^Image identification\b/ }).count()).toBe(0)
        expect(await page.getByRole('switch', { name: /^Post media\b/ }).count()).toBe(0)
      }
    }
    await page.goto(featuresUrl)
    await photos.waitFor()
    const photoHeader = page.getByText('Send Web Photos', { exact: true }).first().locator('xpath=..')
    const clearPhoto = photoHeader.getByRole('button', { name: 'Use Defaults', exact: true })
    expect(await photos.getAttribute('aria-checked')).toBe('true')
    await photos.click()
    await clearPhoto.waitFor()
    outboundPhotos = false
    await page.evaluate("window.dispatchEvent(new Event('focus'))")
    await photos.waitFor({ state: 'hidden' })
    outboundPhotos = true
    await page.evaluate("window.dispatchEvent(new Event('focus'))")
    await clearPhoto.waitFor()
    expect(await photos.getAttribute('aria-checked')).toBe('false')
    await clearPhoto.click()
    await clearPhoto.waitFor({ state: 'hidden' })
    expect(await photos.getAttribute('aria-checked')).toBe('true')
    await page.unroute('**' + healthPath)

    // Emulate the exact older readback shape; the new UI must omit media on writes.
    let oldCoreWrites = 0
    await page.route('**/owner-api/core/standalone-config', async (route) => {
      if (route.request().method() === 'PUT') {
        expect(route.request().postDataJSON()).not.toHaveProperty('media')
        oldCoreWrites++
      }
      const response = await route.fetch()
      const body = await response.json()
      delete body.optionalRoles
      if (body.saved) delete body.saved.media
      if (body.applied) delete body.applied.media
      await route.fulfill({ response, json: body })
    })
    // Use the existing navigation destination, not a new view.
    await page.setViewportSize({ width: 1440, height: 810 })
    await page.goto(origin + '/app/preview/overview')
    await page.getByRole('link', { name: 'System', exact: true }).click()
    await page.getByRole('link', { name: 'Host Settings', exact: true }).first().click()
    await page.locator('#standalone-main-model').waitFor()
    expect(await page.getByRole('switch', { name: 'Use a media model' }).count()).toBe(0)
    await page.locator('#standalone-main-effort').fill('low')
    await page.getByRole('button', { name: 'Save revision' }).click()
    await expect.poll(() => oldCoreWrites).toBe(1)
    await page.getByRole('button', { name: 'Save revision' }).waitFor()
    expect(model.requests).toHaveLength(0)
    expect(hostRequests).toEqual([])
    await applied.app.close()
  } finally {
    await browser.close()
    for (const app of apps) await app.close()
  }
}, 120_000)

it('keeps the shared Overview and one setup strip from first run until the owner confirms a reply', async () => {
  const root = tmpDir('aira-browser-overview-')
  const config = testConfig((value) => {
    value.storage.path = root
    value.storage.minFreeMb = 2
    value.storage.criticalFreeMb = 1
    value.gateway.hostDataDir = root
    value.memory.enabled = 'off'
    value.turn.batchMs = 20
  })
  const model = queueModel([{ text: 'fixture reply alpha' }])
  let app: App | undefined
  let sitePort = 0
  let gatewayPort = 0
  async function restart() {
    await app?.close()
    app = await createApp({
      config,
      env: { AIRA_INSTALL_MODE: 'standalone' },
      siteDir: resolve('site/dist'),
      clients: { main: model },
      logger: createLogger({ level: 'error', module: 'test', sink: () => undefined })
    })
    gatewayPort = (await app.listen(0, '127.0.0.1')).port
    sitePort = (await app.listenSite(sitePort, '127.0.0.1')).port
    app.completeStartup()
  }
  await restart()
  const origin = `http://127.0.0.1:${sitePort}`
  const token = readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim()
  const gatewayToken = readFileSync(join(root, 'standalone', 'gateway.token'), 'utf8').trim()
  async function send(path: string, body: unknown) {
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/aira/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    expect(response.status).toBe(200)
  }
  const turn = (mid: string) =>
    send('turn', {
      schemaVersion: 1,
      profile: 'fixture',
      platform: 'whatsapp',
      kind: 'dm',
      chat: 'fixture-overview',
      sender: 'fixture-overview',
      mid,
      text: 'hello'
    })
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    const hostRequests: string[] = []
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      const host = url.pathname.startsWith('/owner-api/') && !url.pathname.startsWith('/owner-api/core/')
      if (host || url.pathname.startsWith('/api/')) {
        hostRequests.push(url.pathname)
        return route.abort()
      }
      return route.continue()
    })
    async function capture(name: string) {
      const folder = process.env.AIRA_DASHBOARD_EVIDENCE_DIR
      if (!folder) return
      await mkdir(folder, { recursive: true })
      await page.screenshot({ path: resolve(folder, name + '.png'), animations: 'disabled' })
    }
    const strip = page.getByRole('region', { name: 'Setup', exact: true })
    const board = page.locator('.operations-board')
    const refocus = () => page.evaluate("window.dispatchEvent(new Event('focus'))")
    async function step(done: number, action: string) {
      await strip.getByText(`${done} of 5 Steps Done`, { exact: true }).waitFor()
      await strip.getByText(action, { exact: true }).waitFor()
    }
    const cardTitles = () => board.locator('h2').allTextContents()
    const order = ['Service Health', 'Chats', 'Routines', 'Library', 'Activity']

    await page.goto(origin + '/app/preview/overview')
    await page.getByPlaceholder('owner token').fill(token)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await step(0, 'Configure the Main Model')
    await strip.getByRole('link', { name: 'Host Settings', exact: true }).waitFor()
    await page.getByRole('heading', { level: 1, name: 'Overview', exact: true }).waitFor()
    await board.getByRole('heading', { level: 2, name: 'Service Health', exact: true }).waitFor()
    expect(await cardTitles()).toEqual(order)
    await board.getByText('No Host Scheduler on This Installation', { exact: true }).waitFor()
    await board.getByText('No Host Library on This Installation', { exact: true }).waitFor()
    await board.getByText('No Chats Yet', { exact: true }).waitFor()
    await expect.poll(() => board.locator('.unit-matrix li').count()).toBe(3)
    expect(await page.locator('aside nav a').allTextContents()).toEqual([
      'Overview',
      'Chats',
      'Character Studio',
      'Library',
      'Automations',
      'Markets',
      'System'
    ])

    const store = createStandaloneModelStore(root, config)
    const saved = store.save({
      expectedRevision: null,
      main: {
        provider: 'openai-compatible',
        model: 'fixture-model',
        baseUrl: 'http://127.0.0.1:12345/v1',
        effort: '',
        deepEffort: '',
        usdPerMTokIn: 0,
        usdPerMTokOut: 0,
        usdPerMTokCached: 0,
        apiKey: 'synthetic-overview-key'
      },
      fallback: null
    })
    store.requestActivation({ expectedRevision: saved.savedRevision })
    await restart()
    await page.reload()
    await step(1, 'Connect WhatsApp')
    await strip.getByRole('link', { name: 'Service Health', exact: true }).click()
    await page.getByRole('heading', { name: 'Setup Progress', exact: true }).waitFor()
    for (const [text, link, href] of [
      ['Reply Model: Done', 'Host Settings', 'system/settings'],
      ['WhatsApp Route: Not Done', 'Service Health', 'system/health'],
      ['Chat with a Character: Not Done', 'Chats', 'chats'],
      ['First Reply: Not Done', 'Chats', 'chats']
    ]) {
      const item = page.getByRole('listitem').filter({ hasText: text })
      await item.waitFor()
      const resume = item.getByRole('link', { name: link, exact: true })
      expect(await resume.getAttribute('href')).toBe('/app/preview/' + href)
    }
    await page.getByRole('listitem').filter({ hasText: 'Reply Received: Not Done' }).waitFor()
    await page.getByText('Connect WhatsApp', { exact: true }).waitFor()
    await page.getByText('aira attach-hermes --profile default --apply', { exact: true }).waitFor()
    await capture('standalone-health')

    await send('attach-check', {
      schemaVersion: 1,
      adapterVersion: 'hermes-v0.23.4',
      profile: 'fixture',
      action: 'connect'
    })
    await turn('m1')
    await refocus()
    // The profile is a dynamic value: it keeps its own spelling.
    await page.getByRole('definition').getByText('fixture', { exact: true }).waitFor()
    await page.goto(origin + '/app/preview/overview')
    await step(2, 'Enable a Chat with a Character')
    await strip.getByRole('link', { name: 'Chats', exact: true }).waitFor()

    // Service Health resumes the same step.
    await page.goto(origin + '/app/preview/system/health')
    const progress = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Setup Progress' }) })
    await progress.getByText('Enable a Chat with a Character', { exact: true }).waitFor()
    expect(await progress.getByRole('link', { name: 'Chats', exact: true }).last().getAttribute('href')).toBe(
      '/app/preview/chats'
    )
    // The owner follows the words of the page, on an installation that has only the example pack.
    const words = progress.locator('p').filter({ hasText: 'To let AIRA answer in a chat' })
    expect(await words.textContent()).toBe(
      'To let AIRA answer in a chat, open the chat in Chats and go to Access. ' +
        'Choose its character (Example on a new installation), check the preview and press Turn replies on.'
    )
    await words.getByRole('link', { name: 'Chats', exact: true }).click()
    await page.locator('tbody').getByRole('link').first().click()
    await page.getByRole('tab', { name: 'Access', exact: true }).click()
    const block = page.getByRole('region', { name: 'Activate with a Character' })
    await block.getByRole('button', { name: /^Character, / }).click()
    await page.getByRole('option').filter({ hasText: 'Example · starter' }).click()
    await block.getByRole('button', { name: 'Turn replies on', exact: true }).click()
    // The block leaves once a read confirms that the chat is active.
    await block.waitFor({ state: 'detached' })
    await page.goto(origin + '/app/preview/overview')
    await step(3, 'Send a Message in the Enabled Chat')

    // A simulated reply. No WhatsApp account or send is used.
    await turn('m2')
    await refocus()
    await step(4, 'Check That the Generated Reply Arrived on WhatsApp')
    await restart()
    await page.reload()
    await step(4, 'Check That the Generated Reply Arrived on WhatsApp')
    await board.getByText('3 of 3 Online', { exact: true }).waitFor()

    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => localStorage.setItem('tolongai-theme', value), theme)
      for (const [width, height] of [
        [1440, 810],
        [396, 704],
        [320, 704]
      ] as const) {
        await page.setViewportSize({ width, height })
        await page.reload()
        await step(4, 'Check That the Generated Reply Arrived on WhatsApp')
        await board.getByText('3 of 3 Online', { exact: true }).waitFor()
        expect(await page.locator('html').evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(width)
        for (const part of [strip, ...(await strip.locator('*').all())]) {
          expect(await part.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
          const box = (await part.boundingBox())!
          expect(box.x).toBeGreaterThanOrEqual(0)
          expect(box.x + box.width).toBeLessThanOrEqual(width)
        }
        await capture(`standalone-overview-${theme}-${width}`)
      }
      const audit = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze()
      expect(audit.violations.map((row) => row.id)).toEqual([])
    }

    // A narrow pane beside the open navigation: no link covers the words of its step.
    await page.setViewportSize({ width: 768, height: 810 })
    await page.goto(origin + '/app/preview/system/health')
    await page.locator('.setup-steps > [aria-current="step"]').waitFor()
    const covered = await page.evaluate(`[...document.querySelectorAll('.setup-steps > li')].filter((step) => {
      const link = step.querySelector(':scope > a')?.getBoundingClientRect()
      const words = document.createRange()
      words.selectNodeContents(step.children[1])
      return link && [...words.getClientRects()].some(
        (line) => line.right > link.left && line.left < link.right && line.bottom > link.top && line.top < link.bottom
      )
    }).length`)
    expect(covered).toBe(0)
    await page.goto(origin + '/app/preview/overview')
    await step(4, 'Check That the Generated Reply Arrived on WhatsApp')
    await page.setViewportSize({ width: 1440, height: 810 })

    // A silent setup route and a silent core: each says so and offers Retry without hiding the cards.
    const silent = /\/owner-api\/core\/(setup|health|chats|activity)$/
    await page.route(silent, (route) => route.abort())
    await page.reload()
    await strip.getByText('Setup Progress Unavailable', { exact: true }).waitFor()
    await board.getByText('Chats Unavailable', { exact: true }).waitFor()
    await board.getByText('Traffic Unavailable', { exact: true }).waitFor()
    await expect.poll(() => board.getByRole('button', { name: 'Retry' }).count()).toBe(3)
    expect(await board.locator('a button').count()).toBe(0)
    expect(await cardTitles()).toEqual(order)
    await capture('standalone-overview-offline')
    await page.unroute(silent)
    await board.getByRole('button', { name: 'Retry' }).first().click()
    await board.getByText('3 of 3 Online', { exact: true }).waitFor()
    // One Retry repeats every reading, also that of the strip. Each card changes when its own answer arrives.
    await expect.poll(() => board.getByRole('button', { name: 'Retry' }).count()).toBe(0)
    await step(4, 'Check That the Generated Reply Arrived on WhatsApp')

    const refused = '**/owner-api/core/health'
    await page.route(refused, (route) => route.fulfill({ status: 403, json: { error: 'origin_refused' } }))
    await page.reload()
    await board.getByText('The Core Refused This Address', { exact: true }).waitFor()
    expect(await board.getByText('The Core Refused the Owner Token', { exact: true }).count()).toBe(0)
    await page.unroute(refused)
    await page.reload()

    await strip.getByRole('button', { name: 'I received the reply', exact: true }).click()
    await strip.waitFor({ state: 'hidden' })
    await restart()
    await page.reload()
    // The completed setup is drawn, so an absent strip is what the core said and not a wait.
    await page.locator('[data-setup="complete"]').waitFor({ state: 'attached' })
    await board.getByText('3 of 3 Online', { exact: true }).waitFor()
    expect(await strip.count()).toBe(0)
    expect(await cardTitles()).toEqual(order)
    await capture('standalone-overview-complete')

    await board.getByRole('link', { name: /Library/ }).click()
    await page.getByText(/Library is not available on this standalone installation/).waitFor()
    for (const [path, label] of [
      ['automations/routines', 'Automations'],
      ['library', 'Library'],
      ['markets', 'Markets']
    ]) {
      await page.goto(origin + '/app/preview/' + path)
      await page.getByText(new RegExp(label + ' is not available on this standalone installation')).waitFor()
    }
    expect(hostRequests).toEqual([])
  } finally {
    await browser.close()
    await app?.close()
  }
}, 120_000)
