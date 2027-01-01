import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { causeFor } from '../../src/media/failure-cause.js'
import { createLinkReader } from '../../src/media/link-intake.js'
import { mediaPromptText } from '../../src/media/turn-media.js'
import { recordSocialLookup } from '../../src/records/autofetch.js'
import { parseInstagramPage, parseInstagramPageResult } from '../../src/social/instagram.js'
import { headTags } from '../../src/social/meta.js'
import { ReplyReader } from '../../src/social/replies/service.js'
import { parseSocialPostUrl } from '../../src/social/urls.js'
import { createSocialPostViewer as buildViewer } from '../../src/social/viewer.js'

const settings = {
  timeoutMs: 1000,
  maxTextChars: 1500,
  cacheTtlMs: 0,
  maxCacheEntries: 2,
  ytDlpPath: 'yt-dlp'
}

const photo = (url: string) => ({
  media_type: 1,
  image_versions2: { candidates: [{ url, width: 1080, height: 1350 }] }
})
const clip = (url: string, cover: string) => ({
  media_type: 2,
  has_audio: true,
  image_versions2: { candidates: [{ url: cover }] },
  video_versions: [{ type: 101, url }]
})

// As measured on public post pages: the post sits under xig_polaris_media, null when the page gates it.
function pageWith(media: Record<string, unknown> | null): string {
  const block = {
    require: [
      [
        'ScheduledServerJS',
        'handle',
        null,
        [
          {
            __bbox: {
              require: [
                [
                  'RelayPrefetchedStreamCache',
                  'next',
                  [],
                  [
                    'adp_PolarisPostRootQueryRelayPreloader_0',
                    {
                      __bbox: {
                        result: {
                          data: { xig_polaris_media: { code: 'DPost00001', if_not_gated_logged_out: media } }
                        }
                      }
                    }
                  ]
                ]
              ]
            }
          }
        ]
      ]
    ]
  }
  return `<html><body><script type="application/json" data-sjs>${JSON.stringify(block)}</script></body></html>`
}

const carousel = {
  code: 'DPost00001',
  media_type: 8,
  taken_at: 1763424000,
  comment_count: 12,
  caption: { text: 'A day out, in three parts' },
  user: { username: 'poster_one', full_name: 'Poster One', profile_pic_url: 'https://cdn.example/t51.2885-19/me.jpg' },
  image_versions2: { candidates: [{ url: 'https://cdn.example/one.jpg' }] },
  carousel_media: [
    photo('https://cdn.example/one.jpg'),
    clip('https://cdn.example/clip.mp4', 'https://cdn.example/clip-cover.jpg'),
    photo('https://cdn.example/three.jpg')
  ]
}

const post = parseSocialPostUrl('https://www.instagram.com/p/DPost00001/')!

it('keeps a video cover out of the owned photo list when there is no playable variant', () => {
  const target = parseSocialPostUrl('https://www.instagram.com/reel/AbCdEfGhIjK/')!
  const media = {
    code: target.id,
    media_type: 2,
    image_versions2: { candidates: [{ url: 'https://cdn.example/cover.jpg' }] }
  }
  const html = `<script type="application/json" data-sjs>${JSON.stringify({
    xig_polaris_media: { if_not_gated_logged_out: media }
  })}</script>`
  expect(parseInstagramPage(html, target, 1000)).toMatchObject({
    imageUrl: 'https://cdn.example/cover.jpg',
    videoCount: 1,
    video: null,
    photoUrls: [],
    attachments: []
  })
})

