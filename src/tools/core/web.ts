import { z } from 'zod'
import type { Config } from '../../config/schema.js'
import { SocialPostError } from '../../social/port.js'
import { modelPostResult } from '../../social/result.js'
import { PLATFORM_NAME, readPolicyTarget, recognitionOnlyName, type SocialPostTarget } from '../../social/urls.js'
import type { Storage } from '../../storage/database.js'
import { putFile, readOwnedFile } from '../../storage/files.js'
import { photoSubjectSchema } from '../../turn/photo-decision.js'
import type { PhotoPreparationArgs } from '../../turn/photo-phase.js'
import { photoProviderDiagnosticsSchema } from '../../turn/photo-resolution-types.js'
import { SOURCE_ID, type SourceEntry } from '../../turn/sources.js'
import type { TurnContext } from '../../turn/types.js'
import { selectPhotoCandidateDetailed, validatePhotoSignature } from '../photo-candidates.js'
import { discoverPhotoCandidates, type PhotoDiscoveryFailure } from '../photo-discovery.js'
import { isForbiddenUrl, type ToolPorts } from '../ports.js'
import { switchedOffPost } from '../read-policy.js'
import { createSearchDepth, webSearchSchema } from '../search-depth.js'
import { PrivateSearchError } from '../search-privacy.js'
import type { FailureCode, ToolContext, ToolDefinition, ToolFailure } from '../types.js'

/** Recorded reason for a social link intake could not open. The model reads its outcome sentence. */
const INTAKE_FAILED_REASON = 'intake could not open this link'

function sameReading(target: SocialPostTarget | null, alias: string): boolean {
  if (!target) return false
  const other = readPolicyTarget(alias)
  return other?.lookupKey === target.lookupKey && (other.startSec ?? 0) === (target.startSec ?? 0)
}

function watchedAtIntake(url: string, context: Pick<TurnContext, 'watchedEvidence'>) {
  const evidence = context.watchedEvidence
  if (!evidence?.size) return undefined
  const exact = evidence.get(url)
  if (exact !== undefined) return exact
  const target = readPolicyTarget(url)
  if (!target) return undefined
  for (const [alias, reading] of evidence) {
    if (sameReading(target, alias)) return reading
  }
  return undefined
}

/** A social address intake tried and could not open. read_post and read_page refuse it for the rest of the turn. */
function failedAtIntake(url: string, context: Pick<TurnContext, 'intakeTriedSocialUrls'>): boolean {
  const trimmed = url.trim()
  const target = readPolicyTarget(trimmed)
  return (
    context.intakeTriedSocialUrls?.some(
      (entry) => entry.failed && (entry.url === trimmed || sameReading(target, entry.url))
    ) ?? false
  )
}

function platformDisabledRefusal(target: SocialPostTarget): ToolFailure {
  return {
    ok: false,
    kind: 'refused',
    reason: `${PLATFORM_NAME[target.platform]} reads are switched off for this chat`
  }
}

const MAX_PHOTO_BYTES = 5_000_000
const MAX_PHOTO_CANDIDATES = 3

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif'
}

const querySchema = z.strictObject({
  query: z.string().trim().min(1).max(200)
})

/** A read takes one address the turn has seen: a URL, or the source id the turn gave it (docs/trd/tools.md#turn-sources). */
const readSchema = z.strictObject({
  url: z.string().trim().min(1).max(2000).optional().describe('A link this chat or your search showed'),
  source: z.string().trim().regex(SOURCE_ID).optional().describe('The id of such a link, such as s1')
})

const RECOGNITION_CODE: Record<NonNullable<ReturnType<typeof recognitionOnlyName>>, FailureCode> = {
  Douyin: 'douyin_recognition_only'
}

/** The address a read opens, or the refusal when the turn never saw it. Runs before any network call. */
function resolveRead(
  args: z.infer<typeof readSchema>,
  context: ToolContext
): ({ ok: true } & SourceEntry) | ToolFailure {
  if ((args.url === undefined) === (args.source === undefined)) {
    return { ok: false, kind: 'invalid', reason: 'give exactly one of url or source', code: 'schema' }
  }
  const seen = context.sources.find(args)
  if (seen === undefined) {
    return { ok: false, kind: 'refused', reason: 'address not seen in this turn', code: 'unseen_link' }
  }
  const name = recognitionOnlyName(seen.url)
  if (name) {
    return {
      ok: false,
      kind: 'refused',
      reason: `${name} links are recognised but never read`,
      code: RECOGNITION_CODE[name]
    }
  }
  return { ok: true, ...seen }
}

