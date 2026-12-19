import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Pack } from '../character/loader.js'
import { STICKER_FILE } from '../character/schema.js'
import { stickerHostPath } from '../character/unavailable.js'
import { readWebpInfo, stickerFault } from '../character/webp.js'
import type { Storage } from '../storage/database.js'
import type { BuiltPrompt, ReplyCleaner, TurnContext } from '../turn/types.js'
import { getChatState, setChatState } from './chat-state.js'
import { pick } from './random.js'

/** One sticker of the mood, never the last one sent in this chat when the mood has another. Undefined when the mood has none. */
export function pickSticker(input: { stickers: string[]; last?: string; random: () => number }): string | undefined {
  if (input.stickers.length === 0) return undefined
  if (input.stickers.length === 1) return input.stickers[0]
  const filtered = input.last !== undefined ? input.stickers.filter((s) => s !== input.last) : input.stickers
  const pool = filtered.length > 0 ? filtered : input.stickers
  return pick(pool, input.random)
}

export interface StickerOptions {
  storage: Storage
  /** gateway.hostDataDir: the data volume's path on the host, where the gateway reads the file. */
  hostDataDir: string
  random?: () => number
  now?: () => Date
}

export function selectReplySticker(input: { context: TurnContext; built: BuiltPrompt }, options: StickerOptions) {
  if (input.context.settings['expressions']?.value === false) return
  const pack = input.context.character
  if (pack.source !== 'data') return
  const moodName = input.built.record.mood
  const mood = moodName ? pack.moods.get(moodName) : undefined
  if (!mood || mood.stickers.length === 0) return
  const key = { chatId: input.context.chat.chatId, characterId: pack.id, key: 'lastSticker' }
  const rawLast = getChatState(options.storage, key)
  const last = typeof rawLast === 'string' ? rawLast : undefined
  if ((options.random ?? Math.random)() >= (mood.stickerOdds ?? 1)) return
  const file = pickSticker({ stickers: mood.stickers, last, random: options.random ?? Math.random })
  if (!file) return
  const mediaPath = stickerHostPath(options.hostDataDir, pack.id, file)
  options.storage.tx((db) => setChatState(db, key, file, options.now ?? (() => new Date())))
  return { stickerId: file, mediaPath }
}

/** Owner legacy native replies read only a currently authorized pack sticker, never a model path. */
export function readReplySticker(pack: Pack, file: string): Buffer | undefined {
  if (
    pack.source !== 'data' ||
    !STICKER_FILE.test(file) ||
    ![...pack.moods.values()].some((mood) => mood.stickers.includes(file))
  )
    return
  const path = resolve(pack.dir, 'stickers', file)
  const limit = 500_000
  let fd: number | undefined
  try {
    if (realpathSync(path) !== path) return
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stats = fstatSync(fd)
    if (!stats.isFile() || stats.size <= 0 || stats.size > limit) return
    const buffer = Buffer.allocUnsafe(limit + 1)
    let offset = 0
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null)
      if (count === 0) break
      offset += count
    }
    if (offset > limit) return
    const data = buffer.subarray(0, offset)
    return stickerFault(readWebpInfo(data)) === undefined ? data : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Wraps a cleaner: after the reply is cleaned, adds the mood's sticker as the last line of the content. */
export function withStickers(cleaner: ReplyCleaner, options: StickerOptions): ReplyCleaner {
  return {
    clean(input) {
      const cleaned = cleaner.clean(input)
      if (cleaned.content.length === 0) return cleaned
      if (cleaned.replacedBy !== undefined) return cleaned
      // A failure notice is one short text: it carries no sticker.
      if (input.context.delivery.kind === 'media_notice') return cleaned
      try {
        const selected = selectReplySticker(input, options)
        if (!selected) return cleaned
        const { mediaPath, stickerId } = selected

        const pdfs = cleaned.content.split('\n').filter((line) => /^MEDIA:.*\.pdf$/.test(line))
        const body = cleaned.content
          .split('\n')
          .filter((line) => !pdfs.includes(line))
          .join('\n')
        return {
          ...cleaned,
          content: [body, `MEDIA:${mediaPath}`, ...pdfs].join('\n'),
          stickerId,
          attachments: [
            ...(cleaned.attachments ?? []).filter((path) => !path.endsWith('.pdf')),
            mediaPath,
            ...(cleaned.attachments ?? []).filter((path) => path.endsWith('.pdf'))
          ]
        }
      } catch (error) {
        const existing = 'warnings' in cleaned && Array.isArray(cleaned.warnings) ? cleaned.warnings : []
        const warned = {
          ...cleaned,
          warnings: [...existing, { kind: 'storage_error' as const, error, handledBy: 'stickers' }]
        }
        return warned
      }
    }
  }
}
