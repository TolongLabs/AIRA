import type { PhotoDepiction } from './photo-subject.js'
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
      origin: 'natural'
      targetText: string | null
      depiction?: PhotoDepiction
      /** No additional factual clause or admitted command needs a reply. Use for the factual budget reserve. */
      photoOnly: boolean
    }
  | { kind: 'facts-only' }
  | { kind: 'negative'; reason: 'provenance' | 'unaddressed' | 'negated' | 'quoted' | 'non-operative' }
  | { kind: 'ambiguous' }

// Retired syntax is never affirmative evidence, even if an old caller still supplies a router match.
const RETIRED_PHOTO = /(?:^|\s)\/photo(?=$|\s|[.,!?;:](?=\s|$))/iu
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
const FACTUAL_VISUAL =
  /^(?:describe\b|(?:what|how|does|do|did|is|are|was|were)\b.+\blooks?\s+like(?:\b.*)?$|who (?:took|shot|captured)\b|how many\b)/iu
// An appearance question explicitly asks to see the subject; comparisons do not.
const APPEARANCE = /^(?:what|how)\s+(?:does|do|did)\s+(.+?)\s+looks?\s+like(?:\s+(from\s+.+))?$/iu
const AERIAL = /^(?:from\s+(?:a\s+)?(?:bird(?:['’]s)?[- ]eye(?:['’]s)?(?:[- ]view)?|above|the air)|aerial(?: view)?)$/iu
const NON_PUBLIC_APPEARANCE =
  /^(?:i|me|you|we|us|my|your|our)\b|^(?:(?:the|this|that)\s+)?(?:photos?|pictures?|pics?|images?|portraits?|weather|forecast|schedule|plan|future|outlook)$/iu
