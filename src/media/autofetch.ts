import { createHmac } from 'node:crypto'
import { join } from 'node:path'
import {
  AUTOFETCH_KEY_LIFETIME_MS,
  claimAutofetchDelivery,
  completeAutofetchDelivery,
  invalidateAutofetchDelivery,
  linkNoticeTurn,
  type MediaSkipReason,
  recordAutofetchHandoff,
  recordSocialLookup
} from '../records/autofetch.js'
import type { Logger } from '../records/logger.js'
import { endJobRun, startJobRun } from '../records/turn-record.js'
import { getChatByWaId } from '../settings/chats.js'
import { platformSwitchOn, resolveSettings } from '../settings/settings.js'
import { formatSocialPostLine } from '../social/format.js'
import { mirrorVideoRangeBytes } from '../social/mirror-readers.js'
import { groupOperations, type SocialMirrorSettings } from '../social/readers.js'
import type { SocialLookupTrace, SocialPost, SocialPostLookup } from '../social/types.js'
import {
  findLinkTarget,
  findSocialPostTargets,
  parseOfficialSocialPostUrl,
  type SocialPlatform,
  type SocialPostTarget,
  unrecognisedPostLinks
} from '../social/urls.js'
import type { Db, Storage } from '../storage/database.js'
import type { PagePort } from '../tools/ports.js'
import { openDeliveryFiles } from './autofetch-files.js'
import { causeFor } from './failure-cause.js'
import { type LinkAllow, replyLinkKey } from './link-intake.js'
import {
  COMPRESSION_MAX_INPUT_BYTES,
  COMPRESSION_MAX_SECONDS,
  type CompressVideo,
  isMp4,
  type ProbeVideoDuration,
  probeVideoDuration
} from './video-compression.js'
import type { ShortDownload } from './youtube-short.js'

// A group's post links answered with the posts' own media (docs/trd/system.md#autofetch).

export const AUTOFETCH_MAX_LINKS = 3
export const AUTOFETCH_MAX_FILES = 10
export const AUTOFETCH_MAX_IMAGE_BYTES = 8_000_000
export const AUTOFETCH_MAX_VIDEO_BYTES = 16_000_000
export const AUTOFETCH_REPEAT_MS = 10 * 60_000
const AUTOFETCH_TIMEOUT_MS = 60_000
const AUTOFETCH_ASSET_TIMEOUT_MS = 25_000
/** A verified mirror video gets this long to download, as its CDN can be slow. */
const MIRROR_VIDEO_TIMEOUT_MS = 25_000

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4'
}

function matchesSignature(mime: string, data: Buffer): boolean {
  switch (mime) {
    case 'image/jpeg':
    case 'image/jpg':
      return data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
    case 'image/png':
      return data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    case 'image/webp':
      return data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP'
    case 'image/gif':
      return data.toString('latin1', 0, 6) === 'GIF87a' || data.toString('latin1', 0, 6) === 'GIF89a'
    case 'video/mp4':
      return isMp4(data)
    default:
      return false
  }
}

export interface AutofetchMedia {
  kind: 'image' | 'video'
  /** The file's path on the host, where the gateway reads it. */
  path: string
}

export interface AutofetchBatch {
  media: AutofetchMedia[]
  deliveryKey?: string
  /** Why a shared post sent nothing, in the character's words (docs/trd/media-pipelines.md#failure-notice). */
  notice?: string
}

export interface AutofetchInput {
  chat: string
  text: string
  /** The gateway's message id. A notice needs it. */
  mid?: string
  /** Whether the gateway's reply gate passed the message. Absent: unknown, so no notice. */
  addressed?: boolean
}

export interface Autofetch {
  /** The media to send for one group message, in order. Empty when nothing applies. Never throws for a post. */
  fetch(input: AutofetchInput): Promise<AutofetchBatch>
  /** Accepts the gateway's claim of a batch once. False for an unknown, expired, claimed or completed key. */
  claim(key: string): boolean
  /** Accepts the gateway's outcomes once, one per slot, and removes the batch's files. False when refused. */
  complete(key: string, outcomes: boolean[]): boolean
  /** Ends a batch the gateway never received, and removes its files. */
  abandon(key: string): void
}

