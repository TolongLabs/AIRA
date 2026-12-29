import { describe, expect, it, vi } from 'vitest'
import { rankPhotoCandidates } from '../../src/tools/photo-candidates.js'
import { createSerpApiPhotoSearch, discoverPhotoCandidates } from '../../src/tools/photo-discovery.js'

const hit = (position: number, title: string, host: string, filename = 'opaque.jpg') => ({
  position,
  title,
  link: `https://${host}/article`,
  original: `https://${host}/${filename}`,
  original_width: 800,
  original_height: 600
})
const result = (hits: unknown[], spelling_fix?: string) => ({
  images_results: hits,
  search_information: { spelling_fix }
})
const response = (body: unknown) => new Response(JSON.stringify(body))
const signal = new AbortController().signal

describe('dedicated photo discovery', () => {
  it('uses image-specific title evidence even when a page filename is opaque or aliased', async () => {
    const fetch = vi.fn(async (_input: Parameters<typeof globalThis.fetch>[0]) =>
      response(
        result([
          hit(1, 'Mount Tahan map', 'maps.example.test'),
          hit(2, 'Sunrise on Mount Tahan', 'photo.example.test', 'gunung-tahan.jpg'),
          hit(3, 'Mount Everest', 'other.example.test')
        ])
      )
    )
    const port = createSerpApiPhotoSearch({ apiKey: 'fixture-key', fetch })
    const found = await port.find({ subject: 'Mount Tahan', query: 'Mount Tahan photo' }, signal)
    const ranked = rankPhotoCandidates('Mount Tahan', found.candidates)
    expect(ranked.map((x) => x.url)).toEqual(['https://photo.example.test/gunung-tahan.jpg'])
    const url = new URL(String(fetch.mock.calls[0]?.[0]))
    expect(url.searchParams.get('engine')).toBe('google_images')
    expect(url.searchParams.get('q')).toBe('Mount Tahan photo')
    expect(url.searchParams.get('safe')).toBe('active')
  })
  it('uses a one-edit provider spelling correction without changing the frozen subject', async () => {
    const port = createSerpApiPhotoSearch({
      apiKey: 'fixture-key',
      fetch: async () => response(result([hit(1, 'Palace of Versailles', 'palace.example.test')], 'Versailles photo'))
    })
    const found = await port.find({ subject: 'Versailes', query: 'Versailes photo' }, signal)
    expect(found.comparisonSubject).toBe('versailles')
    expect(
      rankPhotoCandidates('Versailes', found.candidates, { comparisonSubject: found.comparisonSubject })
    ).toHaveLength(1)
  })
  it('requires a unique source-domain quorum for a longer typo rather than trusting a false spelling suggestion', async () => {
    const hits = [
      hit(1, 'Prairie dog - Encyclopedia', 'one.example.org'),
      hit(2, 'Prairie Dog | Wildlife', 'two.example.com'),
      hit(3, 'Prairie dog | Zoo', 'three.example.net')
    ]
    const port = createSerpApiPhotoSearch({
      apiKey: 'fixture-key',
      fetch: async () => response(result(hits, 'pirate dog photo'))
    })
    const found = await port.find({ subject: 'a pirarae dog', query: 'a pirarae dog photo' }, signal)
    expect(found.comparisonSubject).toBe('prairie dog')
    expect(
      rankPhotoCandidates('a pirarae dog', found.candidates, { comparisonSubject: found.comparisonSubject })
    ).toHaveLength(3)
    const weak = createSerpApiPhotoSearch({
      apiKey: 'fixture-key',
      fetch: async () => response(result(hits.slice(0, 2), 'pirate dog photo'))
    })
    const insufficient = await weak.find({ subject: 'a pirarae dog', query: 'a pirarae dog photo' }, signal)
    expect(insufficient.comparisonSubject).toBeUndefined()
    expect(rankPhotoCandidates('a pirarae dog', insufficient.candidates)).toHaveLength(0)
  })
  it('recognizes a reordered city title and excludes poster listings and conflicting duplicate assets', async () => {
    const same = hit(2, 'Aerial view of London city', 'conflict.example.com')
    const port = createSerpApiPhotoSearch({
      apiKey: 'fixture-key',
      fetch: async () =>
        response(
          result([
            hit(1, 'Poster print aerial London city', 'poster.example.com'),
            same,
            { ...same, position: 3, title: 'Aerial view of Paris' },
            hit(4, 'Aerial view of the City of London', 'commons.example.org')
          ])
        )
    })
    const found = await port.find({ subject: 'London city', query: 'London city aerial photo' }, signal)
    expect(rankPhotoCandidates('London city', found.candidates, { depiction: 'aerial' }).map((c) => c.url)).toEqual([
      'https://commons.example.org/opaque.jpg'
    ])
  })
  it('requires aerial evidence, excludes products and private addresses, and prefers non-stock results', async () => {
    const port = createSerpApiPhotoSearch({
      apiKey: 'fixture-key',
      fetch: async () =>
        response(
          result([
            hit(1, 'London city street', 'street.example.com'),
            { ...hit(2, 'London city aerial view product', 'shop.example.com'), is_product: true },
            { ...hit(3, 'London city aerial view', 'private.example.com'), original: 'https://127.0.0.1/photo.jpg' },
            hit(4, 'London city aerial stock photo', 'stock.example.com'),
            hit(5, 'Aerial view of London city', 'public.example.com')
          ])
        )
    })
    const found = await port.find({ subject: 'London city', query: 'London city aerial photo' }, signal)
    const ranked = rankPhotoCandidates('London city', found.candidates, { depiction: 'aerial' })
    expect(ranked.map((x) => x.url)).toEqual([
      'https://public.example.com/opaque.jpg',
      'https://stock.example.com/opaque.jpg'
    ])
  })
})

