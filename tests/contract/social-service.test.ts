import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { parseSocialPostUrl } from '../../src/social/urls.js'
import { createSocialPostViewer as buildViewer } from '../../src/social/viewer.js'

const createSocialPostViewer = (
  settings: Parameters<typeof buildViewer>[0],
  dependencies: Parameters<typeof buildViewer>[1] = {}
) =>
  buildViewer(settings, {
    fetcher: vi.fn(async () => {
      throw new Error('unexpected fetch')
    }),
    runExtractor: vi.fn(async () => ({ reason: 'unused' })),
    lookup: async () => ['8.8.8.8'],
    ...dependencies
  })

const settings = {
  timeoutMs: 1000,
  maxTextChars: 1500,
  cacheTtlMs: 900_000,
  maxCacheEntries: 2,
  ytDlpPath: 'yt-dlp'
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

function blueskyVideoThread(did: string, cid: string) {
  return {
    thread: {
      post: {
        author: { did, handle: 'example_user.bsky.social', displayName: 'Example Person' },
        record: {
          createdAt: '2026-10-06T00:00:00.000Z',
          text: 'A video post',
          embed: { video: { ref: { $link: cid }, mimeType: 'video/mp4', size: 42 } }
        },
        embed: { $type: 'app.bsky.embed.video#view', thumbnail: 'https://cdn.bsky.app/video-cover' }
      }
    }
  }
}

function plcDocument(serviceEndpoint: string) {
  return {
    service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint }]
  }
}