export interface AutofetchOptions {
  storage: Storage
  viewer: {
    lookup(
      target: SocialPostTarget,
      signal?: AbortSignal,
      observe?: (trace: SocialLookupTrace) => void
    ): Promise<SocialPostLookup>
  }
  downloadShort?: ShortDownload
  download: PagePort['download']
  compressVideo?: CompressVideo
  /** Measures a downloaded MP4 whose native duration is unknown. Defaults to ffprobe. */
  probeDuration?: ProbeVideoDuration
  mirrors?: SocialMirrorSettings
  /** `<dataDir>/cache/autofetch`, where the core writes. */
  cacheDir: string
  /** The same folder as the gateway sees it on the host. */
  hostCacheDir: string
  logger?: Logger
  now?: () => Date
  /** Writes a failure notice as a turn of its own; null when none may be sent. */
  notice?: (request: {
    chatWaId: string
    mid: string
    text: string
    causes: string[]
    /** The line of each counted post that was read, as the reply's media block shows it (ADR-0219). */
    posts?: string[]
    deadlineAt: number
  }) => Promise<string | null>
}

/** At most this many read posts, each text capped, reach a failure notice (docs/trd/media-pipelines.md#failure-notice). */
const NOTICE_MAX_POSTS = 3
const NOTICE_POST_TEXT_CHARS = 500

/** One notice per chat in this window, so a burst of failed links is explained once. */
export const AUTOFETCH_NOTICE_WINDOW_MS = 2 * 60_000

/**
 * The post's own canonical target, when it is the post the link named: same platform and id, and either the link
 * itself or a share or alias link that resolves to it. Anything else may be another post.
 */
/** A Threads short or share link, which names no post until it redirects. */
function isThreadsAlias(target: SocialPostTarget): boolean {
  return target.platform === 'threads' && /^\/(?:t|share)\//.test(new URL(target.canonicalUrl).pathname)
}

function canonicalTarget(post: SocialPost, target: SocialPostTarget): SocialPostTarget | undefined {
  const resolved = parseOfficialSocialPostUrl(post.canonicalUrl)
  if (
    !resolved ||
    resolved.needsRedirect ||
    isThreadsAlias(resolved) ||
    resolved.platform !== target.platform ||
    post.platform !== target.platform ||
    resolved.id !== post.id
  ) {
    return undefined
  }
  if (resolved.lookupKey !== target.lookupKey && !target.needsRedirect && !isThreadsAlias(target)) return undefined
  return resolved
}

/** A confirmed age gate can resolve a share without returning a post or any media. */
function repeatTarget(lookup: SocialPostLookup, target: SocialPostTarget): SocialPostTarget | undefined {
  if (lookup.status === 'found') return canonicalTarget(lookup.post, target)
  if (
    !target.needsRedirect ||
    target.platform !== 'instagram' ||
    lookup.status !== 'failed' ||
    lookup.platform !== 'instagram' ||
    lookup.reason !== 'age_restricted' ||
    !lookup.canonicalUrl
  )
    return undefined
  const direct = parseOfficialSocialPostUrl(lookup.canonicalUrl)
  return direct?.platform === 'instagram' &&
    !direct.needsRedirect &&
    direct.canonicalUrl === `https://www.instagram.com/reel/${direct.id}/`
    ? direct
    : undefined
}

/** A duration in seconds when the source states a positive finite one, else undefined. */
function positiveSeconds(seconds: number | null | undefined): number | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

type PostMediaItem = ReturnType<typeof postMedia>['items'][number]
type EmptyPostReason = 'owner_mismatch' | 'operation_excluded' | 'preview_only' | 'repost' | 'no_media'

type DurationBand = 'le_60' | 'le_120' | 'le_180' | 'gt_180' | 'unknown'

/** What one save reports: the file if kept, the video's skip reason, and a duration measured by ffprobe. */
interface SaveOutcome {
  downloaded: boolean
  file?: { name: string; media: AutofetchMedia }
  skip?: MediaSkipReason
  measuredSec?: number
}

function durationBand(seconds: number | null | undefined): DurationBand {
  const sec = positiveSeconds(seconds)
  if (sec === undefined) return 'unknown'
  if (sec <= 60) return 'le_60'
  if (sec <= 120) return 'le_120'
  return sec <= 180 ? 'le_180' : 'gt_180'
}

/**
 * The band of the post's video, from its own native duration or its measurement. Without a video asset, the post's
 * own known duration. A video asset never borrows a duration from elsewhere.
 */
