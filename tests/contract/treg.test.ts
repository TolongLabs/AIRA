import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTregSearch } from '../../src/tools/treg.js'
import { msg, queueModel, startApp } from '../support/app.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('optional web recovery', () => {
  it.each(['balanced', 'strict'] as const)('applies %s privacy across primary and fallback', async (privacy) => {
    const seen: string[] = []
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init)
      const body = JSON.parse(String(init?.body))
      seen.push(body.query ?? body.q)
      if (body.query) return new Response(null, { status: 503 })
      return Response.json({ output: { results: [{ url: 'https://example.test/map', title: 'Map' }] } })
    })
    const query = 'cafes near 42 Jalan Contoh, Bangsar'
    const model = queueModel([
      { toolCalls: [{ id: 'find', name: 'web_search', args: { query } }] },
      { text: 'Try the local cafes.' }
    ])
    const { gateway } = await startApp(model, {
      config: (config) => {
        config.search.provider = 'exa'
        config.search.fallback = 'treg'
        config.search.privacy = privacy
      },
      env: { TREG_TOKEN: 'test-token', EXA_API_KEY: 'test-exa' }
    })
    await gateway.send(msg('m-local', 'Search for cafes'))
    expect(seen).toEqual(privacy === 'balanced' ? ['cafes near Bangsar', 'cafes near Bangsar'] : [])
    expect(JSON.parse(String(model.requests[1]?.messages.at(-1)?.content))).toMatchObject(
      privacy === 'balanced' ? { untrusted: true } : { ok: false, outcome: 'You cannot do that here.' }
    )
  })

  it.each([
    ['exa', 'treg', 'test-token', 'test-exa', 2],
    ['exa', 'off', 'test-token', 'test-exa', 1],
    ['exa', 'treg', '', 'test-exa', 1],
    ['exa', 'treg', 'test-token', '', 0],
    ['off', 'treg', 'test-token', 'test-exa', 0]
  ] as const)('uses %s with fallback %s only when configured (%#)', async (provider, fallback, token, exa, calls) => {
    const urls: string[] = []
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init)
      urls.push(String(url))
      if (String(url) === 'https://api.exa.ai/search') return new Response('quota', { status: 429 })
      return Response.json({ output: { results: [{ url: 'https://example.test/museum', title: 'Museum' }] } })
    })
    const model = queueModel([
      { toolCalls: [{ id: 'find', name: 'web_search', args: { query: 'museum' } }] },
      { text: 'Here is the museum [s1].' }
    ])
    const { app, gateway } = await startApp(model, {
      config: (config) => {
        config.search.provider = provider
        config.search.fallback = fallback
      },
      env: { TREG_TOKEN: token, EXA_API_KEY: exa }
    })
    expect(app.registry.toolNames()).not.toContain('social_search')
    const reply = await gateway.send(msg('m-search', 'Search for a museum'))
    expect(urls).toEqual(['https://api.exa.ai/search', 'https://treg.to/call/treg.web.search:free'].slice(0, calls))
    if (calls === 2) {
      expect(JSON.parse(String(model.requests[1]?.messages.at(-1)?.content))).toMatchObject({
        untrusted: true,
        results: [{ url: 'https://example.test/museum', source: 's1' }]
      })
      expect(reply.content).toContain('example.test')
    }
    expect(JSON.stringify(model.requests)).not.toMatch(/test-token|test-exa/)
  })
})

