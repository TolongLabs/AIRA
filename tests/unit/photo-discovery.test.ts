import { describe, expect, it, vi } from 'vitest'
import { rankPhotoCandidates } from '../../src/tools/photo-candidates.js'
import { createSerpApiPhotoSearch } from '../../src/tools/photo-discovery.js'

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