function videoDurationBand(
  post: SocialPost,
  items: readonly PostMediaItem[],
  saved: readonly SaveOutcome[]
): DurationBand | undefined {
  const video = items.findIndex((item) => item.kind === 'video')
  if (video >= 0) return durationBand(items[video]!.durationSec ?? saved[video]?.measuredSec)
  if (post.videoCount === 0 && !post.video) return undefined
  return durationBand(post.durationSec)
}

/** Why the post's video was not kept, when it was skipped for its duration or its compression. */
function videoSkipOf(items: readonly PostMediaItem[], saved: readonly SaveOutcome[]): MediaSkipReason | undefined {
  const video = items.findIndex((item) => item.kind === 'video')
  return saved[video]?.skip
}

/** A lookup that threw, hit a deadline, a rate limit or a server error may succeed on the next share. */
function isTransient(lookup: SocialPostLookup | undefined): boolean {
  if (!lookup) return true
  if (lookup.status !== 'failed') return false
  return lookup.reason === 'timeout' || lookup.reason === 'http_429' || /^http_5\d\d$/.test(lookup.reason)
}

function postMedia(
  post: SocialPost,
  target: SocialPostTarget,
  chatId: string,
  inGroup: boolean,
  mirrors?: SocialMirrorSettings
): {
  items: {
    kind: AutofetchMedia['kind']
    url: string
    headers?: Record<string, string> | null
    durationSec?: number | null
    downloadTimeoutMs?: number
    rangeBytes?: number
    shortId?: string
  }[]
  emptyReason?: EmptyPostReason
} {
  const resolved = canonicalTarget(post, target)
  if (!resolved) return { items: [], emptyReason: 'owner_mismatch' }
  const operations = groupOperations(resolved.platform, mirrors, chatId, inGroup)
  if (resolved.platform === 'youtube') {
    return target.youtubeShort && operations.includes('video')
      ? { items: [{ kind: 'video', url: resolved.canonicalUrl, shortId: resolved.id, durationSec: post.durationSec }] }
      : { items: [], emptyReason: 'operation_excluded' }
  }
  const allAttachments = post.attachments ?? []
  const owned = allAttachments.filter((item) => item.owner === resolved.lookupKey)
  if (allAttachments.length > 0 && owned.length === 0) return { items: [], emptyReason: 'owner_mismatch' }
  const attachments = owned.filter((item) => operations.includes(item.kind === 'image' ? 'photos' : 'video'))
  if (owned.length > 0 && attachments.length === 0) return { items: [], emptyReason: 'operation_excluded' }
  if (attachments.length === 0) {
    const hasPreview =
      post.imageUrl !== null ||
      post.photoUrls.length > 0 ||
      post.video !== null ||
      post.photoCount > 0 ||
      post.videoCount > 0
    return { items: [], emptyReason: !hasPreview ? 'no_media' : post.repost ? 'repost' : 'preview_only' }
  }
  const video = attachments.find((item) => item.kind === 'video')
  const photos = attachments.flatMap((item) => (item.kind === 'image' ? [{ kind: item.kind, url: item.url }] : []))
  return {
    items: [
      ...(video?.kind === 'video'
        ? [
            {
              kind: video.kind,
              url: video.video.url,
              headers: video.video.headers,
              durationSec: positiveSeconds(video.durationSec) ?? null,
              ...(video.video.mirror ? { downloadTimeoutMs: MIRROR_VIDEO_TIMEOUT_MS } : {}),
              ...(mirrorVideoRangeBytes(video.video) !== undefined
                ? { rangeBytes: mirrorVideoRangeBytes(video.video) }
                : {})
            }
          ]
        : []),
      ...photos
    ].slice(0, AUTOFETCH_MAX_FILES)
  }
}