const BARE_SHOW = /^(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?show\s+(?:me|us)(?:\s+please)?$/iu
const COURTESY = /^(?:hey|hi|hello|please|thanks|thank you|tolong|terima kasih|你好|谢谢|謝謝)$/iu

// Match a bounded set of whole request clauses, not mentions of image-related words.
const REQUESTS = [
  /^(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?(?:send|show|find|get|give|fetch|share|attach|look\s+for)\s+(?:(?:me|us)\s+)?(?:(?:a|an|the|some|few|a few|one|any)\s+)?(?:full[- ]body\s+)?(?:photos?|photographs?|pictures?|pics?|images?|portraits?)(?:\s+(?:of|showing)\s+(.+?))?(?:\s+please)?$/iu,
  /^(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?(?:send|show|find|get|give|fetch|share|attach|look\s+for)\s+(?:(?:me|us)\s+)?(?:a|an|the)\s+(.+?)\s+(?:photos?|photographs?|pictures?|pics?|images?|portraits?)(?:\s+please)?$/iu,
  /^(?:a\s+)?(?:photo|photograph|picture|pic|image|portrait)\s+of\s+(.+?)\s+please$/iu,
  /^(?:(?:can|could|may)\s+i\s+see|i\s+(?:want|would like)\s+to\s+see)\s+(?:(?:a|an|the|some|few|a few)\s+)?(?:photos?|photographs?|pictures?|pics?|images?|portraits?)\s+(?:of|showing)\s+(.+?)(?:\s+please)?$/iu,
  /^(?:(?:can|could|would)\s+(?:you|u)\s+)?show\s+(?:me|us)\s+what\s+(?:they|he|she|it)\s+look[s]?\s+like(?:\s+please)?$/iu,
  /^(?:(?:can|could|would)\s+(?:you|u)\s+)?show\s+(?:me|us)\s+what\s+(.+?)\s+looks?\s+like(?:\s+please)?$/iu,
  /^(?:boleh\s+|tolong\s+)(?:awak\s+|you\s+)?(?:tunjuk(?:kan)?|hantar|kirim|bagi|kongsi)\s+(?:saya\s+|me\s+)?(?:gambar|foto|imej|photo|picture)(?:\s+(.+?))?$/iu,
  /^(?:可以|能不能|能|请|請)?(?:给我|給我|发我|發我)?(?:看看|看一下|发送|發送|发|發|给|給)(?:我)?(?:一[张張幅])?(.+?)(?:的)?(?:照片|相片|图片|圖片)(?:吗|嗎|吧)?$/u
]

function clauses(text: string): string[] {
  return text
    .split(
      /[!?。！？;；\n,，]|\.(?=\s|$)|\band\s+(?=(?:(?:can|could|would)\s+(?:you|u)|send|show|find|get|give|fetch|share|attach|look\s+for|tell me|describe|explain|where|when|who|what)\b)/iu
    )
    .map((clause, index) => {
      const normalized = clause
        .trim()
        .replace(/^(?:and|also|dan)\s+/iu, '')
        .replace(/^then\s+(?=what about\b)/iu, '')
      return index === 0 ? normalized.replace(/^(?:hey|hi|hello|yo)\s+/iu, '') : normalized
    })
    .filter(Boolean)
}

function visualCue(text: string): boolean {
  return VISUAL_CUE.test(text.replace(/\bphoto finish\b/giu, ''))
}

function factOrCourtesy(clause: string): boolean {
  return COURTESY.test(clause) || FACTUAL_VISUAL.test(clause) || (FACTUAL.test(clause) && !visualCue(clause))
}

const OPEN_PRONOUN = /^(?:it|him|her|them|he|she|they)$/iu
const ALTERNATIVES = /\b(?:or|either|versus|vs|between|whichever)\b|[/]/iu

/** A direct request can refer to one named antecedent in its preceding separate question. */
function currentQuestionTarget(text: string, parts: readonly string[], target: string | null): string | null | false {
  if (target && !OPEN_PRONOUN.test(target)) return ALTERNATIVES.test(target) ? false : target
  const meaningful = parts.filter((part) => !COURTESY.test(part))
  if (meaningful.length !== 2) return target
  const question = meaningful[0]!
  const match = /^(where|who|what)\s+(?:is|about)\s+(.+)$/iu.exec(question)
  const at = text.toLowerCase().indexOf(question.toLowerCase())
  if (
    !match ||
    at < 0 ||
    !text
      .slice(at + question.length)
      .trimStart()
      .startsWith('?')
  )
    return target
  const candidate = match[2]!.trim()
  if (ALTERNATIVES.test(candidate) || /\b(?:and|near|relative to|in relation to|next to)\b|[&;:]/iu.test(candidate))
    return false
  // A person question uses a human pronoun; a location/object question uses it. Omitted targets work for both.
  if (target && (match[1]!.toLowerCase() === 'who' ? /^it$/iu.test(target) : !/^it$/iu.test(target))) return false
  if (/^what\s+about\s+/iu.test(question) && /^the\s+\p{Lu}/u.test(candidate)) return candidate.replace(/^the\s+/u, '')
  return /\p{Lu}\p{Ll}+/u.test(candidate.replace(/^(?:a|an|the)\s+/iu, '')) || /^(?:a|an)\s+\p{L}+/iu.test(candidate)
    ? candidate
    : target
}

/** Persona-only projection; the authoritative utterance remains unchanged in storage/consent checks. */
export function photoFactualQuestion(text: string): string {
  return clauses(text)
    .filter(
      (clause) => !COURTESY.test(clause) && !BARE_SHOW.test(clause) && (factOrCourtesy(clause) || !visualCue(clause))
    )
    .join('\n')
}

/** Positive evidence permits subject resolution only. targetText is a referring phrase, not a grounded entity. */
export function classifyPhotoIntent(input: PhotoIntentInput): PhotoIntent {
  if (!input.admitted) return { kind: 'negative', reason: 'unaddressed' }
  if (input.provenance !== 'authored' && input.provenance !== 'verified-caption')
    return { kind: 'negative', reason: 'provenance' }

  const text = input.text.trim()
  // A standalone retraction can refer to a pending photo without naming it. The caller owns that scope check.
  if (SCOPED_CANCELLATION.test(text)) return { kind: 'negative', reason: 'negated' }
  if (RETIRED_PHOTO.test(text)) return { kind: 'negative', reason: 'non-operative' }
  if (!visualCue(text)) return { kind: 'facts-only' }
  if (NEGATED.some((pattern) => pattern.test(text))) return { kind: 'negative', reason: 'negated' }
  if (QUOTED.test(text)) return { kind: 'negative', reason: 'quoted' }
  if (NON_OPERATIVE.test(text) || text.includes('@')) return { kind: 'negative', reason: 'non-operative' }

  const parts = clauses(text)
  const targets: (string | null)[] = []
  let otherClause = false
  let depiction: PhotoDepiction | undefined
  let photoOnly = input.commands.length === 0
  const appearance = parts.map((clause) => APPEARANCE.exec(clause))
  for (const [index, clause] of parts.entries()) {
    const view = appearance[index]
    if (
      view &&
      !NON_PUBLIC_APPEARANCE.test(view[1]!) &&
      !/\b(?:compared|compare|versus|vs|and|or|but)\b/iu.test(view[1]!) &&
      (!view[2] || AERIAL.test(view[2]))
    ) {
      targets.push(view[1]!.trim())
      if (view[2]) depiction = 'aerial'
      photoOnly = false
      continue
    }
    // A bare show-me after one explicit appearance clause reiterates the same request.
    if (BARE_SHOW.test(clause) && index > 0 && appearance[index - 1] && targets.length === 1) continue
    const request = REQUESTS.map((pattern) => pattern.exec(clause)).find(Boolean)
    if (request && !/\b(?:but|however|instead|rather than|and then)\b|但是|不过|不過/iu.test(request[1] ?? '')) {
      targets.push(request[1]?.trim() || null)
      if (/\bfull[- ]body\b/iu.test(clause)) depiction = 'full-body'
      else if (/\bportraits?\b/iu.test(clause)) depiction = 'portrait'
    } else if (!factOrCourtesy(clause)) otherClause = true
    else if (!COURTESY.test(clause)) photoOnly = false
  }
  if (targets.length === 1 && !otherClause) {
    const target = currentQuestionTarget(text, parts, targets[0] ?? null)
    if (target === false) return { kind: 'ambiguous' }
    return { kind: 'positive', origin: 'natural', targetText: target, photoOnly, ...(depiction ? { depiction } : {}) }
  }
  if (targets.length > 0 || otherClause) return { kind: 'ambiguous' }
  return { kind: 'facts-only' }
}
