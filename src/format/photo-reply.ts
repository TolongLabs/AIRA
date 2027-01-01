import { BUBBLE_BREAK } from '../gateway/response.js'
import { GATEWAY_CHUNK_LIMIT, splitBubbles } from './bubbles.js'
import { DEFAULT_FOOTER_ICON } from './footer.js'

export type PhotoReplyOutcome =
  'confirmed' | 'unsent' | 'uncertain' | 'clarify' | 'disabled' | 'limited' | 'unavailable'

const notices: Record<string, Record<PhotoReplyOutcome, string>> = {
  en: {
    confirmed: 'Here you go.',
    unsent: "I couldn't send the picture.",
    uncertain: "I'm not sure the picture went through.",
    clarify: 'Who or what would you like to see?',
    disabled: "I can't send a picture here.",
    limited: "I couldn't get a picture in time.",
    unavailable: "I couldn't find a picture to show you."
  },
  ms: {
    confirmed: 'Nah, ini dia.',
    unsent: 'Saya tak dapat hantar gambar itu.',
    uncertain: 'Saya tak pasti gambar itu telah sampai.',
    clarify: 'Nak lihat gambar siapa atau apa?',
    disabled: 'Saya tak boleh hantar gambar di sini.',
    limited: 'Saya tak sempat mencari gambar.',
    unavailable: 'Saya tak jumpa gambar untuk ditunjukkan.'
  },
  zh: {
    confirmed: '给你。',
    unsent: '图片没能发出去。',
    uncertain: '不确定图片有没有发出去。',
    clarify: '你想看谁或什么的照片？',
    disabled: '这里发不了图片。',
    limited: '没来得及找到图片。',
    unavailable: '没找到可以给你看的照片。'
  }
}