export function webSearchTool(
  ports: ToolPorts,
  config?: Config['search']['depth']
): ToolDefinition<z.infer<typeof webSearchSchema>> {
  const search = createSearchDepth(ports, config)
  return {
    name: 'web_search',
    description: 'Searches the web. Provide fields for lists, prices, hours and specific facts needing evidence.',
    schema: webSearchSchema,
    mode: 'both',
    mutates: false,
    feature: 'features.search',
    command: {
      names: ['search'],
      kind: 'skill',
      usage: '/search <query>'
    },
    async handler(args, context) {
      if (!ports.search) {
        return { ok: false, kind: 'unavailable', reason: 'search is not set up' }
      }
      try {
        const data = args.fields
          ? await search.deep(args, context)
          : { results: await search.plain(args.query, context) }
        return { ok: true, data: { untrusted: true, ...data } }
      } catch (error) {
        if (error instanceof PrivateSearchError) return { ok: false, kind: 'refused', reason: error.message }
        return { ok: false, kind: 'error', reason: 'search failed', cause: error }
      }
    }
  }
}

export function readPageTool(ports: ToolPorts): ToolDefinition<z.infer<typeof readSchema>> {
  return {
    name: 'read_page',
    description: 'Opens and reads one web page.',
    schema: readSchema,
    mode: 'implicit',
    mutates: false,
    feature: 'features.search',
    async handler(args, context) {
      const target = resolveRead(args, context)
      if (!target.ok) return target
      if (isForbiddenUrl(target.url)) {
        return { ok: false, kind: 'refused', reason: 'forbidden address' }
      }
      const off = switchedOffPost(target.url, context.settings)
      if (off) return platformDisabledRefusal(off)
      const evidence = watchedAtIntake(target.url, context)
      if (evidence)
        return {
          ok: true,
          data: { title: evidence.result?.platform ?? 'Post', source: target.id, url: target.url, text: evidence.text }
        }
      if (failedAtIntake(target.url, context)) {
        return { ok: false, kind: 'refused', reason: INTAKE_FAILED_REASON, code: 'already_tried' }
      }
      if (!ports.page) {
        return { ok: false, kind: 'unavailable', reason: 'page reader is not set up' }
      }
      try {
        const page = await ports.page.read(target.url, context.signal)
        return { ok: true, data: { title: page.title, text: page.text, url: target.url, source: target.id } }
      } catch (error) {
        return { ok: false, kind: 'error', reason: 'page read failed', code: 'read_failed', cause: error }
      }
    }
  }
}

export function readPostTool(ports: ToolPorts): ToolDefinition<z.infer<typeof readSchema>> {
  return {
    name: 'read_post',
    description: 'Opens one social post with its media.',
    schema: readSchema,
    mode: 'implicit',
    mutates: false,
    feature: 'features.social',
    async handler(args, context) {
      const target = resolveRead(args, context)
      if (!target.ok) return target
      if (isForbiddenUrl(target.url)) {
        return { ok: false, kind: 'refused', reason: 'forbidden address' }
      }
      const off = switchedOffPost(target.url, context.settings)
      if (off) {
        const at = context.now()
        context.observeSocialLookup?.({ target: off, started: at, ended: at, skip: 'platform_disabled' })
        return platformDisabledRefusal(off)
      }
      const evidence = watchedAtIntake(target.url, context)
      if (evidence)
        return {
          ok: true,
          data: { ...evidence.result, untrusted: true, source: target.id, url: target.url, text: evidence.text }
        }
      if (failedAtIntake(target.url, context)) {
        return { ok: false, kind: 'refused', reason: INTAKE_FAILED_REASON, code: 'already_tried' }
      }
      if (!ports.post) {
        return { ok: false, kind: 'unavailable', reason: 'post reader is not set up' }
      }
      try {
        const post = await ports.post.read(target.url, context.signal, context.observeSocialLookup)
        const seen = context.sources.add(post.canonicalUrl ?? target.url, 'canonical') ?? target
        return { ok: true, data: { ...modelPostResult(post), url: seen.url, source: seen.id } }
      } catch (error) {
        if (error instanceof SocialPostError) {
          // read_failed names an error only; timeout and unavailable keep their own kind sentence.
          return error.kind === 'error'
            ? { ok: false, kind: 'error', reason: error.message, code: 'read_failed' }
            : { ok: false, kind: error.kind, reason: error.message }
        }
        return { ok: false, kind: 'error', reason: 'post read failed', code: 'read_failed', cause: error }
      }
    }
  }
}

