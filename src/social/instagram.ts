import { type DefaultTreeAdapterMap, parse } from 'parse5'
import { fillMetaPost, headTags, type JsonObject, walkPageData } from './meta.js'
import { base, capped, nonNegativeInteger, object, string } from './parsers.js'
import type { SocialPost } from './types.js'
import { parseOfficialSocialPostUrl, type SocialPostTarget } from './urls.js'

export type InstagramPageResult =
  | { status: 'post'; post: SocialPost }
  | { status: 'gated'; reason?: 'age_restricted'; post?: SocialPost }
  | { status: 'unavailable' }
  | { status: 'none' }

function metaTags(html: string): Map<string, string> {
  const tags = new Map<string, string>()
  for (const attrs of headTags(html, 'meta')) {
    const prop = (attrs.property ?? attrs.name ?? '').toLowerCase()
    if (prop && attrs.content !== undefined && !tags.has(prop)) tags.set(prop, attrs.content)
  }
  return tags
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

function explicitRestriction(text: string): boolean {
  const message = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^restricted (?:profile|account)[.!:]?\s+/i, '')
  return (
    /^(?:(?:this|the) )?(?:(?:account|profile|post|reel|content|video) is age[- ]restricted|age[- ]restricted (?:account|profile|post|reel|content|video))\b[.!:]?(?:$|\s+(?:log in|you |sign in|to (?:see|view)))/i.test(
      message
    ) ||
    /^you (?:must|need to) be (?:at least )?\d{1,2}(?: years old)?(?: or older| or over|\+)? to (?:see|view|watch) this (?:account|profile|post|reel|content|video)\b/i.test(
      message
    )
  )
}

function sameReel(path: string, target: SocialPostTarget): boolean {
  const url = path.startsWith('/') ? 'https://www.instagram.com' + path : path
  return parseOfficialSocialPostUrl(url)?.canonicalUrl === target.canonicalUrl
}

/** Instagram's own error route for the requested Reel, in the page data. */
function errorRoute(html: string, target: SocialPostTarget): 'age_restricted' | 'unavailable' | null {
  let found: 'age_restricted' | 'unavailable' | null = null
  walkPageData(html, (route) => {
    if (found || object(route.polarisRouteConfig).pageID !== 'httpErrorPage') return
    const props = object(object(route.rootView).props)
    if (props.page_type !== 'MEDIA' || !sameReel(string(route.url), target)) return
    if (typeof props.restricted_age === 'number') found = 'age_restricted'
    else if (props.restricted_age === null && props.failure_reason === null) found = 'unavailable'
  })
  return found
}

// Follow render envelopes only. Never search translations, recommendations or strings containing JSON.
const ERROR_VIEW = /^(?:error|errors|errorpage|errorview|errorscreen|errordata|errorpayload|xigpolariserror(?:page)?)$/
const ENVELOPE =
  /^(?:require|bbox|result|data|payload|props|route|currentroute|activeroute|routedata|page|screen|view|xigpolarismedia)$/

const MAX_ERROR_DEPTH = 64

function restrictedPayload(
  value: unknown,
  target: SocialPostTarget,
  matched = false,
  error = false,
  depth = 0
): boolean {
  if (depth > MAX_ERROR_DEPTH) return false
  if (Array.isArray(value)) return value.some((item) => restrictedPayload(item, target, matched, error, depth + 1))
  if (!value || typeof value !== 'object') return false
  const data = object(value)
  if (
    data.active === false ||
    data.is_active === false ||
    data.isActive === false ||
    data.hidden === true ||
    data.optional === true ||
    data.is_optional === true
  )
    return false
  const entries = Object.entries(data).map(([key, child]) => [key.replaceAll('_', '').toLowerCase(), child] as const)
  for (const [key, child] of entries) {
    if (['shortcode', 'mediashortcode', 'postshortcode'].includes(key)) {
      if (child !== target.id) return false
      matched = true
    }
    if (
      ['path', 'pathname', 'canonicalpath', 'canonicalurl', 'routeurl', 'url'].includes(key) ||
      (key === 'route' && typeof child === 'string')
    ) {
      if (!sameReel(string(child), target)) return false
      matched = true
    }
  }
  const isError =
    error ||
    [data.type, data.view, data.screen].some((field) => /^error(?:_?page|_?screen|_?view)?$/i.test(string(field)))
  return entries.some(([key, child]) => {
    if (
      matched &&
      (/^error(?:type|code|message|title|reason)?$/.test(key) ||
        (isError && /^(?:type|code|reason|title|message|heading)$/.test(key)))
    ) {
      if (/^(?:account_|post_|media_)?age_restricted$/i.test(string(child)) || explicitRestriction(string(child)))
        return true
    }
    const view = ERROR_VIEW.test(key)
    if (!view && !ENVELOPE.test(key)) return false
    return restrictedPayload(child, target, matched, isError || view, depth + 1)
  })
}

type PageNode = DefaultTreeAdapterMap['node']

