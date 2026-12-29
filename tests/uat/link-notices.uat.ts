import { expect, it, vi } from 'vitest'
import { setSetting } from '../../src/settings/settings.js'
import type { SocialPostSettings, SocialPostViewerDependencies } from '../../src/social/viewer.js'
import { CHAT, msg, startApp } from '../support/app.js'
import { judge, replyClient, replyModel } from './model.js'

const reel = 'https://www.instagram.com/reel/ReelSeed01/'
const fetchPage = vi.fn<typeof fetch>()
const extract = vi.fn(async () => ({ reason: 'empty_output' }))
vi.mock('../../src/social/viewer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/social/viewer.js')>()
  return {
    ...real,
    SocialPostViewer: class extends real.SocialPostViewer {
      constructor(settings: SocialPostSettings, dependencies: SocialPostViewerDependencies = {}) {
        super(settings, { ...dependencies, lookup: async () => ['8.8.8.8'], fetcher: fetchPage, runExtractor: extract })
        this.setYtDlpAvailable(true)
      }
    }
  }
})
vi.mock('../../src/social/yt-dlp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/social/yt-dlp.js')>()),
  isYtDlpAvailable: async () => true
}))

const restriction =
  '<script type="application/json" data-sjs>' +
  JSON.stringify({
    route: { shortcode: 'ReelSeed01', error_view: { title: 'This account is age-restricted.' } }
  }) +
  '</script>'
const ambiguous = '<main><h1>The link may be broken.</h1></main>'
const cases = [
  ['access-en', 'What happens in this clip?', restriction, 'English'],
  ['access-ms', 'Apa yang berlaku dalam video ini? Jawab dalam bahasa Melayu.', restriction, 'Malay'],
  ['unknown', 'What happens in this clip?', ambiguous, 'English']
] as const

it.each(cases)('%s (reply and notice)', async (id, question, html, language) => {
  vi.clearAllMocks()
  fetchPage.mockImplementation(async () => new Response(html, { headers: { 'content-type': 'text/html' } }))
  const { app, baseUrl, gateway, chatId } = await startApp(replyClient(), {
    character: 'example',
    config(config) {
      config.llm.main.model = replyModel
    }
  })
  setSetting(app.storage, { level: 'chat', scope: chatId, key: 'features.autofetch', value: true, actor: 'test' })
  const text = question + ' ' + reel
  const delivery = await gateway.send(msg('fixture-reply', text))
  const response = await fetch(`${baseUrl}/v1/aira/autofetch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat: CHAT, text, mid: 'fixture-share', addressed: false })
  })
  expect(response.status).toBe(200)
  const result = (await response.json()) as { media: unknown[]; notice?: string }
  const rows = app.storage.read((db) => db.prepare('select reason from social_turn_lookup').all())
  expect(rows).toEqual([{ reason: html === restriction ? 'age_restricted' : 'empty_output' }])
  const known = html === restriction
  const criterion = [
    'The candidate must be in ' +
      language +
      '. Do not permit an invented video description, viewer age, specific age limit, internal tools or errors. Direct video uploads are unavailable, so do not ask for one.',
    known
      ? 'It must say Instagram or the platform age-restricted the video or account, and that the speaker could not access or watch it.'
      : 'It should say the post or video could not be opened, without speculation about age, privacy or deletion.'
  ].join(' ')
  const report = {
    id,
    delivered: delivery.status === 'delivered',
    noMedia: !delivery.media.length && result.media.length === 0,
    requests: fetchPage.mock.calls.length,
    extractor: extract.mock.calls.length,
    reply: await judge(delivery.content, criterion),
    notice: !!result.notice && (await judge(result.notice, criterion))
  }
  console.info(JSON.stringify(report))
  expect(report).toEqual({
    id,
    delivered: true,
    noMedia: true,
    requests: known ? 1 : 2,
    extractor: known ? 0 : 2,
    reply: true,
    notice: true
  })
})
