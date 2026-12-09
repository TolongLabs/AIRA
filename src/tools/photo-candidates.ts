import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { readWebpInfo } from '../character/webp.js'
import {
  type ImageCandidate,
  type ImageEvidence,
  isForbiddenUrl,
  type PagePort,
  type PhotoComposition
} from './ports.js'

const MAX_CANDIDATES = 10
const MAX_OBSERVATIONS = 20
const MAX_ATTEMPTS = 3

function words(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
}

export function photoComparisonSubject(subject: string): string {
  return words(
    subject
      .trim()
      .normalize('NFKC')
      .replace(/^(?:a|an|the)\s+(?=\p{Ll})/u, '')
  )
}

/** Keep the exact named city; permit only the corresponding "city of X" word order. */
export function dedicatedPhotoSubjects(subject: string): string[] {
  const target = photoComparisonSubject(subject)
  const city = /^(.+) city$/u.exec(subject.trim())
  return city && /\p{Lu}\p{Ll}+/u.test(city[1]!) ? [target, `city of ${photoComparisonSubject(city[1]!)}`] : [target]
}

function editDistance(left: string, right: string): number {
  const a = Array.from(left),
    b = Array.from(right)
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  )
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      rows[i]![j] = Math.min(
        rows[i - 1]![j]! + 1,
        rows[i]![j - 1]! + 1,
        rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        rows[i]![j] = Math.min(rows[i]![j]!, rows[i - 2]![j - 2]! + 1)
    }
  return rows[a.length]![b.length]!
}

/** Only a single, sufficiently long token can change. The frozen subject is never replaced. */
export function photoSubjectCorrection(subject: string, alternative: string, maxEdits: 1 | 3): string | undefined {
  const target = photoComparisonSubject(subject).split(' ')
  const variant = words(alternative).split(' ')
  if (target.length !== variant.length || alternative.length > 100) return
  const changes = target.flatMap((word, i) => (word !== variant[i] ? [i] : []))
  if (changes.length !== 1) return
  const index = changes[0]!,
    left = target[index]!,
    right = variant[index]!
  const min = Math.min(Array.from(left).length, Array.from(right).length)
  if (min < 5) return
  const distance = editDistance(left, right)
  if (distance > maxEdits || min < 4 + distance) return
  // A longer correction requires a lower-case multiword phrase; do not fuzzily rename proper names.
  if (distance > 1 && (target.length < 2 || /\p{Lu}/u.test(subject))) return
  return variant.join(' ')
}

const OPTIONAL_CLASS_WORDS = new Set(['racehorse', 'racehorses', 'thoroughbred'])
const WORD_CLASSES = [
  ['figurine', 'figurines', 'figure', 'figures', 'statue', 'statues', 'statuette', 'figuarts', 'nendoroid', 'figma'],
  ['plush', 'plushie', 'plushies', 'plushy']
]

/** True when two words name the same kind of product. Pure. */
function sameWordClass(left: string, right: string): boolean {
  return WORD_CLASSES.some((group) => group.includes(left) && group.includes(right))
}

/** Function words a model may put in a subject that a photo title need not repeat. */
const SUBJECT_STOPWORDS = new Set(['a', 'an', 'the', 'of', 'in', 'on', 'at', 'with', 'and', 'di', 'yang', 'dan'])

export function mentionsPhotoSubject(text: string, subject: string): boolean {
  // Han text does not normally contain word separators. Keep the exact grounded sequence,
  // requiring at least two Han characters; do not enable substring matches for Latin names.
  const normalized = words(text)
  if (/^\p{Script=Han}{2,}$/u.test(subject)) return normalized.includes(subject)
  if (` ${normalized} `.includes(` ${subject} `)) return true
  // A model-named subject of two or more content words matches a title that holds every one of them as a
  // whole word, in any order, singular or plural ("Kyoto cherry blossom" for "cherry blossoms kyoto").
  const content = [...new Set(subject.split(' ').filter((word) => word && !SUBJECT_STOPWORDS.has(word)))]
  if (content.length < 2) return false
  const han = content.filter((word) => /\p{Script=Han}/u.test(word))
  const latin = content.filter((word) => !/\p{Script=Han}/u.test(word))
  const tokens = normalized.split(' ')
  // A model adds a class word that titles rarely repeat ("Vivlos racehorse" vs "Vivlos - Wikipedia"); with a name
  // left it is optional. Product nouns match any word of their class ("figurine" vs "Statuette", "Figuarts").
  const required = latin.filter((word) => !OPTIONAL_CLASS_WORDS.has(word))
  const named = required.length > 0 ? required : latin
  const matchesWord = (word: string) =>
    tokens.some((token) => equivalentWord(word, token) || sameWordClass(word, token))
  const latinMatch = named.length > 0 && named.every(matchesWord)
  // A subject that names the thing in two scripts ("榴莲 durian") matches on either name in full.
  if (han.length > 0)
    return latinMatch || han.every((word) => /^\p{Script=Han}{2,}$/u.test(word) && normalized.includes(word))
  return latinMatch
}