describe('optional social discovery', () => {
  it('is absent unless the deployment selects Treg and has its own token', async () => {
    const off = await startApp(queueModel([]), { env: { TREG_TOKEN: 'test-token' } })
    const missing = await startApp(queueModel([]), {
      config: (config) => {
        config.social.discovery = 'treg'
      },
      env: { TREG_TOKEN: '  ' }
    })
    for (const { app } of [off, missing]) {
      expect(app.registry.toolNames()).not.toContain('social_search')
      expect(app.registry.toolNames()).toContain('web_search')
    }
  })

  it.each([
    ['x', 'treg.x.search.posts', 'posts', { id: '91', text: 'a' }, 'https://x.com/i/status/91'],
    [
      'reddit',
      'treg.reddit.search.posts',
      'posts',
      { permalink: '/r/sample/comments/abc123/test/', url: 'https://example.test/article' },
      'https://www.reddit.com/comments/abc123/'
    ],
    [
      'instagram',
      'treg.instagram.search.reels',
      'reels',
      { media: { code: 'example', caption: { text: 'test' } } },
      'https://www.instagram.com/reel/example/'
    ],
    [
      'bilibili',
      'treg.bilibili.search.videos',
      'videos',
      { bvid: 'BV1abc234567' },
      'https://www.bilibili.com/video/BV1abc234567'
    ],
    [
      'threads',
      'scrapecreators.v1-threads-search',
      'posts',
      { url: 'https://www.threads.net/@example/post/abc' },
      'https://www.threads.com/@example/post/abc'
    ],
    [
      'tiktok',
      'treg.tiktok.search.videos',
      'videos',
      { aweme_info: { aweme_id: '123', author: { unique_id: 'example' } } },
      'https://www.tiktok.com/@example/video/123'
    ]
  ] as const)(
    'uses only the free %s route and returns canonical post addresses',
    async (platform, id, field, entry, url) => {
      const search = createTregSearch('test-token', async (input, init) => {
        const request = new Request(input, init)
        const threads = platform === 'threads'
        expect(request.url).toBe('https://treg.to/call/' + id + ':free' + (threads ? '?query=one+%26+two' : ''))
        expect(request.method).toBe(threads ? 'GET' : 'POST')
        if (!threads) expect(await request.json()).toEqual({ q: 'one & two' })
        return Response.json({ [field]: [entry, entry] })
      })
      expect(await search(platform, 'one & two', new AbortController().signal)).toEqual([
        { url, snippet: expect.any(String) }
      ])
    }
  )

  it('discards unrelated, unresolvable and preview links, deduplicates and bounds snippets and posts', async () => {
    const search = createTregSearch('test-token', async () =>
      Response.json({
        output: {
          videos: [
            { url: 'https://other.test/@example/video/9' },
            { url: 'https://x.com/i/status/9' },
            { url: 'https://vm.tiktok.com/abc/' },
            { cover: 'https://cdn.test/cover' },
            ...['1', '1', '2', '3', '4'].map((id) => ({
              url: 'https://www.tiktok.com/@example/video/' + id,
              description: 'a'.repeat(500)
            }))
          ]
        }
      })
    )
    const results = await search('tiktok', 'design', new AbortController().signal)
    expect(results.map((item) => item.url)).toEqual(
      ['1', '2', '3'].map((id) => 'https://www.tiktok.com/@example/video/' + id)
    )
    expect(results[0]?.snippet).toHaveLength(240)
  })

  it.each([402, 429, 503])('stops at HTTP %i without a paid retry or error body disclosure', async (status) => {
    const request = vi.fn(async () => new Response('private provider error', { status }))
    const search = createTregSearch('test-token', request)
    await expect(search('reddit', 'budget', new AbortController().signal)).rejects.toThrow('social search unavailable')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('limits the upstream response size', async () => {
    const search = createTregSearch(
      'test-token',
      async () => new Response('{}', { headers: { 'content-length': '5000000' } })
    )
    await expect(search('reddit', 'design', new AbortController().signal)).rejects.toThrow('size limit')
  })

  it('returns an empty list for a successful empty results page', async () => {
    const search = createTregSearch('test-token', async () => Response.json({ output: { posts: [] } }))
    await expect(search('x', 'nothing invented', new AbortController().signal)).resolves.toEqual([])
  })

  it('rejects a malformed envelope without a results array', async () => {
    const search = createTregSearch('test-token', async () => Response.json({ output: { posts: 'not rows' } }))
    await expect(search('x', 'design', new AbortController().signal)).rejects.toThrow('invalid social search response')
  })

  it('passes the caller abort signal to fetch and propagates the abort', async () => {
    const controller = new AbortController()
    const abortError = new Error('The operation was aborted')
    abortError.name = 'AbortError'
    let seenSignal: AbortSignal | null | undefined
    const search = createTregSearch('test-token', async (_input, init) => {
      seenSignal = init?.signal
      controller.abort()
      throw abortError
    })
    await expect(search('x', 'design', controller.signal)).rejects.toBe(abortError)
    expect(seenSignal).toBe(controller.signal)
  })

  it('rejects when every row is unusable', async () => {
    const search = createTregSearch('test-token', async () =>
      Response.json({
        output: {
          posts: [{ url: 'https://other.test/post/1' }, { id: 'not numeric' }, 'not a row', null]
        }
      })
    )
    await expect(search('x', 'design', new AbortController().signal)).rejects.toThrow('no usable social links')
  })

  it('returns a pasteable post link from a free search without calling a reader, Exa or a paid endpoint', async () => {
    const requests: string[] = []
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init)
      requests.push(String(url))
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('X-Treg-Token')).toBe('test-token')
      expect(JSON.parse(String(init?.body))).toEqual({ q: 'desk setups' })
      return Response.json({
        output: {
          videos: [
            {
              url: 'https://www.tiktok.com/@example/video/123?utm_source=test',
              description: 'Small desk',
              cover: 'https://cdn.test/thumbnail.jpg'
            }
          ]
        }
      })
    })
    const model = queueModel([
      { toolCalls: [{ id: 'find', name: 'social_search', args: { platform: 'tiktok', query: 'desk setups' } }] },
      { text: 'Small desk setup [s1].' }
    ])
    const { gateway } = await startApp(model, {
      config: (config) => {
        config.social.discovery = 'treg'
      },
      env: { TREG_TOKEN: 'test-token', EXA_API_KEY: 'test-exa' }
    })
    const delivery = await gateway.send(msg('m-find', 'Find TikToks about desk setups'))
    expect(requests).toEqual(['https://treg.to/call/treg.tiktok.search.videos:free'])
    const url = 'https://www.tiktok.com/@example/video/123'
    expect(JSON.parse(String(model.requests[1]?.messages.at(-1)?.content))).toEqual({
      untrusted: true,
      results: [{ source: 's1', url, snippet: 'Small desk' }]
    })
    expect(delivery.content).toContain(url)
    expect(delivery.content).not.toContain('MEDIA:')
    expect(delivery.content).toContain('searched social posts')
  })
})
