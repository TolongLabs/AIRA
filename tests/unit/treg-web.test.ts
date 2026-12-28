import { describe, expect, it, vi } from 'vitest'
import { createSearchDepth } from '../../src/tools/search-depth.js'
import { createTregWebSearch } from '../../src/tools/treg.js'
import { createTurnSources } from '../../src/turn/sources.js'

const webRow = (slug: string, extra: Record<string, unknown> = {}) => ({
  title: slug,
  url: `https://example.test/${slug}`,
  snippet: `About ${slug}`,
  ...extra
})
const MENU = { title: 'Café menu', url: 'https://cafe.example/menu', snippet: 'See our drinks.' }
const FIELDS = [{ kind: 'price' as const, subject: 'Oat latte' }]
const QUERY = 'oat latte price'
const failing = () =>
  vi.fn(async () => {
    throw new Error('primary down')
  })
const menuFallback = () => vi.fn(async () => [MENU])

function turn(signal = new AbortController().signal) {
  return {
    callId: 'search-1',
    sources: createTurnSources(),
    deadline: Date.now() + 30_000,
    callDeadline: Date.now() + 15_000,
    now: () => new Date(),
    signal
  }
}

describe('createTregWebSearch', () => {
  it('posts the query to the free route and returns capped, cleaned rows', async () => {
    const controller = new AbortController()
    let seen: Record<string, unknown> = {}
    const search = createTregWebSearch('test-token', async (input, init) => {
      seen = {
        url: String(input),
        method: init?.method,
        redirect: init?.redirect,
        signal: init?.signal,
        token: new Headers(init?.headers).get('X-Treg-Token'),
        body: JSON.parse(String(init?.body))
      }
      return Response.json({
        output: {
          results: [
            webRow('one', { snippet: 'a'.repeat(400), secret: 'dont-leak' }),
            webRow('one', { url: 'https://example.test/one?utm_source=test', snippet: 'duplicate' }),
            webRow('private', { url: 'http://127.0.0.1/private' }),
            webRow('bad', { url: 'ftp://example.test/file' }),
            ...['two', 'three', 'four', 'five', 'six', 'seven'].map((slug) => webRow(slug))
          ]
        }
      })
    })
    const results = await search('museum', controller.signal)
    expect(seen).toMatchObject({
      url: 'https://treg.to/call/treg.web.search:free',
      method: 'POST',
      redirect: 'error',
      token: 'test-token',
      body: { q: 'museum' }
    })
    expect(seen.signal).toBe(controller.signal)
    expect(results.map((r) => r.url)).toEqual(
      ['one', 'two', 'three', 'four', 'five'].map((s) => `https://example.test/${s}`)
    )
    expect(results[0]?.snippet).toHaveLength(300)
    expect(Object.keys(results[0]!).sort()).toEqual(['snippet', 'title', 'url'])
    expect(JSON.stringify(results)).not.toContain('dont-leak')
  })

  it.each(['museum @cafe', '1'.repeat(8), 'www.example.test museum', 'museum\ncafes'])(
    'rejects query %j before any network call',
    async (query) => {
      const fetcher = vi.fn(async () => Response.json({ output: { results: [webRow('one')] } }))
      await expect(createTregWebSearch('test-token', fetcher)(query, new AbortController().signal)).rejects.toThrow()
      expect(fetcher).not.toHaveBeenCalled()
    }
  )

  it.each([429, 503])('throws on HTTP %i without disclosing the error body', async (status) => {
    const fetcher = vi.fn(async () => new Response('provider secret', { status }))
    const error = await createTregWebSearch('test-token', fetcher)('museum', new AbortController().signal).catch(
      (c) => c
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain('provider secret')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['empty results', { output: { results: [] } }],
    ['missing results', { output: {} }],
    ['non-array results', { output: { results: 'rows' } }],
    ['no usable rows', { output: { results: [null, 42, {}, { url: 42 }] } }],
    ['only filtered rows', { output: { results: [webRow('x', { url: 'https://localhost/x' })] } }]
  ])('throws for %s', async (_name, body) => {
    const search = createTregWebSearch('test-token', async () => Response.json(body))
    await expect(search('museum', new AbortController().signal)).rejects.toThrow()
  })
})

describe('searchFallback recovery', () => {
  it('recovers a thrown plain search once, with the usual source id', async () => {
    const primary = failing()
    const fallback = menuFallback()
    const ctx = turn()
    const tool = createSearchDepth({ search: { search: primary }, searchFallback: fallback })
    await expect(tool.plain(QUERY, ctx)).resolves.toEqual([{ ...MENU, source: 's1' }])
    expect(primary).toHaveBeenCalledTimes(1)
    expect(fallback).toHaveBeenCalledExactlyOnceWith(QUERY, ctx.signal)
    expect(ctx.sources.find({ source: 's1' })).toMatchObject({ url: MENU.url })
  })

  it('recovers a thrown initial deeper search', async () => {
    const fallback = vi.fn(async () => [{ ...MENU, snippet: 'Oat latte RM 14.' }])
    const tool = createSearchDepth({ search: { search: failing() }, searchFallback: fallback })
    const { brief } = await tool.deep({ query: QUERY, fields: FIELDS }, turn())
    expect(brief).toEqual({
      passages: [{ source: 's1', url: MENU.url, text: 'Oat latte RM 14.' }],
      stillMissing: 'Still missing: none.'
    })
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      'throws',
      vi.fn(async () => {
        throw new Error('fallback down')
      })
    ],
    ['returns nothing', vi.fn(async () => [])]
  ])('preserves the first error when recovery %s', async (_name, fallback) => {
    const tool = createSearchDepth({ search: { search: failing() }, searchFallback: fallback })
    await expect(tool.plain(QUERY, turn())).rejects.toThrow('primary down')
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it.each(['empty success', 'abort'] as const)('does not recover on %s', async (mode) => {
    const controller = new AbortController()
    const primary = vi.fn(async () => {
      if (mode === 'abort') controller.abort()
      if (mode === 'empty success') return []
      throw new Error('primary down')
    })
    const fallback = menuFallback()
    const tool = createSearchDepth({ search: { search: primary }, searchFallback: fallback })
    const pending = tool.plain(QUERY, turn(controller.signal))
    if (mode === 'empty success') await expect(pending).resolves.toEqual([])
    else await expect(pending).rejects.toThrow('primary down')
    expect(fallback).not.toHaveBeenCalled()
  })

  it('does not recover a failed local retry in the same turn', async () => {
    const primary = vi
      .fn()
      .mockRejectedValueOnce(new Error('primary down'))
      .mockRejectedValueOnce(new Error('retry down'))
    const fallback = menuFallback()
    const tool = createSearchDepth(
      { search: { search: primary }, searchFallback: fallback },
      { maxSearches: 3, maxPages: 0, maxProviderCalls: 5 }
    )
    const { brief } = await tool.deep({ query: QUERY, localQuery: 'harga oat latte', fields: FIELDS }, turn())
    expect(primary).toHaveBeenCalledTimes(2)
    expect(fallback).toHaveBeenCalledTimes(1)
    expect(brief).toEqual({ passages: [], stillMissing: 'Still missing: Oat latte (price).' })
  })

  it.each([
    { maxSearches: 1, maxPages: 1, maxProviderCalls: 3 },
    { maxSearches: 2, maxPages: 1, maxProviderCalls: 1 }
  ])('does not recover when a shared budget is spent (%#)', async (config) => {
    const fallback = menuFallback()
    const tool = createSearchDepth({ search: { search: failing() }, searchFallback: fallback }, config)
    await expect(tool.plain(QUERY, turn())).rejects.toThrow('primary down')
    expect(fallback).not.toHaveBeenCalled()
  })

  it('recovery consumes both shared budgets, blocking the local retry and page reads', async () => {
    const primary = failing()
    const fallback = menuFallback()
    const read = vi.fn(async () => ({ title: '', text: 'Oat latte RM 14.' }))
    const tool = createSearchDepth(
      { search: { search: primary }, searchFallback: fallback, searchPage: { read } },
      { maxSearches: 2, maxPages: 1, maxProviderCalls: 2 }
    )
    const { brief } = await tool.deep({ query: QUERY, localQuery: 'harga oat latte', fields: FIELDS }, turn())
    expect(primary).toHaveBeenCalledTimes(1)
    expect(fallback).toHaveBeenCalledTimes(1)
    expect(read).not.toHaveBeenCalled()
    expect(brief).toEqual({ passages: [], stillMissing: 'Still missing: Oat latte (price).' })
  })
})
