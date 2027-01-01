// Plain causes for a shared post that sent nothing (docs/trd/media-pipelines.md#failure-notice).
// A cause names the platform at most: never a tool, reader, mirror, service, model, path or code.

/** Reasons that never produce a notice: a deliberate skip, or a post with nothing to fetch. */
export const SILENT_REASONS: ReadonlySet<string> = new Set([
  'repeat',
  'link_limit',
  'unrecognised_link',
  'platform_disabled',
  'platform_excluded',
  'operation_excluded',
  'no_media',
  'cache_hit'
])

export const AGE_RESTRICTED = 'Instagram age-restricted this Reel, so you could not watch it.'
export function restrictionAdvice(acceptsVideo: boolean): string {
  const suggestion = acceptsVideo
    ? 'You may suggest attaching the video directly here.'
    : 'Do not suggest attaching a video here.'
  return (
    'In your own voice and the chat’s language, name Instagram’s age restriction and say you could not watch the Reel. Explain this once. Do not infer anyone’s age or an age limit. ' +
    suggestion
  )
}

const GATED = 'The platform shows this post only to signed-in or age-checked viewers.'
const GONE = 'The post looks deleted, private or the link is broken.'
const SLOW = 'The platform did not answer in time. Sharing it again in a minute may work.'
const LONG = 'The video runs longer than 5 minutes.'
const LARGE = 'The video is too big to send on WhatsApp.'
const PREVIEW = 'Only a preview was visible, not the post’s own photos or video.'
const REPOST = 'The post is a repost, so its photos or video belong to the original post.'
const UNOPENED = 'The post could not be opened.'

const CAUSES: Readonly<Record<string, string>> = {
  age_restricted: AGE_RESTRICTED,
  gated: GATED,
  not_found: GONE,
  missing_post: GONE,
  identity_mismatch: GONE,
  http_404: GONE,
  http_410: GONE,
  timeout: SLOW,
  network_error: SLOW,
  http_429: SLOW,
  deadline: SLOW,
  download_timeout: SLOW,
  too_long: LONG,
  compression_failed: LARGE,
  too_large: LARGE,
  preview_only: PREVIEW,
  repost: REPOST,
  owner_mismatch: PREVIEW
}

/** The cause to give the character for a link that sent nothing, or null when the link stays silent. */
export function causeFor(reason: string | null | undefined, platform?: string): string | null {
  if (!reason || SILENT_REASONS.has(reason)) return null
  if (/^http_5\d\d$/.test(reason)) return SLOW
  if (platform === 'instagram' && CAUSES[reason] === GONE) return UNOPENED
  return CAUSES[reason] ?? UNOPENED
}