describe('Instagram and Facebook links', () => {
  it.each([
    ['a reels link', 'https://www.instagram.com/reels/DPost00001/', 'https://www.instagram.com/reel/DPost00001/'],
    [
      'an account before /p/',
      'https://www.instagram.com/poster.one/p/DPost00001/',
      'https://www.instagram.com/p/DPost00001/'
    ],
    [
      'an account before /reel/',
      'https://www.instagram.com/poster_one/reel/DPost00001/?igsh=abc',
      'https://www.instagram.com/reel/DPost00001/'
    ]
  ])('reads Instagram %s', (_name, url, canonicalUrl) => {
    expect(parseSocialPostUrl(url)).toMatchObject({ platform: 'instagram', id: 'DPost00001', canonicalUrl })
  })

  it.each([
    ['a video share link', 'https://www.facebook.com/share/v/1AbCdEf9x/?mibextid=wwXIfr', 'facebook:share:1AbCdEf9x'],
    ['a reel share link', 'https://m.facebook.com/share/r/1AbCdEf9x/', 'facebook:share:1AbCdEf9x'],
    ['a reel', 'https://www.facebook.com/reel/1234567890', 'facebook:1234567890'],
    ['a watch link', 'https://www.facebook.com/watch/?v=1234567890', 'facebook:1234567890'],
    ['a watch link with no slash', 'https://web.facebook.com/watch?v=1234567890', 'facebook:1234567890'],
    ['a page video', 'https://www.facebook.com/example.page/videos/1234567890/', 'facebook:1234567890'],
    [
      'a page video with a slug',
      'https://www.facebook.com/example.page/videos/a-title/1234567890',
      'facebook:1234567890'
    ],
    ['a short watch link', 'https://fb.watch/AbC12dEf/', 'facebook:watch:AbC12dEf']
  ])('reads Facebook %s', (_name, url, lookupKey) => {
    expect(parseSocialPostUrl(url)).toMatchObject({ platform: 'facebook', lookupKey })
  })

  it('keeps the shared Facebook link for the extractor, which follows its redirect', () => {
    expect(parseSocialPostUrl('https://www.facebook.com/share/v/1AbCdEf9x/?mibextid=wwXIfr')).toMatchObject({
      canonicalUrl: 'https://www.facebook.com/share/v/1AbCdEf9x/',
      extractorUrl: 'https://www.facebook.com/share/v/1AbCdEf9x/'
    })
  })

  it.each(['https://www.facebook.com/example.page', 'https://facebook.com.evil.com/reel/1234567890'])(
    'leaves %s to read_page',
    (url) => {
      expect(parseSocialPostUrl(url)).toBeNull()
    }
  )
})

describe('parseInstagramPage', () => {
  it('reads a carousel: every photo, the clip, and never the avatar', () => {
    expect(parseInstagramPage(pageWith(carousel), post, 1500)).toMatchObject({
      platform: 'instagram',
      id: 'DPost00001',
      authorHandle: 'poster_one',
      authorName: 'Poster One',
      createdAt: '2025-11-18',
      text: 'A day out, in three parts',
      replyCount: 12,
      photoCount: 2,
      videoCount: 1,
      imageUrl: 'https://cdn.example/one.jpg',
      photoUrls: ['https://cdn.example/one.jpg', 'https://cdn.example/three.jpg'],
      video: { url: 'https://cdn.example/clip.mp4', bytes: null, headers: null, hasAudio: true },
      thread: []
    })
  })

  it('reads a reel as one video with its cover as the one picture', () => {
    const reel = {
      ...carousel,
      media_type: 2,
      carousel_media: null,
      has_audio: false,
      image_versions2: { candidates: [{ url: 'https://cdn.example/cover.jpg' }] },
      video_versions: [{ type: 101, url: 'https://cdn.example/reel.mp4' }]
    }

    expect(parseInstagramPage(pageWith(reel), post, 1500)).toMatchObject({
      photoCount: 0,
      videoCount: 1,
      photoUrls: [],
      imageUrl: 'https://cdn.example/cover.jpg',
      video: { url: 'https://cdn.example/reel.mp4', hasAudio: false }
    })
  })

  it('reads a single photo post as one photo', () => {
    const single = { ...carousel, media_type: 1, carousel_media: null }
    expect(parseInstagramPage(pageWith(single), post, 1500)).toMatchObject({
      photoCount: 1,
      photoUrls: ['https://cdn.example/one.jpg'],
      video: null
    })
  })

  it('returns null for a gated page, another post, or no data', () => {
    expect(parseInstagramPage(pageWith(null), post, 1500)).toBeNull()
    expect(parseInstagramPage(pageWith({ ...carousel, code: 'DOther0001' }), post, 1500)).toBeNull()
    expect(parseInstagramPage('<html></html>', post, 1500)).toBeNull()
  })
})