/** True when the subject names a product or collectible, which discovery matches as merchandise. Pure. */
export function isProductPhotoSubject(subject: string): boolean {
  return /\b(?:plush(?:ie)?s?|figurines?|figures?|toys?|replicas?|collectibles?|models?|dolls?|keychains?|mugs?|phones?|smartphones?|iphone|laptops?|tablets?|cameras?|shoes?|sneakers?|watches?|cars?|bicycles?|furniture|patung|boneka)\b|毛绒玩具|毛絨玩具|手办|手辦|模型|公仔/iu.test(
    subject
  )
}

async function prepareOwnedPhoto(storage: Storage, ports: ToolPorts, args: PhotoPreparationArgs, context: ToolContext) {
  const control = context.photo!
  const deadline = Math.min(context.callDeadline ?? context.deadline, context.deadline)
  const now = () => context.now().getTime()
  if (context.signal.aborted || now() >= deadline)
    return { ok: false, kind: 'timeout', reason: 'budget_exhausted' } as const
  if (args.reuse) {
    const file = args.reuse
    const mime = Object.entries(IMAGE_EXTENSIONS).find(([, ext]) => file.path.endsWith(ext))?.[0]
    const data = readOwnedFile(ports.filesDir, file, MAX_PHOTO_BYTES)
    if (!data || !mime || !validatePhotoSignature({ data, contentType: mime }, control.allowedMimes)) {
      return { ok: false, kind: 'unavailable', reason: 'bound photo is no longer available' } as const
    }
    if (context.signal.aborted || now() >= deadline)
      return { ok: false, kind: 'timeout', reason: 'budget_exhausted' } as const
    const committed = context.commit(() => ({
      data: { prepared: true },
      receipt: {
        kind: 'photo.found',
        target: file.sha256,
        state: { attachment: file.path },
        reuseReceiptId: file.receiptId
      }
    }))
    return { ok: true, data: committed.data } as const
  }
  if ((!ports.photoSearch && !ports.search?.images) || !ports.page) {
    return { ok: false, kind: 'unavailable', reason: 'photo search is not set up' } as const
  }
  const remaining = deadline - now()
  if (remaining <= 0) return { ok: false, kind: 'timeout', reason: 'budget_exhausted' } as const
  const product = isProductPhotoSubject(args.subject)
  const discovery = await discoverPhotoCandidates({
    ...args,
    product,
    photoSearch: ports.photoSearch,
    search: ports.search,
    signal: context.signal,
    budgetMs: Math.min(8_000, remaining > 4000 ? remaining - 4000 : remaining / 2)
  })
  const diagnostics = photoProviderDiagnosticsSchema.safeParse(discovery.diagnostics)
  if (diagnostics.success) control.discoveryDiagnostics = diagnostics.data
  const failed = (reason: PhotoDiscoveryFailure | 'all_downloads_failed' | 'all_decodes_failed'): ToolFailure => ({
    ok: false,
    kind:
      reason === 'provider_timeout' || reason === 'budget_exhausted'
        ? 'timeout'
        : reason === 'provider_http_error' || reason === 'provider_network_error'
          ? 'error'
          : 'unavailable',
    reason,
    cause: new Error(JSON.stringify({ reason, providers: discovery.diagnostics }))
  })
  if (context.signal.aborted || now() >= deadline) return failed('budget_exhausted')
  if ('reason' in discovery) {
    if (discovery.reason === 'private_query')
      return { ok: false, kind: 'refused', reason: 'public keywords only' } as const
    return failed(discovery.reason)
  }
  const selection = await selectPhotoCandidateDetailed({
    ...args,
    product,
    candidates: discovery.candidates,
    comparisonSubject: discovery.comparisonSubject,
    page: ports.page,
    allowedMimes: control.allowedMimes,
    signal: context.signal,
    deadline,
    now
  })
  // A download cut short by the call deadline is a deadline failure, whichever abort was seen first.
  if ('reason' in selection)
    return failed(context.signal.aborted || now() >= deadline ? 'budget_exhausted' : selection.reason)
  if (context.signal.aborted || now() >= deadline) return failed('budget_exhausted')
  const selected = selection.photo
  // The registry fences this transaction and binds its receipt to the isolated ingress row.
  const { data } = context.commit(() => {
    const stored = putFile(
      storage,
      ports.filesDir,
      { data: selected.data, ext: selected.ext, kind: 'photo' },
      context.now
    )
    return {
      data: { prepared: true },
      receipt: { kind: 'photo.found', target: stored.sha256, state: { attachment: stored.path } }
    }
  })
  return { ok: true, data } as const
}

