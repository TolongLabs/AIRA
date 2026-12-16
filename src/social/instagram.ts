import { fillMetaPost, type JsonObject, walkPageData } from './meta.js'
import { base, capped, nonNegativeInteger, object, string } from './parsers.js'
import type { SocialPost } from './types.js'
import { parseOfficialSocialPostUrl, type SocialPostTarget } from './urls.js'

export type InstagramPageResult =
  { status: 'post'; post: SocialPost } | { status: 'gated'; post?: SocialPost } | { status: 'none' }

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>'
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower in NAMED_ENTITIES) return NAMED_ENTITIES[lower]!
    const code = lower.startsWith('#x') ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10)
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      return full
    }
    return String.fromCodePoint(code)
  })
}

function metaTagContent(html: string, name: string): string | null {
  const target = name.toLowerCase()
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs: Record<string, string> = {}
    for (const [, key, dq, sq] of tag.matchAll(/([a-zA-Z_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (key) attrs[key.toLowerCase()] = dq ?? sq ?? ''
    }
    const prop = (attrs.property ?? attrs.name ?? '').toLowerCase()
    if (prop === target && attrs.content !== undefined) return decodeHtmlEntities(attrs.content)
  }
  return null
}

/** Every post the page shows logged out. Instagram leaves `if_not_gated_logged_out` null for a gated post. */
function polarisMedia(html: string): JsonObject[] {
  const found: JsonObject[] = []
  walkPageData(html, (value) => {
    if (!('xig_polaris_media' in value)) return
    const media = object(object(value.xig_polaris_media).if_not_gated_logged_out)
    if (Object.keys(media).length > 0) found.push(media)
  })
  return found
}

function findGatedMedia(html: string, code: string): JsonObject | undefined {
  let gated: JsonObject | undefined
  walkPageData(html, (value) => {
    if (gated || !('xig_polaris_media' in value)) return
    const media = object(value.xig_polaris_media)
    if (media.code === code && media.if_not_gated_logged_out === null) gated = media
  })
  return gated
}

function parseGatedMetadata(
  html: string,
  target: SocialPostTarget,
  gated: JsonObject,
  maxTextChars: number
): SocialPost | undefined {
  const ogUrl = metaTagContent(html, 'og:url')
  const parsedUrl = ogUrl ? parseOfficialSocialPostUrl(ogUrl) : null
  if (parsedUrl?.platform !== 'instagram' || parsedUrl.id !== target.id) return undefined

  const handleMatch = new URL(ogUrl!).pathname.match(/^\/([\w.]+)\/(?:p|reels?)\/[\w-]+\/?$/i)
  const authorHandle = handleMatch && handleMatch[1]?.toLowerCase() !== 'share' ? handleMatch[1]! : ''

  const ogTitle = metaTagContent(html, 'og:title') ?? ''
  const sep = ' on Instagram: '
  const sepIndex = ogTitle.indexOf(sep)
  const authorName = sepIndex >= 0 ? ogTitle.slice(0, sepIndex).trim() : ''
  let caption = ''
  if (sepIndex >= 0) {
    const after = ogTitle.slice(sepIndex + sep.length)
    const open = after.search(/["“]/)
    const close = Math.max(after.lastIndexOf('"'), after.lastIndexOf('”'))
    if (open >= 0 && close > open) {
      caption = capped(after.slice(open + 1, close), maxTextChars)
    }
  }
  if (!caption && !authorName && !authorHandle) return undefined

  const post = base(target)
  post.authorHandle = authorHandle
  post.authorName = authorName
  post.text = caption
  if (string(gated.__typename).includes('Video')) post.videoCount = 1
  return post
}

/** The linked post from its logged-out page, including a gated post's partial metadata. */
export function parseInstagramPageResult(
  html: string,
  target: SocialPostTarget,
  maxTextChars: number
): InstagramPageResult {
  const media = polarisMedia(html).find((item) => item.code === target.id)
  if (media) {
    const post = base(target)
    fillMetaPost(post, media, maxTextChars)
    post.replyCount = nonNegativeInteger(media.comment_count)
    return { status: 'post', post }
  }
  const gated = findGatedMedia(html, target.id)
  if (!gated) return { status: 'none' }
  const partial = parseGatedMetadata(html, target, gated, maxTextChars)
  return partial ? { status: 'gated', post: partial } : { status: 'gated' }
}

/** The linked post from its logged-out page, or null when the page holds no such ungated post. */
export function parseInstagramPage(html: string, target: SocialPostTarget, maxTextChars: number): SocialPost | null {
  const result = parseInstagramPageResult(html, target, maxTextChars)
  return result.status === 'post' ? result.post : null
}
