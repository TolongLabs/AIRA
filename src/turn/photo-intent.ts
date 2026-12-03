import type { CommandMatch } from './types.js'

export interface PhotoIntentInput {
  /** Current sanitized authored utterance only; never append selected quotes or intake here. */
  text: string
  /** Supplied by admission, not inferred from the words. Includes group addressing. */
  admitted: boolean
  provenance:
    | 'authored'
    | 'verified-caption'
    | 'quote'
    | 'forwarded'
    | 'transcript'
    | 'summary'
    | 'synthetic'
    | 'external'
    | 'unknown'
  /** The real command router's matches for this text, already permission- and count-filtered. */
  commands: readonly CommandMatch[]
}

export type PhotoIntent =
  | {
      kind: 'positive'
      origin: 'command' | 'natural'
      targetText: string | null
      /** No additional factual clause or admitted command needs a reply. Use for the factual budget reserve. */
      photoOnly: boolean
    }
  | { kind: 'facts-only' }
  | { kind: 'negative'; reason: 'provenance' | 'unaddressed' | 'negated' | 'quoted' | 'non-operative' }
  | { kind: 'ambiguous' }

// The admitted router matches are authoritative for permission, ordering and cap. Use the same token
// boundaries as tools/commands.ts when locating the operative request in the authored utterance.
const COMMAND_TOKEN = /(?:^|[ \t\r\n])\/([A-Za-z][A-Za-z0-9]*)(?=$|\s|[.,!?;:](?=\s|$))/g
const QUOTED = /["`“”„«»「」『』‘]|(?:^|[\s(])['’]|(?:^|\n)\s*>/u
const SCOPED_CANCELLATION =
  /^(?:actually,?\s+)?(?:please\s+)?(?:cancel\s+(?:that|it)|scratch\s+that|forget\s+it|(?:(?:i|i['’]ve)\s+)?changed\s+my\s+mind)(?:,?\s+please)?[.!。！]*$/iu
const NEGATED = [
  /\b(?:no\s+(?:photos?|pics?|pictures?|images?|portraits?|need|thanks)|do\s+not|don['’]?t|never|not\s+(?:send|show|need|want|now|yet|a\s+photo))\b/iu,
  /\b(?:without|skip)\s+(?:a\s+|the\s+)?(?:photos?|pictures?|images?|portraits?)\b/iu,
  /\bwithout\s+(?:sending|showing|attaching)\b/iu,
  /\b(?:(?:text|facts?|words?|description)\s+only|only\s+(?:text|facts?|words?)|changed my mind|cancel (?:that|it)|scratch that|forget it)\b/iu,
  /\b(?:jangan|tak\s+(?:nak|mahu|perlu|payah|usah)|tidak\s+(?:mahu|perlu|usah))\b|不要|不用|不需要|不必|别|別|不想|无需|無需/iu
]
const NON_OPERATIVE =
  /\b(?:if|unless|suppose|hypothetical(?:ly)?|pretend|example|e\.g\.|said|says|asked|quote|quoted|command|translation|translate|repeat|how to|how do i|(?:once|after) you|when you (?:find|know)|kalau|jika|contoh|katanya)\b|如果|假如|要是|例如|比如|他说|她说|他說|她說|引用|命令|翻译|翻譯/iu
const VISUAL_CUE =
  /\b(?:photos?|photographs?|pictures?|pics?|images?|portraits?|look(?:s)?\s+like|gambar|foto|imej|rupa)\b|照片|相片|图片|圖片|图像|圖像|长什么样|長什麼樣/iu
const FACTUAL =
  /^(?:where|when|who|which|what|why|how|did|does|do|is|was|were|are|has|have|describe|explain|tell me|siapa|apa|bila|di mana|berapa|kenapa|bagaimana)\b|(?:吗|嗎|呢|几|幾|什么|什麼|哪里|哪裡|多少)$/iu
const FACTUAL_VISUAL = /^(?:describe\b|what (?:do|does|did) .+ look like$|who (?:took|shot|captured)\b|how many\b)/iu
const COURTESY = /^(?:hey|hi|hello|please|thanks|thank you|tolong|terima kasih|你好|谢谢|謝謝)$/iu
const COMMAND_PREFIX = /^(?:(?:hey|hi)\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?(?:please\s*)?$/iu

// Match a bounded set of whole request clauses, not mentions of image-related words.
const REQUESTS = [
  /^(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?(?:send|show|find|get|give|look\s+for)\s+(?:(?:me|us)\s+)?(?:a\s+|the\s+)?(?:photo|photograph|picture|pic|image|portrait)(?:\s+(?:of|showing)\s+(.+?))?(?:\s+please)?$/iu,
  /^(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?(?:send|show|find|get|give|look\s+for)\s+(?:(?:me|us)\s+)?(?:a|an|the)\s+(.+?)\s+(?:photo|photograph|picture|pic|image|portrait)(?:\s+please)?$/iu,
  /^(?:a\s+)?(?:photo|photograph|picture|pic|image|portrait)\s+of\s+(.+?)\s+please$/iu,
  /^(?:(?:can|could|would)\s+(?:you|u)\s+)?show\s+(?:me|us)\s+what\s+(?:they|he|she|it)\s+look[s]?\s+like(?:\s+please)?$/iu,
  /^(?:(?:can|could|would)\s+(?:you|u)\s+)?show\s+(?:me|us)\s+what\s+(.+?)\s+looks?\s+like(?:\s+please)?$/iu,
  /^(?:boleh\s+|tolong\s+)(?:awak\s+|you\s+)?(?:tunjuk(?:kan)?|hantar|kirim|bagi|kongsi)\s+(?:saya\s+|me\s+)?(?:gambar|foto|imej|photo|picture)(?:\s+(.+?))?$/iu,
  /^(?:可以|能不能|能|请|請)?(?:给我|給我|发我|發我)?(?:看看|看一下|发送|發送|发|發|给|給)(?:我)?(?:一[张張幅])?(.+?)(?:的)?(?:照片|相片|图片|圖片)(?:吗|嗎|吧)?$/u
]

function clauses(text: string): string[] {
  return text
    .split(
      /[!?。！？;；\n,，]|\.(?=\s|$)|\band\s+(?=(?:(?:can|could|would)\s+(?:you|u)|send|show|find|get|give|look\s+for|tell me|describe|explain|where|when|who|what)\b)/iu
    )
    .map((clause, index) => {
      const normalized = clause.trim().replace(/^(?:and|also|dan)\s+/iu, '')
      return index === 0 ? normalized.replace(/^(?:hey|hi|hello|yo)\s+/iu, '') : normalized
    })
    .filter(Boolean)
}

function visualCue(text: string): boolean {
  return /\/photo\b/iu.test(text) || VISUAL_CUE.test(text.replace(/\bphoto finish\b/giu, ''))
}

function factOrCourtesy(clause: string): boolean {
  return COURTESY.test(clause) || FACTUAL_VISUAL.test(clause) || (FACTUAL.test(clause) && !visualCue(clause))
}

/** Only a single preceding standalone location question can pin an explicit same-utterance antecedent.
 * A generic or open reference continues through the existing prior-dialogue resolver.
 */
function currentLocationTarget(text: string, parts: readonly string[], target: string | null): string | null | false {
  if (target?.toLowerCase() !== 'it') return target
  const meaningful = parts.filter((part) => !COURTESY.test(part))
  if (meaningful.length !== 2) return target
  const question = meaningful[0]!
  const match = /^where\s+is\s+(.+)$/iu.exec(question)
  const at = text.indexOf(question)
  if (
    !match ||
    at < 0 ||
    !text
      .slice(at + question.length)
      .trimStart()
      .startsWith('?')
  )
    return target
  const candidate = match[1]!.trim()
  if (/\b(?:and|or|either|versus|vs|between|near|relative to|in relation to|next to)\b|[&/;:]/iu.test(candidate))
    return false
  // Keep common nouns and unresolved roles on the prior-reference path, rather than binding a generic label.
  return /\p{Lu}\p{Ll}+/u.test(candidate.replace(/^(?:a|an|the)\s+/iu, '')) ? candidate : target
}

function commandIntent(text: string, commands: readonly CommandMatch[]): PhotoIntent | undefined {
  const tokens = [...text.matchAll(COMMAND_TOKEN)]
  const photos = tokens.filter((token) => token[1]?.toLowerCase() === 'photo')
  if (photos.length === 0) return undefined
  const photo = commands.find(
    (match) => match.name === 'photo' && match.tool === 'send_photo' && match.kind === 'skill'
  )
  if (photos.length !== 1 || !photo) return { kind: 'ambiguous' }

  // Locate the exact router-selected token and bound its argument to the next admitted command.
  const routed = []
  let cursor = 0
  for (const command of commands) {
    const index = tokens.findIndex((token, i) => i >= cursor && token[1]?.toLowerCase() === command.name)
    const token = tokens[index]
    if (!token) return { kind: 'ambiguous' }
    cursor = index + 1
    routed.push({
      command,
      start: token.index + token[0].indexOf('/'),
      end: token.index + token[0].length
    })
  }
  for (const [index, token] of routed.entries()) {
    if (text.slice(token.end, routed[index + 1]?.start).trim() !== token.command.rest) return { kind: 'ambiguous' }
  }
  const prefix = text.slice(0, routed[0]?.start)
  const parts = clauses(prefix)
  const separated = /[.!?。！？;；,，\n]\s*$|\band\s+$/iu.test(prefix)
  const last = separated ? '' : (parts.pop() ?? '')
  if (!COMMAND_PREFIX.test(last ? last + ' ' : '') || !parts.every(factOrCourtesy)) return { kind: 'ambiguous' }
  return {
    kind: 'positive',
    origin: 'command',
    targetText: photo.rest || null,
    photoOnly: commands.length === 1 && parts.every((clause) => COURTESY.test(clause))
  }
}

/** Positive evidence permits subject resolution only. targetText is a referring phrase, not a grounded entity. */
export function classifyPhotoIntent(input: PhotoIntentInput): PhotoIntent {
  if (!input.admitted) return { kind: 'negative', reason: 'unaddressed' }
  if (input.provenance !== 'authored' && input.provenance !== 'verified-caption')
    return { kind: 'negative', reason: 'provenance' }

  const text = input.text.trim()
  // A standalone retraction can refer to a pending photo without naming it. The caller owns that scope check.
  if (SCOPED_CANCELLATION.test(text)) return { kind: 'negative', reason: 'negated' }
  if (!visualCue(text)) return { kind: 'facts-only' }
  if (NEGATED.some((pattern) => pattern.test(text))) return { kind: 'negative', reason: 'negated' }
  if (QUOTED.test(text)) return { kind: 'negative', reason: 'quoted' }
  if (NON_OPERATIVE.test(text) || text.includes('@')) return { kind: 'negative', reason: 'non-operative' }

  const command = commandIntent(text, input.commands)
  if (command) return command

  const parts = clauses(text)
  const targets: (string | null)[] = []
  let otherClause = false
  let photoOnly = input.commands.length === 0
  for (const clause of parts) {
    const request = REQUESTS.map((pattern) => pattern.exec(clause)).find(Boolean)
    if (request && !/\b(?:but|however|instead|rather than|and then)\b|但是|不过|不過/iu.test(request[1] ?? ''))
      targets.push(request[1]?.trim() || null)
    else if (!factOrCourtesy(clause)) otherClause = true
    else if (!COURTESY.test(clause)) photoOnly = false
  }
  if (targets.length === 1 && !otherClause) {
    const target = currentLocationTarget(text, parts, targets[0] ?? null)
    if (target === false) return { kind: 'ambiguous' }
    return { kind: 'positive', origin: 'natural', targetText: target, photoOnly }
  }
  if (targets.length > 0 || otherClause) return { kind: 'ambiguous' }
  return { kind: 'facts-only' }
}
