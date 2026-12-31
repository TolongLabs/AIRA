import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutofetchBatch } from '../../src/media/autofetch.js'
import type { ModelClient } from '../../src/models/types.js'
import { setSetting } from '../../src/settings/settings.js'
import type { SocialPostSettings, SocialPostViewerDependencies } from '../../src/social/viewer.js'
import { CHAT, msg, startApp } from '../support/app.js'

const x = 'https://x.com/fixture/status/7401'
const code = 'ReelSeed01'
const reel = `https://www.instagram.com/reel/${code}/`
const video = 'https://cdn.example.test/owned.mp4'
const videoBytes = Buffer.from('00000010667479706d70343200000000', 'hex')
const photo = 'https://cdn.example.test/owned.jpg'
const caption = 'The violet kite landed.'
const age = 'Instagram age-restricted this Reel, so I could not watch it.'
const postReply = (text: string, domain: string) => `${text}\n\n_🛠️ read a post_\n_🔗 ${domain}_`
const gated = 'This post requires sign-in or an age check.'
const slow = 'The platform timed out. Try again later.'
const neutral = 'I could not open the post.'
const bytes = Buffer.from('ffd8ff010203ffd9', 'hex')

const fetchPage = vi.fn<typeof fetch>()
const extract = vi.fn(async () => ({ reason: 'empty_output' }))
const download = vi.fn(async (url: string) =>
  url === video ? { data: videoBytes, contentType: 'video/mp4' } : { data: bytes, contentType: 'image/jpeg' }
)
const entered = vi.fn()

vi.mock('../../src/social/viewer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/social/viewer.js')>()
  return {
    ...real,
    SocialPostViewer: class extends real.SocialPostViewer {
      constructor(settings: SocialPostSettings, dependencies: SocialPostViewerDependencies = {}) {
        super(settings, {
          ...dependencies,
          lookup: async () => ['8.8.8.8'],
          fetcher: fetchPage,
          runExtractor: extract
        })
      }

      override lookup(...args: Parameters<InstanceType<typeof real.SocialPostViewer>['lookup']>) {
        entered()
        return super.lookup(...args)
      }
    }
  }
})

vi.mock('../../src/social/yt-dlp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/social/yt-dlp.js')>()),
  isYtDlpAvailable: async () => true
}))

vi.mock('../../src/tools/ports.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/tools/ports.js')>()
  return {
    ...real,
    createFetchPagePort: (...args: Parameters<typeof real.createFetchPagePort>) => ({
      ...real.createFetchPagePort(...args),
      download
    })
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  fetchPage.mockReset()
  extract.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
})

// Only current media evidence can supply a finding. Earlier replies and the member's text are excluded.
function render(evidence: string) {
  const findings = []
  if (evidence.includes(caption)) findings.push(caption)
  if (/Instagram.*age[- ]restrict/i.test(evidence)) findings.push(age)
  else if (evidence.includes('signed-in or age-checked')) findings.push(gated)
  else if (evidence.includes('did not answer in time')) findings.push(slow)
  else if (evidence.includes('The post could not be opened.')) findings.push(neutral)
  return findings.join(' ') || 'No finding.'
}