const legacyNotices: Record<string, Record<PhotoReplyOutcome, string>> = {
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
// The shared cleaner still accepts old outcome options. Only history uses the old notices.
export function photoNotice(_outcome: PhotoReplyOutcome, _language?: string): undefined {
  return undefined
}

export function photoCountReply(requested: number, delivered: number, language?: string): string {
  switch (language?.split('-')[0]) {
    case 'ms':
      return `Awak minta ${requested === 1 ? 'satu gambar' : 'beberapa gambar'}. Saya hantar ${delivered}.`
    case 'zh':
      return `你要了${requested === 1 ? '一张' : '多张'}照片，我发了${delivered}张。`
    default:
      return `You asked for ${requested === 1 ? 'one photo' : 'multiple photos'}. I sent ${delivered}.`
  }
}

// Keep the delimiters so removing a claim does not remove the next factual clause
// or leave a dangling conjunction after the previous one.
const CLAUSE_SEPARATOR =
  /([.!?。！？\r\n]+[ \t]*|[,;，；][ \t]*(?:(?:and|but|while|so|yet|dan|tetapi|namun)\b[ \t]+|(?:以及|而且|但是|并且|並且))?|:[ \t]+|：[ \t]*|(?<![ \t])[ \t]+(?:and|but|while|so|yet|dan|tetapi|namun)[ \t]+|(?<![ \t])[ \t]+[–—][ \t]+|以及|而且|但是|并且|並且)/giu
const SENTENCE_END = /^[.!?。！？\r\n]/u

const PHOTO_CAPABILITY =
  /^(?:passing (?:photos|pictures|images) (?:along|on)|(?:sending|sharing) (?:photos|pictures|images)) (?:isn['’]t|is not) (?:a thing|something) (?:i|we) can do(?: directly)?(?: here| from here| in this chat| for you)?$/iu
const NEGATIVE_DELIVERY =
  /^(?:i|we)\s+(?:can(?:not|['’]t)|could(?: not|n['’]t)|won['’]t|wasn['’]t able to|am unable to)\s+(find|send|show|attach|get|confirm)\b[^.!?]*\b(?:photo|picture|image|portrait)s?\b.*$/iu

const CAPABILITY_DENIALS = [
  // Generic capability claims, including object-first wording, not ownership or archive facts.
  /^(?:photos|pictures|images|portraits)\s+(?:aren['’]t|are not) something (?:i|we) can (?:just |directly )?(?:hand over|send|share|provide|attach|show)(?: directly)?(?: here| in this chat| to you)?$/iu,
  /^(?:photos|pictures|images|portraits)\s+(?:aren['’]t|are not) mine to (?:hand over|send|share|provide|attach|show)(?: directly)?(?: here| in this chat| to you)?$/iu,
  /^(?:i|we)\s+(?:can(?:not|['’]t)|could(?: not|n['’]t))\s+put\s+(?:pixels|(?:the |a )?(?:photos?|pictures?|images?))\s+(?:in(?:to)? (?:your|this|the) chat|in front of you)$/iu,
  /^(?:the )?(?:actual|real) (?:photo|picture|image|portrait)\s+(?:isn['’]t|is not) something (?:i|we) can put (?:in front of you|in this chat)$/iu,
  /^(?:i|we)(?:\s+(?:can(?:not|['’]t)|could(?: not|n['’]t)|(?:am|are) (?:not able|unable) to|don['’]t have the ability to)|(?:['’]m|['’]re) (?:not able|unable) to)\s+(?:hand over|send|share|provide|attach|show)\s+(?:you )?(?:(?:a|the|actual|real) )?(?:photo|picture|image|portrait)s?(?: directly)?(?: here| in this chat| to you)?$/iu
]

const DELIVERY_CLAUSES = [
  /^(?:which subject (?:should|do) i (?:show|send)|reply with (?:its|the) exact name|no photo prepared|photo preparation result)\b.*$/iu,
  /^(?:there is |there's )?(?:nothing|no (?:photo|picture|image))\s+in (?:the )?sample tray\b.*$/iu,
  // An empty frame alone can describe real photography. Require a reply-local delivery cue.
  /^(?:(?:(?:i(?:['’]ve| have) got|i (?:have|only have)|i(?:['’]m| am) left with)\s+)?(?:just |only )?(?:an )?empty frame|(?:the )?frame(?:['’]s| is) empty|nothing in (?:the )?frame)\s+(?:here|for you|on my (?:end|side)|this time|for (?:now|this one))$/iu,
  // Directions to look up a picture instead of receiving one, not descriptions of image search.
  /^(?:you (?:can|could|should) |you['’]ll have to |try |please |just )?(?:search(?:ing)?(?: for)?|look(?:ing)? (?:up|for))\s+(?:(?:google images|(?:an? )?(?:photo|picture|image|portrait)s?)(?:\s+(?:of|for)\s+.+)?|.+ (?:on|in) google images)(?: online)?(?: yourself)?(?: instead)?$/iu,
  /^(?:try|you (?:can|could|should)) (?:an? image search for .+|google .+\b(?:photos|pictures|images|portraits)(?: instead)?)$/iu,
  /(?:^|\s)\/photo(?:\s|[.,!?;:]|$)/iu,
  // Possessive objects can be delivery claims too. Keep statements with a real destination or historical context.
  /^(?:here(?:['’]s| is)|(?:i|we)(?:['’]ve| have| will)?(?: just)?\s+(?:sent|attached|uploaded|included|send|attach)(?: you)?)\s+(?:his|her|their|its)\s+(?:photo|photograph|picture|image|portrait)s?(?:\s+(?:here|above|below|(?:just )?now|to you|for you))*$/iu,
  // First-person narration of photo tooling is not factual character speech.
  /^(?:i|we)(?:['’]ve| have)?(?: just)?\s+(?:used|ran|called|invoked|use|run|call|invoke)\s+(?:(?:the|an?) )?(?:(?:image|photo|picture)[ -]search tool|(?:image_search|send_photo)(?: tool)?)(?:\s+to\s+(?:find|locate|search for|look up|get|fetch|retrieve|show|send|attach)\s+.+)?$/iu,
  /^(?:my|our)\s+(?:(?:image|photo|picture)[ -]search(?: tool)?|(?:image_search|send_photo)(?: tool)?)\s+(?:is|was|has|had|isn't|wasn't|aren't|doesn't|didn't|failed|stopped|cannot|can't)\b.*$/iu,
  // A photo that went to someone else is a story, not a claim about this reply.
  /^(?:(?:here(?:['’]s| is)|there(?:['’]s| is))\s+(?:the|a|your)\s+(?:photo|picture|image|portrait)|(?:i(?:['’]ve| have| will| just)?|we(?:['’]ve| have)?)\s+(?:sent|attached|uploaded|included|send|attach)\s+(?:you\s+)?(?:the\s+|a\s+|your\s+)?(?:photo|picture|image|portrait)s?(?!\s+to\s+(?:(?:his|her|him|their|them)\b|(?:my|our)\s+(?!(?:[\w-]+\s+){0,2}(?:chats?|dms?|conversation|group|thread|inbox|whatsapp|reply|replies|responses?|answers?|messages?|texts?)\b(?!\s+to\s+(?:his|her|him|their|them|my)\b)))))\b.*$/iu,
  /^(?:我(?:已经|已|刚刚)?(?:发送|发给你|附上)(?:了)?(?:照片|图片)|(?:ini|berikut) gambar(?:nya)?|(?:saya|kami) (?:sudah |telah )?(?:hantar|menghantar|lampirkan) gambar).*$/iu
]
// A passive statement with an agent, historical time or other destination is not
// a bare claim about native delivery in this reply, even across a comma.
const PASSIVE_CLAUSES = [
  /^(?:(?:the|a|your|this|his|her|their|its)\s+)?(?:photo|picture|image|portrait)s?\s+(?:is|has been|was)\s+(?:attached|sent|uploaded)(?:\s+(?:successfully|here|(?:just )?now|above|below|to you|for you))*$/iu,
  /^(?:照片|图片)(?:已经|已)(?:发送|附上)$/u
]
const QUALIFIER =
  /^(?:yesterday|today|earlier|last|previously|then|later|by|in|on|at|for|to|before|after|during|since|according to)\b|^(?:昨天|前天|上次)/iu
const COMMA = /^[,，][ \t]*$/u
// A failed search cannot include a newly made replacement image. Keep the preceding facts and miss.
const SUBSTITUTE_IMAGE = new RegExp(
  "^(?:here(?:['’]s| is)|(?:i|we)(?:['’]ve| have)? (?:made|created|drew|drawn|generated)(?: you)?) (?:an?|the) " +
    '.{0,80}\\b(?:illustration|drawing|sketch|image|picture)\\b(?: of .+|.*(?:instead|for you))?$',
  'iu'
)

function claimsSubstitute(clause: string, separator: string, previous: string): boolean {
  if (SUBSTITUTE_IMAGE.test(clause)) return true
  if (!SUBSTITUTE_IMAGE.test(`I ${clause}`)) return false
  // “Made you a drawing” can omit the speaker. A conjunction alone can also continue a third-person fact.
  if (!separator || SENTENCE_END.test(separator)) return /^\w+ you |\b(?:instead|for you)$/iu.test(clause)
  return /^(?:i|we|no luck)\b/iu.test(previous)
}

type PhotoReplyScope = 'owned' | 'ordinary' | 'not_found' | 'switched_off'

function stripDeliveryClauses(text: string, scope: PhotoReplyScope): string {
  const allowSearchMiss = scope === 'not_found'
  const disabled = scope === 'switched_off'
  const parts = text.split(CLAUSE_SEPARATOR)
  let content = ''
  let separator = ''
  for (let i = 0; i < parts.length; i += 2) {
    const clause = parts[i]!
    const trimmed = clause.trim()
    const next = parts[i + 1] ?? ''
    const qualified =
      (COMMA.test(parts[i - 1] ?? '') && QUALIFIER.test(parts[i - 2]?.trim() ?? '')) ||
      (COMMA.test(next) && QUALIFIER.test(parts[i + 2]?.trim() ?? ''))
    const denied = NEGATIVE_DELIVERY.exec(trimmed)?.[1]?.toLowerCase()
    const explainsOutcome =
      (disabled && denied !== 'find' && denied !== 'confirm') || (allowSearchMiss && denied === 'find')
    const claim =
      (!disabled && scope !== 'ordinary' && PHOTO_CAPABILITY.test(trimmed)) ||
      (allowSearchMiss && claimsSubstitute(trimmed, parts[i - 1] ?? '', parts[i - 2]?.trim() ?? '')) ||
      (denied && !explainsOutcome) ||
      (!disabled && CAPABILITY_DENIALS.some((pattern) => pattern.test(trimmed))) ||
      DELIVERY_CLAUSES.some((pattern) => pattern.test(trimmed)) ||
      (!qualified && PASSIVE_CLAUSES.some((pattern) => pattern.test(trimmed)))
    if (claim) {
      if (!content.trim()) separator = ''
      else if (!SENTENCE_END.test(separator)) separator = next
    } else {
      content += separator + clause
      separator = next
    }
  }
  return content + separator
}

const PHOTO_NOUN = /\b(?:photo(?:graph)?s?|pictures?|pics?|images?|gambar)\b|照片|图片|圖片/iu
const PHOTO_DENIAL = [
  // "photographs don't leave this bench", "no image has come off it"
  /\b(?:photo(?:graph)?s?|pictures?|pics?|images?)\s+(?:\w+\s+){0,2}?(?:don['’]?t|doesn['’]?t|never|won['’]?t)\s+(?:leave|come off|go out)\b/iu,
  /\b(?:not one|no)\s+(?:photo(?:graph)?|picture|pic|image)s?\s+(?:\w+\s+){0,2}?(?:come|came|left|gone)\b/iu
]
const REFUSAL = [
  // "a photograph I can't hand you": a refusal addressed to the member, not a fact about rights or a third party
  /\b(?:can['’]?t|cannot|can not|won['’]?t|unable to)\s+(?:send|hand|give|pass|share|show)\s+(?:(?:it|them|one)\s+)?(?:to\s+)?you\b/iu,
  /\btak\s+(?:boleh|dapat|bole)\s+(?:nak\s+)?(?:hantar|kongsi|bagi|tunjuk)/iu,
  /(?:不能|无法|無法|没办法|沒辦法)(?:发|發|传|傳|给|給)/u
]
/** What may follow a refusal that names no object of its own. */
const NO_OBJECT =
  /^(?:[\s给給你您]|\b(?:here|directly|now|right|today|tonight|in|this|chat|it|one|that|them|dengan|kepada|awak|kau|di|sini)\b)*$/iu

function deniesPhoto(sentence: string, acrossLines: boolean): boolean {
  if (!PHOTO_NOUN.test(sentence)) return false
  if (PHOTO_DENIAL.some((pattern) => pattern.test(sentence))) return true
  return REFUSAL.some((pattern) => {
    const refusal = pattern.exec(sentence)
    if (!refusal || !acrossLines) return refusal !== null
    // On another line, the photo is refused only when the refusal names it, or names nothing else.
    const object = sentence.slice(refusal.index + refusal[0].length).split(/[.!?,;:。！？，；：]/u)[0]!
    return PHOTO_NOUN.test(object) || NO_OBJECT.test(object)
  })
}

/** Drop whole sentences in which the character denies sending, sharing or handing over photos. Other lines stay. */
function withoutPhotoDenials(text: string, acrossLines: boolean): string {
  return text
    .split('\n')
    .flatMap((line) => {
      const sentences = line.split(/(?<=[.!?。！？])(?=\s|$)/u)
      const kept = sentences.filter((sentence) => !deniesPhoto(sentence, acrossLines))
      if (kept.length === sentences.length) return [line]
      const rest = kept.join('')
      return rest.trim() ? [rest] : []
    })
    .join('\n')
}

/** Drop the fixed notices that code itself writes about a photo. */
function withoutNotices(text: string, scope: PhotoReplyScope): string {
  let withoutStatus =
    scope === 'switched_off'
      ? text
      : text.replace(/\bphoto['’]s not happening[^.!?。！？\n]*(?:[.!?。！？][ \t]*(?:\([^\n)]*\))?)?/giu, '')
  for (const group of [...Object.values(legacyNotices), ...Object.values(notices)]) {
    for (const [outcome, notice] of Object.entries(group)) {
      // Generic acknowledgements can be legitimate factual speech, not a status unless in photo history.
      if (outcome === 'confirmed' && !Object.values(legacyNotices).includes(group)) continue
      if (outcome === 'disabled' && scope === 'switched_off') continue
      if (outcome === 'unavailable' && scope === 'not_found') continue
      const escaped = notice.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&')
      withoutStatus = withoutStatus.replace(new RegExp(escaped, 'giu'), '')
    }
  }
  return withoutStatus
}

/** Remove only delivery directives/claims, not ordinary facts about a photo or its subject. */
export function photoFactualText(text: string, scope: PhotoReplyScope = 'owned'): string {
  const factual = text
    .replace(/!\[[^\]\n]*\]\([^\n)]*\)/gu, '')
    .replace(/^\s*MEDIA:.*$/gim, '')
    .replaceAll(BUBBLE_BREAK, '')
  const untouched = new Set(text.split('\n'))
  const kept: string[] = []
  // Even parts are paragraphs, odd parts the blank lines between them.
  const parts = factual.split(/(\n(?:[ \t\r]*\n)+)/)
  for (let i = 2; i < parts.length; i += 2) [parts[i - 2], parts[i]] = joinSplitClaim(parts[i - 2]!, parts[i]!, scope)
  for (let i = 0; i < parts.length; i += 2) {
    const paragraph = cleanParagraph(parts[i]!, scope, untouched)
    if (!paragraph.trim()) continue
    if (kept.length) kept.push(parts[i - 1]!)
    kept.push(paragraph)
  }
  return kept.join('').trim()
}

const showsPhoto = (scope: PhotoReplyScope) => scope === 'owned' || scope === 'not_found'

function withoutClaims(text: string, scope: PhotoReplyScope, acrossLines = false): string {
  const spoken = withoutNotices(text, scope)
  return stripDeliveryClauses(showsPhoto(scope) ? withoutPhotoDenials(spoken, acrossLines) : spoken, scope)
}

/** Remove a claim that starts at the end of one paragraph and ends in the next. Both stay as written otherwise. */
function joinSplitClaim(before: string, after: string, scope: PhotoReplyScope): [string, string] {
  const start = sentencesOf(before).at(-1)!
  const [end = [], ...others] = sentencesOf(after)
  if (!showsPhoto(scope) || !continues(start.at(-1)!, end[0]!)) return [before, after]
  const [first, last] = [joinLines(start), joinLines(end)]
  if (withoutClaims(first, scope) !== first || withoutClaims(last, scope) !== last) return [before, after]
  const joined = joinLines([first, last])
  // A denial is not looked for here: two paragraphs are two thoughts.
  const cleaned = stripDeliveryClauses(withoutNotices(joined, scope), scope).trim()
  if (cleaned === joined.trim()) return [before, after]
  // What is left goes back to the paragraph that it came from.
  let kept = cleaned.length
  while (kept > 0) {
    const rest = cleaned.slice(kept)
    if (/^(?:\s|$)/u.test(rest) && first.trimStart().startsWith(cleaned.slice(0, kept)) && last.endsWith(rest)) break
    kept--
  }
  const withLines = (lines: string[]) => lines.filter(Boolean).join('\n')
  return [
    withLines([...sentencesOf(before).slice(0, -1).flat(), tidyLine(cleaned.slice(0, kept))]),
    withLines([tidyLine(cleaned.slice(kept)), ...others.flat()])
  ]
}

/** Lines stay as written, unless a claim runs over a line break. Only then are the lines that it touches joined. */
function cleanParagraph(paragraph: string, scope: PhotoReplyScope, untouched: Set<string>): string {
  if (!showsPhoto(scope))
    return withoutClaims(paragraph, scope)
      .split('\n')
      .map((line) => (untouched.has(line) ? line : tidyLine(line)))
      .join('\n')

  const lines = sentencesOf(paragraph).flatMap((sentence) => {
    const joined = joinLines(sentence)
    const cleaned = withoutClaims(joined, scope, sentence.length > 1)
    if (cleaned === joined) return sentence
    const rest = tidyLine(cleaned)
    return rest ? [rest] : []
  })
  if (lines.length < 2) return lines.join('')
  const joined = joinLines(lines)
  const cleaned = withoutClaims(joined, scope, true)
  return cleaned === joined ? lines.join('\n') : tidyLine(cleaned)
}

/** A line that starts in lower case, or Chinese that runs on, continues the sentence of the line before it. */
function sentencesOf(paragraph: string): string[][] {
  const sentences: string[][] = []
  for (const line of paragraph.split('\n')) {
    const before = sentences.at(-1)?.at(-1) ?? ''
    if (continues(before, line)) sentences.at(-1)?.push(line)
    else sentences.push([line])
  }
  return sentences
}

function continues(before: string, line: string): boolean {
  const start = before.trimEnd()
  const next = line.trimStart()
  return /^\p{Ll}/u.test(next) ? /[^.!?。！？:：]$/u.test(start) : runsOn(start, next)
}

function runsOn(before: string, next: string): boolean {
  return /\p{Script=Han}$/u.test(before) && /^\p{Script=Han}/u.test(next)
}

function joinLines(lines: string[]): string {
  return lines.reduce((before, line) => {
    const start = before.trimEnd()
    const next = line.trimStart()
    return start + (runsOn(start, next) ? '' : ' ') + next
  })
}

/** Remove what a dropped clause left at the ends of a line. */
function tidyLine(line: string): string {
  return line.replace(/^[ \t,;:]+/u, '').trimEnd()
}

/** Keep the same factual bubbles and footer, with room for the alternate line in the last bubble. */
export function withPhotoNotSentLine(
  content: string,
  line: string,
  footerIcon = DEFAULT_FOOTER_ICON
): { confirmed: string; unsent: string } {
  const separator = `\n${BUBBLE_BREAK}\n`
  const preceding = content.split(separator)
  const last = preceding.pop() ?? ''
  const footerAt = last.lastIndexOf(`\n\n_${footerIcon} `)
  const body = footerAt < 0 ? last : last.slice(0, footerAt)
  const footer = footerAt < 0 ? '' : last.slice(footerAt + 2)
  const reserved = line.length + 2 + (footer ? footer.length + 2 : 0)
  const fitted = splitBubbles(body, { maxChars: GATEWAY_CHUNK_LIMIT, maxBubbles: 1, reserveChars: reserved })
  const text = fitted.bubbles[0] ?? ''
  const confirmed = [...preceding, [text, footer].filter(Boolean).join('\n\n')].join(separator)
  const unsent = [...preceding, [text, line, footer].filter(Boolean).join('\n\n')].join(separator)
  return { confirmed, unsent }
}

/** The stored reply remains immutable; delivery-only wording does not become persona context. */
export function photoHistoryText(text: string): string {
  const factual = photoFactualText(text)
  return Object.values(notices).some((group) => group.confirmed === factual) ? '' : factual
}
