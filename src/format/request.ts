// Detects an explicit request for a form or for detail in a user's message (docs/trd/prompt-engine.md).
// Such a request wins over the default reply shape and the default length (PRD FR-17).

/** An explicit format request parsed from the speaker's own words (docs/trd/prompt-engine.md#format-requests). */
export interface FormatRequest {
  /** The existing bypass reason: table, steps, list, code, detail, draft. */
  reason?: string
  list: 'bullets' | 'numbered' | null
  score: { max: number } | null
  length: { unit: 'words' | 'sentences'; max: number } | null
  depth: 'comprehensive' | 'brief' | null
  careful: boolean
}

const REQUESTS: [reason: string, pattern: RegExp][] = [
  ['table', /\b(?:as|in|into) (?:a |one )?table\b|\btabulate\b/i],
  ['steps', /\bstep[- ]by[- ]step\b|\b(?:numbered|ordered) (?:list|steps)\b|\bwalk me through\b/i],
  [
    'list',
    /\b(?:as|in|into) (?:a |one )?(?:bulleted |bullet |short )?list\b|\b(?:in|as|with) bullet(?:s| points)?\b|\blist (?:them|all|out|every)\b/i
  ],
  [
    'code',
    /\b(?:show|give|write|send)(?: me)? (?:the |some |a )?(?:full |whole |complete )?(?:code|script|snippet)\b|\bcode block\b/i
  ],
  [
    'detail',
    /\bin (?:more |full |great )?detail\b|\b(?:explain|describe|tell me)(?: it| this| that)? (?:fully|thoroughly|in depth|in full)\b|\bfull (?:explanation|answer|version)\b|\b(?:elaborate|go deeper)\b|\bdon'?t (?:shorten|summari[sz]e)\b/i
  ],
  [
    'draft',
    /(?<!\b(?:did|do|have|has|had)\s+(?:you|i|we|they|he|she)\s+(?:\w+\s+)?)(?<!\bwho\s+)\b(?:draft|write|rewrite|redo|compose)\b(?:[^\n]{0,40}?|[^\n]{0,40}?:[ \t]*\n[^\n]{0,20}?)\b(?:e-mail|email|cover letter|letter|message|reply)\b/i
  ]
]

/** A short reason when the user asked for a form or for detail, else undefined. */
export function detectFormatRequest(userText: string): string | undefined {
  for (const [reason, pattern] of REQUESTS) if (pattern.test(userText)) return reason
  return undefined
}

// The speaker's own words only (docs/trd/prompt-engine.md#format-requests): quoted replies, forwarded
// text, code spans and AIRA's labelled blocks never carry a request. A quote reaches the newest text as
// a `<quoted>` block (src/prompt/quote.ts), a `>` line or a `[Replying to: ...]` note; forwarded text
// arrives as a bracketed note of its own line.
const BRACKET_NOTE = /^\s*\[(?:forwarded|replying to|embed|container|system note)[\s\S]*?\][ \t]*$/gim
const BRACKET_LINE =
  /^\s*\[(?:forwarded|replying to|embed|container|system note|hermes-scope|aira-scheduled|important|image attached|the user sent)/i
const LABELLED_BLOCK = /<([a-zA-Z][\w-]*)[^>]*>[\s\S]*?<\/\1\s*>/gi
const UNCLOSED_LABEL =
  /<(quoted|group_chat|media|media-notice|memory|recent_phrases|shared_message|research_findings|messages)\b[^>]*>[\s\S]*$/i

/** The text with everything that is not the speaker's own words removed: quotes, forwarded notes, code and labelled blocks. */
export function speakerWords(text: string): string {
  const withoutCode = text
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(LABELLED_BLOCK, ' ')
    .replace(UNCLOSED_LABEL, ' ')
    .replace(BRACKET_NOTE, '')
  const kept: string[] = []
  for (const line of withoutCode.split('\n')) {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('>')) continue
    if (BRACKET_LINE.test(trimmed)) continue
    if (/^\(sticker:/i.test(trimmed)) continue
    // A leading bracket that is not a note is a name or timestamp label; the words after it are the speaker's.
    const label = trimmed.match(/^\[[^\]\n]{1,80}\][ \t]*/)
    const labelLength = label?.[0].length ?? 0
    kept.push(labelLength > 0 && labelLength < trimmed.length ? trimmed.slice(labelLength) : line)
  }
  return kept.join('\n').trim()
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  twenty: 20,
  thirty: 30,
  fifty: 50,
  hundred: 100,
  satu: 1,
  dua: 2,
  tiga: 3,
  empat: 4,
  lima: 5,
  enam: 6,
  tujuh: 7,
  lapan: 8,
  sembilan: 9,
  sepuluh: 10
}

