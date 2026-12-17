import { decodeHtmlEntities } from './entities.js'
import { fillMetaPost, headTags, type JsonObject, walkPageData } from './meta.js'
import { base, capped, nonNegativeInteger, object, string } from './parsers.js'
import type { SocialPost } from './types.js'
import { parseOfficialSocialPostUrl, type SocialPostTarget } from './urls.js'

export type InstagramPageResult =
  { status: 'post'; post: SocialPost } | { status: 'gated'; post?: SocialPost } | { status: 'none' }

function metaTagContent(html: string, name: string): string | null {
  const target = name.toLowerCase()
  for (const attrs of headTags(html, 'meta')) {
    const prop = (attrs.property ?? attrs.name ?? '').toLowerCase()
    if (prop === target && attrs.content !== undefined) return decodeHtmlEntities(attrs.content)
  }
  return null
}

/**
 * The linked post as the page shows it logged out, in one pass. Instagram leaves `if_not_gated_logged_out` null
 * for a gated post, so that wrapper is kept as `gated` when no ungated copy exists.
 */
function polarisMedia(html: string, code: string): { media?: JsonObject; gated?: JsonObject } {
  let media: JsonObject | undefined
  let gated: JsonObject | undefined
  walkPageData(html, (value) => {
    if (media || !('xig_polaris_media' in value)) return
    const wrapper = object(value.xig_polaris_media)
    const open = object(wrapper.if_not_gated_logged_out)
    if (open.code === code) media = open
    else if (!gated && wrapper.code === code && wrapper.if_not_gated_logged_out === null) gated = wrapper
  })
  return media ? { media } : gated ? { gated } : {}
}

function parseGatedMetadata(
  html: string,
  target: SocialPostTarget,
  gated: JsonObject,
  maxTextChars: number
): SocialPost | undefined {
  const ogUrl = metaTagContent(html, 'og:url')
  const parsedUrl = ogUrl ? parseOfficialSocialPostUrl(ogUrl) : null
  if (parsedUrl?.platform !== 'instagram' || parsedUrl.needsRedirect || parsedUrl.lookupKey !== target.lookupKey) {
    return undefined
  }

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
  const { media, gated } = polarisMedia(html, target.id)
  if (media) {
    const post = base(target)
    fillMetaPost(post, media, maxTextChars)
    post.replyCount = nonNegativeInteger(media.comment_count)
    return { status: 'post', post }
  }
  if (!gated) return { status: 'none' }
  const partial = parseGatedMetadata(html, target, gated, maxTextChars)
  return partial ? { status: 'gated', post: partial } : { status: 'gated' }
}

/** The linked post from its logged-out page, or null when the page holds no such ungated post. */
export function parseInstagramPage(html: string, target: SocialPostTarget, maxTextChars: number): SocialPost | null {
  const result = parseInstagramPageResult(html, target, maxTextChars)
  return result.status === 'post' ? result.post : null
}
