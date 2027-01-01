import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'yaml'
import { z } from 'zod'
import { groupOperations, type SocialMirrorSettings } from '../social/readers.js'
import type { SocialLookupTrace, SocialPost } from '../social/types.js'
import {
  PLATFORM_NAME,
  parseOfficialSocialPostUrl,
  parseSocialPostUrl,
  type SocialPlatform,
  type SocialPostTarget
} from '../social/urls.js'
import type { SocialPostViewer } from '../social/viewer.js'

// The social link check (docs/trd/harness.md#social-link-check): real posts, read by the real readers.

/** The case types. Alerts repeat them, so they are fixed words and never text from a link or a post. */
export const SOCIAL_CASE_TYPES = [
  'text',
  'photo',
  'several-photos',
  'carousel',
  'quote',
  'video',
  'reel',
  'videos',
  'watch',
  'embed',
  'short',
  'live',
  'link',
  'av',
  'b23',
  'post',
  'pfbid',
  'share',
  't-link',
  'threads.net',
  'post-link',
  'unavailable'
] as const

const EXPECTED = ['text', 'author', 'photos', 'video', 'duration', 'attachment'] as const

export interface SocialCase {
  platform: SocialPlatform
  type: string
  url: string
  expect: (typeof EXPECTED)[number][] | 'unavailable' | 'not-found'
  paid?: true
}

export interface SocialCheckResult {
  case: SocialCase
  platform: SocialPlatform
  type: string
  reader: string
  result: 'pass' | 'fail' | 'gone' | 'inconclusive' | 'skipped'
  reason: string
  ms: number
}

export interface SocialCheckOptions {
  mirrors?: SocialMirrorSettings
  signal?: AbortSignal
  sleep?: (ms: number) => Promise<unknown>
  now?: () => number
}

const listSchema = z.strictObject({
  cases: z
    .array(
      z.strictObject({
        platform: z.enum(Object.keys(PLATFORM_NAME) as [SocialPlatform, ...SocialPlatform[]]),
        type: z.enum(SOCIAL_CASE_TYPES),
        url: z.string(),
        expect: z.union([z.enum(['unavailable', 'not-found']), z.array(z.enum(EXPECTED)).min(1)]),
        paid: z.literal(true).optional()
      })
    )
    .min(1)
    .max(100)
    .superRefine((cases, context) => {
      const seen = new Set<string>()
      cases.forEach(({ platform, url }, index) => {
        if (parseSocialPostUrl(url)?.platform !== platform) {
          context.addIssue({ code: 'custom', path: [index, 'url'], message: `not a ${platform} link` })
        }
        if (seen.has(url)) context.addIssue({ code: 'custom', path: [index, 'url'], message: 'same link twice' })
        seen.add(url)
      })
    })
})

export function parseSocialCases(source: string, path: string): SocialCase[] {
  const result = listSchema.safeParse(parse(source))
  if (!result.success) {
    const lines = result.error.issues.map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    throw new Error(`social case list ${path} is invalid:\n${lines.join('\n')}`)
  }
  return result.data.cases as SocialCase[]
}

export function loadSocialCases(path: string): SocialCase[] {
  return parseSocialCases(readFileSync(path, 'utf8'), path)
}

/** A reader answered that no such post is there. Any other empty page may be a broken parser. */
const GONE = new Set(['missing_post', 'http_404', 'http_410'])
/** A lookup that got no answer proves nothing about a made-up post. */
const NO_ANSWER = new Set(['timeout', 'network_error', 'binary_missing'])

/** What autofetch needs: an attachment the linked post owns, of a kind the platform may send. */
function hasAttachment(post: SocialPost, target: SocialPostTarget, mirrors?: SocialMirrorSettings): boolean {
  if (post.platform === 'youtube') return target.youtubeShort === true
  const read = parseOfficialSocialPostUrl(post.canonicalUrl)
  if (!read || read.id !== post.id) return false
  const alias = target.needsRedirect || /threads\.com\/(?:t|share)\//.test(target.canonicalUrl)
  const owner = alias ? read.lookupKey : target.lookupKey
  const sent = groupOperations(target.platform, mirrors)
  return (post.attachments ?? []).some(
    (item) => item.owner === owner && sent.includes(item.kind === 'image' ? 'photos' : 'video')
  )
}

