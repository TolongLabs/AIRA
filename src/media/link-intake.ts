import type { ModelFailureKind, ModelImage } from '../models/types.js'
import type { Logger } from '../records/logger.js'
import { mirrorVideoRangeBytes } from '../social/mirror-readers.js'
import { type ModelPostResult, modelPostResult, toPostPortResult } from '../social/result.js'
import type { SocialLookupObserver, SocialLookupTrace, SocialPost, SocialPostLookup } from '../social/types.js'
import { linkUrls, PLATFORM_NAME } from '../social/urls.js'
import type { ModelCallRecord } from '../turn/types.js'
import { causeFor } from './failure-cause.js'
import type { MediaUnreadable } from './files.js'
import type { MediaReading, MediaWatcher, WatchUrlSource } from './gemini-watcher.js'
import { type MediaOutcome, readMedia } from './intake.js'
import { type MediaKind, type MediaLimits, mediaKindOf, nativeImage } from './limits.js'
import {
  DEFAULT_LINK_FIRST_SEGMENT_SECONDS,
  DEFAULT_LINK_FPS,
  DEFAULT_LINK_SEGMENT_SECONDS,
  DEFAULT_LINK_WATCH_MS,
  DEFAULT_MAX_LINK_SEGMENTS,
  formatClock,
  type LinkSegmentEvidence,
  mergeLinkReadings,
  planLinkSegments
} from './link-segments.js'
import { watchLinkSegments } from './link-watch-scheduler.js'
import { COMPRESSION_MAX_INPUT_BYTES, COMPRESSION_MAX_SECONDS, type CompressVideo, isMp4 } from './video-compression.js'
import type { ShortDownload } from './youtube-short.js'

export const DEFAULT_MAX_LINK_VIDEO_SECONDS = 600

/** The most photos watched from one link (docs/trd/models.md#post-links). */
export const MAX_LINK_PHOTOS = 4
/** Most skipped links recorded per intake read, as autofetch bounds its skip rows. */
const MAX_SKIP_RECORDS = 8

export type LinkPlatform = SocialPost['platform']
export type LinkTarget = SocialPost['target']

export interface LinkAllow {
  nativeImages?: boolean
  question?: string
  media: boolean
  social: boolean
  /** The chat's read switch for a platform (`social.platforms.<id>`). Absent: every platform is on. */
  platformOn?: (platform: LinkPlatform) => boolean
}

export interface LinkPostViewer {
  lookup(
    target: LinkTarget,
    signal?: AbortSignal,
    trace?: (value: SocialLookupTrace) => void
  ): Promise<SocialPostLookup>
}

export interface LinkReading {
  post: SocialPost
  /** Same model payload as `read_post` for a successful or partial read. */
  result?: ModelPostResult
  mediaKind?: Extract<MediaKind, 'image' | 'video'>
  preview?: true
  reading?: MediaReading
  youtubeEvidence?: LinkSegmentEvidence
  /** Set when the post was only partly read: a fixed sentence saying what was visible. */
  note?: string
}

/** A social address intake opened. `failed` closes it to read_post and read_page for the rest of the turn. */
export interface LinkTried {
  url: string
  failed: boolean
}

export type SegmentFailureCause =
  'not_started' | 'unavailable' | 'timeout' | 'cancelled' | 'rate_limited' | 'auth' | 'refusal' | 'model_error'

/** The fixed cause recorded for a final missing segment, chosen in the order above; no raw error or media text. */
export function segmentFailureCause(outcome: MediaOutcome | undefined): SegmentFailureCause {
  if (!outcome) return 'not_started'
  if (outcome.ok) return 'model_error'
  if (outcome.reason === 'unavailable') return 'unavailable'
  if (outcome.failureDetail?.type === 'timeout') return 'timeout'
  if (outcome.failureDetail?.type === 'abort') return 'cancelled'
  if (outcome.failureKind === 'rate_limit') return 'rate_limited'
  if (outcome.failureKind === 'auth') return 'auth'
  if (outcome.failureKind === 'refusal') return 'refusal'
  return 'model_error'
}

