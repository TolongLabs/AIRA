import { dedicatedPhotoSubjects, photoComparisonSubject, photoSubjectCorrection } from './photo-candidates.js'
import { type ImageCandidate, isForbiddenUrl, type PhotoSearchPort } from './ports.js'

const MAX_RESULTS = 40
const MAX_CANDIDATES = 10
const SEARCH_TIMEOUT_MS = 8_000
type Hit = { url: string; parent: string; title: string; rank: number }

function httpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 2000 || isForbiddenUrl(raw)) return
  return URL.parse(raw)?.protocol === 'https:' ? raw : undefined
}

function parseHits(raw: unknown): Hit[] {
  if (!raw || typeof raw !== 'object') return []
  const entries = (raw as { images_results?: unknown }).images_results
  if (!Array.isArray(entries)) return []
  return entries.slice(0, MAX_RESULTS).flatMap((entry: unknown, index: number) => {
    if (!entry || typeof entry !== 'object') return []
    const r = entry as Record<string, unknown>
    const url = httpsUrl(r.original),
      parent = httpsUrl(r.link)
    if (
      !url ||
      !parent ||
      typeof r.title !== 'string' ||
      !r.title.trim() ||
      r.title.length > 500 ||
      r.is_product === true
    )
      return []
    const w = r.original_width,
      h = r.original_height
    // Known invalid dimensions can be skipped before downloading; unknown values still use bounded decode.
    if (
      typeof w === 'number' &&
      typeof h === 'number' &&
      (Math.min(w, h) < 160 || Math.max(w, h) > 4096 || w * h > 16_000_000 || w / h > 3 || h / w > 3)
    )
      return []
    return [{ url, parent, title: r.title.trim(), rank: index + 1 }]
  })
}

function tokenWords(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
}
function mentions(title: string, target: string): boolean {
  return ` ${tokenWords(title)} `.includes(` ${target} `)
}

function comparisonSubject(subject: string, query: string, raw: unknown, hits: Hit[]): string | undefined {
  const target = photoComparisonSubject(subject)
  if (hits.some((hit) => dedicatedPhotoSubjects(subject).some((t) => mentions(hit.title, t)))) return
  const alternatives = new Map<string, Set<string>>()
  const numberOfWords = target.split(' ').length
  for (const hit of hits) {
    const prefix = tokenWords(hit.title).split(' ').slice(0, numberOfWords).join(' ')
    const corrected = photoSubjectCorrection(subject, prefix, 3)
    if (!corrected) continue
    const domains = alternatives.get(corrected) ?? new Set<string>()
    domains.add(new URL(hit.parent).hostname.toLowerCase().split('.').slice(-2).join('.'))
    alternatives.set(corrected, domains)
  }
  const supported = new Set(
    [...alternatives].filter(([, domains]) => domains.size >= 3).map(([corrected]) => corrected)
  )
  const info = (raw as { search_information?: { spelling_fix?: unknown } } | null)?.search_information
  if (typeof info?.spelling_fix === 'string') {
    const suffix = tokenWords(query.slice(subject.length))
    const spelling = tokenWords(info.spelling_fix)
    if (suffix && spelling.endsWith(' ' + suffix)) {
      const corrected = photoSubjectCorrection(
        subject,
        spelling.slice(0, -suffix.length - 1).replace(/^(?:a|an|the) /, ''),
        1
      )
      if (corrected && hits.some((hit) => mentions(hit.title, corrected))) supported.add(corrected)
    }
  }
  return supported.size === 1 ? [...supported][0] : undefined
}

/** Search dedicated image results, not incidental page preview assets. No conversation history is sent. */
export function createSerpApiPhotoSearch(options: { apiKey: string; fetch?: typeof fetch }): PhotoSearchPort {
  const fetchFn = options.fetch ?? fetch
  return {
    async find({ subject, query }, signal) {
      const url = new URL('https://serpapi.com/search.json')
      const providerQuery = query.replace(/^(?:a|an|the)\s+(?=\p{Ll})/u, '')
      url.search = new URLSearchParams({
        engine: 'google_images',
        q: providerQuery,
        api_key: options.apiKey,
        safe: 'active'
      }).toString()
      try {
        const response = await fetchFn(url, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)])
        })
        if (!response.ok) throw new Error('image search refused')
        const raw: unknown = await response.json()
        const hits = parseHits(raw)
        const targets = dedicatedPhotoSubjects(subject)
        const corrected = comparisonSubject(subject, query, raw, hits)
        const grouped = new Map<string, ImageCandidate>()
        const matches = (hit: Hit) =>
          targets.some((t) => mentions(hit.title, t)) || !!(corrected && mentions(hit.title, corrected))
        for (const hit of hits) {
          if (!matches(hit) || hits.some((other) => other.url === hit.url && !matches(other))) continue
          const evidence = {
            parentTitle: hit.title,
            parentUrl: hit.parent,
            relation: 'image' as const,
            providerRank: hit.rank,
            assetLabel: hit.title
          }
          const known = grouped.get(hit.url)
          if (known) {
            if ((known.evidence?.length ?? 0) < 2) known.evidence?.push(evidence)
          } else if (grouped.size < MAX_CANDIDATES) grouped.set(hit.url, { url: hit.url, evidence: [evidence] })
        }
        return { candidates: [...grouped.values()], ...(corrected ? { comparisonSubject: corrected } : {}) }
      } catch {
        // Never include a URL, request body or provider credential in the error.
        throw new Error('dedicated photo search unavailable')
      }
    }
  }
}