const CJK_NUMERALS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10
}

const NUM_WORDS_EN = 'one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|fifty|hundred'
const NUM_WORDS_MS = 'satu|dua|tiga|empat|lima|enam|tujuh|lapan|sembilan|sepuluh'
const NUM_TOKEN = String.raw`(?:\d+|${NUM_WORDS_EN}|${NUM_WORDS_MS})`
const PREP_TOKEN = String.raw`(?:in|under|within|below|less\s+than|fewer\s+than|no\s+more\s+than|at\s+most|max(?:imum)?(?:\s+of)?|up\s+to)`
const PREP_MS = String.raw`(?:dalam|di\s+bawah|kurang\s+daripada|kurang\s+dari|tidak\s+lebih\s+daripada|tidak\s+lebih\s+dari|paling\s+banyak|maksimum|max)`

function parseNumberToken(token: string): number | null {
  const lower = token.toLowerCase()
  const wordValue = NUMBER_WORDS[lower]
  if (wordValue !== undefined) return wordValue
  const cjkValue = CJK_NUMERALS[token]
  if (cjkValue !== undefined) return cjkValue
  if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(token)) {
    const ten = token.indexOf('十')
    const head = ten > 0 ? (CJK_NUMERALS[token.charAt(0)] ?? 1) : 1
    const tail = ten >= 0 && ten < token.length - 1 ? (CJK_NUMERALS[token.charAt(token.length - 1)] ?? 0) : 0
    return head * 10 + tail
  }
  const parsed = Number.parseInt(lower, 10)
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : null
}

/** True when a negation a few words back cancels the cue at `index` ("I don't need detail", "jangan huraikan"). */
function negatedBefore(text: string, index: number, allowBareNo = true): boolean {
  let segment = text.slice(Math.max(0, index - 60), index)
  const breaks = ['\n', '.', '!', '?', '。', '！', '？']
  const lastBreak = Math.max(...breaks.map((mark) => segment.lastIndexOf(mark)))
  if (lastBreak >= 0) segment = segment.slice(lastBreak + 1)
  const bareNo = allowBareNo ? '|' + String.raw`\bno\b` : ''
  const negation = new RegExp(
    String.raw`(?:\b(?:don'?t|do\s+not|doesn'?t|didn'?t|isn'?t|aren'?t|won'?t|not|never|no\s+need)${bareNo}\b|n't\b|\btidak(?:\s+perlu)?\b|\btak\b|\bjangan\b|\bbukan\b|不要|不用|不必|别)`,
    'gi'
  )
  for (const match of segment.matchAll(negation)) {
    const rest = segment.slice(match.index + match[0].length)
    const words = rest.trim() ? rest.trim().split(/\s+/).filter(Boolean).length : 0
    const cjk = rest.match(/[\p{Script=Han}]/gu)?.length ?? 0
    if (words + cjk <= 4) return true
  }
  return false
}

/** The first non-negated match of any pattern, as its index, or -1. */
function findCue(text: string, patterns: RegExp[], allowBareNo = true): number {
  let best = -1
  for (const pattern of patterns) {
    const global = pattern.flags.includes('g') ? pattern : new RegExp(pattern.source, pattern.flags + 'g')
    for (const match of text.matchAll(global)) {
      if (negatedBefore(text, match.index, allowBareNo)) continue
      if (best === -1 || match.index < best) best = match.index
    }
  }
  return best
}

const STEPS_RULES = [
  /\bstep[- ]by[- ]step\b/i,
  /\bnumbered\b/i,
  /\bin\s+steps\b/i,
  /\bwhat\s+are\s+the\s+steps\b/i,
  /\b(?:give|list|tell|show|walk)\b.{0,30}\bsteps\b/i,
  /\blangkah\s+demi\s+langkah\b/i,
  /\bsenaraikan\s+(?:\w+\s+){0,2}langkah/i,
  /\b(?:dalam\s+bentuk\s+)?bernombor\b/i,
  /一步一步/,
  /按步骤/,
  /编号(?:列表|说明)?/,
  /排名(?![^。]{0,10}第一)/
]
const RANK_RULES = [/\brank\s+(?:them|these|those|it|all|my|the|your)\b/i, /\branked\s+list\b/i]