function missing(
  expect: (typeof EXPECTED)[number][],
  post: SocialPost,
  target: SocialPostTarget,
  mirrors?: SocialMirrorSettings
): string[] {
  const has: Record<(typeof EXPECTED)[number], () => boolean> = {
    text: () => `${post.text}${post.externalTitle}`.trim() !== '',
    author: () => `${post.authorHandle}${post.authorName}`.trim() !== '',
    photos: () => post.photoUrls.length > 0,
    video: () => (post.platform === 'youtube' ? post.durationSec !== null : post.video !== null),
    duration: () => post.durationSec !== null,
    attachment: () => hasAttachment(post, target, mirrors)
  }
  return expect.filter((name) => !has[name]())
}

async function checkOne(
  item: SocialCase,
  viewer: Pick<SocialPostViewer, 'lookup'>,
  options: SocialCheckOptions
): Promise<SocialCheckResult> {
  const now = options.now ?? Date.now
  const base = { case: item, platform: item.platform, type: item.type }
  if (item.paid) return { ...base, reader: '-', result: 'skipped', reason: 'paid reader', ms: 0 }
  const target = parseSocialPostUrl(item.url) as SocialPostTarget
  const started = now()
  let attempts: SocialLookupTrace['attempts'] = []
  const lookup = await viewer.lookup(target, options.signal, (trace) => {
    attempts = trace.attempts
  })
  const used = attempts.filter((attempt) => attempt.ok)
  const reader = (used.length ? used : attempts.slice(-1)).map((attempt) => attempt.readerId).join('+') || '-'
  const why = attempts
    .filter((attempt) => attempt.reason !== undefined)
    .map((attempt) => `${attempt.readerId} ${attempt.reason}`)
    .join(', ')
  const done = (result: SocialCheckResult['result'], reason = ''): SocialCheckResult => ({
    ...base,
    reader,
    result,
    reason,
    ms: now() - started
  })
  const gone = attempts.some((attempt) => GONE.has(attempt.reason ?? ''))
  if (item.expect === 'unavailable' || item.expect === 'not-found') {
    if (lookup.status === 'found') return done('fail', 'read a post that does not exist')
    const reason = lookup.status === 'failed' ? lookup.reason : ''
    if (gone) return done('pass', reason)
    // A refusal, a bot check or a broken reader answers too, and says nothing about the post (ADR-0298).
    const unclear = item.expect === 'unavailable' && !NO_ANSWER.has(reason)
    return done(unclear ? 'inconclusive' : 'fail', why ? `${reason} (${why})` : reason)
  }
  if (lookup.status === 'found') {
    const absent = missing(item.expect, lookup.post, target, options.mirrors)
    if (!absent.length) return done('pass')
    return done('fail', `no ${absent.join(', ')}${why ? ` (${why})` : ''}`)
  }
  if (gone) return done('gone', 'case needs a new link')
  const reason = lookup.status === 'failed' ? lookup.reason : 'no_post_data'
  return done('fail', why ? `${reason} (${why})` : reason)
}

const REDDIT_GAP_MS = 60_000

/** Reads every case. Platforms run in parallel; one platform's links run one at a time. */
export async function runSocialCheck(
  cases: SocialCase[],
  viewer: Pick<SocialPostViewer, 'lookup'>,
  options: SocialCheckOptions = {}
): Promise<SocialCheckResult[]> {
  const sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: options.signal }))
  const results = new Map<SocialCase, SocialCheckResult>()
  const platforms = [...new Set(cases.map((item) => item.platform))]
  await Promise.all(
    platforms.map(async (platform) => {
      let asked = false
      for (const item of cases.filter((entry) => entry.platform === platform)) {
        if (platform === 'reddit' && asked && !item.paid) await sleep(REDDIT_GAP_MS)
        options.signal?.throwIfAborted()
        results.set(item, await checkOne(item, viewer, options))
        asked ||= !item.paid
      }
    })
  )
  return cases.map((item) => results.get(item) as SocialCheckResult)
}

export function formatSocialResults(results: SocialCheckResult[]): string {
  const cell = (value: string) => value.replaceAll('|', '/')
  const rows = results.map((row) => {
    const seconds = (row.ms / 1000).toFixed(1)
    return `| ${row.platform} | ${cell(row.type)} | ${row.reader} | ${row.result} | ${cell(row.reason)} | ${seconds} |`
  })
  const count = (result: SocialCheckResult['result']) => results.filter((row) => row.result === result).length
  return [
    '| Platform | Type | Reader | Result | Reason | Seconds |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `${count('pass')} pass, ${count('fail')} fail, ${count('gone')} need a new link, ${count('inconclusive')} inconclusive, ${count('skipped')} skipped`
  ].join('\n')
}
