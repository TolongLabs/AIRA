import { createHash, randomUUID } from 'node:crypto'
import type { SocialLookupTrace, SocialPostLookup } from '../social/types.js'
import { linkTypeOf, platformOwnsHost, type SocialPlatform, type SocialPostTarget } from '../social/urls.js'
import type { Db, Storage } from '../storage/database.js'

const ATTEMPT_IDS = new Set([
  'x.fxtwitter',
  'x.syndication',
  'x.vxtwitter',
  'bluesky.api',
  'threads.page',
  'instagram.page',
  'lemon8.page',
  'facebook.page',
  'reddit.feed',
  'reddit.arctic_shift',
  'tiktok.tikwm',
  'tiktok.apify',
  'rednote.apify',
  'douyin.apify',
  'linkedin.apify',
  'youtube.oembed',
  'yt_dlp'
])
const REASONS = new Set([
  'timeout',
  'redirect',
  'binary_missing',
  'network_error',
  'missing_post',
  'identity_mismatch',
  'no_post_data',
  'unrecognised_layout',
  'invalid_json',
  'invalid_did',
  'empty_output',
  'output_too_large',
  'spawn_error',
  'unsupported',
  'unsupported_url',
  'cache_hit',
  'repeat',
  'platform_excluded',
  'platform_disabled',
  'gated',
  'age_restricted',
  'owner_mismatch',
  'operation_excluded',
  'preview_only',
  'repost',
  'no_media',
  'unrecognised_link',
  'link_limit',
  'too_long',
  'unknown_duration',
  'compression_failed',
  'download_timeout',
  'wrong_type',
  'download_failed'
])
export const AUTOFETCH_KEY_LIFETIME_MS = 10 * 60_000
export type VideoSkipReason = 'too_long' | 'unknown_duration' | 'compression_failed'
/** Why an eligible file was not saved. */
export type MediaSkipReason = VideoSkipReason | 'download_timeout' | 'wrong_type' | 'download_failed'

function safeReason(reason?: string): string | null {
  if (!reason) return null
  if (REASONS.has(reason)) return reason
  if (reason === 'http_404') return 'not_found'
  if (/^exit_(?:\d+|unknown)$/.test(reason)) return 'extractor_error'
  if (reason === 'http_429') return 'rate_limited'
  if (reason === 'http_401' || reason === 'http_403' || reason === 'bot_check') return 'access_refused'
  if (/^http_5\d\d$/.test(reason)) return 'server_error'
  if (/^http_\d{3}$/.test(reason)) return 'http_error'
  return 'unknown'
}

function elapsed(started: number, ended: number, limit: number): number {
  return Math.min(limit, Math.max(0, Math.round(ended - started) || 0))
}

function inputFormOf(target: SocialPostTarget): 'share' | 'mirror' | 'mobile' | 'direct' {
  const input = new URL(target.originalUrl ?? target.canonicalUrl)
  if (
    target.needsRedirect ||
    /(?:^|[-:])share:/.test(target.lookupKey) ||
    (target.platform === 'threads' && input.pathname.startsWith('/t/'))
  ) {
    return 'share'
  }
  if (!platformOwnsHost(input.hostname, target.platform)) return 'mirror'
  return /^(?:m|mobile|vm|vt)\./.test(input.hostname) ? 'mobile' : 'direct'
}

type SocialLookupParent = { runId: number } | { turnId: string } | { toolCallId: number }