export interface LinkReadResult {
  nativeImages?: ModelImage[]
  readings: { kind: MediaKind; reading: MediaReading }[]
  links?: LinkReading[]
  /** `cause` is the plain reason a post link failed, for the character (src/media/failure-cause.ts). */
  unreadable: { kind: string; reason: MediaUnreadable; cause?: string }[]
  partial?: { kind: string; reason: MediaUnreadable; cause: SegmentFailureCause }[]
  tried?: LinkTried[]
  calls: ModelCallRecord[]
}

export interface LinkReader {
  /** Finds and reads at most one allowed link from candidate texts within `timeoutMs`. Never throws. */
  read(
    texts: readonly string[],
    timeoutMs: number,
    allow: LinkAllow,
    onMatch?: () => void,
    observe?: SocialLookupObserver
  ): Promise<LinkReadResult>
}

/** Downloads one file for a link read. `source` is the post's platform, so the caller can choose the origin policy. */
export type LinkDownload = (
  url: string,
  signal: AbortSignal,
  maxBytes: number,
  headers?: Record<string, string> | null,
  rangeBytes?: number,
  source?: LinkPlatform
) => Promise<{ data: Buffer; contentType: string }>

export interface LinkReaderOptions {
  viewer: LinkPostViewer
  /** Extracts the first supported post or YouTube target from a text string. */
  findTarget: (text: string) => LinkTarget | null | undefined
  watcher?: MediaWatcher
  downloadShort?: ShortDownload
  download?: LinkDownload
  compressVideo?: CompressVideo
  model: string
  limits: MediaLimits & {
    maxLinkVideoSeconds?: number
    linkWatchMs?: number
    linkSegmentSeconds?: number
    linkFirstSegmentSeconds?: number
    maxLinkSegments?: number
    linkFps?: number
  }
  logger?: Logger
  now?: () => Date
}

function isPlatformAllowed(platform: LinkPlatform, allow: LinkAllow): boolean {
  return platform === 'youtube' ? allow.media : allow.social
}

/** The first allowed link whose platform switch is on, and the disabled ones passed before it, each target once. */
interface PickedTarget {
  target?: LinkTarget
  disabled: LinkTarget[]
}

/** The lookup key of the post link a reply to these texts reads, under the same switches as `readLink`. */
export function replyLinkKey(
  texts: readonly string[],
  findTarget: (text: string) => LinkTarget | null | undefined,
  allow: LinkAllow
): string | undefined {
  return pickTarget(texts, findTarget, allow).target?.lookupKey
}

function pickTarget(
  texts: readonly string[],
  findTarget: (text: string) => LinkTarget | null | undefined,
  allow: LinkAllow
): PickedTarget {
  const disabled: LinkTarget[] = []
  for (const text of texts) {
    for (const url of linkUrls(text)) {
      const target = findTarget(url)
      if (!target || !isPlatformAllowed(target.platform, allow)) continue
      if (allow.platformOn?.(target.platform) ?? true) return { target, disabled }
      if (disabled.length < MAX_SKIP_RECORDS && !disabled.some((entry) => entry.lookupKey === target.lookupKey)) {
        disabled.push(target)
      }
    }
  }
  return { disabled }
}

function normalizeImageMime(contentType: string): string {
  const [rawMime, ...rest] = contentType.split(';')
  const mime = (rawMime ?? '').trim().toLowerCase()
  if (mime === 'image/jpg') return ['image/jpeg', ...rest].join(';')
  return contentType
}

function okCall(outcome: Extract<MediaOutcome, { ok: true }>, startedAt: Date): ModelCallRecord {
  return {
    role: 'media',
    model: outcome.model,
    transport: 'api',
    attempt: 1,
    startedAt,
    durationMs: outcome.durationMs,
    usage: outcome.usage,
    costUsd: 0
  }
}

function failCall(model: string, failureKind: ModelFailureKind, durationMs: number, startedAt: Date): ModelCallRecord {
  return {
    role: 'media',
    model,
    transport: 'api',
    attempt: 1,
    startedAt,
    durationMs,
    failureKind
  }
}

const LOOKUP_TRACE_GRACE_MS = 250