/** "top 5" counts as a request unless it is a statement about the speaker's own favourites ("my top 3 is rice"). */
function topNIndex(text: string): number {
  for (const match of text.matchAll(/\btop\s+(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\b/gi)) {
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 30)
    if (/^\s*(?:is|are|was|were)\b/i.test(after)) continue
    const before = text.slice(Math.max(0, match.index - 40), match.index)
    const hasVerb = /\b(?:give|show|list|tell|name|rank|recommend|send|make)\b/i.test(before)
    const question = /\b(?:are|is)\s+(?:your|the)\s*$/i.test(before.trimEnd())
    if (hasVerb || question) return match.index
    if (/\b(?:my|his|her|their)\s*$/i.test(before.trimEnd())) continue
    return match.index
  }
  return -1
}

const POINT_FORM_RULE = /\bpoint[- ]?form\b/i
const BULLETS_RULE = /\b(?:bullet[- ]?points?|bulleted)\b/i
const DOT_POINTS_RULE = /\bdot[- ]?points?\b/i
const AS_LIST_RULE =
  /\b(?:answer|reply|write|put|give|format|explain|summarize|summarise|break)\b.{0,40}\b(?:in|as|into)\s+(?:a\s+)?(?:(?:short|quick)\s+)?list\b/i
const LIST_VERB_RULES = [
  /\b(?:give|make|write|send)\s+(?:me\s+)?(?:a\s+)?list\b/i,
  /\blist\s+(?:out|down)\b/i,
  /^[ \t]*list\s+(?:me\s+)?(?:the|some|your|\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/im,
  /\b(?:in|as)\s+(?:a\s+)?(?:bulleted\s+|bullet\s+|short\s+)?list\b/i,
  /\bdalam\s+bentuk\s+(?:poin|senarai)\b/i,
  /\bsenaraikan\b/i,
  /\bformat\s+senarai\b/i,
  /列出/,
  /列表/,
  /条列(?:式)?/,
  /分点(?:列出|说明)?/,
  /列点/
]

function detectList(text: string): 'bullets' | 'numbered' | null {
  const numbered = findCue(text, STEPS_RULES) >= 0 || findCue(text, RANK_RULES) >= 0
  const topN = topNIndex(text)
  if (numbered || (topN >= 0 && !negatedBefore(text, topN))) return 'numbered'
  const bulletRules = [POINT_FORM_RULE, BULLETS_RULE, DOT_POINTS_RULE, AS_LIST_RULE, ...LIST_VERB_RULES]
  return findCue(text, bulletRules) >= 0 ? 'bullets' : null
}

const RATE_WORD = /\b(?:rate|rating|score|grade)\b/i
const RATE_WORD_MS = /\b(?:markah|skor)\b/i
const RATE_WORD_ZH = /打分|评分|分数/
const HOW_ADJ =
  /\bhow\s+(?!(?:many|much|do|does|did|can|could|would|should|will|shall|is|are|was|were|have|has|had|come|about|long|often|far)\b)[a-z]+\b/i
// A bare "rate this" counts only as a request: at the start of a sentence or after a polite or asking lead-in, so
// "the exchange rate this week" is not a score request.
const RATE_NO_SCALE =
  /(?:^|[.!?,]\s*|\b(?:please|pls|can\s+you|could\s+you|would\s+you|you|and|now|then)\s+)(?:rate|grade|score)\s+(?:him|her|them|it|me|this|that|my|your|his|these|those|the|us|[a-z][\w-]{0,24}['’]s)\b/i

const SCALE_PATTERNS: RegExp[] = [
  /\bout\s+of\s+(\d{1,3})\b/gi,
  /\bscale\s+of\s+(?:[01]\s*(?:to|-)\s*)?(\d{1,3})\b/gi,
  /\b[01]\s*(?:-|to)\s*(\d{1,3})\b/gi,
  /\b(?:daripada|skala)\s+(\d{1,3})\b/gi,
  /满分\s*[:：]?\s*(\d{1,3})/g,
  /\bx\s*\/\s*(\d{1,3})\b/gi,
  /(?<![A-Za-z0-9/])\/(\d{1,3})\b(?!\s*\/)/gi
]

function findScaleMax(text: string): { max: number; index: number } | null {
  let best: { max: number; index: number } | null = null
  for (const pattern of SCALE_PATTERNS) {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      const raw = match[1]
      if (raw === undefined) continue
      const value = Number.parseInt(raw, 10)
      if (value >= 2 && value <= 100 && (best === null || match.index < best.index)) {
        best = { max: value, index: match.index }
      }
    }
  }
  return best
}

function detectScore(text: string): { max: number } | null {
  const scale = findScaleMax(text)
  const rateWord = text.search(RATE_WORD)
  const rateWordMs = text.search(RATE_WORD_MS)
  const rateWordZh = text.search(RATE_WORD_ZH)
  const trigger = [rateWord, rateWordMs, rateWordZh, text.search(HOW_ADJ)].filter((index) => index >= 0)
  const triggerIndex = trigger.length > 0 ? Math.min(...trigger) : -1
  if (scale !== null && triggerIndex >= 0) {
    return negatedBefore(text, triggerIndex, false) ? null : { max: scale.max }
  }
  if (scale !== null && /\bx\s*\//i.test(text)) return { max: scale.max }
  const noScale = text.search(RATE_NO_SCALE)
  if (noScale >= 0) return negatedBefore(text, noScale, false) ? null : { max: 10 }
  const beriMarkah = text.search(/\bberi\s+(?:markah|skor)\b/i)
  if (beriMarkah >= 0) return negatedBefore(text, beriMarkah, false) ? null : { max: 10 }
  if (rateWordZh >= 0) return negatedBefore(text, rateWordZh, false) ? null : { max: 10 }
  return null
}

const N_WORDS_RULE = new RegExp(String.raw`\b${PREP_TOKEN}\s+(${NUM_TOKEN})\s+words?\b`, 'i')
const N_SENTENCES_PREF_RULE = new RegExp(String.raw`\b${PREP_TOKEN}\s+(${NUM_TOKEN})\s+sentences?\b`, 'i')
const ONE_WORD_RE =
  /\b(?:in|with|using|just|only)\s+(?:one|1|a\s+single)[- ]word\b|\bone[- ]word\s+(?:answer|reply|response)\b/gi
const WORDS_OR_LESS_RULE = new RegExp(
  String.raw`\b(${NUM_TOKEN})\s+words?\s+(?:or\s+(?:less|fewer)|maximum|max)\b`,
  'gi'
)
const MS_WORDS_RULE = new RegExp(String.raw`\b${PREP_MS}\s+(${NUM_TOKEN})\s+patah\s+perkataan\b`, 'gi')
const MS_WORDS_ONLY_RULE = new RegExp(String.raw`\b(${NUM_TOKEN})\s+patah\s+perkataan\s+sahaja\b`, 'gi')
const MS_WORDS_BARE_RULE = new RegExp(String.raw`\b(${NUM_TOKEN})\s+patah\s+perkataan\b`, 'gi')
const MS_PERKATAAN_RULE = new RegExp(String.raw`\b${PREP_MS}\s+(${NUM_TOKEN})\s+perkataan\b`, 'gi')
const ZH_CHAR_LIMIT_RE =
  /(?:不超过|在|以|限)\s*(\d+)\s*(?:个)?字(?:以内|以下|之内)?|(\d+)\s*(?:个)?字(?:以内|以下|之内)/g
const ONE_SENTENCE_RE = /\bone[- ]sentence\s+(?:answer|reply|summary|response)\b|\bone[- ]liner\b/gi
const SENTENCES_OR_LESS_RULE = new RegExp(
  String.raw`\b(${NUM_TOKEN})\s+sentences?\s+(?:or\s+(?:less|fewer)|maximum|max)\b`,
  'gi'
)
const MS_AYAT_RULE = new RegExp(String.raw`\b${PREP_MS}\s+(${NUM_TOKEN})\s+ayat\b`, 'gi')
const MS_AYAT_ONLY_RULE = new RegExp(String.raw`\b(${NUM_TOKEN})\s+ayat\s+sahaja\b`, 'gi')
const ZH_SENTENCE_RE =
  /(\d+|[一二两三四五六七八九十]+)\s*句话|(?:用|请|在|不超过)\s*(\d+|[一二两三四五六七八九十]+)\s*句(?:话)?/g

interface LengthCandidate {
  index: number
  length: FormatRequest['length']
}

function lengthCandidates(text: string): LengthCandidate[] {
  const candidates: LengthCandidate[] = []
  const add = (index: number, length: FormatRequest['length']) => {
    if (index >= 0 && length) candidates.push({ index, length })
  }
  const num = (token: string | undefined) => (token === undefined ? null : parseNumberToken(token))

  for (const match of text.matchAll(ONE_WORD_RE)) {
    add(match.index, { unit: 'words', max: 1 })
  }
  const wordsMatch = N_WORDS_RULE.exec(text)
  const wordsN = num(wordsMatch?.[1])
  if (wordsMatch && wordsN !== null) add(wordsMatch.index, { unit: 'words', max: wordsN })
  for (const match of text.matchAll(WORDS_OR_LESS_RULE)) {
    const n = num(match[1])
    if (n !== null) add(match.index, { unit: 'words', max: n })
  }
  for (const match of text.matchAll(MS_WORDS_RULE)) {
    const n = num(match[1])
    if (n !== null) add(match.index, { unit: 'words', max: n })
  }
  for (const match of text.matchAll(MS_WORDS_ONLY_RULE)) {
    const n = num(match[1])
    if (n !== null) add(match.index, { unit: 'words', max: n })
  }
  for (const match of text.matchAll(MS_PERKATAAN_RULE)) {
    const n = num(match[1])
    if (n !== null) add(match.index, { unit: 'words', max: n })
  }
  for (const match of text.matchAll(MS_WORDS_BARE_RULE)) {
    const before = text.slice(Math.max(0, match.index - 30), match.index)
    const requestCue = /\b(?:jawab|tulis|sila|tolong|please|ringkas)\b/i.test(before)
    if (!requestCue && text.trim().length > 24) continue
    const n = num(match[1])
    if (n !== null) add(match.index, { unit: 'words', max: n })
  }
  for (const match of text.matchAll(ZH_CHAR_LIMIT_RE)) {
    const n = num(match[1] ?? match[2])
    if (n !== null) add(match.index, { unit: 'words', max: n })
  }

  for (const match of text.matchAll(ONE_SENTENCE_RE)) {
    add(match.index, { unit: 'sentences', max: 1 })
  }
  const rangeMatch = new RegExp(
    String.raw`\b${PREP_TOKEN}\s+(${NUM_TOKEN})\s*(?:-|–)\s*(${NUM_TOKEN})\s+sentences?\b`,
    'i'
  ).exec(text)
  const rangeN = num(rangeMatch?.[2])
  if (rangeMatch && rangeN !== null) add(rangeMatch.index, { unit: 'sentences', max: rangeN })
  const sentenceMatch = N_SENTENCES_PREF_RULE.exec(text)
  const sentenceN = num(sentenceMatch?.[1])
  if (sentenceMatch && sentenceN !== null) add(sentenceMatch.index, { unit: 'sentences', max: sentenceN })
  for (const match of text.matchAll(SENTENCES_OR_LESS_RULE)) {
    const n = num(match[1])
    if (n !== null) add(match.index, { unit: 'sentences', max: n })
  }
  for (const match of text.matchAll(MS_AYAT_RULE)) {
    const n = num(match[1])
    if (n !== null) add(match.index, { unit: 'sentences', max: n })
  }
  for (const match of text.matchAll(MS_AYAT_ONLY_RULE)) {
    const n = num(match[1])
    if (n !== null) add(match.index, { unit: 'sentences', max: n })
  }
  for (const match of text.matchAll(ZH_SENTENCE_RE)) {
    const before = text.slice(Math.max(0, match.index - 24), match.index)
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 12)
    const contextCue = /(?:用|请|在|限|不超过)\s*$/.test(before) || /(?:就够|够了|回答|答|以内|以下|而已)/.test(after)
    if (!contextCue && text.length > 6) continue
    const n = num(match[1] ?? match[2])
    if (n !== null) add(match.index, { unit: 'sentences', max: n })
  }
  return candidates
}

function detectLength(text: string): FormatRequest['length'] {
  const candidates = lengthCandidates(text).filter((candidate) => !negatedBefore(text, candidate.index, false))
  if (candidates.length === 0) return null
  const words = candidates.filter((candidate) => candidate.length?.unit === 'words')
  const pool = words.length > 0 ? words : candidates
  pool.sort((a, b) => a.index - b.index)
  return pool[0]?.length ?? null
}

const COMPREHENSIVE_RULES: RegExp[] = [
  /\bdo\s*n'?t\s+shorten\b/i,
  /^\s*(?:still\s+|too\s+|way\s+too\s+)short\b|\bwhy\s+(?:is\s+(?:it|this)\s+)?(?:still\s+)?(?:so\s+|too\s+)?short\b|\b(?:it'?s|its|that'?s|reply\s+is|answer\s+is)\s+(?:still\s+)?too\s+short\b/im,
  /\b(?:make\s+it|write\s+it|be|go)\s+longer\b/i,
  /\b(?:explain|tell\s+me|say)\s+more\b/i,
  /\bmore\s+details?\b/i,
  /\bin\s+(?:more\s+|full\s+|great\s+|much\s+)?detail\b/i,
  /\bcomprehensively\b/i,
  /\bfull\s+(?:explanation|answer|version|details?|picture)\b/i,
  /\bthoroughly\b/i,
  /\bin\s+depth\b/i,
  /\bin\s+full\b/i,
  /\bdeep[- ]dive\b/i,
  /\beverything\s+about\b/i,
  /\bbreak\s+(?:it\s+|this\s+|that\s+)?down\b/i,
  /\belaborate(?:\s+on)?\b/i,
  /\bgo\s+deeper\b/i,
  /\bdo\s*n'?t\s+(?:just\s+)?summari[sz]e\b/i,
  /\b(?:explain|describe|tell|answer|cover|details?|detail)[^.]{0,30}\bfully\b|\bfully\s+(?:explain|describe|answer|cover)\b/i,
  /\bsecara\s+terperinci\b/i,
  /\bhuraikan\b/i,
  /\bterangkan\s+dengan\s+lengkap\b/i,
  /\bsecara\s+lengkap\b/i,
  /(?:secara|dengan)\s+terperinci/i,
  /详细/,
  /全面/
]

const BRIEF_RULES: RegExp[] = [
  /^\s*(?:pls\s+|please\s+|can\s+you\s+|could\s+you\s+)?summari[sz]e\b/im,
  /\bsummari[sz]e\s+(?:this|that|it|the)\b/i,
  /\bsimplify\b/i,
  /\b(?:make\s+it|keep\s+it)\s+(?:short|shorter|simple|simpler)\b/i,
  /(?:\bt\.?l\s*;?\s*d\.?r\.?\b|\btldr\b)/i,
  /\bbriefly\b/i,
  /\bin\s+short\b/i,
  /\bin\s+a\s+nutshell\b/i,
  /\b(?:short|quick)\s+answer\b/i,
  /\bin\s+brief\b/i,
  /\bringkas(?:kan)?\b/i,
  /简单说/,
  /简短(?:回答|地说)/
]

function detectDepth(text: string): FormatRequest['depth'] {
  const comprehensive = findCue(text, COMPREHENSIVE_RULES)
  const brief = findCue(text, BRIEF_RULES)
  if (comprehensive === -1) return brief === -1 ? null : 'brief'
  if (brief === -1 || comprehensive <= brief) return 'comprehensive'
  return 'brief'
}

const CAREFUL_RULES: RegExp[] = [
  /\bmake\s+no\s+mistakes?\b/i,
  /\b(?:no|without)\s+mistakes?\b/i,
  /\bbe\s+(?:accurate|precise|careful)\b/i,
  /\bthink\s+carefully\b/i,
  /\bdouble[- ]check\b/i,
  /\bstep\s+through\s+(?:it|this|that)\b/i,
  /\bmake\s+sure\s+(?:it|it'?s|that|this|the\s+(?:answer|maths?|numbers?|figures?|total|sum|calculation)|you(?:'re|\s+are)\s+(?:right|correct))\b/i,
  /\bverify(?:ing)?\b/i,
  /\bfikir\s+betul-betul\b/i,
  /\bsemak\s+semula\b/i,
  /仔细想/,
  /仔细考虑/,
  /认真想/
]

/** True when the legacy pattern for `reason` matches only where a negation a few words back cancels it. */
function legacyNegated(text: string, reason: string): boolean {
  const pattern = REQUESTS.find(([name]) => name === reason)?.[1]
  if (pattern === undefined) return false
  return findCue(text, [pattern], false) === -1
}

/** Every explicit format kind in the speaker's own words (docs/trd/prompt-engine.md#format-requests). */
export function parseFormatRequest(text: string): FormatRequest {
  const words = speakerWords(text)
  const legacy = detectFormatRequest(words)
  const depth = detectDepth(words)
  // The legacy patterns have no negation check: "do not put it in a table" matches one. A negated match lifts nothing.
  const reason = legacy !== undefined && legacyNegated(words, legacy) ? undefined : legacy
  return {
    ...(reason !== undefined ? { reason } : {}),
    list: detectList(words),
    score: detectScore(words),
    length: detectLength(words),
    depth,
    careful: findCue(words, CAREFUL_RULES) >= 0
  }
}