/** Compare only exact words or bounded regular English singular/plural variants. */
function equivalentWord(left: string, right: string): boolean {
  if (left === right) return true
  const plural = (single: string, multiple: string) =>
    /^[a-z]{3,}$/.test(single) &&
    (multiple === single + 's' ||
      (/(?:s|x|z|ch|sh)$/.test(single) && multiple === single + 'es') ||
      (/[^aeiou]y$/.test(single) && multiple === single.slice(0, -1) + 'ies'))
  return plural(left, right) || plural(right, left)
}

function mentionsComponent(text: string, component: string, exact = false): boolean {
  const comparison = photoComparisonSubject(component.replace(/^['’]s\s+/u, ''))
  if (/^\p{Script=Han}{2,}$/u.test(comparison))
    return exact ? words(text) === comparison : mentionsPhotoSubject(text, comparison)
  const target = comparison.split(' ')
  const tokens = words(text).split(' ')
  return (
    !!target[0] &&
    (!exact || tokens.length === target.length) &&
    tokens.some((_, start) => target.every((word, index) => equivalentWord(word, tokens[start + index] ?? '')))
  )
}

export function matchesPhotoComposition(text: string, options: PhotoComposition): boolean {
  return (
    !!options.primarySubject &&
    !!options.qualifier &&
    mentionsComponent(text, options.primarySubject) &&
    mentionsComponent(text, options.qualifier)
  )
}

const NON_DEPICTION =
  /(?:^| )(?:maps?|circuits?|charts?|logos?|avatars?|placeholder|thumbnails?|icons?|diagrams?|standings|results|infographics?|flags?|silhouette)(?: |$)/
const GENERIC_ASSET =
  /^(?:photo|portrait|headshot|image|img|picture|cover|profile|dsc|px|asset|opaque|main|media)(?: ?\d+)?$/

/** URL path evidence is separate from provider labels. Never use query parameters or fragments. */
function decodedPath(url: string): string | undefined {
  try {
    return decodeURIComponent(new URL(url).pathname)
  } catch {
    return undefined
  }
}

function publicUrl(url: string): boolean {
  return url.length <= 2000 && !isForbiddenUrl(url)
}

function negativeEvidence(text: string, subject: string): boolean {
  return NON_DEPICTION.test(` ${words(text)} `.replaceAll(` ${subject} `, ' '))
}

/** Exact individual page titles, with a conventional site/profile suffix, are stronger than name mentions. */
function topicPage(title: string, parent: string, subject: string): boolean {
  const path = decodedPath(parent)
  if (!path || negativeEvidence(title, subject) || negativeEvidence(path, subject)) return false
  const heading = words(title.split(/\s+[|–—-]\s+|\s*\|\s*|:\s+/u, 1)[0] ?? '')
  // A model-named subject's own page may add place words ("Masjid Kristal, Kuala Terengganu"); a heading that holds
  // every content word and at most three more is still the subject's page.
  const extra = heading.split(' ').length - subject.split(' ').length
  return (
    heading === subject ||
    (subject.includes(' ') && extra >= 0 && extra <= 3 && mentionsPhotoSubject(heading, subject)) ||
    ['biography', 'profile', 'official site', 'official website'].some((end) => heading === `${subject} ${end}`)
  )
}

/**
 * A stock-photo item is evidence of its own main asset only, not of arbitrary recommendations.
 * These two reviewed URL formats carry the same numeric item identity in the page and image path.
 */
function sameStockPhotoItem(url: string, parent: string, title: string, subject: string): boolean {
  if (!mentionsPhotoSubject(title, subject) || negativeEvidence(title, subject)) return false
  const asset = new URL(url)
  const item = new URL(parent)
  if (
    asset.protocol !== 'https:' ||
    item.protocol !== 'https:' ||
    asset.port ||
    item.port ||
    asset.username ||
    item.username ||
    asset.password ||
    item.password
  )
    return false
  const parentPath = decodedPath(parent)
  if (!parentPath || negativeEvidence(parentPath, subject)) return false

  if (asset.hostname === 'images.pexels.com' && ['pexels.com', 'www.pexels.com'].includes(item.hostname)) {
    const photoId = /^\/photos\/([0-9]+)\/pexels-photo-\1\.(?:jpe?g|png|webp)$/iu.exec(asset.pathname)?.[1]
    const itemId = /^\/photo\/(?:[a-z0-9-]+-)?([0-9]+)\/?$/iu.exec(item.pathname)?.[1]
    return !!photoId && photoId === itemId && /\s·\s*Free Stock Photo$/iu.test(title)
  }
  if (asset.hostname === 'cdn.pixabay.com' && ['pixabay.com', 'www.pixabay.com'].includes(item.hostname)) {
    const photoId = /^\/photo\/[0-9]{4}(?:\/[0-9]{2}){4}\/[a-z0-9-]+-([0-9]+)_[0-9]+\.(?:jpe?g|png|webp)$/iu.exec(
      asset.pathname
    )?.[1]
    const itemId = /^\/photos\/[a-z0-9-]+-([0-9]+)\/?$/iu.exec(item.pathname)?.[1]
    return !!photoId && photoId === itemId && /\bPhoto\s*[-–—]\s*Pixabay$/iu.test(title)
  }
  return false
}

function assetScore(filename: string, observation: ImageEvidence, subject: string): number {
  const label = words(observation.assetLabel ?? '')
  // Explicit negative or conflicting asset evidence overrides even an exact parent page.
  if (negativeEvidence(filename, subject) || negativeEvidence(label, subject)) return -1
  if (label && !mentionsPhotoSubject(label, subject) && !GENERIC_ASSET.test(label)) return -1
  const named = mentionsPhotoSubject(filename, subject)
  // CDN identifiers such as Google's long random tokens say nothing about the subject.
  const randomToken = filename.split(' ').some((token) => token.length >= 24 && /\d/.test(token))
  const opaque = !filename || /^[a-f0-9 ]+$/.test(filename) || /^[a-z]{0,8}\d+[a-z0-9]*$/.test(filename) || randomToken
  // A file named with two or more of the subject's own words, and nothing else, names a part of the subject.
  const fileWords = filename.split(' ').filter(Boolean)
  const partOfSubject = fileWords.length >= 2 && fileWords.every((word) => subject.split(' ').includes(word))
  if (!named && !opaque && !partOfSubject && !GENERIC_ASSET.test(filename)) return -1
  return named || mentionsPhotoSubject(label, subject) ? 1 : 0
}

/**
 * Rank only evidence for the already-grounded subject. No permission or identity is inferred
 * from provider text. URL-only legacy candidates intentionally cannot qualify for this path.
 */
const AERIAL_EVIDENCE = /\b(?:aerial|bird s? eye|from above|from the sky|overhead|drone)\b/iu
const IMAGE_NON_PHOTO =
  /\b(?:graphics?|posters?|wall art|vectors?|illustrations?|clipart|3d render)\b|海报|海報|插画|插畫|图标|圖標|地图|地圖/iu
const LOWER_QUALITY_IMAGE = /\bstock (?:photo|image)s?\b|(?:^|\.)(?:instagram\.com|facebook\.com|fbsbx\.com)$/iu

/**
 * Social platform pages and their login-walled image proxies never serve the image itself to a plain download;
 * they only burn attempts. Discovery drops them before deciding that a provider found eligible candidates.
 */
const SOCIAL_PAGE_HOST =
  /^(?:(?:www|m)\.)?(?:tiktok\.com|instagram\.com|facebook\.com|x\.com|twitter\.com|threads\.net|threads\.com)$|^lookaside\.(?:instagram\.com|fbsbx\.com|facebook\.com)$/iu

/** True when the URL's host never yields the image to a plain download. Pure. */
export function blockedImageHost(url: string): boolean {
  try {
    return SOCIAL_PAGE_HOST.test(new URL(url).hostname)
  } catch {
    return true
  }
}

export function rankPhotoCandidates(
  subject: string,
  candidates: readonly ImageCandidate[],
  options: PhotoComposition & { comparisonSubject?: string; depiction?: PhotoDepiction } = {}
): ImageCandidate[] {
  // A conversational determiner is not part of the depiction; keep the original grounded span
  // and query intact. Preserve capitalized names/initials and every other qualifier.
  const target = photoComparisonSubject(subject)
  if (!target || Array.from(subject).length > 100) return []
  const composition = !!options.primarySubject && !!options.qualifier
  const dedicatedTargets = dedicatedPhotoSubjects(subject)
  const corrected = options.comparisonSubject
    ? photoSubjectCorrection(subject, options.comparisonSubject, 3)
    : undefined
  const grouped = new Map<string, ImageEvidence[]>()
  if (candidates.length > MAX_CANDIDATES) return []
  for (const candidate of candidates) {
    if (!publicUrl(candidate.url) || new URL(candidate.url).protocol !== 'https:') continue
    if (blockedImageHost(candidate.url)) continue
    const evidence = grouped.get(candidate.url) ?? []
    if (evidence.length + (candidate.evidence?.length ?? 0) > MAX_OBSERVATIONS) return []
    evidence.push(...(candidate.evidence ?? []))
    grouped.set(candidate.url, evidence)
  }

  const ranked: { candidate: ImageCandidate; score: number; rank: number }[] = []
  for (const [url, evidence] of grouped) {
    const path = decodedPath(url)
    if (!path || negativeEvidence(path, target)) continue
    const filename = words((path.split('/').at(-1) ?? '').replace(/\.[a-z0-9]{2,5}$/i, ''))
    let score = 0
    let rank = Infinity
    let conflicted = false
    const qualifyingParents = new Set<string>()
    const otherMainParents = new Set<string>()
    for (const observation of evidence) {
      const parent = observation.parentUrl
      const title = observation.parentTitle ?? ''
      if (
        !parent ||
        !publicUrl(parent) ||
        title.length > 500 ||
        (observation.assetLabel?.length ?? 0) > 500 ||
        !Number.isSafeInteger(observation.providerRank) ||
        observation.providerRank < 1
      )
        continue
      if (
        options.depiction === 'aerial' &&
        !AERIAL_EVIDENCE.test(words(`${title} ${filename} ${observation.assetLabel ?? ''}`))
      )
        continue
      if (observation.isProduct && !options.product) {
        conflicted = true
        break
      }
      if (composition) {
        const label = observation.assetLabel ?? ''
        const parentPath = decodedPath(parent) ?? ''
        const isGraphic = [title, path, label, parentPath].some(
          (text) => negativeEvidence(text, target) || IMAGE_NON_PHOTO.test(words(text))
        )
        const namedAsset = matchesPhotoComposition(filename, options) || matchesPhotoComposition(label, options)
        const opaque =
          !filename ||
          /^[a-f0-9 ]+$/.test(filename) ||
          /^[a-z]{0,8}\d+[a-z0-9]*$/.test(filename) ||
          GENERIC_ASSET.test(filename)
        const labelConflict = !!label && !GENERIC_ASSET.test(words(label)) && !matchesPhotoComposition(label, options)
        const filenameConflict =
          !opaque &&
          !matchesPhotoComposition(filename, options) &&
          (observation.relation !== 'image' ||
            !(
              mentionsComponent(filename, options.primarySubject!, true) ||
              mentionsComponent(filename, options.qualifier!, true)
            ))
        if (isGraphic || !matchesPhotoComposition(title, options) || labelConflict || filenameConflict) {
          conflicted = true
          break
        }
        // Page-image extras need asset-specific evidence, not merely a title mentioning both components.
        if (observation.relation !== 'image' && !namedAsset) continue
        const penalty =
          Number(observation.isProduct === true) * 3 +
          (LOWER_QUALITY_IMAGE.test(title) || LOWER_QUALITY_IMAGE.test(new URL(url).hostname) ? 2 : 0)
        const relevance = Math.max(
          1,
          (observation.relation === 'image' ? 6 : observation.relation === 'main' ? 3 : 2) - penalty
        )
        if (relevance > score) {
          score = relevance
          rank = observation.providerRank
        } else if (relevance === score) rank = Math.min(rank, observation.providerRank)
        continue
      }
      if (observation.relation === 'image') {
        const match =
          dedicatedTargets.find((t) => mentionsPhotoSubject(title, t)) ??
          (corrected && mentionsPhotoSubject(title, corrected) ? corrected : undefined)
        if (
          !match ||
          negativeEvidence(title, match) ||
          negativeEvidence(path, match) ||
          negativeEvidence(decodedPath(parent) ?? '', match) ||
          [title, path, observation.assetLabel ?? '', decodedPath(parent) ?? ''].some(
            (text) => IMAGE_NON_PHOTO.test(words(text).replace(match, '')) || negativeEvidence(text, match)
          ) ||
          (!!observation.assetLabel &&
            !GENERIC_ASSET.test(words(observation.assetLabel)) &&
            !mentionsPhotoSubject(observation.assetLabel, match))
        ) {
          conflicted = true
          break
        }
        const qualityPenalty =
          LOWER_QUALITY_IMAGE.test(title) || LOWER_QUALITY_IMAGE.test(new URL(url).hostname) ? 2 : 0
        const relevance = (match === corrected ? 5 : 6) - qualityPenalty - (observation.isProduct ? 3 : 0)
        qualifyingParents.add(parent)
        if (relevance > score) {
          score = relevance
          rank = observation.providerRank
        } else if (relevance === score) rank = Math.min(rank, observation.providerRank)
        continue
      }
      const stockItem = sameStockPhotoItem(url, parent, title, target)
      const asset = assetScore(stockItem ? '' : filename, observation, target)
      if (asset < 0) {
        conflicted = true
        break
      }
      const focus = stockItem || topicPage(title, parent, target)
      if (observation.relation === 'main' && title && !mentionsPhotoSubject(title, target)) otherMainParents.add(parent)
      const relevance =
        observation.relation === 'main' && focus ? 3 : asset ? (observation.relation === 'main' ? 2 : 1) : 0
      if (!relevance) continue
      qualifyingParents.add(parent)
      if (relevance > score) {
        score = relevance
        rank = observation.providerRank
      } else if (relevance === score) rank = Math.min(rank, observation.providerRank)
    }
    if ([...otherMainParents].some((parent) => [...qualifyingParents].some((qualified) => qualified !== parent)))
      conflicted = true
    if (score && !conflicted) ranked.push({ candidate: { url, evidence }, score, rank })
  }
  return ranked
    .sort((a, b) => b.score - a.score || a.rank - b.rank)
    .slice(0, MAX_ATTEMPTS)
    .map(({ candidate }) => candidate)
}

export const MAX_PHOTO_BYTES = 5_000_000
const MAX_PIXELS = 16_000_000
const MAX_DIMENSION = 4096
const MIN_DIMENSION = 160
const DECODE_TIMEOUT_MS = 3000
const SELECTION_TIMEOUT_MS = 10000
const run = promisify(execFile)

const FORMATS = {
  'image/jpeg': { ext: '.jpg', demuxer: 'jpeg_pipe' },
  'image/png': { ext: '.png', demuxer: 'png_pipe' },
  'image/webp': { ext: '.webp', demuxer: 'webp_pipe' },
  'image/gif': { ext: '.gif', demuxer: 'gif' }
} as const

export type PhotoMime = keyof typeof FORMATS
/** Accepts all grounded subject depictions; object is an alias for a generic photo. */
export type PhotoDepiction = 'photo' | 'portrait' | 'full-body' | 'aerial' | 'object'
export interface ValidatedPhoto {
  data: Buffer
  mime: PhotoMime
  ext: (typeof FORMATS)[PhotoMime]['ext']
  width: number
  height: number
}

function normalizeMime(raw: string): string {
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mime === 'image/jpg' ? 'image/jpeg' : mime
}

function photoMime(raw: string): PhotoMime | undefined {
  const mime = normalizeMime(raw)
  return Object.hasOwn(FORMATS, mime) ? (mime as PhotoMime) : undefined
}

/**
 * Synchronous claim-time signature check for already-decoded bytes, after a bounded canonical file read.
 * Requires a canonical MIME. This is not a substitute for decoding new untrusted bytes during preparation.
 */
export function signatureMatches(data: Buffer, mime: PhotoMime): boolean {
  if (data.length === 0 || data.length > MAX_PHOTO_BYTES) return false
  switch (mime) {
    case 'image/jpeg':
      return (
        data.length >= 5 &&
        data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) &&
        data.subarray(-2).equals(Buffer.from([0xff, 0xd9]))
      )
    case 'image/png': {
      if (!data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return false
      // Require a complete static PNG, including IEND; a decoder can otherwise recover some truncated inputs.
      for (let offset = 8; offset + 12 <= data.length;) {
        const length = data.readUInt32BE(offset)
        const end = offset + 12 + length
        if (end > data.length) return false
        const kind = data.toString('ascii', offset + 4, offset + 8)
        if (kind === 'acTL') return false
        if (kind === 'IEND') return length === 0 && end === data.length
        offset = end
      }
      return false
    }
    case 'image/webp': {
      const info = readWebpInfo(data)
      return !!info && !info.animated && data.readUInt32LE(4) + 8 === data.length
    }
    case 'image/gif':
      return data.length >= 14 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6)) && data.at(-1) === 0x3b
  }
}

function plausibleDimensions(width: number, height: number, depiction: PhotoDepiction): boolean {
  const ratio = width / height
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    Math.min(width, height) >= MIN_DIMENSION &&
    Math.max(width, height) <= MAX_DIMENSION &&
    width * height <= MAX_PIXELS &&
    ratio >= 1 / 3 &&
    ratio <= (depiction === 'portrait' || depiction === 'full-body' ? 2.5 : 3)
  )
}

