import { BUBBLE_BREAK } from '../gateway/response.js'
import type { CleanedReply } from '../turn/types.js'
import { GATEWAY_CHUNK_LIMIT } from './bubbles.js'

export type PhotoReplyOutcome =
  'confirmed' | 'unsent' | 'uncertain' | 'clarify' | 'disabled' | 'limited' | 'unavailable'

const notices: Record<string, Record<PhotoReplyOutcome, string>> = {
  en: {
    confirmed: 'The photo is attached.',
    unsent: "I couldn't send the photo.",
    uncertain: "I couldn't confirm whether the photo went through.",
    clarify: 'Which subject should I show? Reply with its exact name or use /photo.',
    disabled: 'Web photos are turned off here.',
    limited: 'I could answer the question, but there was not enough time or tool allowance for a photo.',
    unavailable: "I couldn't find a reliable photo."
  },
  ms: {
    confirmed: 'Gambar telah dihantar.',
    unsent: 'Saya tidak dapat menghantar gambar.',
    uncertain: 'Saya tidak dapat memastikan sama ada gambar itu telah dihantar.',
    clarify: 'Subjek yang mana? Balas dengan nama tepat atau gunakan /photo.',
    disabled: 'Penghantaran gambar web dimatikan di sini.',
    limited: 'Saya tidak sempat menyediakan gambar.',
    unavailable: 'Saya tidak dapat mencari gambar yang sepadan.'
  },
  zh: {
    confirmed: '照片已发送。',
    unsent: '未能发送照片。',
    uncertain: '无法确认照片是否已发送。',
    clarify: '想看哪个对象？请回复准确名称，或使用 /photo。',
    disabled: '此聊天已关闭网页照片发送。',
    limited: '时间或工具额度不足，未能准备照片。',
    unavailable: '未找到可靠的照片。'
  }
}

export function photoNoticeLanguage(configured: unknown, authored: string | undefined): string | undefined {
  if (typeof configured === 'string' && configured !== 'auto') return configured
  if (authored && /\p{Script=Han}/u.test(authored)) return 'zh'
  if (authored && /\b(?:boleh|tolong|gambar|tunjuk|hantar|pemandu|jangan)\b/iu.test(authored)) return 'ms'
  return 'en'
}
export function photoNotice(outcome: PhotoReplyOutcome, language?: string): string {
  return (notices[language?.split('-')[0] ?? 'en'] ?? notices.en)![outcome]
}

/** Remove only delivery directives/claims, not ordinary facts about a photo or its subject. */
export function photoFactualText(text: string): string {
  return text
    .replace(/!\[[^\]\n]*\]\([^\n)]*\)/gu, '')
    .replace(/^\s*MEDIA:.*$/gim, '')
    .replace(
      /\b(?:(?:here(?:'s| is)|there(?:'s| is))\s+(?:the|a|your)\s+(?:photo|picture|image|portrait)|(?:i(?:'ve| have| will| just)?|we(?:'ve| have)?)\s+(?:sent|attached|uploaded|included|send|attach)\s+(?:you\s+)?(?:the\s+|a\s+|your\s+)?(?:photo|picture|image|portrait)s?\b|(?:photo|picture|image|portrait)\s+(?:is|has been|was)\s+(?:attached|sent|uploaded))[^.!?\n]*[.!?]?/giu,
      ''
    )
    .replace(
      /(?:我(?:已经|已|刚刚)?(?:发送|发给你|附上)(?:了)?(?:照片|图片)|(?:照片|图片)(?:已经|已)(?:发送|附上)|(?:ini|berikut) gambar(?:nya)?|(?:saya|kami) (?:sudah |telah )?(?:hantar|menghantar|lampirkan) gambar)[^。.!?！\n]*[。.!?！]?/giu,
      ''
    )
    .replaceAll(BUBBLE_BREAK, '')
    .replace(/^[ \t,;:]+|[ \t]+$/gm, '')
    .trim()
}

/** Reuse the one short-link expansion in other sealed variants only when their hard cap still permits it. */
export function sharePhotoFooterLinks(reply: CleanedReply, resolved: CleanedReply, expanded: string): string {
  const source = reply.footerSources
  const base = resolved.footerSources
  if (
    !source ||
    !base ||
    JSON.stringify(source.urls) !== JSON.stringify(base.urls) ||
    source.line !== base.line ||
    expanded === resolved.content
  )
    return reply.content
  const prefix = resolved.content.slice(0, resolved.content.lastIndexOf(base.line))
  if (!expanded.startsWith(prefix)) return reply.content
  const replacement = expanded.slice(prefix.length)
  const at = reply.content.lastIndexOf(source.line)
  if (at < 0 || at + source.line.length !== reply.content.length) return reply.content
  const content = reply.content.slice(0, at) + replacement
  return content.split(`\n${BUBBLE_BREAK}\n`).every((b) => b.length < GATEWAY_CHUNK_LIMIT) ? content : reply.content
}
