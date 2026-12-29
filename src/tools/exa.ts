import { isBlockedPage } from './blocked-page.js'
import { EXCLUDED_DOMAINS, isExcludedUrl } from './excluded-hosts.js'
import { type ImageCandidate, type ImageEvidence, isForbiddenUrl, type PagePort, type SearchPort } from './ports.js'
import { publicSearchText, type SearchPrivacy } from './search-privacy.js'

const EXA_SEARCH_URL = 'https://api.exa.ai/search'
const DEFAULT_TIMEOUT_MS = 10_000
const NUM_RESULTS = 5
const MAX_SNIPPET_CHARS = 300
const IMAGE_LINKS_PER_RESULT = 3
const MAX_IMAGE_CANDIDATES = 10

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function cutSnippet(text: string): string {
  return text.length > MAX_SNIPPET_CHARS ? `${text.slice(0, MAX_SNIPPET_CHARS - 1)}…` : text
}

function firstSnippet(highlights: unknown, preserveLayout: boolean): string {
  if (!Array.isArray(highlights)) return ''
  for (const item of highlights) {
    if (typeof item !== 'string') continue
    const collapsed = collapseWhitespace(item)
    if (collapsed.length > 0) return preserveLayout ? item.trim().slice(0, 1200) : cutSnippet(collapsed)
  }
  return ''
}

function readResults(raw: unknown): unknown[] {
  if (!raw || typeof raw !== 'object') {
    throw new Error('exa search failed (malformed)')
  }
  const results = (raw as { results?: unknown }).results
  if (!Array.isArray(results)) {
    throw new Error('exa search failed (malformed)')
  }
  return results
}

function mapResults(raw: unknown, preserveLayout = false): { title: string; url: string; snippet: string }[] {
  const results = readResults(raw)
  const mapped: { title: string; url: string; snippet: string }[] = []
  for (const entry of results) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as { title?: unknown; url?: unknown; highlights?: unknown }
    if (typeof record.url !== 'string' || isExcludedUrl(record.url)) continue
    const title = typeof record.title === 'string' ? record.title : ''
    mapped.push({ title, url: record.url, snippet: firstSnippet(record.highlights, preserveLayout) })
  }
  return mapped
}

function toHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' && parsed.hostname.length > 0 ? trimmed : undefined
  } catch {
    return undefined
  }
}

function boundedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 500 ? collapseWhitespace(value) || undefined : undefined
}

function mapImageCandidates(raw: unknown): ImageCandidate[] {
  const results = readResults(raw).slice(0, NUM_RESULTS)
  const candidates = new Map<string, ImageCandidate>()
  const add = (value: unknown, evidence: ImageEvidence): void => {
    const asset =
      typeof value === 'object' && value !== null ? (value as { url?: unknown; label?: unknown }) : undefined
    const url = toHttpsUrl(asset ? asset.url : value)
    if (!url || url.length > 2000 || isForbiddenUrl(url)) return
    const assetLabel = boundedText(asset?.label)
    const observation = { ...evidence, ...(assetLabel ? { assetLabel } : {}) }
    const known = candidates.get(url)
    if (known) {
      known.evidence?.push(observation)
    } else if (candidates.size < MAX_IMAGE_CANDIDATES) {
      candidates.set(url, { url, evidence: [observation] })
    }
  }

  // Keep legacy main-first order; still collect observations about already-seen URLs after the cap.
  for (const relation of ['main', 'extra'] as const) {
    for (const [index, entry] of results.entries()) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as { title?: unknown; url?: unknown; image?: unknown; extras?: { imageLinks?: unknown } }
      if (typeof record.url === 'string' && isExcludedUrl(record.url)) continue
      const parentTitle = boundedText(record.title)
      const parentUrl = typeof record.url === 'string' && !isForbiddenUrl(record.url) ? record.url.trim() : undefined
      const evidence: ImageEvidence = {
        ...(parentTitle ? { parentTitle } : {}),
        ...(parentUrl && parentUrl.length <= 2000 ? { parentUrl } : {}),
        relation,
        providerRank: index + 1
      }
      if (relation === 'main') add(record.image, evidence)
      else if (Array.isArray(record.extras?.imageLinks)) {
        for (const link of record.extras.imageLinks.slice(0, IMAGE_LINKS_PER_RESULT)) add(link, evidence)
      }
    }
  }
  return [...candidates.values()]
}

