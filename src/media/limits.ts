import type { ModelImage } from '../models/types.js'

export type MediaKind = 'image' | 'audio' | 'video' | 'document'

export interface MediaFile {
  data: Buffer
  /** A MIME type such as image/jpeg. */
  contentType: string
  /** Seconds, when the sender's app reported it. */
  durationSeconds?: number
}

export interface MediaLimits {
  maxBytes: number
  maxVideoSeconds: number
  maxAudioSeconds: number
}

export const DEFAULT_MEDIA_LIMITS: Omit<MediaLimits, 'maxVideoSeconds'> = {
  maxBytes: 20_000_000,
  maxAudioSeconds: 600
}

const MIME_KINDS: Record<string, MediaKind> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'image/gif': 'image',
  'image/heic': 'image',
  'audio/ogg': 'audio',
  'audio/mpeg': 'audio',
  'audio/mp4': 'audio',
  'audio/aac': 'audio',
  'audio/wav': 'audio',
  'audio/x-wav': 'audio',
  'audio/opus': 'audio',
  'video/mp4': 'video',
  'video/quicktime': 'video',
  'video/webm': 'video',
  'video/3gpp': 'video',
  'application/pdf': 'document'
}

export function mediaKindOf(contentType: string): MediaKind | undefined {
  const mime = (contentType.split(';', 1)[0] ?? '').trim().toLowerCase()
  return MIME_KINDS[mime]
}

export type MediaLimitFault = 'unsupported type' | 'empty file' | 'too large' | 'too long'

/** The reason a file is not read, or undefined when it may be read. */
export function mediaFault(file: MediaFile, limits: MediaLimits): MediaLimitFault | undefined {
  const kind = mediaKindOf(file.contentType)
  if (kind === undefined) return 'unsupported type'
  if (file.data.byteLength === 0) return 'empty file'
  if (file.data.byteLength > limits.maxBytes) return 'too large'
  if (file.durationSeconds !== undefined) {
    if (kind === 'video' && file.durationSeconds > limits.maxVideoSeconds) return 'too long'
    if (kind === 'audio' && file.durationSeconds > limits.maxAudioSeconds) return 'too long'
  }
  return undefined
}

/** Only the four reply formats are deferred. Other formats stay on the watcher. */
export function nativeImage(
  file: MediaFile,
  limits: MediaLimits
): { image: ModelImage } | { reason: MediaLimitFault } | undefined {
  const fault = mediaFault(file, limits)
  if (fault) return { reason: fault }
  const contentType = file.contentType.split(';', 1)[0]?.trim().toLowerCase()
  const { data } = file
  let matches: boolean
  switch (contentType) {
    case 'image/jpeg':
      matches = data.toString('hex', 0, 3) === 'ffd8ff'
      break
    case 'image/png':
      matches = data.toString('hex', 0, 8) === '89504e470d0a1a0a'
      break
    case 'image/gif':
      matches = ['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6))
      break
    case 'image/webp':
      matches = data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP'
      break
    default:
      return undefined
  }
  return matches ? { image: { contentType, data } } : { reason: 'unsupported type' }
}
