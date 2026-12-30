import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { chromium, firefox, webkit } from 'playwright'
import { expect } from 'playwright/test'
import { it, onTestFinished } from 'vitest'
import { createClients } from '../../src/agents/clients.js'
import { createAgents } from '../../src/agents/service.js'
import { AGENT_MOMENTS, type AgentMoment } from '../../src/agents/types.js'
import { agentFixture } from '../support/agents.js'

for (const engine of [chromium, firefox, webkit]) {
  it(engine.name() + ' keeps the origin on consent and finish without sending a referrer', async () => {
    const f = agentFixture()
    // A real TLS socket matters here. WebKit does not attach the secure cookie to an intercepted request.
    const key = join(f.root, 'test.key')
    const cert = join(f.root, 'test.crt')
    execFileSync(
      'openssl',
      [
        'req',
        '-new',
        '-x509',
        '-nodes',
        '-newkey',
        'rsa:2048',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        key,
        '-out',
        cert
      ],
      { stdio: 'ignore' }
    )
    const tls = createServer({ key: readFileSync(key), cert: readFileSync(cert) })
    onTestFinished(() => {
      tls.close()
      tls.closeAllConnections()
    })
    tls.listen(0, '127.0.0.1')
    await once(tls, 'listening')
    const address = tls.address()
    if (!address || typeof address === 'string') throw Error('Listener missing')
    const issuer = 'https://127.0.0.1:' + address.port
    f.runtime.config.publicUrl = issuer
    f.storage.tx((db) => db.prepare("UPDATE chat SET label='Example Owner' WHERE chat_id=?").run(f.dm))
    const lines = Object.fromEntries(AGENT_MOMENTS.map((m) => [m, [m]])) as Record<AgentMoment, string[]>
    const { listener, service } = createAgents(f.runtime, {
      gatewayToken: 'test-key',
      selfIds: ['bot@lid'],
      settings: () => ({ muted: false }),
      lines: () => lines,
      packId: () => 'example',
      outage: () => 'Unavailable',
      packsMissingLines: () => [],
      checkPack: () => {},
      spendAllows: () => false
    })
    const redirect = 'http://127.0.0.1:4189/callback'
    const client = createClients(f.runtime).register({ redirect_uris: [redirect] })
    const auth = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirect,
      resource: issuer + '/mcp',
      response_type: 'code',
      scope: 'sessions',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update('x'.repeat(48)).digest('base64url'),
      state: 'fixture'
    })
    const browser = await engine.launch()
    try {
      if (!listener) throw Error('Listener disabled')
      const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 375, height: 812 } })
      page.setDefaultTimeout(9000)
      const posts: (string | undefined)[] = []
      const referrers: string[] = []
      tls.on('request', (req, res) => {
        if (req.headers.referer) referrers.push(req.method ?? '')
        if (req.method === 'POST') posts.push(req.headers.origin)
        f.advance(1250)
        listener.emit('request', req, res)
      })
      await page.route(redirect + '?**', async (route) => {
        if ((await route.request().allHeaders()).referer) referrers.push('callback')
        await route.fulfill({ body: 'Finished' })
      })
      await page.goto(issuer + '/oauth/authorize?' + auth)
      const button = page.getByRole('button', { name: 'Connect', exact: true })
      await page.getByRole('textbox').fill('test-machine')
      await button.click()
      expect(posts).toHaveLength(0)
      await page.getByRole('checkbox').check()
      await button.click()
      await expect(page.locator('#approval code')).toBeVisible()
      const link = (await page.locator('#approval code').textContent()) ?? ''
      expect(link).toMatch(/^link [A-Z0-9]{4}$/)
      const say = (text: string) =>
        service.ingress({
          chat: 'owner@lid',
          kind: 'dm',
          sender: 'owner@lid',
          mid: 'mid-' + text.slice(0, 3),
          text,
          mentionsBot: false,
          provenance: 'authored',
          eventAtMs: +f.runtime.now()
        })
      await say(link)
      const command = page.locator('#approval code')
      await expect(command).toHaveText(link.replace('link', 'yes'))
      await expect(page.locator('#approval')).toContainText('Read AIRA’s message in WhatsApp first')
      await say((await command.textContent()) ?? '')
      const finish = page.getByRole('button', { name: 'Finish' })
      await expect(finish).toBeVisible()
      await expect(page.locator('#finish dd')).toHaveText(['Example Owner', 'Your App', 'test-machine'])
      expect(new URL(page.url()).origin).toBe(issuer)
      await finish.click()
      await page.waitForURL(redirect + '?**')
      expect(new URL(page.url()).searchParams.get('state')).toBe('fixture')
      expect(posts).toEqual([issuer, issuer])
      expect(referrers).toEqual([])
    } finally {
      service.shutdown()
      await browser.close()
    }
  })
}
