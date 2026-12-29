import {
  blockedImageHost,
  dedicatedPhotoSubjects,
  matchesPhotoComposition,
  mentionsPhotoSubject,
  type PhotoDepiction,
  photoComparisonSubject,
  photoSubjectCorrection,
  rankPhotoCandidates
} from './photo-candidates.js'
import {
  type ImageCandidate,
  isForbiddenUrl,
  type PhotoComposition,
  type PhotoSearchPort,
  type SearchPort
} from './ports.js'
import { PrivateSearchError, publicSearchText, type SearchPrivacy } from './search-privacy.js'

const MAX_RESULTS = 40
const MAX_CANDIDATES = 10
const SEARCH_TIMEOUT_MS = 8_000
type Hit = { url: string; parent: string; title: string; rank: number; isProduct: boolean }

function httpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 2000 || isForbiddenUrl(raw)) return
  return URL.parse(raw)?.protocol === 'https:' ? raw : undefined
}

function parseHits(raw: unknown, product: boolean): Hit[] {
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
      (!product && r.is_product === true)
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
    return [{ url, parent, title: r.title.trim(), rank: index + 1, isProduct: r.is_product === true }]
  })
}

function tokenWords(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
}

function comparisonSubject(subject: string, query: string, raw: unknown, hits: Hit[]): string | undefined {
  const target = photoComparisonSubject(subject)
  if (hits.some((hit) => dedicatedPhotoSubjects(subject).some((t) => mentionsPhotoSubject(hit.title, t)))) return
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
    if (!suffix || spelling.endsWith(' ' + suffix)) {
      const namedSubject = suffix ? spelling.slice(0, -suffix.length - 1) : spelling
      const corrected = photoSubjectCorrection(subject, namedSubject.replace(/^(?:a|an|the) /, ''), 1)
      if (corrected && hits.some((hit) => mentionsPhotoSubject(hit.title, corrected))) supported.add(corrected)
    }
  }
  return supported.size === 1 ? [...supported][0] : undefined
}

/** Search dedicated image results, not incidental page preview assets. No conversation history is sent. */
export function createSerpApiPhotoSearch(options: {
  apiKey: string
  fetch?: typeof fetch
  privacy?: SearchPrivacy
}): PhotoSearchPort {
  const fetchFn = options.fetch ?? fetch
  return {
    async find({ subject, query, timeoutMs, ...composition }, signal) {
      const url = new URL('https://serpapi.com/search.json')
      const providerQuery = publicSearchText(query, options.privacy).replace(/^(?:a|an|the)\s+(?=\p{Ll})/u, '')
      url.search = new URLSearchParams({
        engine: 'google_images',
        q: providerQuery,
        api_key: options.apiKey,
        safe: 'active'
      }).toString()
      const bounded = AbortSignal.any([
        signal,
        AbortSignal.timeout(Math.max(1, Math.floor(Math.min(10_000, timeoutMs ?? SEARCH_TIMEOUT_MS))))
      ])
      try {
        const response = await fetchFn(url, {
          signal: bounded
        })
        if (!response.ok) throw new PhotoProviderError('provider_http_error')
        const raw: unknown = await response.json()
        const hits = parseHits(raw, composition.product === true)
        const targets = dedicatedPhotoSubjects(subject)
        const composed = !!composition.primarySubject && !!composition.qualifier
        const corrected = composed ? undefined : comparisonSubject(subject, query, raw, hits)
        const grouped = new Map<string, ImageCandidate>()
        const matches = (hit: Hit) =>
          composed
            ? matchesPhotoComposition(hit.title, composition)
            : targets.some((t) => mentionsPhotoSubject(hit.title, t)) ||
              !!(corrected && mentionsPhotoSubject(hit.title, corrected))
        // Retain original provider ranks, but admit editorial results before commercial ones at the cap.
        const orderedHits = [...hits].sort((a, b) => Number(a.isProduct) - Number(b.isProduct))
        for (const hit of orderedHits) {
          if (blockedImageHost(hit.url)) continue
          if (!matches(hit) || hits.some((other) => other.url === hit.url && !matches(other))) continue
          const evidence = {
            parentTitle: hit.title,
            parentUrl: hit.parent,
            relation: 'image' as const,
            providerRank: hit.rank,
            assetLabel: hit.title,
            ...(hit.isProduct ? { isProduct: true } : {})
          }
          const known = grouped.get(hit.url)
          if (known) {
            known.evidence?.push(evidence)
          } else if (grouped.size < MAX_CANDIDATES) grouped.set(hit.url, { url: hit.url, evidence: [evidence] })
        }
        return {
          candidates: [...grouped.values()].filter((c) => (c.evidence?.length ?? 0) <= 20),
          ...(corrected ? { comparisonSubject: corrected } : {})
        }
      } catch (error) {
        // Never include a URL, request body or provider credential in the error.
        throw new PhotoProviderError(bounded.aborted ? 'provider_timeout' : providerFailure(error))
      }
    }
  }
}

type ProviderFailure = 'provider_timeout' | 'provider_http_error' | 'provider_network_error'
export type PhotoDiscoveryFailure = ProviderFailure | 'private_query' | 'no_eligible_candidates' | 'budget_exhausted'

export class PhotoProviderError extends Error {
  constructor(readonly reason: ProviderFailure) {
    super(reason)
  }
}

function providerFailure(error: unknown): ProviderFailure {
  if (error instanceof PhotoProviderError) return error.reason
  // The existing Exa adapter uses fixed messages. Never forward its cause or message.
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || /^exa search failed \(timeout\)$/.test(error.message))
      return 'provider_timeout'
    if (/^exa search failed \(\d{3}\)$/.test(error.message)) return 'provider_http_error'
  }
  return 'provider_network_error'
}