describe('SocialPostViewer on Instagram and Facebook', () => {
  it('reads an Instagram post from its page as a browser navigation, without yt-dlp', async () => {
    const fetcher = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) => new Response(pageWith(carousel))
    )
    const runExtractor = vi.fn(async () => ({ reason: 'unused' }))
    const viewer = buildViewer(settings, { fetcher, runExtractor, lookup: async () => ['8.8.8.8'] })

    expect(await viewer.lookup(post)).toMatchObject({ status: 'found', post: { photoCount: 2 } })
    expect(runExtractor).not.toHaveBeenCalled()
    const [url, init] = fetcher.mock.calls[0]!
    expect(String(url)).toBe('https://www.instagram.com/p/DPost00001/')
    expect(new Headers(init?.headers).get('sec-fetch-mode')).toBe('navigate')
  })

  it('does not run yt-dlp on a gated page, so no cover stands in for its media', async () => {
    const runExtractor = vi.fn(async () => ({
      metadata: { title: 'From yt-dlp', thumbnail: 'https://cdn.example/t.jpg' }
    }))
    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async () => new Response(pageWith(null))),
      runExtractor,
      lookup: async () => ['8.8.8.8'],
      warn: vi.fn()
    })

    expect(await viewer.lookup(post)).toMatchObject({ status: 'failed', reason: 'gated' })
    expect(runExtractor).not.toHaveBeenCalled()
  })

  it.each([
    ['a login redirect', async () => new Response(null, { status: 302, headers: { location: '/accounts/login/' } })],
    [
      'a failed fetch',
      async () => {
        throw new Error('reset')
      }
    ]
  ])('falls back to yt-dlp on %s', async (_name, fetcher) => {
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({
      metadata: { title: 'From yt-dlp', channel: 'poster_one', thumbnail: 'https://cdn.example/t.jpg' }
    }))
    const viewer = buildViewer(settings, { fetcher: vi.fn(fetcher), runExtractor, lookup: async () => ['8.8.8.8'] })

    expect(await viewer.lookup(post)).toMatchObject({ status: 'found', post: { text: 'From yt-dlp' } })
    expect(runExtractor).toHaveBeenCalledOnce()
    expect(runExtractor).toHaveBeenCalledWith('yt-dlp', 'https://www.instagram.com/p/DPost00001/', expect.any(Number))
    const timeoutArg = runExtractor.mock.calls[0]![2]
    expect(timeoutArg).toBeGreaterThan(0)
    expect(timeoutArg).toBeLessThanOrEqual(settings.timeoutMs)
  })

  it('still reads an Instagram page when yt-dlp is missing', async () => {
    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async () => new Response(pageWith(carousel))),
      lookup: async () => ['8.8.8.8']
    })
    viewer.setYtDlpAvailable(false)

    expect(await viewer.lookup(post)).toMatchObject({ status: 'found', post: { photoCount: 2 } })
  })

  it('reads a Facebook video through yt-dlp from the resolved official video URL', async () => {
    const target = parseSocialPostUrl('https://www.facebook.com/share/v/1AbCdEf9x/?mibextid=wwXIfr')!
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({
      metadata: {
        title: 'A clip',
        uploader: 'Example Page',
        duration: 11.3,
        formats: [{ format_id: 'sd', ext: 'mp4', url: 'https://video.example/sd.mp4' }]
      }
    }))
    const fetcher = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://www.facebook.com/reel/1234567890' }
      })
    })
    const viewer = buildViewer(settings, {
      fetcher,
      runExtractor,
      lookup: async () => ['8.8.8.8']
    })

    expect(await viewer.lookup(target)).toMatchObject({
      status: 'found',
      post: { platform: 'facebook', text: 'A clip', videoCount: 1, video: { url: 'https://video.example/sd.mp4' } }
    })
    expect(runExtractor).toHaveBeenCalledOnce()
    expect(runExtractor).toHaveBeenCalledWith('yt-dlp', 'https://www.facebook.com/reel/1234567890', expect.any(Number))
    const timeoutArg = runExtractor.mock.calls[0]![2]
    expect(timeoutArg).toBeGreaterThan(0)
    expect(timeoutArg).toBeLessThanOrEqual(settings.timeoutMs)
  })

  it('reports Facebook replies as unsupported', async () => {
    const replies = new ReplyReader(
      { ...settings, maxReplies: 5, maxReplyChars: 280 },
      { fetcher: vi.fn(), runExtractor: vi.fn(), warn: vi.fn(), youtubeApiKey: () => undefined }
    )
    expect(await replies.read(parseSocialPostUrl('https://www.facebook.com/reel/1234567890')!)).toEqual({
      status: 'failed',
      platform: 'facebook',
      reason: 'unsupported'
    })
  })
})

it('attaches the typed carousel clip with its own duration alongside the two photos', () => {
  const media = {
    ...carousel,
    video_duration: 400,
    carousel_media: carousel.carousel_media.map((item) =>
      item.media_type === 2 ? { ...item, video_duration: 11.5 } : item
    )
  }
  const parsed = parseInstagramPage(pageWith(media), post, 1500)!
  expect(parsed.durationSec).toBe(11.5)
  expect(parsed.attachments).toEqual([
    { kind: 'image', owner: post.lookupKey, url: 'https://cdn.example/one.jpg' },
    { kind: 'image', owner: post.lookupKey, url: 'https://cdn.example/three.jpg' },
    {
      kind: 'video',
      owner: post.lookupKey,
      video: expect.objectContaining({ url: 'https://cdn.example/clip.mp4' }),
      durationSec: 11.5
    }
  ])
})