export function createAutofetch(options: AutofetchOptions): Autofetch {
  const now = options.now ?? (() => new Date())
  const probeDuration = options.probeDuration ?? probeVideoDuration
  // A process starts with no key: every outstanding key is invalidated and every leftover file is removed.
  const files = openDeliveryFiles(options.cacheDir)
  options.storage.tx((db) => {
    db.prepare(
      "UPDATE job_run SET outcome = 'interrupted', ended_at = ? WHERE kind = 'autofetch' AND ended_at IS NULL"
    ).run(now().toISOString())
    db.prepare('DELETE FROM autofetch_delivery_key').run()
  })
  if (files.purged > 0) options.logger?.info('autofetch.purged', { files: files.purged })

  // The files each outstanding key holds, with the timer that ends the key. Held in memory only.
  const held = new Map<string, { names: string[]; timer: ReturnType<typeof setTimeout> }>()

  /** Removes a key's files and stops its timer. Does nothing for a key it does not hold. */
  function release(key: string): void {
    const entry = held.get(key)
    if (!entry) return
    clearTimeout(entry.timer)
    held.delete(key)
    if (files.remove(entry.names) > 0) options.logger?.warn('autofetch.record_failed', { phase: 'remove' })
  }

  /** Ends a key without a receipt: its files go and the key is invalidated. Never throws. */
  function end(key: string): void {
    release(key)
    try {
      invalidateAutofetchDelivery(options.storage, key)
    } catch {
      options.logger?.warn('autofetch.record_failed', { phase: 'invalidate' })
    }
  }

  function hold(key: string, names: string[]): void {
    const timer = setTimeout(() => end(key), AUTOFETCH_KEY_LIFETIME_MS)
    timer.unref()
    held.set(key, { names, timer })
  }

  /** True when an active group or DM has the switch on and is not muted. Also its platform switches. */
  function allowedChat(
    waId: string
  ):
    | { chatId: string; inGroup: boolean; platformOn: (platform: SocialPlatform) => boolean; replyAllow: LinkAllow }
    | undefined {
    const chat = getChatByWaId(options.storage, waId)
    if (chat?.status !== 'active') return undefined
    const settings = resolveSettings(options.storage, chat)
    if (settings['features.autofetch']?.value !== true || settings['muted']?.value) return undefined
    return {
      chatId: chat.chatId,
      inGroup: chat.type === 'group',
      platformOn: (platform) => platformSwitchOn(settings, 'autofetch', platform),
      // The switches a normal reply reads links under (docs/trd/media-pipelines.md#failure-notice).
      replyAllow: {
        media: settings['features.media']?.value !== false,
        social: settings['features.social']?.value !== false,
        platformOn: (platform) => platformSwitchOn(settings, 'social', platform)
      }
    }
  }

  type Skip = 'repeat' | 'platform_excluded' | 'platform_disabled' | 'link_limit' | 'unrecognised_link'
  type PickedEntry =
    | { target: SocialPostTarget; platform?: undefined; skip?: Skip }
    | { target?: undefined; platform: SocialPlatform; skip: 'unrecognised_link' }

  function reserveRepeat(db: Db, chatId: string, lookupKey: string, at: Date): boolean {
    const digest = createHmac('sha256', chatId).update(lookupKey).digest('hex')
    const expiry = new Date(at.getTime() + AUTOFETCH_REPEAT_MS).toISOString()
    return (
      db
        .prepare(
          `INSERT INTO autofetch_repeat (digest, expires_at) VALUES (?, ?)
      ON CONFLICT(digest) DO UPDATE SET expires_at = excluded.expires_at WHERE expires_at <= ?`
        )
        .run(digest, expiry, at.toISOString()).changes === 1
    )
  }

  /** A transient failure says nothing about the post, so the next share of the link is looked up again. */
  function releaseRepeat(db: Db, chatId: string, lookupKey: string): void {
    const digest = createHmac('sha256', chatId).update(lookupKey).digest('hex')
    db.prepare('DELETE FROM autofetch_repeat WHERE digest = ?').run(digest)
  }

  function freshTargets(
    chatId: string,
    inGroup: boolean,
    text: string,
    platformOn: (platform: SocialPlatform) => boolean
  ) {
    const targets = findSocialPostTargets(text, (entry) => options.logger?.info('social.unknown_host', entry))
    const unrecognised = unrecognisedPostLinks(text)
    if (targets.length === 0 && unrecognised.length === 0) return { picked: [] as PickedEntry[], selected: 0 }
    if (targets.length === 0) {
      return {
        picked: unrecognised.slice(0, 8).map((platform): PickedEntry => ({ platform, skip: 'unrecognised_link' })),
        selected: 0
      }
    }
    return options.storage.tx((db) => {
      const at = now()
      db.prepare('DELETE FROM autofetch_repeat WHERE expires_at <= ?').run(at.toISOString())
      const picked: PickedEntry[] = []
      let selected = 0
      let skips = 0
      for (const target of targets) {
        let skip: Skip | undefined
        if (
          (target.platform === 'youtube' && (!target.youtubeShort || !options.downloadShort)) ||
          target.invalidPart ||
          groupOperations(target.platform, options.mirrors, chatId, inGroup).length === 0
        )
          skip = 'platform_excluded'
        else if (!platformOn(target.platform)) skip = 'platform_disabled'
        else if (selected >= AUTOFETCH_MAX_LINKS) skip = 'link_limit'
        else if (!reserveRepeat(db, chatId, target.lookupKey, at)) skip = 'repeat'
        if (skip) {
          if (skips++ < 8) picked.push({ target, skip })
        } else {
          picked.push({ target })
          selected++
        }
      }
      for (const platform of unrecognised) {
        if (skips++ < 8) picked.push({ platform, skip: 'unrecognised_link' })
      }
      return { picked, selected }
    })
  }

  async function save(item: PostMediaItem, signal: AbortSignal): Promise<SaveOutcome> {
    const isVideo = item.kind === 'video'
    const maxBytes = isVideo ? AUTOFETCH_MAX_VIDEO_BYTES : AUTOFETCH_MAX_IMAGE_BYTES
    const nativeSec = positiveSeconds(item.durationSec)
    // A native duration over the limit is refused before any byte is fetched, whatever the file's size.
    if (nativeSec !== undefined && nativeSec > COMPRESSION_MAX_SECONDS) return { downloaded: false, skip: 'too_long' }
    let downloaded = false
    let measuredSec: number | undefined
    const budget = AbortSignal.any([signal, AbortSignal.timeout(item.downloadTimeoutMs ?? AUTOFETCH_ASSET_TIMEOUT_MS)])
    const timedOut = () => budget.aborted
    try {
      // A video may be compressed, so it may download up to the compressor's input cap.
      const cap = isVideo && options.compressVideo ? COMPRESSION_MAX_INPUT_BYTES : maxBytes
      const file = item.shortId
        ? await options.downloadShort!(item.shortId, budget, cap)
        : item.rangeBytes !== undefined && item.rangeBytes <= cap
          ? await options.download(item.url, budget, cap, item.headers, item.rangeBytes)
          : await options.download(item.url, budget, cap, item.headers)
      if (budget.aborted) return { downloaded, skip: 'download_timeout' }
      const mime = file.contentType.split(';')[0]?.trim().toLowerCase() ?? ''
      const ext = EXTENSIONS[mime]
      const kindMatches = isVideo ? mime === 'video/mp4' : mime.startsWith('image/')
      if (!ext || !kindMatches || file.data.length > cap || !matchesSignature(mime, file.data)) {
        return { downloaded, skip: 'wrong_type' }
      }
      downloaded = true
      if (isVideo && nativeSec === undefined) {
        // No native duration: measure the downloaded MP4 before it is compressed or delivered.
        measuredSec = positiveSeconds(await probeDuration(file.data, signal).catch(() => undefined))
        if (signal.aborted) return { downloaded }
        if (measuredSec === undefined) return { downloaded, skip: 'unknown_duration' }
        if (measuredSec > COMPRESSION_MAX_SECONDS) return { downloaded, measuredSec, skip: 'too_long' }
      }
      let data = file.data
      if (data.length > maxBytes) {
        // One bounded compression attempt. Its output must be a valid MP4 within the delivery limit.
        const compressed = await options
          .compressVideo?.(data, maxBytes, COMPRESSION_MAX_SECONDS, signal)
          .catch(() => undefined)
        if (signal.aborted) return { downloaded, measuredSec }
        if (!compressed || compressed.length > maxBytes || !matchesSignature(mime, compressed)) {
          return { downloaded, measuredSec, skip: 'compression_failed' }
        }
        data = compressed
      }
      const name = files.write(data, ext)
      return {
        downloaded,
        measuredSec,
        file: { name, media: { kind: item.kind, path: join(options.hostCacheDir, name) } }
      }
    } catch {
      return { downloaded, skip: timedOut() ? 'download_timeout' : 'download_failed' }
    }
  }

  const lastNotice = new Map<string, number>()

  /** A notice: every cause for an unaddressed group message, only the causes its reply cannot see otherwise. */
  async function noticeFor(
    input: AutofetchInput,
    chatId: string,
    inGroup: boolean,
    found: { causes: string[]; unseen: string[]; posts: string[]; unseenPosts: string[] },
    deadlineAt: number
  ): Promise<string | undefined> {
    if (!options.notice || typeof input.addressed !== 'boolean' || !input.mid) return undefined
    // An unaddressed group message is explained in full; an addressed one or a DM only where its reply cannot see.
    const unaddressedGroup = inGroup && input.addressed === false
    if (!unaddressedGroup && input.addressed === false) return undefined
    const causes = unaddressedGroup ? found.causes : found.unseen
    if (causes.length === 0) return undefined
    const posts = (unaddressedGroup ? found.posts : found.unseenPosts).slice(0, NOTICE_MAX_POSTS)
    const skipped = (reason: string) => {
      options.logger?.info('autofetch.notice_skipped', { reason })
      return undefined
    }
    const at = now().getTime()
    if (at - (lastNotice.get(chatId) ?? Number.NEGATIVE_INFINITY) < AUTOFETCH_NOTICE_WINDOW_MS) return skipped('window')
    const remaining = deadlineAt - at
    if (remaining <= 0) return skipped('deadline')
    try {
      // The notice may queue behind the chat's turns: the media never waits past the job's deadline for it.
      let timer: NodeJS.Timeout | undefined
      const text = await Promise.race([
        options.notice({
          chatWaId: input.chat,
          mid: input.mid,
          text: input.text,
          causes,
          ...(posts.length > 0 ? { posts } : {}),
          deadlineAt
        }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), remaining)
          timer.unref()
        })
      ]).finally(() => clearTimeout(timer))
      if (!text) return skipped(now().getTime() >= deadlineAt ? 'deadline' : 'none')
      lastNotice.set(chatId, now().getTime())
      if (lastNotice.size > 1024) lastNotice.delete(lastNotice.keys().next().value as string)
      return text.slice(0, 1000)
    } catch {
      options.logger?.warn('autofetch.notice_failed', {})
      return undefined
    }
  }

  return {
    async fetch(input) {
      const allowed = allowedChat(input.chat)
      if (!allowed) return { media: [] }
      const chatId = allowed.chatId
      const { picked, selected } = freshTargets(chatId, allowed.inGroup, input.text, allowed.platformOn)
      if (picked.length === 0) return { media: [] }

      const runId = options.storage.tx((db) => startJobRun(db, { kind: 'autofetch', chatId }, now))
      // The notice shares the job's deadline, so the whole answer stays inside the gateway's wait.
      const jobDeadline = now().getTime() + AUTOFETCH_TIMEOUT_MS
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), AUTOFETCH_TIMEOUT_MS)
      const media: AutofetchMedia[] = []
      const written: string[] = []
      let failed = 0
      let threw = false
      let deliveryKey: string | undefined
      // Every cause, and those a normal reply to the same message cannot see (docs/trd/media-pipelines.md#failure-notice).
      const causes: string[] = []
      const unseen: string[] = []
      // The line of each counted post that was read, such as a gated post's author and caption (ADR-0219).
      const posts: string[] = []
      const unseenPosts: string[] = []
      // The link a normal reply to this message reads, if any: it learns only why that link's lookup failed.
      const replyKey = replyLinkKey([input.text], (url) => findLinkTarget([url]), allowed.replyAllow)
      try {
        for (const [ordinal, entry] of picked.entries()) {
          const { target, skip: initialSkip } = entry
          let skip = initialSkip
          const turnsLink = target !== undefined && target.lookupKey === replyKey
          const started = now()
          let trace: SocialLookupTrace | undefined
          const lookup =
            skip || !target || controller.signal.aborted
              ? undefined
              : await options.viewer
                  .lookup(target, controller.signal, (value) => {
                    trace = value
                  })
                  .catch(() => undefined)
          if (!skip && target && isTransient(lookup)) {
            try {
              options.storage.tx((db) => releaseRepeat(db, chatId, target.lookupKey))
            } catch {
              options.logger?.warn('autofetch.record_failed', { phase: 'release' })
            }
          }
          const { items, emptyReason } =
            lookup?.status === 'found' && trace?.reason !== 'age_restricted' && target && !controller.signal.aborted
              ? postMedia(lookup.post, target, chatId, allowed.inGroup, options.mirrors)
              : { items: [], emptyReason: undefined }
          if (lookup && target) {
            // Reserve the canonical post too, so another share link to it is not looked up again, media or not.
            const canonical = repeatTarget(lookup, target)
            if (
              canonical &&
              canonical.lookupKey !== target.lookupKey &&
              !options.storage.tx((db) => reserveRepeat(db, chatId, canonical.lookupKey, now()))
            ) {
              skip = 'repeat'
              items.length = 0
            }
          }
          const downloads = await Promise.all(items.map((item) => save(item, controller.signal)))
          const downloaded = downloads.filter((item) => item.downloaded).length
          const saved = downloads.flatMap((item) => (item.file ? [item.file] : []))
          failed += downloads.filter((result) => !result.file && result.skip !== 'too_long').length
          written.push(...saved.map((file) => file.name))
          media.push(...saved.map((file) => file.media))
          try {
            const reason = options.storage.tx((db) =>
              recordSocialLookup(
                db,
                { runId },
                {
                  ordinal,
                  ...(entry.target ? { target: entry.target } : { platform: entry.platform }),
                  started,
                  ended: now(),
                  lookup,
                  trace,
                  skip,
                  eligible: items.length,
                  downloaded,
                  videoDurationBand:
                    !skip && lookup?.status === 'found' ? videoDurationBand(lookup.post, items, downloads) : undefined,
                  videoSkip: videoSkipOf(items, downloads),
                  downloadSkip: saved.length === 0 ? downloads.find((result) => result.skip)?.skip : undefined,
                  emptyReason
                }
              )
            )
            const cause = saved.length === 0 ? causeFor(reason, target?.platform) : null
            if (cause && !causes.includes(cause)) causes.push(cause)
            const seen =
              turnsLink &&
              (lookup?.status === 'failed' ||
                trace?.reason === 'age_restricted' ||
                (trace?.reason === 'gated' && target?.platform === 'instagram'))
            if (cause && !seen && !unseen.includes(cause)) unseen.push(cause)
            if (cause && lookup?.status === 'found') {
              const line = formatSocialPostLine(lookup.post, NOTICE_POST_TEXT_CHARS)
              posts.push(line)
              if (!turnsLink) unseenPosts.push(line)
            }
          } catch {
            options.logger?.warn('autofetch.record_failed', { phase: 'lookup' })
          }
        }
        if (media.length) {
          const key = options.storage.tx((db) =>
            recordAutofetchHandoff(
              db,
              runId,
              media.map((item) => item.kind),
              now()
            )
          )
          hold(key, written)
          deliveryKey = key
        }
      } catch (error) {
        threw = true
        throw error
      } finally {
        clearTimeout(timer)
        // A batch that was never handed over leaves no files behind.
        if (!deliveryKey && files.remove(written) > 0) {
          options.logger?.warn('autofetch.record_failed', { phase: 'discard' })
        }
        const counts = {
          links: selected,
          images: media.filter((item) => item.kind === 'image').length,
          videos: media.filter((item) => item.kind === 'video').length,
          failed
        }
        try {
          options.storage.tx((db) =>
            endJobRun(db, runId, { outcome: threw ? 'failed' : media.length > 0 ? 'ready' : 'nothing', counts }, now)
          )
        } catch {
          options.logger?.warn('autofetch.record_failed', { phase: 'job' })
        }
        options.logger?.info('autofetch.done', counts)
      }
      const notice = await noticeFor(
        input,
        chatId,
        allowed.inGroup,
        { causes, unseen, posts, unseenPosts },
        jobDeadline
      )
      const mid = input.mid
      if (mid) {
        try {
          options.storage.tx((db) => linkNoticeTurn(db, runId, chatId, mid))
        } catch {
          options.logger?.warn('autofetch.record_failed', { phase: 'notice' })
        }
      }
      return { media, ...(deliveryKey ? { deliveryKey } : {}), ...(notice ? { notice } : {}) }
    },
    claim(key) {
      return claimAutofetchDelivery(options.storage, key, now())
    },
    complete(key, outcomes) {
      const accepted = completeAutofetchDelivery(options.storage, key, outcomes, now())
      if (accepted) release(key)
      return accepted
    },
    abandon: end
  }
}