async function setup(videoSupport = false) {
  const prompts: string[] = []
  const client: ModelClient = {
    async call(request) {
      const context = request.system.find((block) => block.name === 'context')?.text ?? ''
      const blocks = /<media(?:-notice|-unreadable| untrusted="true")>.*?<\/media(?:-notice|-unreadable)?>/gs
      const evidence = context.match(blocks)?.join('\n') ?? ''
      prompts.push(evidence)
      return {
        text: render(evidence),
        toolCalls: [],
        model: request.model,
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 0 },
        costUsd: 0
      }
    }
  }
  const { app, gateway, chatId, baseUrl, dataDir } = await startApp(client, {
    character: 'example',
    ...(videoSupport
      ? {
          mediaWatcher: {
            watch: vi.fn(async () => {
              throw new Error('Gate must stop all video reads')
            })
          },
          config: (config) => {
            config.media.gatewayDirs = [{ host: '/host/cache', container: '/cache' }]
          }
        }
      : {})
  })
  setSetting(app.storage, { level: 'chat', scope: chatId, key: 'features.autofetch', value: true, actor: 'test' })

  async function post<T>(body: object, action = ''): Promise<T> {
    const response = await fetch(`${baseUrl}/v1/aira/autofetch${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    expect(response.status).toBe(200)
    return (await response.json()) as T
  }

  function records(table: 'social_lookup' | 'social_turn_lookup') {
    const rows = app.storage.read((db) =>
      db.prepare(`SELECT outcome, reason, attempts FROM ${table} ORDER BY rowid`).all()
    ) as { outcome: string; reason: string | null; attempts: string }[]
    return rows.map((row) => ({ ...row, attempts: JSON.parse(row.attempts) }))
  }

  return {
    prompts,
    turns: () => records('social_turn_lookup'),
    offers: () => records('social_lookup'),
    reply: async (text: string, mid = 'question') => {
      const result = await gateway.send(msg(mid, `What does this post say? ${text}`))
      expect(result.status).toBe('delivered')
      expect(result.media).toEqual([])
      return result.content
    },
    offer: (text: string, mid = 'share') => post<AutofetchBatch>({ chat: CHAT, text, mid, addressed: false }),
    async deliver({ media, deliveryKey: key, notice }: AutofetchBatch, asset = photo) {
      expect(notice).toBeUndefined()
      expect(media.map((item) => item.kind)).toEqual([asset === video ? 'video' : 'image'])
      expect(await post({ key }, '/claim')).toEqual({ accepted: true })
      expect(await post({ key }, '/claim')).toEqual({ accepted: false })
      const file = join(dataDir, 'cache', 'autofetch', basename(media[0]!.path))
      expect(readFileSync(file).equals(asset === video ? videoBytes : bytes)).toBe(true)
      expect(await post({ key, outcomes: [true] }, '/complete')).toEqual({ accepted: true })
      expect(download.mock.calls.map(([url]) => url)).toEqual([asset])
    }
  }
}

function tweet() {
  return Response.json({
    tweet: {
      id: '7401',
      text: caption,
      author: { screen_name: 'fixture' },
      media: { photos: [{ type: 'photo', url: photo }] },
      quote: { media: { photos: [{ type: 'photo', url: 'https://cdn.example.test/foreign.jpg' }] } }
    }
  })
}

describe('#580 X reader consumers', () => {
  it('shares a 3900 ms read, delivers one owned photo and reuses the caption by ID', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    fetchPage.mockImplementation(async (input) => {
      if (!String(input).includes('api.fxtwitter.com')) return new Response(null, { status: 403 })
      await new Promise((resolve) => setTimeout(resolve, 3900))
      return tweet()
    })
    const service = await setup()
    const pending = Promise.all([service.reply(x), service.offer(x)])
    await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(2))
    await vi.advanceTimersByTimeAsync(3900)
    const [answer, batch] = await pending
    vi.useRealTimers()
    expect(answer).toBe(postReply(caption, 'x.com'))
    await service.deliver(batch)
    expect(await service.offer(x)).toEqual({ media: [] })
    expect(await service.reply('https://x.com/alias/status/7401', 'again')).toBe(postReply(caption, 'x.com'))
    const read = { attempts: [{ reader: 'x.fxtwitter', ok: true, ms: 3900 }] }
    expect(service.turns()).toMatchObject([read, { reason: 'cache_hit', attempts: [] }])
    expect(service.offers()).toMatchObject([read, { reason: 'repeat' }])
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('reserves syndication time after the primary stalls for both consumers', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const cancelled = vi.fn()
    fetchPage
      .mockImplementationOnce(async (_, init) => {
        init?.signal?.addEventListener('abort', cancelled)
        return new Promise<Response>(() => {})
      })
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1400))
        return Response.json({
          __typename: 'Tweet',
          id_str: '7401',
          text: caption,
          user: { screen_name: 'fixture' },
          mediaDetails: [{ type: 'photo', media_url_https: photo }]
        })
      })
    const service = await setup()
    const pending = Promise.all([service.reply(x), service.offer(x)])
    await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(2))
    await vi.advanceTimersByTimeAsync(6400)
    const [answer, batch] = await pending
    vi.useRealTimers()
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(answer).toBe(postReply(caption, 'x.com'))
    const trace = {
      attempts: [
        { reader: 'x.fxtwitter', ok: false, reason: 'timeout', ms: 5000 },
        { reader: 'x.syndication', ok: true, ms: 1400 }
      ]
    }
    expect(service.turns()).toMatchObject([trace])
    expect(service.offers()).toMatchObject([trace])
    await service.deliver(batch)
    expect(fetchPage).toHaveBeenCalledTimes(2)
  })

  it('keeps both stalled and refused attempts, then accepts a fresh share', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    fetchPage
      .mockImplementationOnce(() => new Promise<Response>(() => {}))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockImplementationOnce(async () => tweet())
    const service = await setup()
    const pending = Promise.all([service.reply(x), service.offer(x)])
    await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(2))
    await vi.advanceTimersByTimeAsync(5000)
    await vi.waitFor(() => expect(service.prompts).toHaveLength(2))
    const [answer, batch] = await pending
    vi.useRealTimers()
    expect(answer).toBe(slow)
    expect(batch).toEqual({ media: [], notice: slow })
    expect(service.prompts.some((prompt) => prompt.includes('<media untrusted'))).toBe(false)
    const failed = {
      outcome: 'failed',
      reason: 'timeout',
      attempts: [
        { reader: 'x.fxtwitter', ok: false, reason: 'timeout', ms: 5000 },
        { reader: 'x.syndication', ok: false, reason: 'access_refused' }
      ]
    }
    expect(service.turns()).toMatchObject([failed])
    expect(service.offers()).toMatchObject([failed])
    await service.deliver(await service.offer(x, 'retry'))
    expect(fetchPage).toHaveBeenCalledTimes(3)
  })
})

function script(data: object) {
  return `<script type="application/json" data-sjs>${JSON.stringify(data)}</script>`
}

function page(html: string) {
  fetchPage.mockImplementation(async () => new Response(html, { headers: { 'content-type': 'text/html' } }))
}

function wrapper(media: object | null) {
  return script({ xig_polaris_media: { code, __typename: 'XIGPolarisVideoMedia', if_not_gated_logged_out: media } })
}

describe('#581 Instagram reader consumers', () => {
  it('explains an active rendered age restriction without a wrapper and caches the decision', async () => {
    page(script({ route: { shortcode: code, error_view: { message: 'This reel is age-restricted.' } } }))
    const service = await setup()
    expect(await service.reply(reel)).toBe(age)
    expect(await service.reply(reel)).toBe(age)
    expect(await service.offer(reel)).toEqual({ media: [], notice: age })
    expect(await service.offer(reel)).toEqual({ media: [] })
    expect(await service.offer(reel, 'reshare')).toEqual({ media: [] })
    expect(service.prompts).toHaveLength(2)
    for (const prompt of service.prompts) expect(prompt).toContain('Do not suggest attaching')
    expect(service.turns()).toMatchObject([
      {
        outcome: 'failed',
        reason: 'age_restricted',
        attempts: [{ reader: 'instagram.page', reason: 'age_restricted' }]
      }
    ])
    expect(service.offers()).toMatchObject([
      { reason: 'age_restricted', attempts: [] },
      { reason: 'repeat' },
      { reason: 'repeat' }
    ])
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(extract).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it('reserves the direct Reel when a captionless share resolves to an age gate', async () => {
    const share = 'https://www.instagram.com/share/reel/SeedAlias/'
    fetchPage.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: reel } }))
    page('<div role="alert">This account is age-restricted.</div>')
    const service = await setup()
    expect(await service.offer(share)).toEqual({ media: [], notice: age })
    expect(await service.offer(reel, 'direct')).toEqual({ media: [] })
    expect(service.offers()).toMatchObject([{ reason: 'age_restricted' }, { reason: 'repeat' }])
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(extract).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it('permits a direct video suggestion only when intake is configured', async () => {
    page(
      '<main data-error><h1>Restricted profile</h1><p>You must be 18 years old or over to see this profile.</p></main>'
    )
    const service = await setup(true)
    expect(await service.reply(reel)).toBe(age)
    expect(await service.offer(reel)).toEqual({ media: [], notice: age })
    for (const prompt of service.prompts) {
      expect(prompt).toContain('You may suggest attaching')
      expect(prompt).not.toContain('18')
    }
    expect(download).not.toHaveBeenCalled()
    expect(extract).not.toHaveBeenCalled()
  })

  it.each([
    ['blank page', '', 'empty_output', neutral],
    ['ambiguous embed', '<main><h1>This link may be broken</h1></main>', 'empty_output', neutral],
    ['caption only', '<figcaption>This Reel is age-restricted.</figcaption>', 'empty_output', neutral],
    [
      'unused translation',
      script({ translations: { error: 'This reel is age-restricted.' } }),
      'empty_output',
      neutral
    ],
    ['extractor timeout', '', 'timeout', slow]
  ] as const)('keeps %s distinct from a gate', async (_, html, reason, answer) => {
    page(html)
    extract.mockResolvedValue({ reason })
    const service = await setup()
    expect(await service.reply(reel)).toBe(answer)
    expect(service.prompts[0]).toContain('Do not ask for a file')
    expect(service.prompts[0]).not.toContain('send it again')
    expect(await service.offer(reel)).toEqual({ media: [], notice: answer })
    const failed = {
      outcome: 'failed',
      reason,
      attempts: [
        { reader: 'instagram.page', ok: false, reason: 'no_post_data' },
        { reader: 'yt_dlp', ok: false, reason }
      ]
    }
    expect(service.turns()).toMatchObject([failed])
    expect(service.offers()).toMatchObject([failed])
    expect(extract).toHaveBeenCalledTimes(2)
    expect(download).not.toHaveBeenCalled()
  })

  it.each([
    ['restricted', 'age_restricted', age],
    ['unavailable', 'missing_post', neutral]
  ])("explains Instagram's %s error route once, with no age or deletion claim", async (name, reason, answer) => {
    const fixture = readFileSync(join(import.meta.dirname, `../fixtures/social/instagram-${name}.html`), 'utf8')
    page(fixture.replaceAll('AbCdEfGhIjK', code))
    const service = await setup()
    expect(await service.reply(reel)).toBe(answer)
    expect(await service.offer(reel)).toEqual({ media: [], notice: answer })
    expect(service.offers()).toMatchObject([{ reason }])
    for (const prompt of service.prompts) expect(prompt).not.toMatch(/13|deleted/)
    expect(download).not.toHaveBeenCalled()
  })

  it('keeps a verified gated caption and never sends the cover', async () => {
    page(`<head><meta property="og:url" content="${reel}">
      <meta property="og:title" content="Fixture on Instagram: &quot;${caption}&quot;">
      <meta property="og:image" content="https://cdn.example.test/cover.jpg"></head>${wrapper(null)}`)
    const service = await setup()
    expect(await service.reply(reel)).toBe(postReply(`${caption} ${gated}`, 'instagram.com'))
    expect(service.prompts[0]).toContain(caption)
    expect(await service.offer(reel)).toEqual({ media: [], notice: `${caption} ${gated}` })
    expect(service.turns()).toMatchObject([
      {
        outcome: 'partial',
        reason: 'gated',
        attempts: [{ reader: 'instagram.page', ok: true, reason: 'gated' }]
      }
    ])
    expect(service.offers()).toMatchObject([{ reason: 'gated', attempts: [] }])
    expect(extract).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
  })

  it('delivers the owned public Reel once without calling the extractor', async () => {
    page(
      wrapper({
        code,
        media_type: 2,
        user: { username: 'fixture' },
        caption: { text: caption },
        video_versions: [{ url: video }],
        video_duration: 8,
        has_audio: true
      })
    )
    const service = await setup()
    expect(await service.reply(reel)).toBe(postReply(caption, 'instagram.com'))
    await service.deliver(await service.offer(reel), video)
    expect(await service.offer(reel)).toEqual({ media: [] })
    expect(extract).not.toHaveBeenCalled()
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('reads a public photo post and offers its own image', async () => {
    const url = `https://www.instagram.com/p/${code}/`
    page(
      wrapper({
        code,
        media_type: 1,
        user: { username: 'fixture' },
        caption: { text: caption },
        image_versions2: { candidates: [{ url: photo, width: 1080, height: 1350 }] }
      })
    )
    const service = await setup()
    expect(await service.reply(url)).toBe(postReply(caption, 'instagram.com'))
    await service.deliver(await service.offer(url))
    expect(service.turns()).toMatchObject([{ attempts: [{ reader: 'instagram.page', ok: true }] }])
    expect(service.offers()).toMatchObject([{ reason: 'cache_hit', attempts: [] }])
    expect(extract).not.toHaveBeenCalled()
  })
})