describe('grounded product discovery', () => {
  it('matches separate components and prefers editorial results over product originals', async () => {
    const port = createSerpApiPhotoSearch({
      apiKey: 'fixture-key',
      fetch: async () =>
        response(
          result([
            { ...hit(1, 'Mugs with red panda artwork', 'shop.example.test'), is_product: true },
            hit(2, 'Red panda printed on ceramic mug', 'editorial.example.test'),
            hit(3, 'Red panda mug poster', 'poster.example.test'),
            hit(4, 'Red panda in the wild', 'wild.example.test'),
            hit(5, 'Mugs with foxes', 'other.example.test'),
            hit(6, 'Red panda artwork on a mug', 'misleading.example.test', 'fox-mug.jpg'),
            { ...hit(7, 'Red panda mug', 'private.example.test'), original: 'https://127.0.0.1/photo.jpg' }
          ])
        )
    })
    const options = { subject: 'red panda mug', primarySubject: 'red panda', qualifier: 'mug', product: true }
    const found = await port.find({ ...options, query: 'red panda mug photo' }, signal)
    expect(rankPhotoCandidates(options.subject, found.candidates, options).map((c) => c.url)).toEqual([
      'https://editorial.example.test/opaque.jpg',
      'https://shop.example.test/opaque.jpg'
    ])
  })
})