export const ownedPhotoToolSchema = z.strictObject({
  subject: photoSubjectSchema.meta({ minLength: 1, maxLength: 120 }),
  count: z.int().min(1).max(3).default(1)
})

export function sendPhotoTool(
  storage: Storage,
  ports: ToolPorts
): ToolDefinition<z.infer<typeof querySchema> | PhotoPreparationArgs> {
  return {
    name: 'send_photo',
    description: 'Show the member one real photo of something they asked to see.',
    schema: querySchema,
    mode: 'implicit',
    mutates: true,
    feature: 'features.photos',
    async handler(args, context) {
      if (context.photo) {
        if (!('subject' in args)) return { ok: false, kind: 'refused', reason: 'photo subject is not grounded' }
        return prepareOwnedPhoto(storage, ports, args, context)
      }
      if (!ports.search?.images || !ports.page) {
        return { ok: false, kind: 'unavailable', reason: 'photo search is not set up' }
      }

      let candidates: { url: string }[]
      try {
        candidates = await ports.search.images(args.query, context.signal)
      } catch (error) {
        if (error instanceof PrivateSearchError) return { ok: false, kind: 'refused', reason: error.message }
        return { ok: false, kind: 'error', reason: 'photo search failed', cause: error }
      }
      if (candidates.length === 0) {
        return { ok: false, kind: 'unavailable', reason: 'no photo found' }
      }

      let lastFailure: ToolFailure | undefined
      for (const candidate of candidates.slice(0, MAX_PHOTO_CANDIDATES)) {
        if (isForbiddenUrl(candidate.url)) {
          lastFailure = { ok: false, kind: 'refused', reason: 'forbidden address' }
          if (context.signal.aborted) break
          continue
        }

        let downloaded: { data: Buffer; contentType: string }
        try {
          downloaded = await ports.page.download(candidate.url, context.signal, MAX_PHOTO_BYTES)
        } catch (error) {
          lastFailure = { ok: false, kind: 'error', reason: 'photo download failed', cause: error }
          if (context.signal.aborted) break
          continue
        }

        const mime = downloaded.contentType.split(';')[0]?.trim().toLowerCase() ?? ''
        const ext = IMAGE_EXTENSIONS[mime]
        if (!ext) {
          lastFailure = { ok: false, kind: 'invalid', reason: 'downloaded file is not an image' }
          continue
        }
        if (downloaded.data.length > MAX_PHOTO_BYTES) {
          lastFailure = { ok: false, kind: 'invalid', reason: 'photo exceeds size limit' }
          continue
        }

        const stored = putFile(
          storage,
          ports.filesDir,
          {
            data: downloaded.data,
            ext,
            kind: 'photo'
          },
          context.now
        )

        const { data } = context.commit(() => ({
          data: { attached: true },
          receipt: {
            kind: 'photo.found',
            target: stored.sha256,
            state: { attachment: stored.path }
          }
        }))
        return { ok: true, data }
      }

      return lastFailure ?? { ok: false, kind: 'unavailable', reason: 'no photo found' }
    }
  }
}