export function recordSocialLookup(
  db: Db,
  parent: SocialLookupParent,
  data: {
    ordinal?: number
    started: Date
    ended: Date
    lookup?: SocialPostLookup
    trace?: SocialLookupTrace
    skip?: 'repeat' | 'platform_excluded' | 'platform_disabled' | 'link_limit' | 'unrecognised_link'
    eligible?: number
    downloaded?: number
    videoDurationBand?: 'le_60' | 'le_120' | 'le_180' | 'gt_180' | 'unknown'
    videoSkip?: MediaSkipReason
    downloadSkip?: MediaSkipReason
    emptyReason?: 'owner_mismatch' | 'operation_excluded' | 'preview_only' | 'repost' | 'no_media'
  } & ({ target: SocialPostTarget; platform?: undefined } | { target?: undefined; platform: SocialPlatform })
): string | undefined {
  const {
    ordinal = 0,
    target,
    started,
    ended,
    lookup,
    trace,
    skip,
    eligible = 0,
    downloaded = 0,
    videoDurationBand,
    videoSkip,
    downloadSkip,
    emptyReason
  } = data
  const platform = target ? target.platform : data.platform
  const runId = 'runId' in parent ? parent.runId : null
  const turnId = 'turnId' in parent ? parent.turnId : null
  const toolCallId = 'toolCallId' in parent ? parent.toolCallId : null
  const outcome = skip
    ? 'skipped'
    : lookup?.status === 'found'
      ? lookup.missing?.length
        ? 'partial'
        : 'readable'
      : 'failed'
  const reason =
    skip ??
    videoSkip ??
    downloadSkip ??
    (lookup?.status === 'failed' ? lookup.reason : undefined) ??
    (trace?.reason === 'gated' || trace?.reason === 'age_restricted' ? trace.reason : undefined) ??
    (runId !== null && lookup?.status === 'found' && eligible === 0 ? emptyReason : undefined) ??
    trace?.reason
  const attempts = (trace?.attempts ?? []).slice(0, 4).map((attempt) => ({
    reader: ATTEMPT_IDS.has(attempt.readerId) ? attempt.readerId : 'unknown',
    ok: attempt.ok,
    reason: safeReason(attempt.reason),
    ms: elapsed(0, attempt.ms, 60_000)
  }))
  const inputForm = target ? inputFormOf(target) : 'direct'
  const missingFields =
    lookup?.status === 'found'
      ? (lookup.missing ?? []).reduce((bits, field) => bits | { text: 1, author: 2, media: 4, video: 8 }[field], 0)
      : 0
  const fields = [
    ordinal,
    started.toISOString(),
    elapsed(started.getTime(), ended.getTime(), 60_000),
    platform,
    inputForm,
    outcome,
    safeReason(reason),
    JSON.stringify(attempts),
    missingFields,
    trace?.redirectHops === undefined ? null : elapsed(0, trace.redirectHops, 2),
    trace?.resolveMs === undefined ? null : elapsed(0, trace.resolveMs, 60_000),
    // Without a trace, the pasted link is all that is known.
    trace?.linkType ?? (target ? linkTypeOf(target) : null)
  ]
  if (runId === null) {
    db.prepare(
      `INSERT INTO social_turn_lookup
      (turn_id, tool_call_id, ordinal, started_at, elapsed_ms, platform, input_form, outcome,
       reason, attempts, missing_fields, redirect_hops, resolve_ms, link_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(turnId, toolCallId, ...fields)
  } else {
    db.prepare(
      `INSERT INTO social_lookup
      (job_run_id, ordinal, started_at, elapsed_ms, platform, input_form, outcome, reason,
       attempts, missing_fields, redirect_hops, resolve_ms, link_type, video_duration_band, eligible_files,
       downloaded_files)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(runId, ...fields, videoDurationBand ?? null, eligible, downloaded)
  }
  // The raw reason, before the record's normalising: a cause is chosen from it (src/media/failure-cause.ts).
  return reason
}

/** The message id of the failure notice for a message. */
export function noticeMid(mid: string): string {
  return `notice-${mid}`
}

/** Saves on the job the turn its failure notice started, sent or not. */
export function linkNoticeTurn(db: Db, runId: number, chatId: string, mid: string): void {
  db.prepare(
    'UPDATE job_run SET turn_id = (SELECT turn_id FROM inbound_message WHERE chat_id = ? AND mid = ?) WHERE id = ?'
  ).run(chatId, noticeMid(mid), runId)
}

function digest(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

export function recordAutofetchHandoff(
  db: Db,
  runId: number,
  slots: readonly ('image' | 'video')[],
  now: Date
): string {
  const key = randomUUID()
  db.prepare('DELETE FROM autofetch_delivery_key WHERE expires_at <= ?').run(now.toISOString())
  db.prepare('INSERT INTO autofetch_delivery (job_run_id, started_at, slots) VALUES (?, ?, ?)').run(
    runId,
    now.toISOString(),
    JSON.stringify(slots)
  )
  db.prepare('INSERT INTO autofetch_delivery_key (job_run_id, digest, expires_at) VALUES (?, ?, ?)').run(
    runId,
    digest(key),
    new Date(now.getTime() + AUTOFETCH_KEY_LIFETIME_MS).toISOString()
  )
  return key
}

const VALID_JOB = '(SELECT job_run_id FROM autofetch_delivery_key WHERE digest = ? AND expires_at > ?)'

export function claimAutofetchDelivery(storage: Storage, key: string, now: Date): boolean {
  const at = now.toISOString()
  return storage.tx(
    (db) =>
      db
        .prepare(`UPDATE autofetch_delivery SET claimed_at = ? WHERE job_run_id = ${VALID_JOB} AND claimed_at IS NULL`)
        .run(at, digest(key), at).changes === 1
  )
}

export function completeAutofetchDelivery(storage: Storage, key: string, outcomes: boolean[], now: Date): boolean {
  const at = now.toISOString()
  return storage.tx((db) => {
    const accepted =
      db
        .prepare(
          `UPDATE autofetch_delivery SET completed_at = ?, outcomes = ?
     WHERE job_run_id = ${VALID_JOB} AND claimed_at IS NOT NULL AND completed_at IS NULL
     AND json_array_length(slots) = ?`
        )
        .run(at, JSON.stringify(outcomes), digest(key), at, outcomes.length).changes === 1
    // An accepted receipt ends the key: its bearer material is no longer needed.
    if (accepted) invalidateKey(db, key)
    return accepted
  })
}

function invalidateKey(db: Db, key: string): void {
  db.prepare('DELETE FROM autofetch_delivery_key WHERE digest = ?').run(digest(key))
}

/** Ends a key that has no receipt: the gateway never got it, or its batch expired. The caller removes the files. */
export function invalidateAutofetchDelivery(storage: Storage, key: string): void {
  storage.tx((db) => invalidateKey(db, key))
}