type Found = Awaited<ReturnType<PhotoSearchPort['find']>>
type Provider = 'dedicated' | 'exa'
interface DiscoveryDiagnostic {
  provider: Provider
  elapsedMs: number
  candidateCount: number
  eligibleCount: number
  outcome: 'eligible' | 'cancelled' | PhotoDiscoveryFailure
}
type DiscoveryResult = (Found | { reason: PhotoDiscoveryFailure }) & { diagnostics: DiscoveryDiagnostic[] }

/** One primary and one optional hedge. Resolve even if an aborted provider does not settle. */
export function discoverPhotoCandidates(
  input: PhotoComposition & {
    subject: string
    query: string
    depiction: PhotoDepiction
    signal: AbortSignal
    budgetMs: number
    photoSearch?: PhotoSearchPort
    search?: Pick<SearchPort, 'images'>
  }
): Promise<DiscoveryResult> {
  const budget = Math.floor(input.budgetMs)
  if (input.signal.aborted || budget <= 0) return Promise.resolve({ reason: 'budget_exhausted', diagnostics: [] })
  const started = Date.now()
  return new Promise((resolve) => {
    const diagnostics: DiscoveryDiagnostic[] = []
    const active = new Map<Provider, { controller: AbortController; started: number }>()
    let done = false
    let fallback: Found | undefined
    let hedge: ReturnType<typeof setTimeout> | undefined
    let grace: ReturnType<typeof setTimeout> | undefined
    let limit: ReturnType<typeof setTimeout> | undefined
    let exaStarted = false

    function finish(result: Found | { reason: PhotoDiscoveryFailure }) {
      if (done) return
      done = true
      clearTimeout(hedge)
      clearTimeout(grace)
      clearTimeout(limit)
      input.signal.removeEventListener('abort', onAbort)
      for (const [provider, state] of active) {
        diagnostics.push({
          provider,
          elapsedMs: Date.now() - state.started,
          candidateCount: 0,
          eligibleCount: 0,
          outcome: 'reason' in result && result.reason === 'provider_timeout' ? 'provider_timeout' : 'cancelled'
        })
        state.controller.abort()
      }
      // Also close the completed fallback signal if the dedicated provider won the grace.
      if (result !== fallback) exaController?.abort()
      resolve({ ...result, diagnostics })
    }

    function onAbort() {
      finish({ reason: 'budget_exhausted' })
    }

    function settle(provider: Provider, found?: Found, failure?: ProviderFailure) {
      if (done) return
      if (Date.now() - started >= budget) return finish(fallback ?? { reason: 'provider_timeout' })
      const state = active.get(provider)!
      active.delete(provider)
      const eligible = found
        ? rankPhotoCandidates(input.subject, found.candidates, {
            ...input,
            comparisonSubject: found.comparisonSubject
          }).length
        : 0
      const outcome = eligible ? 'eligible' : (failure ?? 'no_eligible_candidates')
      diagnostics.push({
        provider,
        elapsedMs: Date.now() - state.started,
        candidateCount: found?.candidates.length ?? 0,
        eligibleCount: eligible,
        outcome
      })
      if (eligible && found) {
        if (provider === 'dedicated') return finish(found)
        fallback = found
        if (!active.has('dedicated')) return finish(found)
        grace = setTimeout(() => finish(found), 300)
        return
      }
      if (provider === 'dedicated') {
        if (fallback) return finish(fallback)
        startExa()
      }
      if (!active.size) {
        const reasons = diagnostics.map((d) => d.outcome)
        const reason = reasons.includes('no_eligible_candidates')
          ? 'no_eligible_candidates'
          : reasons.includes('provider_timeout')
            ? 'provider_timeout'
            : reasons.includes('provider_http_error')
              ? 'provider_http_error'
              : 'provider_network_error'
        finish({ reason })
      }
    }

    function launch(provider: Provider, find: (signal: AbortSignal) => Promise<Found>) {
      const controller = new AbortController()
      active.set(provider, { controller, started: Date.now() })
      const signal = AbortSignal.any([input.signal, controller.signal])
      // Observe both outcomes even after cancellation; no detached rejection.
      Promise.resolve()
        .then(() => {
          signal.throwIfAborted()
          return find(signal)
        })
        .then(
          (found) => settle(provider, found),
          (error) =>
            error instanceof PrivateSearchError
              ? finish({ reason: 'private_query' })
              : settle(provider, undefined, providerFailure(error))
        )
      return controller
    }

    let exaController: AbortController | undefined
    function startExa() {
      clearTimeout(hedge)
      if (done || exaStarted || !input.search?.images) return
      exaStarted = true
      exaController = launch('exa', async (signal) => ({
        candidates: await input.search!.images!(input.query, signal)
      }))
    }

    input.signal.addEventListener('abort', onAbort, { once: true })
    limit = setTimeout(() => finish(fallback ?? { reason: 'provider_timeout' }), budget)
    if (input.photoSearch) {
      launch('dedicated', (signal) =>
        input.photoSearch!.find(
          {
            subject: input.subject,
            query: input.query,
            primarySubject: input.primarySubject,
            qualifier: input.qualifier,
            product: input.product,
            timeoutMs: Math.max(1, budget - (Date.now() - started))
          },
          signal
        )
      )
      if (input.search?.images) hedge = setTimeout(startExa, 2500)
    } else if (input.search?.images) startExa()
    else finish({ reason: 'no_eligible_candidates' })
  })
}