describe('gated Instagram posts', () => {
  const reelTarget = parseSocialPostUrl('https://www.instagram.com/reel/DGate00001/')!
  const gatedBlock = (typename: string, code = 'DGate00001') =>
    `<script type="application/json" data-sjs>${JSON.stringify({
      require: [
        [
          'ScheduledServerJS',
          'handle',
          null,
          [{ xig_polaris_media: { __typename: typename, code, if_not_gated_logged_out: null } }]
        ]
      ]
    })}</script>`

  const alert = '<div role="alert">Age&#45;restricted <strong>account</strong></div>'
  const hydration = (value: unknown) => `<script type="application/json" data-sjs>${JSON.stringify(value)}</script>`
  const restriction = { status: 'gated', reason: 'age_restricted' }
  const error = { title: 'This post is age-restricted.' }

  it.each([
    alert,
    '<main data-error><h2>Restricted profile</h2><p>You must be 18 years old or over to see this profile.</p></main>',
    '<dialog open>This Reel is age restricted.</dialog>',
    '<main><h1>Age-restricted account</h1><p>Log in to see this account.</p></main>',
    hydration({ require: [['ScheduledServerJS', 'handle', null, [{ shortcode: reelTarget.id, error }]]] }),
    hydration({ route: { path: '/reel/DGate00001/', error_page: { code: 'AGE_RESTRICTED' } } })
  ])('accepts an active Reel error without a Polaris wrapper %s', (html) => {
    expect(parseInstagramPageResult(html, reelTarget, 1500)).toEqual(restriction)
  })

  it('ignores inactive errors, captions, generic warnings and other routes', () => {
    const cases = [
      ...[
        'hidden',
        'inert',
        'aria-hidden="true"',
        'style="display: none"',
        'style="visibility:hidden"',
        'data-active="false"'
      ].map((attr) => `<div ${attr}>${alert}</div>`),
      `<template>${alert}</template>`,
      '<main data-error><h2>Restricted profile</h2><p>Log in to continue.</p></main>',
      '<div>'.repeat(65) + alert + '</div>'.repeat(65),
      ' '.repeat(4 * 1024 * 1024) + alert,
      `<dialog>${alert}</dialog>`,
      `<article>${alert}</article>`,
      `<script>const label = '${alert}'</script>`,
      `<meta property="og:url" content="https://www.instagram.com/p/DGate00001/">${alert}`,
      '<main><h1>Age-restricted account</h1></main>',
      '<main><h1>Age-restricted account</h1><figcaption>Log in</figcaption></main>',
      '<main><p>This account is age restricted.</p></main>',
      '<div role="alert">Some content may be age restricted.</div>',
      '<div role="alert">Log in to continue.</div>',
      hydration({ shortcode: reelTarget.id, translations: { error }, caption: error.title }),
      hydration({ shortcode: reelTarget.id, error: JSON.stringify(error) }),
      hydration({ shortcode: reelTarget.id, active: false, error }),
      hydration({ shortcode: reelTarget.id, error: { optional: true, ...error } }),
      hydration({ shortcode: reelTarget.id, error: { title: 'Log in', translations: [error] } }),
      hydration({ shortcode: reelTarget.id + 'a', error }),
      hydration({ shortcode: reelTarget.id.toLowerCase(), error }),
      hydration({ shortcode: reelTarget.id, path: '/reel/Other/', error }),
      hydration({ path: '/reel/DGate00001/comments/', error }),
      hydration({ path: '/p/DGate00001/', error }),
      hydration({ path: 'https://other.example/reel/DGate00001/', error }),
      hydration({ error })
    ]
    for (const html of cases) expect(parseInstagramPageResult(html, reelTarget, 1500), html).toEqual({ status: 'none' })
    expect(parseInstagramPageResult(alert, post, 1500)).toEqual({ status: 'none' })
    const open = { ...carousel, caption: { text: error.title } }
    const reel = parseSocialPostUrl('https://www.instagram.com/reel/DPost00001/')!
    expect(parseInstagramPageResult(pageWith(open) + alert, reel, 1500)).toMatchObject({
      status: 'post',
      post: { text: error.title }
    })
    expect(causeFor('no_post_data')).toBe('The post could not be opened.')
    expect(causeFor('gated')).toContain('signed-in')
    expect(causeFor('http_404', 'instagram')).toBe('The post could not be opened.')
  })

  it.each([false, true])('stops immediately and explains the restriction once with caption=%s', async (caption) => {
    const metadata = `<meta property="og:url" content="${reelTarget.canonicalUrl}">
      <meta property="og:title" content="Synthetic on Instagram: &quot;Verified caption&quot;">
      <meta property="og:image" content="https://cdn.example/cover.jpg">`
    const html = metadata + alert + (caption ? gatedBlock('XIGPolarisVideoMedia') : '')
    const fetcher = vi.fn(async () => new Response(html))
    const runExtractor = vi.fn(async () => ({ reason: 'exit_1' }))
    const viewer = buildViewer(
      { ...settings, cacheTtlMs: 5000 },
      {
        fetcher,
        runExtractor,
        lookup: async () => ['8.8.8.8'],
        warn: vi.fn()
      }
    )
    const reader = createLinkReader({
      viewer,
      findTarget: () => reelTarget,
      model: 'test',
      limits: { maxBytes: 1000, maxAudioSeconds: 60, maxVideoSeconds: 60 }
    })
    for (const count of [1, 0]) {
      const run = vi.fn()
      const result = await reader.read(
        [reelTarget.canonicalUrl],
        1000,
        { social: true, media: true },
        undefined,
        (observation) => {
          expect(observation.trace?.reason).toBe('age_restricted')
          expect(observation.trace?.attempts).toHaveLength(count)
          if (caption)
            expect(observation.lookup).toMatchObject({
              status: 'found',
              post: { text: 'Verified caption', imageUrl: null, video: null }
            })
          else expect(observation.lookup).toMatchObject({ status: 'failed', reason: 'age_restricted' })
          recordSocialLookup(
            { prepare: () => ({ run }) } as unknown as Parameters<typeof recordSocialLookup>[0],
            { runId: 1 },
            { ...observation, emptyReason: 'no_media' }
          )
        }
      )
      expect(run.mock.calls[0]?.[7]).toBe('age_restricted')
      if (count) expect(run.mock.calls[0]?.[8]).toContain('age_restricted')
      expect(result.calls).toEqual([])
      expect(result.tried).toEqual([{ url: reelTarget.canonicalUrl, failed: true }])
      for (const kind of ['image', 'video']) {
        const mixed = mediaPromptText(
          { ...result, unreadable: [...result.unreadable, { kind, reason: 'off' }] },
          'Generic fallback',
          undefined,
          true
        )
        expect(mixed).toContain('Do not infer anyone’s age')
        expect(mixed).toContain('Do not suggest attaching')
        expect(mixed).toContain('Briefly acknowledge')
        expect(mixed).toContain('Do not ask the sender to resend attached files.')
      }
      const prompt = mediaPromptText(result, 'Generic fallback')
      if (caption) {
        expect(prompt).toContain('Only the post metadata')
        expect(prompt).not.toContain('something you saw yourself')
      }
      expect(prompt.match(/Instagram age-restricted this Reel/g)).toHaveLength(1)
      expect(prompt.includes('Verified caption')).toBe(caption)
      expect(prompt).not.toMatch(/Generic fallback|cover.jpg|signed-in|18/)
    }
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(runExtractor).not.toHaveBeenCalled()
  })

  it('requires evidence even on a refusal, respects the route and never caches extractor errors', async () => {
    const fetcher = vi.fn(async () => new Response(alert, { status: 403 }))
    const runExtractor = vi.fn(async () => ({ reason: 'age_restricted' }))
    const viewer = buildViewer(
      { ...settings, cacheTtlMs: 5000 },
      {
        fetcher,
        runExtractor,
        lookup: async () => ['8.8.8.8'],
        warn: vi.fn()
      }
    )
    expect(await viewer.lookup(reelTarget)).toMatchObject({ reason: 'age_restricted' })
    expect(runExtractor).not.toHaveBeenCalled()
    const otherRoute = parseSocialPostUrl('https://www.instagram.com/p/DGate00001/')!
    for (let i = 0; i < 2; i++) expect(await viewer.lookup(otherRoute)).toMatchObject({ reason: 'no_post_data' })
    expect(runExtractor).toHaveBeenCalledTimes(2)
  })

  it('expires and evicts confirmed restrictions and retries ordinary misses', async () => {
    let now = 0
    let html = alert
    const fetcher = vi.fn(async () => new Response(html))
    const viewer = buildViewer(
      { ...settings, cacheTtlMs: 100, maxCacheEntries: 1 },
      {
        now: () => now,
        fetcher,
        runExtractor: vi.fn(async () => ({ reason: 'exit_1' })),
        lookup: async () => ['8.8.8.8'],
        warn: vi.fn()
      }
    )
    await viewer.lookup(reelTarget)
    await viewer.lookup(parseSocialPostUrl('https://www.instagram.com/reel/Other/')!)
    await viewer.lookup(reelTarget)
    now = 100
    html = '<main>Content unavailable</main>'
    for (let i = 0; i < 2; i++)
      expect(await viewer.lookup(reelTarget)).toMatchObject({ status: 'failed', reason: 'exit_1' })
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it('reads author and caption from metadata on a gated video post without taking og:image', async () => {
    const html = `<html><head>
      <meta content="https://www.instagram.com/example.user/reel/DGate00001/" property="og:url">
      <meta property="og:title" content="Example &amp; User on Instagram: &quot;Line one &#x2014; &#39;quoted&#39;&quot;">
      <meta property="og:description" content="desc">
      <meta property="og:image" content="https://cdn.example/cover.jpg">
    </head>${gatedBlock('XIGPolarisVideoMedia')}</html>`

    expect(parseInstagramPageResult(html, reelTarget, 1500)).toMatchObject({
      status: 'gated',
      post: {
        authorHandle: 'example.user',
        authorName: 'Example & User',
        text: "Line one \u2014 'quoted'",
        videoCount: 1,
        imageUrl: null,
        photoUrls: [],
        video: null
      }
    })

    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async () => new Response(html)),
      runExtractor: vi.fn(async () => ({ reason: 'exit_1' })),
      lookup: async () => ['8.8.8.8'],
      warn: vi.fn()
    })
    let trace: { reason?: string } | undefined
    const lookup = await viewer.lookup(reelTarget, undefined, (value) => {
      trace = value
    })
    expect(lookup).toMatchObject({
      status: 'found',
      missing: ['media', 'video'],
      post: { authorHandle: 'example.user', text: "Line one \u2014 'quoted'", imageUrl: null, video: null }
    })
    expect(trace?.reason).toBe('gated')
  })

  it('still yields author handle, author name and caption for a gated post', () => {
    const html = `<html><head>
      <meta property="og:url" content="https://www.instagram.com/gated.user/reel/DGate00001/">
      <meta property="og:title" content="Gated User on Instagram: &quot;A gated caption&quot;">
    </head>${gatedBlock('XIGPolarisImageMedia')}</html>`

    expect(parseInstagramPageResult(html, reelTarget, 1500)).toMatchObject({
      status: 'gated',
      post: { authorHandle: 'gated.user', authorName: 'Gated User', text: 'A gated caption' }
    })
  })

  it('reports gated when metadata gives neither caption nor author', async () => {
    const html = `<html>${gatedBlock('XIGPolarisImageMedia')}</html>`
    expect(parseInstagramPageResult(html, reelTarget, 1500)).toEqual({ status: 'gated' })

    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async () => new Response(html)),
      runExtractor: vi.fn(async () => ({ reason: 'exit_1' })),
      lookup: async () => ['8.8.8.8'],
      warn: vi.fn()
    })
    expect(await viewer.lookup(reelTarget)).toMatchObject({ status: 'failed', reason: 'gated' })
  })

  it('keeps the gated reason for a cached partial post', async () => {
    const html = `<html><head>
      <meta property="og:url" content="https://www.instagram.com/example.user/reel/DGate00001/">
      <meta property="og:title" content="Example User on Instagram: &quot;Caption&quot;">
    </head>${gatedBlock('XIGPolarisVideoMedia')}</html>`
    const runExtractor = vi.fn(async () => ({ reason: 'exit_1' }))
    const viewer = buildViewer(
      { ...settings, cacheTtlMs: 60_000 },
      { fetcher: vi.fn(async () => new Response(html)), runExtractor, lookup: async () => ['8.8.8.8'], warn: vi.fn() }
    )
    const reasons: (string | undefined)[] = []
    for (let i = 0; i < 2; i += 1) {
      await viewer.lookup(reelTarget, undefined, (trace) => {
        reasons.push(trace.reason)
      })
    }
    expect(reasons).toEqual(['gated', 'gated'])
    expect(runExtractor).not.toHaveBeenCalled()
  })

  it('reads metadata only from the head, outside scripts and comments', () => {
    const injected = `<script>{"x":"<meta property='og:title' content='Fake on Instagram: \\"Injected\\"'>"}</script>
      <!-- <meta property="og:title" content="Fake on Instagram: &quot;Comment&quot;"> -->`
    const head = `<meta property="og:url" content="https://www.instagram.com/example.user/reel/DGate00001/">`
    const html = `<html><head>${head}${injected}</head><body>
      <meta property="og:title" content="Fake on Instagram: &quot;Body&quot;"></body>${gatedBlock('XIGPolarisImageMedia')}</html>`
    expect(parseInstagramPageResult(html, reelTarget, 1500)).toMatchObject({
      status: 'gated',
      post: { authorHandle: 'example.user', authorName: '', text: '' }
    })
  })

  it('scans long attribute runs and open tags in linear time', () => {
    const head = '<meta property="og:url" content="https://www.instagram.com/example.user/reel/DGate00001/">'
    for (const run of [`<meta ${'a'.repeat(100_000)}=x>`, '<meta '.repeat(20_000)]) {
      const html = `<html><head>${head}${run}</head>${gatedBlock('XIGPolarisImageMedia')}</html>`
      const started = performance.now()
      expect(headTags(html, 'meta').length).toBeGreaterThan(0)
      expect(parseInstagramPageResult(html, reelTarget, 1500)).toMatchObject({ status: 'gated' })
      expect(performance.now() - started).toBeLessThan(500)
    }
  })

  it('keeps a > inside a quoted value and ignores a closing head tag inside a script', () => {
    const injected = "x > <meta property='og:url' content='https://www.instagram.com/evil/reel/X/'>"
    const html = `<html><head><script>const s = "</head>"</script>
      <meta property="og:description" content="${injected}">
      <meta property="og:url" content="https://www.instagram.com/example.user/reel/DGate00001/">
      <meta property="og:title" content="Example User on Instagram: &quot;a > b&quot;">
    </head>${gatedBlock('XIGPolarisImageMedia')}</html>`
    expect(headTags(html, 'meta')).toHaveLength(3)
    expect(parseInstagramPageResult(html, reelTarget, 1500)).toMatchObject({
      status: 'gated',
      post: { authorHandle: 'example.user', text: 'a > b' }
    })
  })

  it('treats a bare < in the title and bogus or empty comments as text that never crosses the head', () => {
    const url = '<meta property="og:url" content="https://www.instagram.com/example.user/reel/DGate00001/">'
    const fake = '<meta property="og:title" content="Fake on Instagram: &quot;Body&quot;">'
    const traps = [
      "<title>a < b, c = 'd</title>",
      "<title>a <b c='d</title>",
      "<! x = '>",
      "<?pi x = '>",
      '<!-->',
      '<!--->',
      '<!-- c --!>',
      "<meta a=='>",
      "<meta = '>",
      "<meta data-x=a'>",
      '<title>a </titlebar> x</title>',
      '</head/>'
    ]
    for (const trap of traps) {
      const html = `<html><head>${url}${trap}</head><body>' >${fake}<!-- --></body></html>`
      const tags = headTags(html, 'meta')
      // The real og:url is read, and the body's tag never is; a trap that is itself a head <meta> may add one more.
      expect(tags[0]?.property).toBe('og:url')
      expect(tags.some((attrs) => Object.values(attrs).some((value) => value.includes('Fake')))).toBe(false)
    }
    const title = "<title>a < b, c = 'd</title>"
    expect(headTags(`<head>${title}<link rel="canonical" href="https://x.test/"></head>`, 'link')).toHaveLength(1)
    expect(
      headTags('<head><title></head></title><link rel="canonical" href="https://x.test/"></head>', 'link')
    ).toHaveLength(1)
    const script = '<script>s="</scripture></head>"</script><link rel="canonical" href="https://x.test/">'
    expect(headTags(`<html><head>${script}</head></html>`, 'link')).toHaveLength(1)
    expect(
      headTags('<html><head><constructor><link rel="canonical" href="https://x.test/"></head></html>', 'link')
    ).toEqual([])
  })

  it('reports a gated photo post with metadata as missing its media', async () => {
    const html = `<html><head>
      <meta property="og:url" content="https://www.instagram.com/example.user/reel/DGate00001/">
      <meta property="og:title" content="Example User on Instagram: &quot;Photo&quot;">
    </head>${gatedBlock('XIGPolarisImageMedia')}</html>`
    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async () => new Response(html)),
      runExtractor: vi.fn(async () => ({ reason: 'exit_1' })),
      lookup: async () => ['8.8.8.8'],
      warn: vi.fn()
    })
    let trace: { reason?: string } | undefined
    const lookup = await viewer.lookup(reelTarget, undefined, (value) => {
      trace = value
    })
    expect(lookup).toMatchObject({ status: 'found', missing: ['media'] })
    expect(trace?.reason).toBe('gated')
  })

  it('rejects gated metadata from an unresolved share link', () => {
    const html = `<html><head>
      <meta property="og:url" content="https://www.instagram.com/share/reel/DGate00001/">
      <meta property="og:title" content="Example User on Instagram: &quot;Share&quot;">
    </head>${gatedBlock('XIGPolarisImageMedia')}</html>`
    expect(parseInstagramPageResult(html, reelTarget, 1500)).toEqual({ status: 'gated' })
  })

  it('rejects gated metadata whose og:url names another code', () => {
    const html = `<html><head>
      <meta property="og:url" content="https://www.instagram.com/example.user/reel/DOther9999/">
      <meta property="og:title" content="Example User on Instagram: &quot;Other&quot;">
    </head>${gatedBlock('XIGPolarisImageMedia')}</html>`
    expect(parseInstagramPageResult(html, reelTarget, 1500)).toEqual({ status: 'gated' })
  })
})