describe('SocialPostViewer', () => {
  it('fetches and caches one normalized X post by platform and post ID', async () => {
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ tweet: { id: '123', text: 'post', author: { screen_name: 'example_user' } } })
    )
    const viewer = createSocialPostViewer(settings, { fetcher })
    const target = parseSocialPostUrl('https://x.com/example_user/status/123')!

    const first = await viewer.lookup(target)
    const second = await viewer.lookup(target)

    expect(first).toMatchObject({ status: 'found', post: { platform: 'x', id: '123', text: 'post' } })
    expect(second).toEqual(first)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(String(fetcher.mock.calls[0]![0])).toBe('https://api.fxtwitter.com/status/123')
  })

  it('resolves Bluesky handles and requests a depth-zero post thread', async () => {
    const fetcher = vi
      .fn(async (_input: string | URL | Request, _init?: RequestInit) => jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ did: 'did:plc:abcdef123' }))
      .mockResolvedValueOnce(jsonResponse({ thread: { post: { record: { text: 'post' } } } }))
    const viewer = createSocialPostViewer(settings, { fetcher })

    await viewer.lookup(parseSocialPostUrl('https://bsky.app/profile/example_user.bsky.social/post/abc123')!)

    expect(String(fetcher.mock.calls[0]![0])).toBe(
      'https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=example_user.bsky.social'
    )
    const threadUrl = new URL(String(fetcher.mock.calls[1]![0]))
    expect(threadUrl.origin).toBe('https://public.api.bsky.app')
    expect(threadUrl.pathname).toBe('/xrpc/app.bsky.feed.getPostThread')
    expect(threadUrl.searchParams.get('uri')).toBe('at://did:plc:abcdef123/app.bsky.feed.post/abc123')
    expect(threadUrl.searchParams.get('depth')).toBe('0')
    expect(threadUrl.searchParams.get('parentHeight')).toBe('0')
  })

  it('skips Bluesky handle resolution when the post URL already has a DID', async () => {
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ thread: { post: { record: { text: 'post' } } } })
    )
    const viewer = createSocialPostViewer(settings, { fetcher })

    await viewer.lookup(parseSocialPostUrl('https://bsky.app/profile/did:plc:abcdef123/post/abc123')!)

    expect(fetcher).toHaveBeenCalledOnce()
    expect(new URL(String(fetcher.mock.calls[0]![0])).searchParams.get('uri')).toBe(
      'at://did:plc:abcdef123/app.bsky.feed.post/abc123'
    )
  })

  it('resolves a Bluesky video blob to its public PDS URL', async () => {
    const did = 'did:plc:abcdef123'
    const cid = 'bafkreifkphpesihcwllhvyazux4ho33nf4obttkmblbj3d4fhdtkllmdpy'
    const fetcher = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input)
      return url.startsWith('https://plc.directory/')
        ? jsonResponse(plcDocument('https://8.8.8.8/'))
        : jsonResponse(blueskyVideoThread(did, cid))
    })
    const viewer = createSocialPostViewer(settings, { fetcher })
    const target = parseSocialPostUrl(`https://bsky.app/profile/${did}/post/abc123`)!

    const result = await viewer.lookup(target)

    expect(result).toMatchObject({
      status: 'found',
      post: {
        video: {
          url: `https://8.8.8.8/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`,
          bytes: 42,
          headers: null,
          hasAudio: null
        }
      }
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(String(fetcher.mock.calls[1]![0])).toBe(`https://plc.directory/${did}`)
    expect(fetcher.mock.calls[1]![1]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('keeps a Bluesky post found when PLC lookup returns 404', async () => {
    const did = 'did:plc:abcdef123'
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      String(input).startsWith('https://plc.directory/')
        ? jsonResponse({}, 404)
        : jsonResponse(blueskyVideoThread(did, 'bafkreifkphpesihcwllhvyazux4ho33nf4obttkmblbj3d4fhdtkllmdpy'))
    )
    const viewer = createSocialPostViewer(settings, { fetcher })
    const target = parseSocialPostUrl(`https://bsky.app/profile/${did}/post/abc123`)!

    const result = await viewer.lookup(target)

    expect(result).toMatchObject({ status: 'found', post: { video: null } })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('gives up on a slow PLC lookup without losing the post', async () => {
    vi.useRealTimers()
    const did = 'did:plc:abcdef123'
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).startsWith('https://plc.directory/')) {
        return jsonResponse(blueskyVideoThread(did, 'bafkreifkphpesihcwllhvyazux4ho33nf4obttkmblbj3d4fhdtkllmdpy'))
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      })
    })
    const viewer = createSocialPostViewer({ ...settings, timeoutMs: 10_000 }, { fetcher })
    const target = parseSocialPostUrl(`https://bsky.app/profile/${did}/post/abc123`)!

    const startedAt = Date.now()
    const result = await viewer.lookup(target)

    expect(result).toMatchObject({ status: 'found', post: { video: null } })
    expect(Date.now() - startedAt).toBeLessThan(5_000)
  })

  it('keeps a Bluesky post found when PLC lookup throws', async () => {
    const did = 'did:plc:abcdef123'
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      if (String(input).startsWith('https://plc.directory/')) throw new Error('PLC unavailable')
      return jsonResponse(blueskyVideoThread(did, 'bafkreifkphpesihcwllhvyazux4ho33nf4obttkmblbj3d4fhdtkllmdpy'))
    })
    const viewer = createSocialPostViewer(settings, { fetcher })
    const target = parseSocialPostUrl(`https://bsky.app/profile/${did}/post/abc123`)!

    const result = await viewer.lookup(target)

    expect(result).toMatchObject({ status: 'found', post: { video: null } })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['non-HTTPS endpoint', 'http://8.8.8.8'],
    ['private endpoint', 'https://127.0.0.1']
  ])('keeps a Bluesky post found when its PDS has a %s', async (_name, endpoint) => {
    const did = 'did:plc:abcdef123'
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      String(input).startsWith('https://plc.directory/')
        ? jsonResponse(plcDocument(endpoint))
        : jsonResponse(blueskyVideoThread(did, 'bafkreifkphpesihcwllhvyazux4ho33nf4obttkmblbj3d4fhdtkllmdpy'))
    )
    const viewer = createSocialPostViewer(settings, { fetcher })
    const target = parseSocialPostUrl(`https://bsky.app/profile/${did}/post/abc123`)!

    const result = await viewer.lookup(target)

    expect(result).toMatchObject({ status: 'found', post: { video: null } })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('does not resolve a Bluesky video PDS for did:web authors', async () => {
    const did = 'did:web:example.example'
    const fetcher = vi.fn(async (_input: string | URL | Request) =>
      jsonResponse(blueskyVideoThread(did, 'bafkreifkphpesihcwllhvyazux4ho33nf4obttkmblbj3d4fhdtkllmdpy'))
    )
    const viewer = createSocialPostViewer(settings, { fetcher })
    const target = parseSocialPostUrl(`https://bsky.app/profile/${did}/post/abc123`)

    const result = await viewer.lookup(target!)

    expect(result).toMatchObject({ status: 'found', post: { video: null } })
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('reuses a validated PDS endpoint across posts by the same DID', async () => {
    const did = 'did:plc:abcdef123'
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('https://plc.directory/')) return jsonResponse(plcDocument('https://8.8.8.8'))
      const id = new URL(url).searchParams.get('uri')?.split('/').at(-1)
      return jsonResponse(blueskyVideoThread(did, id === 'first' ? 'cid-first' : 'cid-second'))
    })
    const viewer = createSocialPostViewer(settings, { fetcher })

    const first = await viewer.lookup(parseSocialPostUrl(`https://bsky.app/profile/${did}/post/first`)!)
    const second = await viewer.lookup(parseSocialPostUrl(`https://bsky.app/profile/${did}/post/second`)!)

    expect(first).toMatchObject({ status: 'found', post: { video: { url: expect.stringContaining('cid-first') } } })
    expect(second).toMatchObject({ status: 'found', post: { video: { url: expect.stringContaining('cid-second') } } })
    expect(fetcher.mock.calls.filter(([input]) => String(input).startsWith('https://plc.directory/'))).toHaveLength(1)
  })

  it('returns a platform and status reason for unavailable posts without exposing response text', async () => {
    const fetcher = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response('secret token content', { status: 404 })
    )
    const warn = vi.fn()
    const viewer = createSocialPostViewer(settings, { fetcher, warn })

    await expect(viewer.lookup(parseSocialPostUrl('https://x.com/example_user/status/123')!)).resolves.toEqual({
      status: 'failed',
      platform: 'x',
      reason: 'http_404'
    })
    expect(warn).toHaveBeenCalledWith('x', 'http_404')
    expect(warn.mock.calls.flat().join(' ')).not.toContain('secret')
  })

  it('does not start a network lookup when already cancelled', async () => {
    const fetcher = vi.fn(async () => jsonResponse({}))
    const viewer = createSocialPostViewer(settings, { fetcher })
    expect(
      await viewer.lookup(parseSocialPostUrl('https://x.com/example_user/status/123')!, AbortSignal.abort())
    ).toEqual({ status: 'failed', platform: 'x', reason: 'timeout' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  // YouTube answers repeated requests from one home IP with a "confirm you're not a bot" wall (seen on the Pi);
  // its oEmbed endpoint has no such check and still gives the title, channel and thumbnail.
  it('falls back to YouTube oEmbed when yt-dlp is refused', async () => {
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({
        title: 'Me at the zoo',
        author_name: 'example_creator',
        author_url: 'https://www.youtube.com/@example_creator',
        thumbnail_url: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg'
      })
    )
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({ reason: 'exit_1' }))
    const viewer = createSocialPostViewer(settings, { fetcher, runExtractor, warn: vi.fn() })

    const result = await viewer.lookup(parseSocialPostUrl('https://youtu.be/jNQXAC9IVRw')!)

    expect(result).toMatchObject({
      status: 'found',
      post: {
        platform: 'youtube',
        authorHandle: 'example_creator',
        authorName: 'example_creator',
        text: 'Me at the zoo',
        imageUrl: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg',
        videoCount: 1
      }
    })
    const oembedUrl = new URL(String(fetcher.mock.calls[0]![0]))
    expect(oembedUrl.origin + oembedUrl.pathname).toBe('https://www.youtube.com/oembed')
    expect(oembedUrl.searchParams.get('url')).toBe('https://www.youtube.com/watch?v=jNQXAC9IVRw')
  })

  // yt-dlp only extracts Reddit-hosted video and takes ~9 s to refuse anything else, past the lookup budget,
  // while the post's comment feed answers in under a second for every kind of post.
  it('reads a Reddit post without hosted video from its comment feed, skipping yt-dlp', async () => {
    const feed = readFileSync(new URL('../fixtures/social/reddit-post.rss', import.meta.url), 'utf8')
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(feed))
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({ reason: 'exit_1' }))
    const viewer = createSocialPostViewer(settings, { fetcher, runExtractor, warn: vi.fn() })

    const result = await viewer.lookup(parseSocialPostUrl('https://www.reddit.com/r/osugame/comments/1x0b7lo/sample/')!)

    expect(result).toMatchObject({ status: 'found', post: { platform: 'reddit', authorHandle: 'poster_one' } })
    expect(runExtractor).not.toHaveBeenCalled()
    const feedUrl = new URL(String(fetcher.mock.calls[0]![0]))
    expect(feedUrl.origin + feedUrl.pathname).toBe('https://www.reddit.com/comments/1x0b7lo/.rss')
    expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get('user-agent')).toContain('Mozilla/5.0')
  })

  it('still asks yt-dlp for a Reddit-hosted video, keeping the feed entry if yt-dlp fails', async () => {
    const feed = readFileSync(new URL('../fixtures/social/reddit-post.rss', import.meta.url), 'utf8').replace(
      'https://i.redd.it/sample.jpeg',
      'https://v.redd.it/sample'
    )
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(feed))
    const refused = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({ reason: 'exit_1' }))
    const extracted = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({
      metadata: { title: 'From yt-dlp', uploader: 'poster_one', duration: 12 }
    }))

    const fromFeed = await createSocialPostViewer(settings, { fetcher, runExtractor: refused, warn: vi.fn() }).lookup(
      parseSocialPostUrl('https://www.reddit.com/comments/1x0b7lo/')!
    )
    const fromYtDlp = await createSocialPostViewer(settings, {
      fetcher,
      runExtractor: extracted,
      warn: vi.fn()
    }).lookup(parseSocialPostUrl('https://www.reddit.com/comments/1x0b7lo/')!)

    expect(refused).toHaveBeenCalled()
    expect(fromFeed).toMatchObject({ status: 'found', post: { authorHandle: 'poster_one', videoCount: 1 } })
    // The feed is the first reader, so its title stands; yt-dlp fills the field the feed lacks (fill-gaps rule).
    expect(fromYtDlp).toMatchObject({ status: 'found', post: { authorHandle: 'poster_one', durationSec: 12 } })
  })

  // Reddit refuses an IP it has flagged for both the feed and the JSON yt-dlp reads, so waiting ~9 s for yt-dlp
  // to be refused as well would only spend the turn's lookup budget.
  it('gives up at once when Reddit refuses the feed', async () => {
    const fetcher = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) => new Response('', { status: 429 })
    )
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({ reason: 'exit_1' }))
    const viewer = createSocialPostViewer(settings, { fetcher, runExtractor, warn: vi.fn() })

    expect(await viewer.lookup(parseSocialPostUrl('https://www.reddit.com/comments/1x0b7lo/')!)).toEqual({
      status: 'failed',
      platform: 'reddit',
      reason: 'http_429'
    })
    expect(runExtractor).not.toHaveBeenCalled()
  })

  it("keeps yt-dlp's failure reason when the Reddit feed has no post either", async () => {
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('<feed></feed>'))
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({ reason: 'exit_1' }))
    const viewer = createSocialPostViewer(settings, { fetcher, runExtractor, warn: vi.fn() })

    expect(await viewer.lookup(parseSocialPostUrl('https://www.reddit.com/comments/1x0b7lo/')!)).toEqual({
      status: 'failed',
      platform: 'reddit',
      reason: 'exit_1'
    })
  })

  it("keeps yt-dlp's failure reason when YouTube oEmbed fails too", async () => {
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => jsonResponse({}, 401))
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({ reason: 'exit_1' }))
    const viewer = createSocialPostViewer(settings, { fetcher, runExtractor, warn: vi.fn() })

    await expect(viewer.lookup(parseSocialPostUrl('https://youtu.be/jNQXAC9IVRw')!)).resolves.toEqual({
      status: 'failed',
      platform: 'youtube',
      reason: 'exit_1'
    })
  })

  it('keeps X available when yt-dlp platforms are disabled at startup', async () => {
    const fetcher = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ tweet: { id: '123', text: 'post' } })
    )
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({
      reason: 'binary_missing'
    }))
    const warn = vi.fn()
    const viewer = createSocialPostViewer(settings, { fetcher, runExtractor, warn })
    viewer.setYtDlpAvailable(false)

    await expect(viewer.lookup(parseSocialPostUrl('https://www.youtube.com/watch?v=abc_123')!)).resolves.toEqual({
      status: 'failed',
      platform: 'youtube',
      reason: 'binary_missing'
    })
    await expect(viewer.lookup(parseSocialPostUrl('https://x.com/example_user/status/123')!)).resolves.toMatchObject({
      status: 'found',
      post: { platform: 'x' }
    })
    expect(runExtractor).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('expires old cache entries and evicts the oldest when full', async () => {
    let now = 0
    const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      const id = String(url).split('/').at(-1)!
      return jsonResponse({ tweet: { id, text: id, author: { screen_name: 'example_user' } } })
    })
    const viewer = createSocialPostViewer({ ...settings, cacheTtlMs: 10 }, { fetcher, now: () => now })
    const first = parseSocialPostUrl('https://x.com/example_user/status/101')!
    const second = parseSocialPostUrl('https://x.com/example_user/status/102')!
    const third = parseSocialPostUrl('https://x.com/example_user/status/103')!

    await viewer.lookup(first)
    await viewer.lookup(second)
    await viewer.lookup(third)
    await viewer.lookup(first)
    await viewer.lookup(second)
    now = 11
    await viewer.lookup(second)

    expect(fetcher).toHaveBeenCalledTimes(6)
  })

  it('answers a cached post with the timestamp of the link asked about now', async () => {
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({
      metadata: { title: 'A video', uploader: 'someone', duration: 1200 }
    }))
    const viewer = createSocialPostViewer(settings, { fetcher: vi.fn(), runExtractor })

    await viewer.lookup(parseSocialPostUrl('https://youtu.be/jNQXAC9IVRw?t=10')!)
    const second = await viewer.lookup(parseSocialPostUrl('https://youtu.be/jNQXAC9IVRw?t=754')!)

    expect(runExtractor).toHaveBeenCalledOnce()
    expect(second).toMatchObject({ status: 'found', post: { target: { startSec: 754 } } })
  })

  it('logs structured social.lookup attempts without URLs, ids, content, raw bodies or secrets while preserving aggregate reasons', async () => {
    const captureLogger = (secrets: string[] = []) => {
      const entries: Record<string, unknown>[] = []
      const logger = createLogger({
        level: 'info',
        module: 'social',
        redactor: createRedactor({ secrets }),
        sink: (line) => entries.push(JSON.parse(line) as Record<string, unknown>)
      })
      return { entries, logger }
    }

    // 1. Readable X post
    {
      const { entries, logger } = captureLogger()
      const viewer = createSocialPostViewer(settings, {
        logger,
        fetcher: vi.fn(async () =>
          jsonResponse({ tweet: { text: 'Sensitive post text', author: { screen_name: 'u' } } })
        )
      })
      await viewer.lookup(parseSocialPostUrl('https://x.com/example_user/status/987654321012345?s=20')!)
      expect(entries).toEqual([
        expect.objectContaining({
          event: 'social.lookup',
          platform: 'x',
          status: 'readable',
          attempts: [{ readerId: 'x.fxtwitter', ok: true, ms: expect.any(Number) }]
        })
      ])
      expect(JSON.stringify(entries)).not.toMatch(/987654321012345|Sensitive post text|x\.com/)
    }

    // 2. Partial YouTube read: yt_dlp fails, oEmbed recovers
    {
      let clock = 100
      const { entries, logger } = captureLogger()
      const viewer = createSocialPostViewer(settings, {
        logger,
        now: () => {
          clock += 7
          return clock
        },
        runExtractor: vi.fn(async () => ({ reason: 'exit_1' })),
        fetcher: vi.fn(async () =>
          jsonResponse({
            title: 'Secret video title',
            author_name: 'Channel One',
            author_url: 'https://www.youtube.com/@c'
          })
        )
      })
      const result = await viewer.lookup(parseSocialPostUrl('https://youtu.be/jNQXAC9IVRw')!)
      expect(result).toMatchObject({ status: 'found', missing: ['video'] })
      expect(entries).toEqual([
        expect.objectContaining({
          event: 'social.lookup',
          platform: 'youtube',
          status: 'partial',
          attempts: [
            { readerId: 'yt_dlp', ok: false, reason: 'exit_1', ms: expect.any(Number) },
            { readerId: 'youtube.oembed', ok: true, ms: expect.any(Number) }
          ]
        })
      ])
      expect(JSON.stringify(entries)).not.toMatch(/jNQXAC9IVRw|Secret video title|youtu\.be|youtube\.com/)
    }

    // 3. Failed fallback chains populate internal reasons on silent readers while keeping aggregate reason and warning
    for (const scenario of [
      {
        url: 'https://www.reddit.com/r/example_sub/comments/1x0b7lo/title/?secret=tok_12345',
        platform: 'reddit',
        fetchResp: async () => new Response('raw reddit error body sk-secret-value', { status: 500 }),
        expectedFirst: { readerId: 'reddit.feed', ok: false, reason: 'http_500' }
      },
      {
        url: 'https://www.reddit.com/comments/1x0b7lo/',
        platform: 'reddit',
        fetchResp: async () => new Response('<feed></feed>'),
        expectedFirst: { readerId: 'reddit.feed', ok: false, reason: 'no_post_data' }
      },
      {
        url: 'https://www.instagram.com/p/DPost00001/?igsh=secret',
        platform: 'instagram',
        fetchResp: async () => new Response('raw ig body', { status: 404 }),
        expectedFirst: { readerId: 'instagram.page', ok: false, reason: 'http_404' }
      },
      {
        url: 'https://www.facebook.com/groups/12345/permalink/2921750018/',
        platform: 'facebook',
        fetchResp: async () => new Response('<html>blocked</html>'),
        expectedFirst: { readerId: 'facebook.page', ok: false, reason: 'no_post_data' }
      }
    ]) {
      const { entries, logger } = captureLogger(['tok_12345', 'sk-secret-value'])
      const viewer = createSocialPostViewer(settings, {
        logger,
        fetcher: vi.fn(scenario.fetchResp),
        runExtractor: vi.fn(async () => ({ reason: 'exit_1' }))
      })
      const lookup = await viewer.lookup(parseSocialPostUrl(scenario.url)!)
      expect(lookup).toEqual({ status: 'failed', platform: scenario.platform, reason: 'exit_1' })
      expect(entries).toEqual([
        expect.objectContaining({
          event: 'social.lookup',
          level: 'info',
          platform: scenario.platform,
          status: 'failed',
          reason: 'exit_1',
          attempts: [
            { ...scenario.expectedFirst, ms: expect.any(Number) },
            { readerId: 'yt_dlp', ok: false, reason: 'exit_1', ms: expect.any(Number) }
          ]
        }),
        expect.objectContaining({
          event: 'social.lookup_failed',
          level: 'warn',
          platform: scenario.platform,
          reason: 'exit_1'
        })
      ])
      const text = JSON.stringify(entries)
      expect(text).not.toMatch(/1x0b7lo|DPost00001|2921750018|tok_12345|sk-secret-value|raw |https:\/\//)
    }

    // 4. Non-fixed extractor reason strings are replaced with a fixed code in social.lookup
    {
      const { entries, logger } = captureLogger(['supersecret'])
      const viewer = createSocialPostViewer(settings, {
        logger,
        fetcher: vi.fn(async () => jsonResponse({}, 401)),
        runExtractor: vi.fn(async () => ({ reason: 'https://leak.example/p?token=supersecret raw error body' }))
      })
      await viewer.lookup(parseSocialPostUrl('https://youtu.be/jNQXAC9IVRw')!)
      const lookupEvent = entries.find((entry) => entry['event'] === 'social.lookup')
      expect(lookupEvent).toMatchObject({
        platform: 'youtube',
        status: 'failed',
        reason: 'unknown',
        attempts: [
          { readerId: 'yt_dlp', ok: false, reason: 'unknown', ms: expect.any(Number) },
          { readerId: 'youtube.oembed', ok: false, reason: 'http_401', ms: expect.any(Number) }
        ]
      })
      expect(JSON.stringify(lookupEvent)).not.toMatch(/leak\.example|supersecret|raw error|jNQXAC9IVRw/)
    }
  })

  it('fails a YouTube lookup when yt-dlp returns only a URL without duration or other fields', async () => {
    const runExtractor = vi.fn(async () => ({
      metadata: {
        formats: [{ url: 'https://video.example/stream.mp4', ext: 'mp4', protocol: 'https', vcodec: 'h264' }]
      }
    }))
    const fetcher = vi.fn(async () => jsonResponse({}, 404))
    const viewer = createSocialPostViewer(settings, { fetcher, runExtractor, warn: vi.fn() })

    expect(await viewer.lookup(parseSocialPostUrl('https://youtu.be/jNQXAC9IVRw')!)).toEqual({
      status: 'failed',
      platform: 'youtube',
      reason: 'no_post_data'
    })
  })
})
