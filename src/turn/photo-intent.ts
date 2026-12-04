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
const QUOTED_TITLE = /["“「『«]([^"”」』»\r\n]+)["”」』»]/gu
const SHOW_CUE =
  /\b(?:show(?:\s+(?:me|us))?|(?:can|could|may)\s+i\s+see|(?:let me|i want to)\s+see|tunjuk(?:kan)?|lihatkan|perlihatkan|nak tengok|boleh tengok)\b|给我看看|給我看看|看看|看一下|让我看|讓我看|展示|看[^。！？\n]{0,30}(?:什么样子|什麼樣子)/iu
// A noun phrase asking for examples is visual only when it names a tangible depiction/product.
const PHYSICAL_EXAMPLES =
  /^(?:(?:please[, ]+)?(?:(?:some|any|a few|few|several|more|two|three|\d+)\s+)?(?:examples|variants|versions)\s+of\s+.+\b(?:figurines?|figures?|plush(?:ies?| toys?)?|toys?|dolls?|model cars?|replicas?|statues?|keychains?|products?|photos?|pictures?|images?)\b|(?:(?:tolong|boleh)\s+)?(?:beberapa|dua|tiga)?\s*(?:contoh|varian)\s+.*\b(?:model kereta|boneka|patung|mainan|gambar|foto)\b|(?:请|請)?(?:给我|給我|来|來)?(?:几|幾|一|两|兩|二|三|一些)(?:个|個|款|种|種|张|張).*(?:毛绒玩具|毛絨玩具|公仔|玩偶|手办|手辦|模型|照片|图片|圖片).*(?:例子|示例|款式|样式|樣式))/iu
const EXAMPLE_LABEL = /(?:^|[.!?。！？;；,，\n]\s*)(?:example|contoh)\s*[:：]/iu
const PRIVATE_VISUAL =
  /\b(?:show|send|find|get|share|see)\b[^.!?。！？]*?\b(?:my|your|our)\s+(?!way\b)|\b(?:photos?|photographs?|images?|pictures?|pics?|portraits?)\s+(?:of|showing)\s+(?:my|our|your)\b|\b(?:show|see)\s+(?:me\s+|us\s+)?(?:yourself|myself|ourselves|what (?:i|you|we) (?:look|looks) like)\b|\b(?:show|see)\b[^.!?。！？]*?\b(?:what|how)\s+(?:the\s+)?(?:weather|forecast|schedule|plan|future|outlook)\b/iu
const COMPARISON = /\b(?:look(?:s)?|appearance)\b[^.!?。！？]*\b(?:compared|compare|versus|vs)\b/iu
const MULTILINGUAL_PRIVATE =
  /(?:\b(?:rupa|gambar|foto|tunjuk(?:kan)?|lihat|tengok)\b[^.!?。！？]*\b(?:saya|awak|anda|kamu|kami|kita|milik saya|milik awak)\b|(?:看|发|發|给|給|照片|图片|圖片)[^。！？\n]*(?:你的|我的|我们的|我們的|你自己|我自己)|(?:看|看看)(?:你|我)(?:是|长|長)什么样|(?:看|看看)(?:你|我)(?:是|长|長)什麼樣)/iu
function multilingualPrivate(text: string): boolean {
  // In a delivery construction, "tunjuk saya gambar X" names the recipient, not the depicted subject.
  const withoutRecipient = text.replace(
    /\b(tunjuk(?:kan)?|lihatkan|hantar|kirim|bagi|kongsi)\s+saya(?=\s+(?:(?:satu|dua|tiga|beberapa)\s+)?(?:gambar|foto|imej|photo|picture)\b)/giu,
    '$1'
  )
  return MULTILINGUAL_PRIVATE.test(withoutRecipient)
}
const SHOW_FACTS =
  /\bshow\s+(?:(?:me|us)\s+)?(?:what happened|how to|how\s+(?![^.!?;]*\blooks?\s+like\b)[^.!?;]+|(?:the\s+)?(?:prices?|results?|scores?|statistics|stats|numbers?|calculations?|steps?|proof|schedule|forecast|weather|facts?|reason|answer))\b|\b(?:tunjuk(?:kan)?|lihatkan)\s+(?:saya\s+)?(?:keputusan|skor|harga|cara|langkah|statistik)\b|(?:给我看看|給我看看|看看|展示|看一下)\s*(?:比分|结果|結果|价格|價格|数据|數據|步骤|步驟|怎么做|怎麼做)/iu

function unquotedText(text: string): string {
  return text.replace(QUOTED_TITLE, ' ')
}

function quotedCommand(text: string): boolean {
  if (!unquotedText(text).trim() && QUOTED.test(text)) return true
  return (
    QUOTED.test(unquotedText(text)) ||
    [...text.matchAll(QUOTED_TITLE)].some(
      (match) =>
        SHOW_CUE.test(match[1]!) ||
        isEllipticalPhotoRequest(match[1]!) ||
        REQUESTS.some((pattern) => pattern.test(match[1]!.replace(/[.!?。！？]+$/u, ''))) ||
        (/\b(?:send|show|find|get|give|fetch|share|attach|look for)\b/iu.test(match[1]!) && VISUAL_CUE.test(match[1]!))
    )
  )
}
const SCOPED_CANCELLATION =
  /^(?:actually,?\s+)?(?:please\s+)?(?:cancel\s+(?:that|it)|scratch\s+that|forget\s+it|(?:(?:i|i['’]ve)\s+)?changed\s+my\s+mind)(?:,?\s+please)?[.!。！]*$/iu
const NEGATED = [
  /\b(?:no\s+(?:photos?|pics?|pictures?|images?|portraits?|need|thanks)|do\s+not|don['’]?t|never|not\s+(?:send|show|need|want|now|yet|a\s+photo))\b/iu,
  /\b(?:without|skip)\s+(?:a\s+|the\s+)?(?:photos?|pictures?|images?|portraits?)\b/iu,
  /\bwithout\s+(?:sending|showing|attaching)\b/iu,
  /\b(?:(?:text|facts?|words?|description)\s+only|only\s+(?:text|facts?|words?)|changed my mind|cancel (?:that|it)|scratch that|forget it)\b/iu,
  /\b(?:jangan|tak\s+(?:nak|mahu|perlu|payah|usah)|tidak\s+(?:mahu|perlu|usah))\b|不要|不用|不需要|不必|别|別|不想|无需|無需/iu
]
const REPORT = /\b(?:said|says|asked|katanya|remember|recall)\b|他说|她说|他說|她說/iu
const NON_OPERATIVE =
  /\b(?:if|unless|suppose|hypothetical(?:ly)?|pretend|quote|quoted|command|translation|translate|repeat|how to|how do i|(?:when|once|after|before) you|kalau|jika)\b|\be\.g\.|如果|假如|要是|例如|比如|引用|命令|翻译|翻譯/iu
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
// Projection only: a bare personal object is visual, but its possessive plus a factual noun is not.
const PERSON_SHOW =
  /^(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+(?:please\s+)?)?show\s+(?:me|us)\s+(?:him|her)(?:\s+please)?$/iu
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
      /[!?。！？;；\n,，]|\.(?=\s|$)|\band\s+(?=(?:(?:can|could|would)\s+(?:you|u)|send|show|find|get|give|fetch|share|attach|look\s+for|tell me|describe|explain|where|when|who|what|why|how)\b)/iu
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

/** A whole affirmative referring image request, not a subject or delivery grant. */
export function isEllipticalPhotoRequest(text: string): boolean {
  const input = text
    .trim()
    .replace(/[.!?。！？]+$/u, '')
    .trim()
  const english = input.replace(/^(?:yes|yeah|ofc|of course|please)[, ]+|[, ]+(?:ofc|of course|please)$/giu, '')
  if (english !== input && /^(?:his|her|its|their)\s+(?:photos?|photographs?|pics?|pictures?|images?)$/iu.test(english))
    return true
  const demonstrative = input.replace(/^(?:(?:please[, ]+)?just|please)[, ]+|[, ]+please$/giu, '')
  if (
    demonstrative !== input &&
    /^(?:one\s+picture|(?:two|three|some)\s+pictures)\s+of\s+(?:this|that)\s+one$/iu.test(demonstrative)
  )
    return true
  const malay = input.replace(/^(?:ya|mestilah|tolong)[, ]+|[, ]+(?:lah|mestilah|tolong|ofc)$/giu, '')
  if (malay !== input && /^(?:gambar|foto|imej)\s+dia$/iu.test(malay)) return true
  const chinese = input.replace(/^(?:当然|當然)(?:是)?[，, ]*|^(?:就是)|[啊呀啦吧]$/gu, '')
  return chinese !== input && /^(?:他|她|它)(?:们|們)?的(?:照片|相片|图片|圖片|图像|圖像)$/u.test(chinese)
}

/** Provisional item cue only. Require separately verified selected visual context before interpreting as a photo request. */
export function isContextualPhotoItemCue(text: string): boolean {
  const input = text
    .trim()
    .replace(/[.!?。！？]+$/u, '')
    .trim()
  const item = input.replace(/^(?:and|also|please)[, ]+|[, ]+please$/giu, '')
  return (
    item !== input &&
    /^(?:a couple|a few|one|two|three|[1-3])\s+of\s+(?:his|her|its|their)\s+(?:plush toys|plushies|figurines|action figures|model cars|dolls)$/iu.test(
      item
    )
  )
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
export function photoFactualQuestion(text: string, ownedClarification = false): string {
  if (isEllipticalPhotoRequest(text) || (ownedClarification && isDeicticPhotoSelection(text))) return ''
  // Keep the correction lead attached to its directive only while projecting
  // a clarification; the stored authored request is unchanged.
  const projection = ownedClarification ? text.replace(/^\s*(no)[,，]\s+/iu, '$1 ') : text
  const authored = projection.trim()
  const { parts, candidates } = analyzePhotoClauses(authored)
  const directives = authoritativeClauses(authored, candidates)
  const facts = parts.filter(
    ({ clause, reported }) =>
      reported ||
      ((FACTUAL.test(clause) ||
        FACTUAL_VISUAL.test(clause) ||
        !(directives.includes(clause) || (directives.length && BARE_SHOW.test(clause)))) &&
        !(
          ownedClarification &&
          isPhotoContinuationCue(clause) &&
          !FACTUAL.test(clause) &&
          !FACTUAL_VISUAL.test(clause) &&
          !SHOW_FACTS.test(clause) &&
          (/\b(?:show|send|see|share|attach|get)\s+(?:(?:me|us)\s+)?(?:(?:his|her|their|its|a|an|the|some|more|one|two|three)\s+)?(?:photos?|pictures?|images?|portraits?|pics?)\b/iu.test(
            clause
          ) ||
            /\b(?:show\s+(?:me|us)|see)\s+(?:him|her|them|it|(?:what|how)\s+(?:he|she|they|it)\s+(?:is|are|looks?\s+like))$/iu.test(
              clause
            ))
        ))
  )
  return facts
    .map(({ clause }) => clause)
    .filter((clause) => !COURTESY.test(clause))
    .join('\n')
}

interface ScopedClause {
  clause: string
  reported: boolean
}

/** Reports extend across commas, conjunctions and line wraps. A completed recall question has its own scope. */
function reportScope(text: string) {
  if (!REPORT.test(text))
    return { current: text, guardText: text, parts: clauses(text).map((clause) => ({ clause, reported: false })) }
  // Match boundaries outside quoted titles and numbered list markers using the original offsets.
  const visible = text
    .replace(QUOTED_TITLE, (title) => ' '.repeat(title.length))
    .replace(/(^|[\n:：]\s*)(\d+)\.(?=\s)/gu, '$1$2 ')
  const sentences = visible.split(/(?<=[!?。！？])|(?<=[^.]\.)(?=\s|$)/u)
  let offset = 0
  const spans = sentences.map((sentence) => {
    const original = text.slice(offset, offset + sentence.length)
    offset += sentence.length
    const recall = /^(?:do you (?:still )?)?(?:remember|recall)\b[^!?。！？]*[?？]$/iu.test(sentence.trim())
    return { original, recall, reported: REPORT.test(sentence), introducesList: /[:：]\s*(?:\n|\d+\s)/u.test(sentence) }
  })
  // An introduced list remains reported through the end. Other potentially retrospective
  // attributions keep their prior scope unless they are an independent recall question.
  const listReport = spans.some((span) => span.reported && span.introducesList)
  const lastReport = listReport ? spans.length - 1 : spans.findLastIndex((span) => span.reported && !span.recall)
  const parts: ScopedClause[] = []
  const current: string[] = []
  const guardText = spans
    .map((span, index) => {
      const reported = index <= lastReport || span.reported
      if (!reported) current.push(span.original)
      parts.push(...clauses(span.original).map((clause) => ({ clause, reported })))
      // Embedded interrogative "if" belongs to the completed recalled question.
      return span.recall && index < spans.length - 1
        ? span.original.replace(/\b((?:asked|remember|recall)\s+)if\b/giu, '$1whether')
        : span.original
    })
    .join('')
  return { current: current.join('').trim(), guardText, parts }
}

function requestText(clause: string): string {
  return clause.replace(/^(?:please\s+)?just\s+(?=show\b)/iu, '')
}

function currentIntent(text: string): PhotoIntent {
  const broadCue = SHOW_CUE.test(text) || PHYSICAL_EXAMPLES.test(text)
  if (!visualCue(text) && !broadCue) return { kind: 'facts-only' }
  if (isEllipticalPhotoRequest(text)) return { kind: 'positive', origin: 'natural', targetText: null, photoOnly: true }
  const parts = clauses(text).map(requestText)
  const targets: (string | null)[] = []
  let otherClause = false
  let depiction: PhotoDepiction | undefined
  let photoOnly = true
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
  if (
    targets.length > 0 ||
    otherClause ||
    (broadCue &&
      !parts.some((clause) => {
        const view = APPEARANCE.exec(clause)
        return view && NON_PUBLIC_APPEARANCE.test(view[1]!)
      }))
  )
    return { kind: 'ambiguous' }
  return { kind: 'facts-only' }
}

function clauseHasCue(text: string, intent: PhotoIntent): boolean {
  if (intent.kind === 'positive') return true
  if (intent.kind === 'negative') return false
  if (PERSON_SHOW.test(text.trim().replace(/[.!?。！？]+$/u, ''))) return true
  if (intent.kind === 'ambiguous' && PHYSICAL_EXAMPLES.test(text)) return true
  if (/^(?:looks? like|macam mana rupa|bagaimana rupa)$/iu.test(text.trim())) return true
  if (intent.kind !== 'ambiguous' || SHOW_FACTS.test(text)) return false
  const unquoted = unquotedText(text).trim()
  return (
    (SHOW_CUE.test(unquoted) &&
      (!/\bshow\b/iu.test(unquoted) ||
        /(?:^(?:o+h\s+)?|[.!?,;\n]\s*|\band\s+|\bthen\s+)(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?show\b/iu.test(
          unquoted
        ))) ||
    (/^(?:(?:please\s+)?(?:(?:can|could|would|may)\s+(?:you|u|i)\s+(?:please\s+)?)?(?:send|find|get|give|fetch|share|attach|look for)|(?:i\s+)?(?:want|need))\b/iu.test(
      unquoted
    ) &&
      visualCue(unquoted)) ||
    /\b(?:photos?|pictures?|images?|pics?)\s+would be nice\b/iu.test(unquoted) ||
    /^(?:(?:ok|okay|then)\s+)?(?:what|how)\b[^.!?]*\blooks? like\b|\b(?:macam mana|bagaimana)\s+rupa\b|是什么样子|是什麼樣子|长什么样|長什麼樣/iu.test(
      unquoted
    )
  )
}

function authoritativeClauses(text: string, candidates: string[]): string[] {
  const parts = clauses(unquotedText(text))
  const factualAntecedent = parts.some(
    (clause) =>
      FACTUAL.test(clause) &&
      /\b(?:results?|standings|scores?|prices?|statistics|stats|numbers?|facts?|answers?|schedule|forecast|weather|steps?)\b/iu.test(
        clause
      )
  )
  // A bare request for examples can refer to the physical collectible named in the
  // same authored message, without treating unrelated examples of facts as visual.
  const physical = parts.some((clause) =>
    /\b(?:figurines?|figures?|plush(?:ies?| toys?)?|toys?|dolls?|model (?:cars?|kits?)|replicas?|statues?|keychains?)\b/iu.test(
      clause
    )
  )
  return candidates.filter((candidate) => {
    const clause = requestText(unquotedText(candidate).trim())
    return (
      (physical &&
        /^(?:(?:can|could|would)\s+(?:you|u)\s+)?show\s+(?:me|us)\s+(?:(?:some|a few|few|several|more|two|three|\d+)\s+)?(?:examples|variants|versions)(?:\s+(?:please|(?:can|could|would)\s+(?:you|u)))?$/iu.test(
          clause
        )) ||
      PERSON_SHOW.test(clause) ||
      visualCue(clause) ||
      PHYSICAL_EXAMPLES.test(clause) ||
      /\b(?:figurines?|figures?|plush(?:ies?| toys?)?|toys?|dolls?|model (?:cars?|kits?|kereta)|replicas?|statues?|keychains?|boneka|patung|mainan)\b|毛绒玩具|毛絨玩具|公仔|手办|手辦|玩偶|模型/iu.test(
        clause
      ) ||
      /\b(?:from (?:above|the air)|aerial|bird(?:['’]s)?[- ]eye|full[- ]body|dari (?:udara|atas))\b|是什么样子|是什麼樣子|从空中|從空中|从上面|從上面|航拍|鸟瞰|鳥瞰/iu.test(
        clause
      ) ||
      /\b(?:show|see)\s+(?:me\s+|us\s+)?(?:the|that|this)\s+(?:person|driver|winner|champion|dog|cat|bird|animal|car|figure|building|mountain)\b/iu.test(
        clause
      ) ||
      (/^(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?(?:show|let\s+(?:me|us)\s+see)\s+(?:(?:me|us)\s+)?(?:him|her|them|it|that one|this one)(?:\s+please)?$/iu.test(
        clause
      ) &&
        (!factualAntecedent || /\b(?:him|her)\b/iu.test(clause)))
    )
  })
}

interface PhotoClauseAnalysis {
  intent: PhotoIntent
  parts: ScopedClause[]
  candidates: string[]
}

function analyzePhotoClauses(text: string): PhotoClauseAnalysis {
  const blocked = (intent: PhotoIntent): PhotoClauseAnalysis => ({
    intent,
    parts: clauses(text).map((clause) => ({ clause, reported: false })),
    candidates: []
  })
  if (SCOPED_CANCELLATION.test(text)) return blocked({ kind: 'negative', reason: 'negated' })
  if (RETIRED_PHOTO.test(text)) return blocked({ kind: 'negative', reason: 'non-operative' })
  if (!visualCue(text) && !SHOW_CUE.test(text) && !PHYSICAL_EXAMPLES.test(text)) return blocked({ kind: 'facts-only' })
  if (NEGATED.some((pattern) => pattern.test(text))) return blocked({ kind: 'negative', reason: 'negated' })
  if (quotedCommand(text)) return blocked({ kind: 'negative', reason: 'quoted' })
  const { current, guardText, parts } = reportScope(text)
  if (NON_OPERATIVE.test(guardText) || EXAMPLE_LABEL.test(text) || text.includes('@'))
    return blocked({ kind: 'negative', reason: 'non-operative' })
  if (PRIVATE_VISUAL.test(text) || multilingualPrivate(text) || COMPARISON.test(text))
    return blocked({ kind: 'facts-only' })

  const elliptical = isEllipticalPhotoRequest(current)
  const eligible = elliptical ? [current] : parts.filter((part) => !part.reported).map((part) => part.clause)
  const candidates = eligible.filter((part) => {
    const clause = requestText(part)
    return (elliptical || !isEllipticalPhotoRequest(clause)) && clauseHasCue(clause, currentIntent(clause))
  })
  if (current !== text && !candidates.length) return blocked({ kind: 'negative', reason: 'non-operative' })
  const intent = currentIntent(current)
  if (current !== text && intent.kind === 'positive') intent.photoOnly = false
  return { intent, parts, candidates }
}

/** Verbatim candidate clauses from guarded authored text for resolver intent and quantity evidence. */
export function operativePhotoClauses(text: string): string[] {
  return analyzePhotoClauses(text.trim()).candidates
}

/** Positive evidence permits subject resolution only. targetText is a referring phrase, not a grounded entity. */
export function classifyPhotoIntent(input: PhotoIntentInput): PhotoIntent {
  if (!input.admitted) return { kind: 'negative', reason: 'unaddressed' }
  if (input.provenance !== 'authored' && input.provenance !== 'verified-caption')
    return { kind: 'negative', reason: 'provenance' }
  const { intent } = analyzePhotoClauses(input.text.trim())
  if (input.commands.some((command) => command.kind === 'direct')) return { kind: 'facts-only' }
  if (intent.kind === 'positive' && input.commands.length) intent.photoOnly = false
  return intent
}

/** Current visual evidence, including provisional candidates for semantic resolution. */
export function hasPhotoIntentCue(text: string): boolean {
  return operativePhotoClauses(text).length > 0
}

export function hasAuthoritativeVisualCue(text: string): boolean {
  return authoritativeClauses(text, operativePhotoClauses(text)).length > 0
}

/** A named display candidate still requires semantic subject resolution; capitalization is not a fast-path grant. */
export function hasNamedDisplayCue(text: string): boolean {
  return operativePhotoClauses(text).some((candidate) => {
    const clause = requestText(unquotedText(candidate).trim())
    const target =
      /^(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?show\s+(?:me|us)\s+(?:the\s+)?(.+?)(?:\s+please)?$/iu.exec(
        clause
      )?.[1]
    return (
      !!target &&
      /^[\p{Lu}][\p{L}\p{M}'’-]*(?:\s+(?:[\p{Lu}][\p{L}\p{M}'’-]*|of|the|and))*$/u.test(target) &&
      !/\b(?:gdp|gnp|cpi|roi|ebitda|costs?|budgets?|revenue|profits?|rates?|ratios?|population|totals?|values?|standings|results|scores|prices|statistics|stats|facts|answers|weather|forecast|schedule|steps|proof)\b/iu.test(
        target
      )
    )
  })
}

/** A retry cue only; callers must separately verify the selected same-member authored request. */
export function isExplicitQuotedPhotoRetry(text: string): boolean {
  // A leading dismissal can introduce a new explicit retry, but cannot authorize one on its own.
  const input = text.trim().replace(/^(?:nvm|never mind)(?:\s+then)?[,，.!?]\s*/iu, '')
  const match =
    /^(?:please\s+)?(?:(?:can|could|would)\s+(?:you|u)\s+)?(?:please\s+)?(retry|resend|try|send|show)\s+(?:it|(?:this|that)(?:\s+(one|request))?)(\s+again)?(?:\s+now)?(?:,?\s+please)?[.!?。！？]*$/iu.exec(
      input
    )
  if (!match) return false
  const verb = match[1]!.toLowerCase()
  if (match[2]?.toLowerCase() === 'request' && verb !== 'try' && verb !== 'retry') return false
  return verb === 'retry' || verb === 'resend' || !!match[3]
}

/** Bare selection is not intent. Only a verified selected exchange can bind a pending clarification. */
export function isDeicticPhotoSelection(text: string): boolean {
  return /^(?:this|that)[.!?。！？]?$/iu.test(text.trim())
}

/** A bounded follow-up can be considered only with a separate, live continuation grant. */
export function isPhotoContinuationCue(text: string): boolean {
  const input = text.trim()
  if (
    !input ||
    [...input].length > 160 ||
    quotedCommand(input) ||
    SCOPED_CANCELLATION.test(input) ||
    RETIRED_PHOTO.test(input) ||
    NEGATED.some((pattern) => pattern.test(input)) ||
    NON_OPERATIVE.test(input) ||
    REPORT.test(input) ||
    PRIVATE_VISUAL.test(input) ||
    multilingualPrivate(input) ||
    COMPARISON.test(input)
  )
    return false
  if (
    /^(?:the\s+)?[\p{L}\p{N}][\p{L}\p{N} '’-]{0,80},\s*please[.!]?$/iu.test(input) &&
    !/^(?:what|where|when|who|why|how|tell|explain|describe|remember|recall|search|find|show|send|give|can|could|would|is|are|did|do)\b/iu.test(
      input
    )
  )
    return true
  return /^(?:yes(?: please)?|yeah|yep|correct|right|ya|betul|是的?|对|對|(?:the )?(?:first|second|third|other|1|2|3)(?: one)?|(?:please )?(?:try|show|send)(?: it| that| them)? again|again please|that one|this one|(?:no[, ]+|actually[, ]+)?(?:i meant|i mean|not that one,? but)\s+[^.!?;\n]+|(?:actually|no)[, ]+[^.!?;\n]+)[.!。！]?$/iu.test(
    input
  )
}