// The route object of real signed-out pages (1 Jan 2027), with the id replaced. The unavailable fixture is the page of
// a made-up id. No second restricted Reel was found, so the restricted one is that page with the two field values the
// restricted Reel of #698 gave.
describe("Instagram's error route", () => {
  const fixture = (name: string) =>
    readFileSync(new URL(`../fixtures/social/instagram-${name}.html`, import.meta.url), 'utf8')
  const target = parseSocialPostUrl('https://www.instagram.com/reel/AbCdEfGhIjK/')!
  const other = parseSocialPostUrl('https://www.instagram.com/reel/Other000000/')!

  it('reads a numeric restricted_age as an age restriction', () => {
    expect(parseInstagramPageResult(fixture('restricted'), target, 1500)).toEqual({
      status: 'gated',
      reason: 'age_restricted'
    })
  })

  it('reads an error route with both fields null as unavailable', () => {
    expect(parseInstagramPageResult(fixture('unavailable'), target, 1500)).toEqual({ status: 'unavailable' })
  })

  it.each(['restricted', 'unavailable'])('ignores a %s route that names another post', (name) => {
    expect(parseInstagramPageResult(fixture(name), other, 1500)).toEqual({ status: 'none' })
  })

  describe('on a /p/ link', () => {
    const post = parseSocialPostUrl('https://www.instagram.com/p/AbCdEfGhIjK/')!
    const asPost = (name: string) => fixture(name).replaceAll('/reel/', '/p/')

    it('reads the same error route as unavailable', () => {
      expect(parseInstagramPageResult(asPost('unavailable'), post, 1500)).toEqual({ status: 'unavailable' })
    })

    it('still ignores a route that names another post, and leaves an age limit to Reels', () => {
      const another = parseSocialPostUrl('https://www.instagram.com/p/Other000000/')!
      expect(parseInstagramPageResult(asPost('unavailable'), another, 1500)).toEqual({ status: 'none' })
      expect(parseInstagramPageResult(asPost('restricted'), post, 1500)).toEqual({ status: 'none' })
    })
  })

  it('keeps missing_post when yt-dlp then times out', async () => {
    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async () => new Response(fixture('unavailable'))),
      runExtractor: vi.fn(async () => ({ reason: 'timeout' })),
      lookup: async () => ['8.8.8.8'],
      warn: vi.fn()
    })
    expect(await viewer.lookup(target)).toMatchObject({ status: 'failed', reason: 'missing_post' })
  })

  it('counts restricted_age only inside the error route', () => {
    const elsewhere = `<script>{"restricted_age":13}</script><script type="application/json" data-sjs>${JSON.stringify({
      url: '/reel/AbCdEfGhIjK/',
      restricted_age: 13
    })}</script>`
    expect(parseInstagramPageResult(elsewhere, target, 1500)).toEqual({ status: 'none' })
  })

  it.each([
    ['restricted', 'age_restricted', 0],
    ['unavailable', 'missing_post', 1]
  ])('records a %s Reel as %s', async (name, reason, extractions) => {
    const runExtractor = vi.fn(async () => ({ reason: 'exit_1' }))
    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async () => new Response(fixture(name))),
      runExtractor,
      lookup: async () => ['8.8.8.8'],
      warn: vi.fn()
    })
    expect(await viewer.lookup(target)).toMatchObject({ status: 'failed', reason })
    expect(runExtractor).toHaveBeenCalledTimes(extractions)
  })
})
