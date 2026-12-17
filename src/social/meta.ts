import {
  array,
  capped,
  imageUrl,
  nativePhotos,
  nonNegativeInteger,
  object,
  photoList,
  positiveFiniteNumber,
  string
} from './parsers.js'
import type { SocialPost } from './types.js'
import { parseOfficialSocialPostUrl, type SocialPostTarget } from './urls.js'

// Threads and Instagram share one post shape (Meta's media model): `image_versions2`, `video_versions`,
// `carousel_media`, `caption`, `user` and `taken_at`.

export type JsonObject = Record<string, unknown>

// Threads and Instagram render a post into the page only for a request that looks like a browser navigating to
// it; without Accept and Sec-Fetch-* they serve an empty app shell.
export const META_PAGE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1'
}

const HEAD_LIMIT = 256 * 1024
// The lookbehind anchors each name at its start, so a long unquoted run cannot make the scan quadratic.
const ATTRIBUTE = /(?<![\w:.-])([a-zA-Z_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

const SPACE = new Set([' ', '\t', '\n', '\r', '\f'])
// Elements whose text holds no tags, so a `<` inside them is text.
const RAW_TEXT: Record<string, RegExp> = { script: /<\/script/i, style: /<\/style/i, title: /<\/title/i }

/**
 * The index of the `>` that ends the start tag opened at `from`, skipping a `>` inside a quoted value; -1 when none.
 * A quote opens a value only right after `=`, as in HTML, never inside an unquoted value.
 */
function tagEnd(html: string, from: number): number {
  let state: 'other' | 'equals' | 'unquoted' = 'other'
  for (let at = from + 1; at < html.length; at++) {
    const char = html[at] ?? ''
    if (char === '>') return at
    if (SPACE.has(char)) {
      if (state === 'unquoted') state = 'other'
    } else if (state === 'equals' && (char === '"' || char === "'")) {
      at = html.indexOf(char, at + 1)
      if (at < 0) return -1
      state = 'other'
    } else if (char === '=') {
      state = state === 'unquoted' ? 'unquoted' : 'equals'
    } else if (state === 'equals') {
      state = 'unquoted'
    }
  }
  return -1
}

/**
 * The attributes of each `<tag>` in the page's head, in linear time. Comments, scripts, styles and the title are
 * skipped, and a `>` inside a quoted value does not end its tag, so text a user wrote into the page cannot pose as a
 * head tag.
 */
export function headTags(html: string, tag: string): Record<string, string>[] {
  const head = html.slice(0, HEAD_LIMIT)
  const tags: Record<string, string>[] = []
  let at = 0
  for (;;) {
    const open = head.indexOf('<', at)
    if (open < 0) break
    if (head.startsWith('<!--', open)) {
      // `<!-->` and `<!--->` close at once, as in HTML.
      const close = head.indexOf('-->', open + 2)
      if (close < 0) break
      at = close + 3
      continue
    }
    // The head ends at its first real closing tag, not at one inside a comment, script, style or title.
    if (/^<\/head[\s>]/i.test(head.slice(open, open + 7))) break
    const next = head[open + 1] ?? ''
    if (next === '!' || next === '?' || next === '/') {
      // A declaration, processing instruction or end tag: it holds no quoted value to skip.
      const close = head.indexOf('>', open)
      if (close < 0) break
      at = close + 1
      continue
    }
    if (!/[a-z]/i.test(next)) {
      // A bare `<` is text.
      at = open + 1
      continue
    }
    const close = tagEnd(head, open)
    if (close < 0) break
    const name = /^<([a-z][a-z0-9-]*)/i.exec(head.slice(open, open + 16))?.[1]?.toLowerCase() ?? ''
    const rawEnd = RAW_TEXT[name]
    if (rawEnd) {
      const rest = head.slice(close).search(rawEnd)
      if (rest < 0) break
      at = close + rest + 2
      continue
    }
    if (name === tag) {
      const attrs: Record<string, string> = {}
      for (const [, key, dq, sq] of head.slice(open, close).matchAll(ATTRIBUTE)) {
        if (key) attrs[key.toLowerCase()] = dq ?? sq ?? ''
      }
      tags.push(attrs)
    }
    at = close + 1
  }
  return tags
}

const DATA_BLOCK = /<script type="application\/json"[^>]*\bdata-sjs\b[^>]*>([\s\S]*?)<\/script>/g

/** Calls `visit` on every object in the page's embedded JSON blocks, depth first. */
export function walkPageData(html: string, visit: (value: JsonObject) => void): void {
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (value === null || typeof value !== 'object') return
    visit(value as JsonObject)
    for (const child of Object.values(value)) walk(child)
  }
  for (const [, json] of html.matchAll(DATA_BLOCK)) {
    try {
      walk(JSON.parse(json ?? ''))
    } catch {
      // Unrelated blocks are not always JSON the post depends on.
    }
  }
}

export function firstCandidate(media: JsonObject): string | null {
  return imageUrl(object(array(object(media.image_versions2).candidates)[0]).url)
}

export function firstVideoUrl(media: JsonObject): string | null {
  return imageUrl(object(array(media.video_versions)[0]).url)
}

/** The post's own photos: the photo items of a carousel, or the post itself when it is one photo. Never a video's cover. */
export function metaPhotoUrls(media: JsonObject): string[] {
  const items = array(media.carousel_media).map(object)
  const candidates = items.length > 0 ? items : [media]
  return photoList(candidates.filter((item) => item.media_type === 1 && !firstVideoUrl(item)).map(firstCandidate))
}

function hasAudio(...media: JsonObject[]): boolean | null {
  const flag = media.map((item) => item.has_audio).find((value) => typeof value === 'boolean')
  return typeof flag === 'boolean' ? flag : null
}

/** The asset a post's own video is: the post itself, or a carousel item, when it is typed as a video. */
function nativeVideoAsset(media: JsonObject, items: JsonObject[]): JsonObject | undefined {
  const assets = items.length > 0 ? items : [media]
  return assets.find((asset) => asset.media_type === 2 && firstVideoUrl(asset) !== null)
}

/** Fills the author, date, text, photos and video a Meta post carries. Never the author's profile picture. */
export function fillMetaPost(post: SocialPost, media: JsonObject, maxTextChars: number): void {
  const user = object(media.user)
  const items = array(media.carousel_media).map(object)
  const videoItems = items.filter((item) => item.media_type === 2 || firstVideoUrl(item))
  const native = nativeVideoAsset(media, items)
  const videoSource = native ?? (firstVideoUrl(media) ? media : videoItems.find((item) => firstVideoUrl(item)))
  const takenAt = nonNegativeInteger(media.taken_at)

  post.authorHandle = string(user.username)
  post.authorName = string(user.full_name)
  post.createdAt = takenAt === null ? null : new Date(takenAt * 1000).toISOString().slice(0, 10)
  post.text = capped(object(media.caption).text, maxTextChars)
  if (items.length > 0) {
    post.photoCount = items.length - videoItems.length
    post.videoCount = videoItems.length
  } else if (media.media_type === 2 || firstVideoUrl(media)) {
    post.videoCount = 1
  } else if (media.media_type === 1 && firstCandidate(media)) {
    post.photoCount = 1
  }
  post.imageUrl = items[0] ? firstCandidate(items[0]) : firstCandidate(media)
  post.photoUrls = metaPhotoUrls(media)
  if (videoSource) {
    post.durationSec = positiveFiniteNumber(videoSource.video_duration)
    post.video = {
      url: firstVideoUrl(videoSource) as string,
      bytes: null,
      headers: null,
      hasAudio: hasAudio(videoSource, media)
    }
  }
  if (media.code === post.target.id) {
    post.attachments = nativePhotos(post.target.lookupKey, post.photoUrls)
    // Native only when the parent names this target and the video is its typed asset; duration is that asset's.
    if (native && post.video) {
      post.attachments.push({
        kind: 'video',
        owner: post.target.lookupKey,
        video: post.video,
        durationSec: positiveFiniteNumber(native.video_duration)
      })
    }
  }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])

/**
 * The page of a post. A share or short link, one `resolved` says is not yet the post, answers with one redirect,
 * followed only when its `Location` parses as a resolved post link of the same platform; that page is fetched
 * through the same checked fetcher.
 */
export async function fetchPostPage(
  fetcher: typeof fetch,
  target: SocialPostTarget,
  signal: AbortSignal,
  resolved: (target: SocialPostTarget) => boolean
): Promise<{ page: SocialPostTarget; response: Response } | { reason: 'redirect' }> {
  const response = await fetcher(target.canonicalUrl, { headers: META_PAGE_HEADERS, signal })
  if (!REDIRECTS.has(response.status) || resolved(target)) return { page: target, response }
  await response.body?.cancel()
  const location = response.headers.get('location')
  let next: SocialPostTarget | null = null
  try {
    next = location ? parseOfficialSocialPostUrl(new URL(location, target.canonicalUrl).href) : null
  } catch {
    next = null
  }
  if (next?.platform !== target.platform || !resolved(next)) return { reason: 'redirect' }
  return { page: next, response: await fetcher(next.canonicalUrl, { headers: META_PAGE_HEADERS, signal }) }
}
