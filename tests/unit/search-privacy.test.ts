import { describe, expect, it, vi } from 'vitest'
import { configSchema } from '../../src/config/schema.js'
import { createExaSearchPort } from '../../src/tools/exa.js'
import { createSerpApiPhotoSearch } from '../../src/tools/photo-discovery.js'
import { DISCOVERY_PLATFORMS } from '../../src/tools/ports.js'
import { createSearchDepth } from '../../src/tools/search-depth.js'
import type { SearchPrivacy } from '../../src/tools/search-privacy.js'
import { createTregSearch, createTregWebSearch } from '../../src/tools/treg.js'
import { createTurnSources } from '../../src/turn/sources.js'

const ADDRESS = 'cafes near 42 Fictional Lane, Bangsar'
const REFUSED = [
  'password=sample-value',
  'EXA_API_KEY=fictional',
  'X-Treg-Token: sample',
  'my password is example',
  'contact person@example.test',
  'OTP 569041',
  'access code 4682',
  'Bearer fictional-access',
  'confidential project Example',
  'internal only: roadmap',
  'cafes near 42 Fictional Lane',
  'cafes near 42 fictional lane',
  'cafes near 42 Fictional Lane today',
  'parks near No. 2026 Jalan Contoh',
  'call ' + '1'.repeat(8),
  'contact ' + ['1'.repeat(3), '2'.repeat(3), '3'.repeat(4)].join('-'),
  'clinics near 8, Jalan Contoh',
  'unit 10, Fictional Tower',
  'https://user:sample@example.test'
]
const signal = new AbortController().signal

function providers(privacy: SearchPrivacy = 'balanced') {
  const queries: string[] = []
  const fetcher: typeof fetch = async (input, init) => {
    if (init?.body) {
      const body = JSON.parse(String(init.body))
      queries.push(body.q ?? body.query)
    } else {
      const params = new URL(String(input)).searchParams
      queries.push(params.get('query') ?? params.get('q') ?? '')
    }
    return Response.json({
      output: { results: [{ title: 'Cafe', url: 'https://example.test/cafe' }], posts: [], videos: [], reels: [] },
      results: [],
      images_results: []
    })
  }
  const options = { apiKey: 'test-key', fetch: fetcher, privacy }
  const exa = createExaSearchPort(options)
  const treg = createTregWebSearch('test-token', fetcher, { privacy })
  const social = createTregSearch('test-token', fetcher, { privacy })
  const serp = createSerpApiPhotoSearch(options)
  const searches = [
    (q: string) => exa.search(q, signal),
    (q: string) => exa.depthSearch!(q, signal),
    (q: string) => exa.images!(q, signal),
    (q: string) => treg(q, signal),
    (q: string) => serp.find({ subject: 'cafes', query: q }, signal),
    ...DISCOVERY_PLATFORMS.map((platform) => (q: string) => social(platform, q, signal))
  ]
  return { queries, searches, exa }
}

describe('search privacy at the provider boundary', () => {
  it.each([
    [ADDRESS, 'cafes near Bangsar'],
    ['parks near No. 8, Jalan Contoh, Kuala Lumpur', 'parks near Kuala Lumpur'],
    ...[
      'KLCC 2026',
      'Model 3000',
      'password reset instructions',
      'Jalan Ampang restaurants',
      'RM 29.90',
      '2026 Petaling Street',
      '2026 Jalan Alor',
      '2026 Jalan Alor, Kuala Lumpur',
      '10 best street food in KL',
      '2026 best place to eat',
      '5 star hotel near Orchard Road',
      '3 day road trip Malaysia',
      '15 min drive from KLCC',
      '1 TB external drive price',
      '2026 one way flight KL Tokyo',
      '2026-12-29 10:00',
      'Malaysia holidays 2024 2025 2026',
      'RTX 4090 5090 2026',
      'iOS 18.2 18.3 2026'
    ].map((q) => [q, q] as const)
  ] as const)('sends only public text for %s', async (query, expected) => {
    const { queries, searches } = providers()
    for (const search of searches) await search(query)
    expect(queries).toEqual(searches.map(() => expected))
  })

  it.each([...REFUSED, ADDRESS])('sends no request for %s', async (query) => {
    const { queries, searches } = providers(query === ADDRESS ? 'strict' : 'balanced')
    for (const search of searches) await expect(search(query)).rejects.toThrow('public keywords only')
    expect(queries).toEqual([])
  })

  it('checks the final retry text and never recovers a refusal via fallback', async () => {
    const { queries, exa } = providers('strict')
    const searchFallback = vi.fn(async () => [])
    const depth = createSearchDepth({ search: exa, searchFallback })
    const context = {
      callId: 'search-1',
      sources: createTurnSources(),
      deadline: Date.now() + 30_000,
      callDeadline: Date.now() + 15_000,
      now: () => new Date(),
      signal
    }
    const fields = [{ kind: 'hours' as const, subject: 'museum' }]
    await expect(depth.plain(ADDRESS, context)).rejects.toThrow('public keywords only')
    await expect(depth.deep({ query: ADDRESS, fields }, { ...context, sources: createTurnSources() })).rejects.toThrow(
      'public keywords only'
    )
    await depth.deep(
      { query: 'museum hours', fields, localQuery: 'OTP 569041' },
      { ...context, sources: createTurnSources() }
    )
    expect(queries).toEqual(['museum hours'])
    expect(searchFallback).not.toHaveBeenCalled()
  })

  it('validates dashboard limits and defaults without enabling recovery', () => {
    const schema = configSchema.shape.search
    expect(schema.parse({ provider: 'exa' })).toMatchObject({
      fallback: 'off',
      privacy: 'balanced',
      tregCooldownSeconds: 60
    })
    for (const tregCooldownSeconds of [0, 4, 6.5, 3601])
      expect(schema.safeParse({ provider: 'exa', tregCooldownSeconds }).success).toBe(false)
    expect(schema.safeParse({ provider: 'exa', privacy: 'off' }).success).toBe(false)
  })
})