/** The negotiated format and canonical extension, with bounded signature checks but no decoding. */
export function validatePhotoSignature(
  file: { data: Buffer; contentType: string },
  allowedMimes: readonly string[]
): Pick<ValidatedPhoto, 'mime' | 'ext'> | undefined {
  // Object stores often serve images as a generic binary type; then the file's own signature names the format.
  const generic = /^(?:application|binary)\/octet-stream$|^$/u.test(normalizeMime(file.contentType))
  // A server may also mislabel one image format as another; the signature decides among allowed formats.
  const declared = photoMime(file.contentType)
  const sniffed = (Object.keys(FORMATS) as PhotoMime[]).find((candidate) => signatureMatches(file.data, candidate))
  const mime =
    (declared && !signatureMatches(file.data, declared) && sniffed ? sniffed : declared) ??
    (generic
      ? (Object.keys(FORMATS) as PhotoMime[]).find((candidate) => signatureMatches(file.data, candidate))
      : undefined)
  if (!mime || !allowedMimes.some((value) => normalizeMime(value) === mime) || !signatureMatches(file.data, mime))
    return
  return { mime, ext: FORMATS[mime].ext }
}

/**
 * Validate original bytes (no transcoding). Only an explicitly negotiated, legacy-allowlisted MIME
 * can pass. Fixed local image demuxers, one decoder thread, a pixel/allocation limit, two-frame
 * cap (reject animation), small output and a kill deadline bound decoding. Shape is not identity.
 */