describe('bounded hedged discovery', () => {
  const args = { subject: 'red panda', query: 'red panda photo', depiction: 'photo' as const }
  const eligible = (host: string) => [
    {
      url: `https://${host}/red-panda.jpg`,
      evidence: [
        { relation: 'image' as const, parentTitle: 'Red panda', parentUrl: `https://${host}/article`, providerRank: 1 }
      ]
    }
  ]
  const delayed = <T>(value: T, ms: number) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms))
  it('does not hedge a warm eligible primary', async () => {
    const images = vi.fn(async () => eligible('fallback.example.test'))
    const find = vi.fn(async () => ({ candidates: eligible('primary.example.test') }))
    const found = await discoverPhotoCandidates({
      ...args,
      signal,
      budgetMs: 8000,
      photoSearch: { find },
      search: { images }
    })
    expect(found).toMatchObject({ candidates: eligible('primary.example.test') })
    expect(find).toHaveBeenCalledTimes(1)
    expect(images).not.toHaveBeenCalled()
  })
  it('stops a refused photo query before the alternate provider sees it', async () => {
    const fetcher = vi.fn(async () => Response.json({}))
    const images = vi.fn(async () => [])
    const result = await discoverPhotoCandidates({
      ...args,
      query: 'OTP 569041',
      signal,
      budgetMs: 8000,
      photoSearch: createSerpApiPhotoSearch({ apiKey: 'test', fetch: fetcher }),
      search: { images }
    })
    expect(result).toMatchObject({ reason: 'private_query' })
    expect(fetcher).not.toHaveBeenCalled()
    expect(images).not.toHaveBeenCalled()
  })

  it('hedges after 2500ms and aborts a slow primary', async () => {
    vi.useFakeTimers()
    try {
      const find = vi.fn((_input: unknown, _signal: AbortSignal) => new Promise<never>(() => {}))
      const images = vi.fn(async () => eligible('fallback.example.test'))
      const found = discoverPhotoCandidates({
        ...args,
        signal,
        budgetMs: 8000,
        photoSearch: { find },
        search: { images }
      })
      await vi.advanceTimersByTimeAsync(2499)
      expect(images).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1001)
      expect(await found).toMatchObject({ candidates: eligible('fallback.example.test') })
      expect(find.mock.calls[0]![1].aborted).toBe(true)
      expect(images).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
  it('prefers a primary that completes during the short fallback grace', async () => {
    vi.useFakeTimers()
    try {
      const find = vi.fn(() => delayed({ candidates: eligible('primary.example.test') }, 2600))
      const images = vi.fn((_query: string, _signal: AbortSignal) => delayed(eligible('fallback.example.test'), 50))
      const found = discoverPhotoCandidates({
        ...args,
        signal,
        budgetMs: 8000,
        photoSearch: { find },
        search: { images }
      })
      await vi.advanceTimersByTimeAsync(2900)
      expect(await found).toMatchObject({ candidates: eligible('primary.example.test') })
      expect(images.mock.calls[0]![1].aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
  it('starts fallback immediately when the primary fails', async () => {
    const images = vi.fn(async () => eligible('fallback.example.test'))
    const find = vi.fn(async () => {
      throw new Error('fixture failure')
    })
    expect(
      await discoverPhotoCandidates({ ...args, signal, budgetMs: 8000, photoSearch: { find }, search: { images } })
    ).toMatchObject({ candidates: eligible('fallback.example.test') })
    expect(images).toHaveBeenCalledTimes(1)
  })
})

describe('discovery failure and cancellation', () => {
  const args = { subject: 'red panda', query: 'red panda photo', depiction: 'photo' as const }
  it('redacts dedicated provider HTTP and network failures', async () => {
    const http = createSerpApiPhotoSearch({
      apiKey: 'fixture-key',
      fetch: async () => new Response(null, { status: 403 })
    })
    const network = createSerpApiPhotoSearch({
      apiKey: 'fixture-key',
      fetch: async () => {
        throw new Error('sensitive fixture request details')
      }
    })
    await expect(http.find(args, signal)).rejects.toMatchObject({ message: 'provider_http_error' })
    await expect(network.find(args, signal)).rejects.toMatchObject({ message: 'provider_network_error' })
    expect(await discoverPhotoCandidates({ ...args, signal, budgetMs: 1000, photoSearch: http })).toMatchObject({
      reason: 'provider_http_error',
      diagnostics: [{ provider: 'dedicated', candidateCount: 0, eligibleCount: 0, outcome: 'provider_http_error' }]
    })
  })
  it('uses a sole configured fallback and distinguishes no eligible evidence', async () => {
    const images = vi.fn(async () => [{ url: 'https://fixture.example.test/opaque.jpg' }])
    expect(await discoverPhotoCandidates({ ...args, signal, budgetMs: 1000, search: { images } })).toMatchObject({
      reason: 'no_eligible_candidates',
      diagnostics: [{ provider: 'exa', candidateCount: 1, eligibleCount: 0 }]
    })
    expect(images).toHaveBeenCalledTimes(1)
  })
  it('stops discovery at its cap even if a provider ignores cancellation', async () => {
    vi.useFakeTimers()
    try {
      const find = vi.fn((_input: unknown, _signal: AbortSignal) => new Promise<never>(() => {}))
      const discovered = discoverPhotoCandidates({ ...args, signal, budgetMs: 1200, photoSearch: { find } })
      await vi.advanceTimersByTimeAsync(1200)
      expect(await discovered).toMatchObject({ reason: 'provider_timeout' })
      expect(find.mock.calls[0]![1].aborted).toBe(true)
      expect(find.mock.calls[0]![0]).toMatchObject({ timeoutMs: 1200 })
    } finally {
      vi.useRealTimers()
    }
  })
  it('starts fallback immediately for ineligible dedicated candidates', async () => {
    const find = vi.fn(async () => ({ candidates: [] }))
    const images = vi.fn(async () => [])
    expect(
      await discoverPhotoCandidates({ ...args, signal, budgetMs: 8000, photoSearch: { find }, search: { images } })
    ).toMatchObject({ reason: 'no_eligible_candidates' })
    expect(images).toHaveBeenCalledTimes(1)
  })
  it('cancels a pending fallback when the preferred primary is eligible', async () => {
    vi.useFakeTimers()
    try {
      const find = vi.fn(
        () =>
          new Promise<{ candidates: import('../../src/tools/ports.js').ImageCandidate[] }>((resolve) =>
            setTimeout(
              () =>
                resolve({
                  candidates: [
                    {
                      url: 'https://primary.example.test/opaque.jpg',
                      evidence: [
                        {
                          parentTitle: 'Red panda',
                          parentUrl: 'https://primary.example.test/article',
                          relation: 'image',
                          providerRank: 1
                        }
                      ]
                    }
                  ]
                }),
              2700
            )
          )
      )
      const images = vi.fn((_query: string, _signal: AbortSignal) => new Promise<never>(() => {}))
      const found = discoverPhotoCandidates({
        ...args,
        signal,
        budgetMs: 8000,
        photoSearch: { find },
        search: { images }
      })
      await vi.advanceTimersByTimeAsync(2700)
      expect(await found).toMatchObject({ candidates: [{ url: 'https://primary.example.test/opaque.jpg' }] })
      expect(images.mock.calls[0]![1].aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
