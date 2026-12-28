import { parseOfficialSocialPostUrl } from '../social/urls.js'
import { type DiscoveryPlatform, readBodyLimited, type SocialSearchPort } from './ports.js'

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

export function createTregSearch(token: string, fetcher: typeof fetch = fetch): SocialSearchPort {
  return async (platform, query, signal) => {
    const [id, field] = ROUTES[platform]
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
    const response = await fetcher(url, request)
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('social search unavailable')
    }
    const body = row(JSON.parse((await readBodyLimited(response, 4 * 1024 * 1024)).toString('utf8')))
    const rows = (row(body?.output) ?? body)?.[field]
    if (!Array.isArray(rows)) throw new Error('invalid social search response')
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