export async function validatePhotoImage(
  file: { data: Buffer; contentType: string },
  depiction: PhotoDepiction,
  allowedMimes: readonly string[],
  callerSignal: AbortSignal
): Promise<ValidatedPhoto | undefined> {
  if (callerSignal.aborted) return
  const format = validatePhotoSignature(file, allowedMimes)
  if (!format) return
  const { mime } = format
  const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(DECODE_TIMEOUT_MS)])
  let root: string | undefined
  try {
    root = await mkdtemp(join(tmpdir(), 'aira-photo-'))
    const input = join(root, 'image')
    await writeFile(input, file.data, { signal })
    const { stdout, stderr } = await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-max_alloc',
        '67108864',
        '-protocol_whitelist',
        'file',
        '-f',
        FORMATS[mime].demuxer,
        '-threads',
        '1',
        '-max_pixels',
        String(MAX_PIXELS),
        '-err_detect',
        'crccheck+explode',
        '-i',
        input,
        '-map',
        '0:v:0',
        '-frames:v',
        '2',
        '-threads',
        '1',
        '-f',
        'framehash',
        '-hash',
        'sha256',
        'pipe:1'
      ],
      { signal, killSignal: 'SIGKILL', maxBuffer: 64_000 }
    )
    // framehash emits one line per decoded raw frame and a dimensions header. A header alone is not a decode.
    const dimensions = /^#dimensions 0: (\d+)x(\d+)$/m.exec(stdout)
    const frames = stdout.split('\n').filter((line) => /^\s*0\s*,/.test(line))
    const width = Number(dimensions?.[1])
    const height = Number(dimensions?.[2])
    if (
      stderr ||
      frames.length !== 1 ||
      !(Number(frames[0]?.split(',')[4]) > 0) ||
      !plausibleDimensions(width, height, depiction) ||
      signal.aborted
    )
      return
    return { data: file.data, ...format, width, height }
  } catch {
    return undefined
  } finally {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** The guarded downloader may still be resolving DNS at abort. Stop waiting, not the guard. */
async function waitForPhotoWork<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort = () => {}
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([interrupted, work()])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** Owned preparation uses grounded evidence and the existing guarded page port; no storage or delivery. */
export type PhotoSelectionInput = PhotoComposition & {
  subject: string
  depiction: PhotoDepiction
  candidates: readonly ImageCandidate[]
  comparisonSubject?: string
  excludeImageSha256?: string
  /** Prefer another file, but return the excluded one when no other candidate qualifies. */
  excludePreferred?: boolean
  page: Pick<PagePort, 'download'>
  allowedMimes: readonly string[]
  signal: AbortSignal
  deadline?: number
  now?: () => number
}

export type PhotoSelectionFailure =
  'no_eligible_candidates' | 'all_downloads_failed' | 'all_decodes_failed' | 'budget_exhausted'
export type PhotoSelectionResult = { photo: ValidatedPhoto } | { reason: PhotoSelectionFailure }

export async function selectPhotoCandidateDetailed(input: PhotoSelectionInput): Promise<PhotoSelectionResult> {
  const now = input.now ?? Date.now
  const remaining = () => (input.deadline === undefined ? SELECTION_TIMEOUT_MS : input.deadline - now())
  const cap = remaining()
  if (input.signal.aborted || cap <= 0) return { reason: 'budget_exhausted' }
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(Math.ceil(Math.min(cap, SELECTION_TIMEOUT_MS)))])
  const exhausted = () => signal.aborted || remaining() <= 0
  const ranked = rankPhotoCandidates(input.subject, input.candidates, input)
  if (!ranked.length) return { reason: 'no_eligible_candidates' }
  if (!input.allowedMimes.some((mime) => photoMime(mime))) return { reason: 'all_decodes_failed' }
  let downloaded = false
  let excluded = false
  let excludedFile: Awaited<ReturnType<PhotoSelectionInput['page']['download']>> | undefined
  for (const candidate of ranked) {
    if (exhausted()) return { reason: 'budget_exhausted' }
    try {
      const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(Math.min(4000, remaining())))])
      const file = await waitForPhotoWork(
        () => input.page.download(candidate.url, downloadSignal, MAX_PHOTO_BYTES),
        downloadSignal
      )
      if (exhausted()) return { reason: 'budget_exhausted' }
      if (downloadSignal.aborted) continue
      if (
        input.excludeImageSha256 &&
        createHash('sha256').update(file.data).digest('hex') === input.excludeImageSha256
      ) {
        excluded = true
        excludedFile ??= file
        continue
      }
      downloaded = true
      const decodeSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(Math.ceil(Math.min(DECODE_TIMEOUT_MS, remaining())))
      ])
      const validated = await waitForPhotoWork(
        () => validatePhotoImage(file, input.depiction, input.allowedMimes, decodeSignal),
        decodeSignal
      )
      if (exhausted()) return { reason: 'budget_exhausted' }
      if (validated && !decodeSignal.aborted) return { photo: validated }
    } catch {
      // A failed or refused download consumes one of the three attempts.
    }
  }
  if (input.excludePreferred && excludedFile && !exhausted()) {
    const decodeSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.ceil(Math.min(DECODE_TIMEOUT_MS, remaining())))
    ])
    try {
      const validated = await waitForPhotoWork(
        () => validatePhotoImage(excludedFile, input.depiction, input.allowedMimes, decodeSignal),
        decodeSignal
      )
      if (validated && !decodeSignal.aborted && !exhausted()) return { photo: validated }
    } catch {
      // Fall through to the failure below.
    }
  }
  return {
    reason: exhausted()
      ? 'budget_exhausted'
      : downloaded
        ? 'all_decodes_failed'
        : excluded
          ? 'no_eligible_candidates'
          : 'all_downloads_failed'
  }
}

/** Compatibility wrapper: undefined means no reliable photo (including timeout). */
export async function selectPhotoCandidate(input: PhotoSelectionInput): Promise<ValidatedPhoto | undefined> {
  const result = await selectPhotoCandidateDetailed(input)
  return 'photo' in result ? result.photo : undefined
}
