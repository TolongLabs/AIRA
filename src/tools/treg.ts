import { parseOfficialSocialPostUrl } from '../social/urls.js'
import { sourceKey } from '../turn/sources.js'
import {
  type DiscoveryPlatform,
  isForbiddenUrl,
  isPublicQuery,
  readBodyLimited,
  type SearchPort,
  type SocialSearchPort
} from './ports.js'
import { PrivateSearchError, publicSearchText, type SearchPrivacy } from './search-privacy.js'

// Treg routes return provider-native rows in output. Never pass raw rows, media URLs or credentials to a model.
const ROUTES = {
  x: ['treg.x.search.posts:free', 'posts'],
  reddit: ['treg.reddit.search.posts:free', 'posts'],
  tiktok: ['treg.tiktok.search.videos:free', 'videos'],
  instagram: ['treg.instagram.search.reels:free', 'reels'],
  bilibili: ['treg.bilibili.search.videos:free', 'videos'],
  threads: ['scrapecreators.v1-threads-search:free', 'posts']
} as const satisfies Record<DiscoveryPlatform, [string, string]>

type Row = Record<string, unknown>
function row(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : undefined
}

function text(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

// Some providers supply only native identifiers. Never round a numeric post ID or resolve a short link.
function fromId(platform: DiscoveryPlatform, item: Row): string | undefined {
  switch (platform) {
    case 'tiktok': {
      const id = text(item.aweme_id, item.post_id, item.id)
      const author = row(item.author)
      const handle = text(author?.unique_id, author?.uniqueId, author?.handle, item.author).replace(/^@/, '')
      if (/^\d+$/.test(id) && /^[\w.-]+$/.test(handle)) return 'https://www.tiktok.com/@' + handle + '/video/' + id
      break
    }
    case 'instagram': {
      const code = text(item.shortcode, item.code)
      if (/^[\w-]+$/.test(code)) return 'https://www.instagram.com/reel/' + code + '/'
      break
    }
    case 'x': {
      const id = text(item.id_str, item.tweet_id, item.id)
      if (/^\d+$/.test(id)) return 'https://x.com/i/status/' + id
      break
    }
    case 'reddit': {
      const id = text(item.id).replace(/^t3_/, '')
      if (/^[a-z0-9]+$/i.test(id)) return 'https://www.reddit.com/comments/' + id + '/'
      break
    }
    case 'bilibili': {
      const id = text(item.bvid)
      if (/^BV[a-z0-9]+$/i.test(id)) return 'https://www.bilibili.com/video/' + id
      break
    }
  }
}

function bilibiliVideo(item: Row): Row | undefined {
  if (item.goto !== 'av' || typeof item.uri !== 'string') return
  const id = /^bilibili:\/\/video\/([1-9]\d{0,19})(?:\?[^#\s]*)?$/.exec(item.uri)?.[1]
  const av = row(item.av)
  if (!id || id !== item.param || !av) return
  return { url: 'https://www.bilibili.com/video/av' + id, title: av.title }
}

function postLink(platform: DiscoveryPlatform, item: Row): string | undefined {
  const links = [
    item.permalink,
    item.url,
    item.share_url,
    item.arcurl,
    item.link,
    item.twitterUrl,
    fromId(platform, item)
  ]
  for (const value of links) {
    if (typeof value !== 'string' || value.length > 2000) continue
    const link = platform === 'reddit' && value.startsWith('/') ? 'https://www.reddit.com' + value : value
    const target = parseOfficialSocialPostUrl(link)
    if (!target || target.platform !== platform || target.needsRedirect || target.invalidPart) continue
    if (platform === 'threads' && !target.canonicalUrl.includes('/post/')) continue
    if (target.canonicalUrl.length <= 200) return target.canonicalUrl
  }
}

type Route = DiscoveryPlatform | 'web'
type TregOptions = { privacy?: SearchPrivacy; cooldownSeconds?: number; now?: () => number }

function retryDelay(header: string | null, time: number): number {
  if (!header) return 0
  if (/^\d+$/.test(header)) return Number(header) * 1000
  const date = Date.parse(header)
  return Number.isFinite(date) ? date - time : 0
}

function createRequest(
  token: string,
  fetcher: typeof fetch,
  { privacy, cooldownSeconds = 60, now = Date.now }: TregOptions
) {
  const routes = new Map<Route, { failures: number; until: number }>()
  return async (platform: Route, input: string, signal: AbortSignal): Promise<unknown[]> => {
    signal.throwIfAborted()
    if (!isPublicQuery(input)) throw new PrivateSearchError()
    const query = publicSearchText(input, privacy)
    const unavailable = new Error(platform === 'web' ? 'web search unavailable' : 'social search unavailable')
    const state = routes.get(platform)
    if (state && state.until > now()) throw unavailable
    const id = platform === 'web' ? 'treg.web.search:free' : ROUTES[platform][0]
    const url = new URL('https://treg.to/call/' + id)
    const headers = new Headers({ 'X-Treg-Token': token })
    const request: RequestInit = { headers, signal, redirect: 'error' }
    if (platform === 'threads') {
      url.searchParams.set('query', query)
    } else {
      request.method = 'POST'
      headers.set('Content-Type', 'application/json')
      request.body = JSON.stringify({ q: query })
    }
    let response: Response | undefined
    const invalid = platform === 'web' ? unavailable : new Error('invalid social search response')
    try {
      response = await fetcher(url, request)
      if (!response.ok) {
        await response.body?.cancel()
        throw unavailable
      }
      const body = await readBodyLimited(response, 4 * 1024 * 1024)
      signal.throwIfAborted()
      const data = row(JSON.parse(body.toString('utf8')))
      const output = row(data?.output)
      const rows = platform === 'web' ? output?.results : (output ?? data)?.[ROUTES[platform][1]]
      if (!Array.isArray(rows)) throw invalid
      // An empty array is a valid provider response even when web fallback must reject it.
      if ((routes.get(platform)?.until ?? 0) <= now()) routes.delete(platform)
      return rows
    } catch (error) {
      if (signal.aborted) throw error
      const time = now()
      const current = routes.get(platform) ?? { failures: 0, until: 0 }
      current.failures++
      if (current.failures >= 3 || (response && [401, 402, 403, 429].includes(response.status))) {
        const retry = retryDelay(response?.headers.get('Retry-After') ?? null, time)
        const delay = Math.min(3_600_000, Math.max(cooldownSeconds * 1000, retry))
        current.failures = 0
        current.until = Math.max(current.until, time + delay)
      }
      routes.set(platform, current)
      if (error === invalid || (error instanceof Error && error.message === 'response exceeds size limit')) throw error
      throw unavailable
    }
  }
}

function webText(value: unknown): string {
  return text(value).replace(/\s+/g, ' ').slice(0, 300).trimEnd()
}

export function createTregWebSearch(
  token: string,
  fetcher: typeof fetch = fetch,
  options: TregOptions = {}
): SearchPort['search'] {
  const request = createRequest(token, fetcher, options)
  return async (query, signal) => {
    const rows = await request('web', query, signal)
    const results = new Map<string, { url: string; title: string; snippet: string }>()
    for (const entry of rows) {
      const item = row(entry)
      const url = item?.url
      if (typeof url !== 'string' || url.length > 2000 || isForbiddenUrl(url)) continue
      const key = sourceKey(url)
      if (!key || results.has(key)) continue
      const title = webText(item?.title)
      const snippet = webText(item?.snippet)
      if (!title && !snippet) continue
      results.set(key, { url, title, snippet })
      if (results.size === 5) break
    }
    if (!results.size) throw new Error('web search unavailable')
    return Array.from(results.values())
  }
}

export function createTregSearch(
  token: string,
  fetcher: typeof fetch = fetch,
  options: TregOptions = {}
): SocialSearchPort {
  const request = createRequest(token, fetcher, options)
  return async (platform, query, signal) => {
    const rows = await request(platform, query, signal)
    const results = new Map<string, string>()
    for (const entry of rows) {
      const raw = row(entry)
      if (!raw) continue
      let item = raw
      if (platform === 'tiktok') item = row(raw.aweme_info) ?? raw
      if (platform === 'instagram') item = row(raw.media) ?? raw
      let link = postLink(platform, item)
      if (!link && platform === 'bilibili') {
        const video = bilibiliVideo(item)
        if (!video) continue
        item = video
        link = postLink(platform, item)
      }
      if (!link || results.has(link)) continue
      const snippet = text(
        item.title,
        item.text,
        item.full_text,
        item.description,
        item.desc,
        item.caption,
        row(item.caption)?.text
      )
        .slice(0, 1000)
        .replace(/<[^>]*>|https?:\/\/\S+/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240)
      results.set(link, snippet)
      if (results.size === 3) break
    }
    if (rows.length && !results.size) throw new Error('no usable social links')
    return Array.from(results, ([url, snippet]) => ({ url, snippet }))
  }
}