function inactive(tag: string, attrs: Record<string, string>): boolean {
  return (
    ['style', 'template', 'noscript', 'svg', 'textarea', 'article', 'select', 'iframe', 'title'].includes(tag) ||
    'hidden' in attrs ||
    'inert' in attrs ||
    attrs['aria-hidden']?.toLowerCase() === 'true' ||
    attrs['data-active'] === 'false' ||
    ['closed', 'inactive', 'hidden'].includes(attrs['data-state'] ?? '') ||
    ((tag === 'dialog' || tag === 'details') && !('open' in attrs)) ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|content-visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?)\s*(?:!important\s*)?(?:;|$)/i.test(
      attrs.style ?? ''
    ) ||
    /\b(?:comment|hidden|inactive)\b/i.test([attrs.class, attrs.id, attrs['data-testid']].join(' '))
  )
}

/** Only the active error surface can speak for the requested signed-out Reel. */
function restrictedReel(html: string, target: SocialPostTarget): boolean {
  if (Buffer.byteLength(html) > 4 * 1024 * 1024) return false
  let restricted = false
  let mismatch = false
  type Main = { heading: boolean; error: boolean; caption: boolean }
  function visit(node: PageNode, main?: Main, depth = 0): string {
    if (depth > MAX_ERROR_DEPTH) return ''
    if ('value' in node) return node.value
    if (!('tagName' in node)) return ''
    const tag = node.tagName
    const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]))
    if (inactive(tag, attrs)) return ''
    const marker = [attrs.class, attrs.id, attrs['data-testid'], attrs['aria-label']].join(' ')
    if (tag === 'figcaption' || tag === 'caption' || /\bcaption\b/i.test(marker)) {
      if (main) main.caption = true
      return ''
    }
    if (attrs['data-shortcode'] && attrs['data-shortcode'] !== target.id) return ''
    if (attrs['data-path'] && !sameReel(attrs['data-path'], target)) return ''
    const canonical =
      tag === 'link' && attrs.rel === 'canonical'
        ? attrs.href
        : tag === 'meta' && attrs.property === 'og:url'
          ? attrs.content
          : undefined
    if (canonical && !sameReel(canonical, target)) mismatch = true
    if (tag === 'script') {
      if (attrs.type === 'application/json' && !('src' in attrs) && !/translation|i18n|locale|optional/i.test(marker)) {
        const text = node.childNodes[0]
        if (text && 'value' in text) {
          try {
            restricted ||= restrictedPayload(JSON.parse(text.value), target)
          } catch {
            // A broken or unrelated hydration block provides no evidence.
          }
        }
      }
      return ''
    }
    const root = tag === 'main' || attrs.role === 'main'
    const inMain = root ? { heading: false, error: false, caption: false } : main
    if (inMain && (/\berror\b/i.test(marker) || 'data-error' in attrs)) inMain.error = true
    const text = node.childNodes.map((child) => visit(child, inMain, depth + 1)).join(' ')
    const alert = tag === 'dialog' || ['alert', 'dialog', 'alertdialog'].includes(attrs.role ?? '')
    if ((alert || (root && inMain?.error && !inMain.caption)) && explicitRestriction(text)) restricted = true
    if (inMain && (/^h[1-6]$/.test(tag) || attrs.role === 'heading') && explicitRestriction(text)) inMain.heading = true
    if (
      root &&
      inMain?.heading &&
      !inMain.caption &&
      (inMain.error ||
        /\b(?:log in|sign in|unavailable|not available|isn['’]t available|you must be|confirm your age)\b/i.test(text))
    )
      restricted = true
    return text
  }
  for (const node of parse(html).childNodes) visit(node)
  return restricted && !mismatch
}

function parseGatedMetadata(
  html: string,
  target: SocialPostTarget,
  gated: JsonObject,
  maxTextChars: number
): SocialPost | undefined {
  const meta = metaTags(html)
  const ogUrl = meta.get('og:url')
  const parsedUrl = ogUrl ? parseOfficialSocialPostUrl(ogUrl) : null
  if (parsedUrl?.canonicalUrl !== target.canonicalUrl) {
    return undefined
  }

  const handleMatch = new URL(ogUrl!).pathname.match(/^\/([\w.]+)\/(?:p|reels?)\/[\w-]+\/?$/i)
  const authorHandle = handleMatch && handleMatch[1]?.toLowerCase() !== 'share' ? handleMatch[1]! : ''

  const ogTitle = meta.get('og:title') ?? ''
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
  const reel = target.canonicalUrl === `https://www.instagram.com/reel/${target.id}/`
  const route = reel ? errorRoute(html, target) : null
  if (!gated && route === 'unavailable') return { status: 'unavailable' }
  const restricted = reel && (route === 'age_restricted' || restrictedReel(html, target))
  if (!gated && !restricted) return { status: 'none' }
  const partial = gated ? parseGatedMetadata(html, target, gated, maxTextChars) : undefined
  if (restricted) return { status: 'gated', reason: 'age_restricted', ...(partial ? { post: partial } : {}) }
  return partial ? { status: 'gated', post: partial } : { status: 'gated' }
}

/** The linked post from its logged-out page, or null when the page holds no such ungated post. */
export function parseInstagramPage(html: string, target: SocialPostTarget, maxTextChars: number): SocialPost | null {
  const result = parseInstagramPageResult(html, target, maxTextChars)
  return result.status === 'post' ? result.post : null
}