async function lookupWithTimeout(
  viewer: LinkPostViewer,
  target: LinkTarget,
  signal: AbortSignal,
  onTrace?: (trace: SocialLookupTrace) => void
): Promise<SocialPostLookup> {
  if (signal.aborted) return { status: 'failed', platform: target.platform, reason: 'timeout' }
  let onAbort = () => {}
  let grace: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      viewer.lookup(target, signal, onTrace),
      new Promise<SocialPostLookup>((resolve) => {
        // A short grace lets the aborted chain report its attempts before the timeout answer wins.
        onAbort = () => {
          grace = setTimeout(
            () => resolve({ status: 'failed', platform: target.platform, reason: 'timeout' }),
            LOOKUP_TRACE_GRACE_MS
          )
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    ])
  } catch {
    return { status: 'failed', platform: target.platform, reason: signal.aborted ? 'timeout' : 'error' }
  } finally {
    signal.removeEventListener('abort', onAbort)
    clearTimeout(grace)
  }
}

/** The post's photos in watch order: its own, then those of the earlier posts of its thread, oldest first. */
export function linkPhotos(post: SocialPost): { url: string; label: string }[] {
  const own = post.photoUrls.map((url, index) => ({ url, label: `photo ${index + 1}` }))
  const earlier = post.thread.flatMap((item, postIndex) =>
    item.photoUrls.map((url, index) => ({
      url,
      label: `earlier post${post.thread.length > 1 ? ` ${postIndex + 1}` : ''}, photo ${index + 1}`
    }))
  )
  return [...own, ...earlier]
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

function missingPhotos(failedPhotos: number, unwatchedPhotos: number): string {
  return [
    ...(failedPhotos > 0 ? [`${plural(failedPhotos, 'photo')} could not be read`] : []),
    ...(unwatchedPhotos > 0 ? [`${unwatchedPhotos} more not watched`] : [])
  ].join('; ')
}

/** One answer as it is; several in order, each labelled, with what was not read named at the end. */
function mergePostReadings(parts: { label: string; reading: MediaReading }[], missing: string): MediaReading {
  const transcript = parts.find((part) => part.label === 'video')?.reading.transcript
  if (parts.length === 1 && !missing) return parts[0]!.reading
  // Block 4 folds a reading onto one line, so the parts are kept apart the way the post line keeps its fields.
  const lines = parts.map((part) => `${part.label}: ${part.reading.description}`)
  if (missing.length > 0) lines.push(`(${missing})`)
  return { description: lines.join(' | '), ...(transcript ? { transcript } : {}) }
}

function hasPostMetadata(post: SocialPost): boolean {
  return (
    post.text.trim().length > 0 ||
    post.externalTitle.trim().length > 0 ||
    post.authorHandle.trim().length > 0 ||
    post.authorName.trim().length > 0 ||
    post.quotedText.trim().length > 0
  )
}

function triedUrls(urls: readonly (string | undefined)[], failed: boolean): LinkTried[] {
  const unique = [...new Set(urls.filter((url): url is string => typeof url === 'string' && url.length > 0))]
  return unique.map((url) => ({ url, failed }))
}

/** The addresses a read post answers to: the original, target canonical and post canonical, each once. */
function triedOf(target: LinkTarget, post: SocialPost): LinkTried[] {
  return triedUrls([target.originalUrl, target.canonicalUrl, post.canonicalUrl], false)
}

/** The addresses a failed read tried, including any original spelling and resolved share canonical URL. */
function triedFailed(target: LinkTarget, resolvedCanonicalUrl?: string): LinkTried[] {
  return triedUrls([target.originalUrl, target.canonicalUrl, resolvedCanonicalUrl], true)
}

/** Creates a LinkReader that opens at most one social post or YouTube link per turn. Never throws. */
export function createLinkReader(options: LinkReaderOptions): LinkReader {
  const now = options.now ?? (() => new Date())
  const maxLinkVideoSeconds = options.limits.maxLinkVideoSeconds ?? DEFAULT_MAX_LINK_VIDEO_SECONDS
  const linkWatchMs = options.limits.linkWatchMs ?? DEFAULT_LINK_WATCH_MS
  const linkSegmentSeconds = options.limits.linkSegmentSeconds ?? DEFAULT_LINK_SEGMENT_SECONDS
  const linkFirstSegmentSeconds = options.limits.linkFirstSegmentSeconds ?? DEFAULT_LINK_FIRST_SEGMENT_SECONDS
  const maxLinkSegments = options.limits.maxLinkSegments ?? DEFAULT_MAX_LINK_SEGMENTS
  const linkFps = options.limits.linkFps ?? DEFAULT_LINK_FPS

  return {
    async read(texts, timeoutMs, allow, onMatch, observe) {
      if (timeoutMs <= 0) return { readings: [], unreadable: [], calls: [] }
      const endAt = performance.now() + timeoutMs
      const remainingMs = () => Math.max(0, endAt - performance.now())
      const { target, disabled } = pickTarget(texts, options.findTarget, allow)
      // A link whose platform switch is off is plain text. Its skip is recorded before the selected lookup's ordinal.
      const skipAt = now()
      for (const [ordinal, entry] of disabled.entries()) {
        observe?.({ target: entry, started: skipAt, ended: skipAt, skip: 'platform_disabled', ordinal })
      }
      if (!target || remainingMs() <= 0) return { readings: [], unreadable: [], calls: [] }

      onMatch?.()
      if (remainingMs() <= 0) return { readings: [], unreadable: [], calls: [] }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), Math.ceil(remainingMs()))

      try {
        const started = now()
        let trace: SocialLookupTrace | undefined
        const lookup = await lookupWithTimeout(options.viewer, target, controller.signal, (value) => {
          trace = value
        })
        const lookupFinishedAt = performance.now()
        observe?.({ target, started, ended: now(), lookup, trace, ordinal: disabled.length })
        if (lookup.status === 'none') return { readings: [], unreadable: [], calls: [] }
        if (lookup.status === 'failed') {
          options.logger?.warn('media.link_failed', { platform: lookup.platform, reason: lookup.reason })
          const tried = triedFailed(target, lookup.canonicalUrl)
          const cause = causeFor(lookup.reason, lookup.platform)
          return {
            readings: [],
            unreadable: [
              {
                kind: `${PLATFORM_NAME[lookup.platform]} link`,
                reason: 'link',
                ...(cause ? { cause } : {})
              }
            ],
            ...(tried.length > 0 ? { tried } : {}),
            calls: []
          }
        }

        const { post } = lookup
        // Carry the same ModelPostResult on readable and partial reads, keeping the rich post for attachments.
        const modelResult = modelPostResult(toPostPortResult(post, { missing: lookup.missing }))
        const note = modelResult.note ? { note: modelResult.note } : {}
        if (trace?.reason === 'age_restricted' || (trace?.reason === 'gated' && post.platform === 'instagram')) {
          return {
            readings: [],
            links: [{ post, result: modelResult, ...note }],
            unreadable: [{ kind: 'Instagram link', reason: 'link', cause: causeFor(trace.reason)! }],
            tried: triedFailed(target, post.canonicalUrl),
            calls: []
          }
        }
        const tried = triedOf(target, post)
        if (controller.signal.aborted || remainingMs() <= 0) {
          if (post.platform !== 'youtube') {
            return { readings: [], links: [{ post, result: modelResult, ...note }], unreadable: [], tried, calls: [] }
          }
          return {
            readings: [],
            ...(hasPostMetadata(post) ? { links: [{ post, result: modelResult, ...note }] } : {}),
            unreadable: [{ kind: 'YouTube video', reason: options.watcher?.watchUrl ? 'unreadable' : 'off' }],
            tried,
            calls: []
          }
        }
        if (post.platform === 'youtube') {
          if (!options.watcher?.watchUrl) {
            return {
              readings: [],
              ...(hasPostMetadata(post) ? { links: [{ post, result: modelResult, ...note }] } : {}),
              unreadable: [{ kind: 'YouTube video', reason: 'off' }],
              tried,
              calls: []
            }
          }

          const knownDuration =
            post.durationSec !== null && Number.isFinite(post.durationSec) && post.durationSec > 0
              ? Math.floor(post.durationSec)
              : null
          const rawStartSec = Math.max(0, Math.floor(post.target.startSec ?? 0))
          const plan = planLinkSegments({
            durationSec: knownDuration,
            startSec: rawStartSec,
            maxLinkVideoSeconds,
            firstSegmentSeconds: linkFirstSegmentSeconds,
            segmentSeconds: linkSegmentSeconds,
            maxSegments: maxLinkSegments
          })

          const singleWhole =
            plan.segments.length === 1 &&
            !plan.clipped &&
            !plan.unknownLength &&
            (plan.segments[0]?.startSec ?? 0) === 0

          const sources: WatchUrlSource[] = singleWhole
            ? [{ url: post.canonicalUrl, mimeType: 'video/mp4', fps: linkFps }]
            : plan.segments.map((segment) => ({
                url: post.canonicalUrl,
                mimeType: 'video/mp4',
                startSec: segment.startSec,
                endSec: segment.endSec,
                fps: linkFps
              }))

          const canDownloadShort =
            target.youtubeShort &&
            rawStartSec === 0 &&
            (knownDuration ?? 180) <= Math.min(maxLinkVideoSeconds, options.limits.maxVideoSeconds) &&
            options.downloadShort
          const watchDeadline = Math.min(
            endAt,
            lookupFinishedAt + Math.min(linkWatchMs, canDownloadShort ? 12_000 : Infinity)
          )
          const watchBudgetMs = Math.max(0, Math.round(watchDeadline - lookupFinishedAt))
          const watched = await watchLinkSegments(sources, options.watcher, watchDeadline, controller.signal, now)
          const elapsedWatchMs = Math.max(0, Math.round(performance.now() - lookupFinishedAt))
          const calls: ModelCallRecord[] = []
          const failureKinds: Partial<Record<ModelFailureKind, number>> = {}
          let timedOut = 0
          let cancelled = 0
          let retried = 0
          let recovered = 0
          let sharedDenial = false
          for (const { attempt, startedAt, outcome } of watched.attempts) {
            if (attempt === 2) retried++
            if (outcome.ok) {
              if (attempt === 2) recovered++
              calls.push({ ...okCall(outcome, startedAt), attempt })
            } else {
              if (outcome.failureKind) {
                calls.push({ ...failCall(options.model, outcome.failureKind, outcome.durationMs, startedAt), attempt })
                failureKinds[outcome.failureKind] = (failureKinds[outcome.failureKind] ?? 0) + 1
              }
              if (outcome.failureDetail?.type === 'timeout') timedOut++
              if (outcome.failureDetail?.type === 'abort') cancelled++
              if (outcome.failureKind === 'auth' || outcome.failureKind === 'refusal') sharedDenial = true
            }
          }

          const segmentReadings: (MediaReading | undefined)[] = []
          const partial: { kind: string; reason: MediaUnreadable; cause: SegmentFailureCause }[] = []
          let hasUnavailable = false
          let unresolvedRateLimit = false
          let plannedSeconds = 0
          let answeredSeconds = 0

          for (let i = 0; i < plan.segments.length; i++) {
            const segment = plan.segments[i]!
            const seconds = segment.endSec - segment.startSec
            plannedSeconds += seconds
            const outcome = watched.final[i]
            if (outcome?.ok) {
              segmentReadings.push(outcome.reading)
              answeredSeconds += seconds
            } else {
              const reason: MediaUnreadable = outcome?.reason === 'unavailable' ? 'unavailable' : 'unreadable'
              if (reason === 'unavailable') hasUnavailable = true
              if (outcome?.failureKind === 'rate_limit') unresolvedRateLimit = true
              partial.push({
                kind: `YouTube video part ${i + 1} (${formatClock(segment.startSec)}–${formatClock(segment.endSec)})`,
                reason,
                cause: segmentFailureCause(outcome)
              })
              segmentReadings.push(undefined)
            }
          }

          const answered = segmentReadings.filter((reading) => reading !== undefined).length
          const failed = plan.segments.length - answered
          options.logger?.info('media.link_segments', {
            segments: plan.segments.length,
            answered,
            failed,
            attempts: watched.attempts.length,
            retried,
            recovered,
            timedOut,
            cancelled,
            failureKinds,
            watchMs: elapsedWatchMs,
            watchBudgetMs,
            rateLimitStopped: watched.rateLimitStopped,
            plannedSeconds,
            answeredSeconds,
            clipped: plan.clipped,
            unknownLength: plan.unknownLength
          })

          const merged = mergeLinkReadings(plan, segmentReadings, knownDuration)
          if (merged) {
            const youtubeEvidence: LinkSegmentEvidence = { plan, durationSec: knownDuration, readings: segmentReadings }
            return {
              readings: [],
              links: [{ post, result: modelResult, mediaKind: 'video', reading: merged, youtubeEvidence, ...note }],
              unreadable: [],
              ...(partial.length > 0 ? { partial } : {}),
              tried,
              calls
            }
          }

          if (
            canDownloadShort &&
            !sharedDenial &&
            !unresolvedRateLimit &&
            !controller.signal.aborted &&
            remainingMs() > 0
          ) {
            const file = await canDownloadShort(target.id, controller.signal, options.limits.maxBytes).catch(
              () => undefined
            )
            if (file && !controller.signal.aborted && remainingMs() > 0) {
              const startedAt = now()
              const outcome = await readMedia(
                { ...file, ...(knownDuration !== null ? { durationSeconds: knownDuration } : {}) },
                { watcher: options.watcher, limits: options.limits, timeoutMs: Math.ceil(remainingMs()) },
                controller.signal
              )
              if (outcome.ok) {
                calls.push(okCall(outcome, startedAt))
                return {
                  readings: [],
                  links: [{ post, result: modelResult, mediaKind: 'video', reading: outcome.reading, ...note }],
                  unreadable: [],
                  tried,
                  calls
                }
              }
              if (outcome.failureKind)
                calls.push(failCall(options.model, outcome.failureKind, outcome.durationMs, startedAt))
            }
          }
          const wholeReason: MediaUnreadable = hasUnavailable ? 'unavailable' : 'unreadable'
          options.logger?.warn('media.link_watch_failed', { platform: post.platform, reason: wholeReason })
          return {
            readings: [],
            ...(hasPostMetadata(post) ? { links: [{ post, result: modelResult, ...note }] } : {}),
            unreadable: [{ kind: 'YouTube video', reason: wholeReason }],
            tried,
            calls
          }
        }

        const calls: ModelCallRecord[] = []
        const canWatch = Boolean(options.watcher) && allow.media && Boolean(options.download)

        const videoDownloadLimit =
          options.compressVideo && (post.durationSec ?? Infinity) <= COMPRESSION_MAX_SECONDS
            ? Math.max(options.limits.maxBytes, COMPRESSION_MAX_INPUT_BYTES)
            : options.limits.maxBytes

        async function watchRemoteMedia(
          url: string,
          source: 'video' | 'photo' | 'preview',
          durationSeconds?: number,
          headers?: Record<string, string> | null,
          rangeBytes?: number
        ): Promise<{ reading: MediaReading } | { image: ModelImage } | undefined> {
          const expectedKind = source === 'video' ? 'video' : 'image'
          if (!options.download || controller.signal.aborted || remainingMs() <= 0) return undefined
          let downloaded: { data: Buffer; contentType: string }
          try {
            const cap = expectedKind === 'video' ? videoDownloadLimit : options.limits.maxBytes
            downloaded = await options.download(url, controller.signal, cap, headers, rangeBytes, post.platform)
          } catch (error) {
            const status = error instanceof Error ? /^http status (\d{3})$/.exec(error.message)?.[1] : undefined
            options.logger?.warn('media.link_download_failed', {
              platform: post.platform,
              mediaKind: expectedKind,
              reason: status ? `http_${status}` : controller.signal.aborted ? 'timeout' : 'download_failed'
            })
            return undefined
          }
          const contentType =
            expectedKind === 'image' ? normalizeImageMime(downloaded.contentType) : downloaded.contentType
          if (mediaKindOf(contentType) !== expectedKind) return undefined

          let data = downloaded.data
          if (expectedKind === 'video' && data.length > options.limits.maxBytes) {
            if (contentType.split(';')[0]?.trim().toLowerCase() !== 'video/mp4') return undefined
            const compressed = await options
              .compressVideo?.(data, options.limits.maxBytes, options.limits.maxVideoSeconds, controller.signal)
              .catch(() => undefined)
            if (!compressed || !isMp4(compressed) || controller.signal.aborted) {
              options.logger?.warn('media.link_compress_failed', {
                platform: post.platform,
                reason: controller.signal.aborted ? 'timeout' : compressed ? 'not_mp4' : 'no_output'
              })
              return undefined
            }
            data = compressed
          }
          const file = { data, contentType, ...(durationSeconds !== undefined ? { durationSeconds } : {}) }
          if (source === 'photo' && allow.nativeImages) {
            if (controller.signal.aborted || remainingMs() <= 0) return undefined
            const deferred = nativeImage(file, options.limits)
            if (deferred) return 'image' in deferred ? deferred : undefined
          }
          if (!options.watcher) return undefined
          for (let attempt = 1; attempt <= 2; attempt++) {
            if (controller.signal.aborted || remainingMs() <= 0) break
            const startedAt = now()
            const outcome = await readMedia(
              file,
              {
                watcher: options.watcher,
                limits: options.limits,
                timeoutMs: Math.ceil(remainingMs()),
                question: allow.question
              },
              controller.signal
            )
            if (outcome.ok) {
              calls.push({ ...okCall(outcome, startedAt), attempt })
              return { reading: outcome.reading }
            }
            if (outcome.failureKind) {
              calls.push({ ...failCall(options.model, outcome.failureKind, outcome.durationMs, startedAt), attempt })
            }
            if (attempt === 1 && outcome.failureKind === 'transient' && !controller.signal.aborted && remainingMs() > 1)
              continue
            options.logger?.warn('media.link_watch_failed', { platform: post.platform, reason: outcome.reason })
            break
          }
          return undefined
        }

        // The video and the photos are watched at once, each its own call under the link's time limit.
        const video =
          canWatch &&
          post.video &&
          (post.video.bytes === null || post.video.bytes <= videoDownloadLimit) &&
          (post.durationSec === null || post.durationSec <= options.limits.maxVideoSeconds)
            ? post.video
            : null
        const canReadPhotos = canWatch || (allow.media && allow.nativeImages && options.download)
        const photos = canReadPhotos ? linkPhotos(post) : []
        const attempted = photos.slice(0, MAX_LINK_PHOTOS)
        const [videoWatch, ...photoWatches] = await Promise.all([
          video
            ? watchRemoteMedia(
                video.url,
                'video',
                post.durationSec ?? undefined,
                video.headers,
                mirrorVideoRangeBytes(video)
              )
            : undefined,
          ...attempted.map((photo) => watchRemoteMedia(photo.url, 'photo'))
        ])
        const nativeImages = photoWatches.flatMap((result) => (result && 'image' in result ? [result.image] : []))
        const parts = [
          ...(videoWatch && 'reading' in videoWatch ? [{ label: 'video', reading: videoWatch.reading }] : []),
          ...attempted.flatMap((photo, index) => {
            const result = photoWatches[index]
            return result && 'reading' in result ? [{ label: photo.label, reading: result.reading }] : []
          })
        ]

        const link: LinkReading = { post, result: modelResult, ...note }
        const missing = missingPhotos(photoWatches.filter((result) => !result).length, photos.length - attempted.length)
        if (parts.length > 0) {
          link.mediaKind = videoWatch ? 'video' : 'image'
          link.reading = mergePostReadings(parts, missing)
        } else if (nativeImages.length) {
          link.mediaKind = 'image'
          if (missing) link.note = [link.note, missing].filter(Boolean).join(' ')
        } else if (canWatch && post.imageUrl && !attempted.some((photo) => photo.url === post.imageUrl)) {
          const cover = await watchRemoteMedia(post.imageUrl, 'preview')
          if (cover && 'reading' in cover) {
            link.mediaKind = 'image'
            link.reading = cover.reading
            link.preview = true
          }
        }

        return {
          readings: [],
          ...(nativeImages.length ? { nativeImages } : {}),
          links: [link],
          unreadable: [],
          tried,
          calls
        }
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
