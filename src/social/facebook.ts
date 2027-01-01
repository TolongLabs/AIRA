import { headTags, type JsonObject, walkPageData } from './meta.js'
import {
  array,
  base,
  capped,
  imageUrl,
  nativePhotos,
  nonNegativeInteger,
  object,
  photoList,
  string
} from './parsers.js'
import type { SocialPost } from './types.js'
import type { SocialPostTarget } from './urls.js'

/** Every full story on the page: the linked post, and sometimes others beside it. */
function stories(html: string): JsonObject[] {
  const found: JsonObject[] = []
  walkPageData(html, (value) => {
    if (value.__typename === 'Story' && Array.isArray(value.attachments) && typeof value.post_id === 'string') {
      found.push(value)
    }
  })
  return found
}

/** The media of each attachment: an album's items, or the attachment's one media. */
function attachmentMedia(story: JsonObject): JsonObject[] {
  return array(story.attachments).flatMap((item) => {
    const attachment = object(object(object(item).styles).attachment)
    const nodes = array(object(attachment.all_subattachments).nodes).map((node) => object(object(node).media))
    return nodes.length > 0 ? nodes : [object(attachment.media)]
  })
}

/** The page's canonical link when it is an HTTPS facebook.com URL. */
function canonicalFacebookUrl(html: string): URL | null {
  for (const attrs of headTags(html, 'link')) {
    const rels = (attrs.rel ?? '').toLowerCase().split(/\s+/)
    if (!rels.includes('canonical') || !attrs.href) continue
    let url: URL
    try {
      url = new URL(attrs.href)
    } catch {
      continue
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    if (url.protocol === 'https:' && (host === 'facebook.com' || host.endsWith('.facebook.com'))) {
      return url
    }
  }
  return null
}

/** True when the page's canonical link is a group's `/about/` page (private group). */
export function isFacebookPrivateGroupPage(html: string): boolean {
  const url = canonicalFacebookUrl(html)
  return url !== null && /^\/groups\/[^/]+\/about\/?$/i.test(url.pathname)
}

/** The numeric post id of a canonical post address: `/<page>/posts/[slug/]<id>`, a group post or `story_fbid`. */
function canonicalPostId(url: URL): string | undefined {
  const path =
    /^\/[^/]+\/posts\/(?:[^/]+\/)?(\d+)\/?$/.exec(url.pathname) ??
    /^\/groups\/[^/]+\/(?:permalink|posts)\/(\d+)\/?$/.exec(url.pathname)
  if (path) return path[1]
  const story = url.searchParams.get('story_fbid')
  return /^\/(?:permalink|story)\.php$/.test(url.pathname) && story && /^\d+$/.test(story) ? story : undefined
}

/**
 * A `pfbid` link names no numeric post id, so the page's canonical link gives it. The link's owner is proven by the
 * story's actor id for a numeric owner, and by the page name in the canonical `/<page>/posts/` address otherwise.
 */
function pfbidStory(html: string, found: JsonObject[], target: SocialPostTarget): JsonObject | undefined {
  const owner = target.profile
  if (!target.id.startsWith('pfbid') || !owner) return undefined
  const url = canonicalFacebookUrl(html)
  if (!url) return undefined
  const postId = canonicalPostId(url)
  if (!postId) return undefined
  if (/^\d+$/.test(owner)) {
    return found.find(
      (item) => item.post_id === postId && array(item.actors).some((actor) => object(actor).id === owner)
    )
  }
  const page = /^\/([^/]+)\/posts\//.exec(url.pathname)?.[1]
  return page?.toLowerCase() === owner.toLowerCase() ? found.find((item) => item.post_id === postId) : undefined
}

/**
 * A photo page splits one photo over several objects, joined here on the linked id. Only a `Photo` gives the image,
 * so a video's cover never counts.
 */
function photoPagePost(
  html: string,
  target: SocialPostTarget,
  maxTextChars: number,
  onVideoPost?: () => void
): SocialPost | null {
  const parts: JsonObject[] = []
  walkPageData(html, (value) => {
    if (value.id === target.id) parts.push(value)
  })
  const size = (image: JsonObject) => (nonNegativeInteger(image.width) ?? 0) * (nonNegativeInteger(image.height) ?? 0)
  const largest = parts
    .filter((part) => part.__typename === 'Photo' && imageUrl(object(part.image).uri))
    .map((part) => object(part.image))
    .sort((a, b) => size(b) - size(a))[0]
  const photos = photoList([largest?.uri])
  if (photos.length === 0) {
    if (parts.some((part) => part.__typename === 'Video')) onVideoPost?.()
    return null
  }

  const owners = parts.map((part) => object(part.owner))
  const owner = owners.map((item) => string(item.id)).find(Boolean)
  const author = parts
    .flatMap((part) => array(object(part.container_story).actors).map(object))
    .find((actor) => owner && actor.id === owner)
  const createdAt = parts.map((part) => nonNegativeInteger(part.created_time)).find((time) => time !== null)

  const post = base(target)
  post.authorName = owners.map((item) => string(item.name)).find(Boolean) ?? string(author?.name)
  post.createdAt = createdAt == null ? null : new Date(createdAt * 1000).toISOString().slice(0, 10)
  post.text = capped(parts.map((part) => string(object(part.message).text)).find(Boolean), maxTextChars)
  post.photoUrls = photos
  post.attachments = nativePhotos(target.lookupKey, photos)
  post.photoCount = 1
  post.imageUrl = photos[0] ?? null
  return post
}

/** The linked post from its logged-out page, or null when the page holds no post or the post is a video. */
export function parseFacebookPage(
  html: string,
  target: SocialPostTarget,
  maxTextChars: number,
  videoIds?: Set<string>,
  onVideoPost?: () => void
): SocialPost | null {
  const found = stories(html)
  const photoLink = target.lookupKey.startsWith('facebook:photo:')
  const story =
    found.find((item) =>
      photoLink
        ? attachmentMedia(item).some((asset) => asset.__typename === 'Photo' && asset.id === target.id)
        : item.post_id === target.id
    ) ?? (photoLink ? undefined : pfbidStory(html, found, target))
  if (!story) return photoLink ? photoPagePost(html, target, maxTextChars, onVideoPost) : null
  const media = attachmentMedia(story)
  if (target.facebookGroup && videoIds) {
    for (const asset of media) {
      if (asset.__typename === 'Video' && typeof asset.id === 'string' && /^\d+$/.test(asset.id)) videoIds.add(asset.id)
    }
  }
  const videoCount = media.filter((item) => item.__typename === 'Video').length

  const photos = photoList(
    media
      .filter((item) => item.__typename === 'Photo' && (!photoLink || item.id === target.id))
      .map(
        (item) =>
          imageUrl(object(item.viewer_image).uri) ??
          imageUrl(object(item.photo_image).uri) ??
          imageUrl(object(item.image).uri)
      )
  )
  if (photos.length === 0 && videoCount > 0) {
    onVideoPost?.()
    return null
  }

  const message = object(
    object(object(object(object(object(object(story.comet_sections).content).story).comet_sections).message).story)
      .message
  )
  const createdAt = nonNegativeInteger(story.creation_time)

  const post = base(target)
  post.authorName = string(object(array(story.actors)[0]).name)
  post.createdAt = createdAt === null ? null : new Date(createdAt * 1000).toISOString().slice(0, 10)
  post.text = capped(message.text ?? object(story.message).text, maxTextChars)
  post.photoUrls = photos
  post.attachments = nativePhotos(target.lookupKey, photos)
  post.photoCount = photos.length
  post.videoCount = videoCount
  post.imageUrl = photos[0] ?? null
  return post
}
