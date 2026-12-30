import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium, type Page } from 'playwright'
import { expect } from 'playwright/test'
import { it } from 'vitest'
import { createApp } from '../../src/app.js'
import { createLogger } from '../../src/records/logger.js'
import { ensureChat, setChatLabel, setChatStatus } from '../../src/settings/chats.js'
import { queueModel } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

/** The health answer is the real core's. Only the two Agents fields change, as docs/trd/agents.md defines them. */
interface Agents {
  health: 'held' | 'missing' | 'off' | 'old' | 'failed'
}

const person = {
  subjectId: 's_fixture',
  name: 'Fixture Person',
  allowed: false,
  conflicted: false,
  connections: 0,
  machines: 0,
  apps: 0,
  lastUsedAt: null,
  request: { state: 'pending', at: '2026-12-30T10:00:00.000Z' }
}
const list = {
  status: {
    listener: true,
    publicUrl: 'https://agents.example.invalid',
    adapterSeenAt: null,
    capabilities: { send: true, mentions: false, groups: false, resolveLid: true },
    packsMissingLines: []
  },
  people: [person]
}

async function withDashboard(
  run: (page: Page, agents: Agents, calls: string[], chat: string, group: string) => Promise<void>
) {
  const root = tmpDir('aira-browser-agents-')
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
  const origin = `http://127.0.0.1:${(await app.listenSite(0, '127.0.0.1')).port}`
  app.completeStartup()
  const add = (waId: string, type: 'dm' | 'group', label: string) => {
    const { chatId } = ensureChat(app.storage, { waId, type })
    setChatLabel(app.storage, { chatId, label, actor: 'fixture' })
    setChatStatus(app.storage, { chatId, status: 'active', actor: 'fixture' })
    return chatId
  }
  const dm = add('fixture-agents-dm', 'dm', 'Fixture Direct')
  const group = add('fixture-agents-group', 'group', 'Fixture Group')
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    const agents: Agents = { health: 'held' }
    const calls: string[] = []
    await page.route('**/owner-api/core/health', async (route) => {
      if (agents.health === 'failed') return route.fulfill({ status: 503, json: { error: 'unavailable' } })
      const response = await route.fetch()
      if (!response.ok()) return route.fulfill({ response })
      const { agentsReason: _, ...health } = await response.json()
      const { agents: __, ...capabilities } = health.capabilities
      const held = agents.health === 'held'
      return route.fulfill({
        response,
        json: {
          ...health,
          capabilities: agents.health === 'old' ? capabilities : { ...capabilities, agents: held },
          ...(agents.health === 'missing' ? { agentsReason: 'agents_transport_missing' } : {})
        }
      })
    })
    await page.route('**/owner-api/core/agents', (route) => {
      calls.push(route.request().method())
      return route.fulfill({ json: list })
    })
    await page.goto(origin + '/app/preview/overview')
    await page
      .getByPlaceholder('owner token')
      .fill(readFileSync(join(root, 'standalone', 'owner.token'), 'utf8').trim())
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByRole('link', { name: 'Host Settings', exact: true }).waitFor()
    await run(
      page,
      agents,
      calls,
      `${origin}/app/preview/chats/${dm}/settings`,
      `${origin}/app/preview/chats/${group}/settings`
    )
  } finally {
    await browser.close()
    await app.close()
  }
}
const at = (page: Page, path: string) => new URL('/app/preview/' + path, page.url()).href
const focus = (page: Page) => page.evaluate("void window.dispatchEvent(new Event('focus'))")

it('shows the Agents tab and page on a standalone installation that holds the capability', async () => {
  await withDashboard(async (page, agents, calls) => {
    await page.goto(at(page, 'automations/routines'))
    await page.getByRole('link', { name: 'Agents (1)', exact: true }).click()
    await expect(page.getByRole('table', { name: 'Agent access' })).toContainText('Fixture Person')
    expect(calls.length).toBeGreaterThan(0)

    // One failed look at health proves nothing about Agents, so the page stays.
    agents.health = 'failed'
    const failed = page.waitForResponse((r) => r.url().endsWith('/core/health') && r.status() === 503)
    await focus(page)
    await failed
    await expect(page.getByRole('table', { name: 'Agent access' })).toBeVisible()

    // The capability went, for example because the profile was detached.
    agents.health = 'missing'
    await focus(page)
    await expect(page.getByText('no connected Hermes profile offers it right now', { exact: false })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Agent access' })).toHaveCount(0)
    await expect(page.getByRole('link', { name: /^Agents/ })).toHaveCount(0)
  })
})

it('hides Agents without the capability and reads no list', async () => {
  await withDashboard(async (page, agents, calls, dm) => {
    for (const health of ['off', 'old'] as const) {
      agents.health = health
      await page.goto(at(page, 'automations/routines'))
      await expect(page.getByText('Automations is not available on this standalone', { exact: false })).toBeVisible()
      await expect(page.getByRole('link', { name: /^Agents/ })).toHaveCount(0)
      await page.goto(at(page, 'automations/agents'))
      await expect(page.getByText('Agents is not available on this standalone', { exact: false })).toBeVisible()
      await page.goto(dm + '#features')
      await expect(page.getByRole('switch', { name: 'Web search' })).toBeVisible()
      await expect(page.getByRole('switch', { name: /^Agents/ })).toHaveCount(0)
    }
    expect(calls).toEqual([])
  })
})

it('offers the Agents switch in direct messages only', async () => {
  await withDashboard(async (page, _agents, _calls, dm, group) => {
    await page.goto(dm + '#features')
    await expect(page.getByRole('switch', { name: /^Agents/ })).toBeVisible()
    await page.goto(group + '#features')
    await page.reload()
    await expect(page.getByRole('switch', { name: 'Web search' })).toBeVisible()
    await expect(page.getByRole('switch', { name: /^Agents/ })).toHaveCount(0)
  })
})