export function createExaSearchPort(options: {
  apiKey: string
  fetch?: typeof fetch
  timeoutMs?: number
  privacy?: SearchPrivacy
}): SearchPort {
  const fetchFn = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  async function postSearch(body: { query: string } & Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) {
      throw new Error('exa search failed (aborted)')
    }
    const query = publicSearchText(body.query, options.privacy)
    const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    let response: Response
    try {
      response = await fetchFn(EXA_SEARCH_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': options.apiKey
        },
        body: JSON.stringify({ ...body, query, excludeDomains: EXCLUDED_DOMAINS }),
        signal: combined
      })
    } catch (cause) {
      const kind = signal.aborted ? 'aborted' : combined.aborted ? 'timeout' : 'network'
      throw new Error(`exa search failed (${kind})`, { cause })
    }
    if (!response.ok) {
      throw new Error(`exa search failed (${response.status})`)
    }
    try {
      return await response.json()
    } catch (cause) {
      throw new Error('exa search failed (invalid_json)', { cause })
    }
  }

  const search = async (query: string, signal: AbortSignal, preserveLayout: boolean) => {
    const data = await postSearch(
      {
        query,
        type: 'auto',
        numResults: NUM_RESULTS,
        contents: { highlights: true }
      },
      signal
    )
    return mapResults(data, preserveLayout)
  }

  return {
    search: (query, signal) => search(query, signal, false),
    depthSearch: (query, signal) => search(query, signal, true),

    async images(query, signal) {
      const data = await postSearch(
        {
          query,
          type: 'auto',
          numResults: NUM_RESULTS,
          contents: { extras: { imageLinks: IMAGE_LINKS_PER_RESULT } }
        },
        signal
      )
      return mapImageCandidates(data)
    }
  }
}

const EXA_CONTENTS_URL = 'https://api.exa.ai/contents'
const DEFAULT_PAGE_MAX_CHARS = 12_000

/**
 * Reads a page through Exa's contents endpoint, with a live crawl when Exa has no copy, so a page that refuses plain
 * fetches still reads (docs/trd/tools.md). Any Exa failure, or an empty text, falls back to the plain reader.
 * Downloads always use the plain reader, which checks every address.
 */
export function createExaPagePort(options: {
  apiKey: string
  fallback: PagePort
  fetch?: typeof fetch
  timeoutMs?: number
  maxChars?: number
}): PagePort {
  const fetchFn = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxChars = options.maxChars ?? DEFAULT_PAGE_MAX_CHARS

  async function viaExa(url: string, signal: AbortSignal): Promise<{ title: string; text: string } | undefined> {
    const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    try {
      const response = await fetchFn(EXA_CONTENTS_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': options.apiKey },
        body: JSON.stringify({ urls: [url], text: { maxCharacters: maxChars }, livecrawl: 'fallback' }),
        signal: combined
      })
      if (!response.ok) return undefined
      const data = (await response.json()) as { results?: { url?: unknown; title?: unknown; text?: unknown }[] }
      const first = Array.isArray(data.results) ? data.results[0] : undefined
      if (typeof first?.url === 'string' && isForbiddenUrl(first.url)) return undefined
      const title = typeof first?.title === 'string' ? first.title : ''
      const text = typeof first?.text === 'string' ? first.text.trim() : ''
      if (text.length === 0 || isBlockedPage(text, url, title)) return undefined
      return { title, text: text.slice(0, maxChars) }
    } catch {
      return undefined
    }
  }

  return {
    async read(url, signal) {
      signal.throwIfAborted()
      if (isForbiddenUrl(url)) throw new Error('forbidden url')
      const page = await viaExa(url, signal)
      if (page) return page
      signal.throwIfAborted()
      return options.fallback.read(url, signal)
    },
    download(url, signal, maxBytes, headers) {
      return options.fallback.download(url, signal, maxBytes, headers)
    }
  }
}
