import type { LineKind } from '../character/schema.js'
import type { Coverage, Situation } from '../prompt/situation.js'
import { linkUrls, parseOfficialSocialPostUrl } from '../social/urls.js'
import type { SourceUse } from '../tools/registry.js'
import { sourceKey, type TurnSources } from '../turn/sources.js'
import type { CleanedReply, ReplyCleaner } from '../turn/types.js'
import { parseBlocks } from './blocks.js'
import { joinContent, splitBubbles } from './bubbles.js'
import { enforceFormat, type FormatOutcome } from './enforce.js'
import {
  buildFooter,
  CODE_REPLY_NOTE_LINE,
  capitaliseParagraphs,
  LIST_COMMAND_TOOLS,
  MAX_SOURCES,
  PHOTO_HISTORY_NOTE,
  RESEARCH_MAX_CHARS,
  RESEARCH_TOOLS
} from './footer.js'
import { fourthWallBreak } from './fourth-wall.js'
import { type PhotoReplyOutcome, photoFactualText, photoNotice, photoNoticeLanguage } from './photo-reply.js'
import { renderWhatsApp } from './render.js'
import type { FormatRequest } from './request.js'

// Seven-step reply cleaning chain (docs/trd/prompt-engine.md#cleaning-chain).

export interface ReplyShapeLimits {
  maxChars?: number
  /** Applied situational coverage: a lookup then only floors the ceiling (docs/trd/prompt-engine.md#reply-depth). */
  coverage?: Coverage
  /** The explicit format request parsed at build, when any kind was found. */
  formatRequest?: FormatRequest
}

export interface CleanOptions {
  /** True when `toolsOk` names a research delivery's sources rather than tools this turn ran. */
  syntheticTools?: boolean
  /** Tool names from the registry, for step 1. */
  toolNames: string[]
  /** Speaker names to strip in step 2: the character's display name and id. */
  speakerNames: string[]
  /** True when code detected an explicit format request, or a length bypass applies. Step 4 is skipped. */
  lengthBypass: boolean
  shape: ReplyShapeLimits
  /** This turn's face offer and the pack's full face pool, for step 6. Absent: no face is held to the offer. */
  faces?: { offered: string[]; known: string[] }
  /** The harness and private prompt blocks, for the leak check. */
  fixedBlocks: string[]
  leakCheck: boolean
  /** The pack's fallback line. */
  fallbackLine: string
  bubbleMaxChars: number
  maxBubbles: number
  media?: string[]
  /** Tools that ran with outcome `ok` in this turn, in call order. They decide the bypasses and the footer. */
  toolsOk?: string[]
  /** For a skill-style command: the tool it names. */
  commandTool?: string
  /** False skips step 10: the card's `capitaliseBubbles`. */
  capitals?: boolean
  /** Session names shown to the model in this turn. */
  protectedNames?: string[]
  /** The card's footer icon and labels. */
  footer?: { icon?: string; labels?: Record<string, string> }
  /** The chat's footer switch and emoji, and the URLs the turn read or found. */
  footerOff?: boolean
  footerEmoji?: string
  sources?: (string | SourceUse)[]
  turnSources?: TurnSources
  /** False for text code wrote (a direct command's answer), which never steps out of role. */
  fourthWall?: boolean
  photoOutcome?: PhotoReplyOutcome | 'pending'
  photoLanguage?: string
}

const ELLIPSIS = String.fromCodePoint(0x2026)
const BULLET_CHARS = `*+${String.fromCodePoint(0x2022)}${String.fromCodePoint(0x2013)}${String.fromCodePoint(0x2014)}`
const LIST_MARKER_LINE_RE = new RegExp(`^(\\s*)[${BULLET_CHARS}] (.*)$`)
const ORDERED_PAREN_RE = /^(\s*\d+)\) (.*)$/
const LONE_LIST_MARKER_RE = new RegExp(`^(\\s*(?:[-${BULLET_CHARS}]|\\d+[.)]))\\s*$`)
const ANY_BULLET_LINE_RE = new RegExp(`^\\s*[-${BULLET_CHARS}] `)
const ANY_ORDERED_LINE_RE = /^\s*\d+[.)] /
const FENCE_START_RE = /^ {0,3}```(.*)$/
const FENCE_END_RE = /^ {0,3}```\s*$/
const SENTENCE_PUNCT_RE = new RegExp(
  `[.!?${ELLIPSIS}${String.fromCodePoint(0x3002)}${String.fromCodePoint(0xff01)}${String.fromCodePoint(0xff1f)}]`
)
const SEALED_PHOTO_OUTCOMES = ['confirmed', 'unsent', 'uncertain'] as const

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isJsonToolBlock(body: string, toolSet: Set<string>): boolean {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
    const record = parsed as Record<string, unknown>
    return (
      (typeof record.name === 'string' && toolSet.has(record.name)) ||
      (typeof record.tool === 'string' && toolSet.has(record.tool))
    )
  } catch {
    return false
  }
}

/** Step 1: Remove narrated tool calls and tool-call syntax. */
export function removeToolNarration(text: string, toolNames: string[]): string {
  let out = text
  let changed = false

  const xmlPattern = /<(?:tool_call|function_calls|tool_code)>[\s\S]*?<\/(?:tool_call|function_calls|tool_code)>/gi
  if (xmlPattern.test(out)) {
    out = out.replace(xmlPattern, '')
    changed = true
  }

  const toolSet = new Set(toolNames.filter((n) => n.length > 0))
  if (toolSet.size > 0) {
    const lines = out.split('\n')
    const keptLines: string[] = []
    const toolPatterns = [...toolSet].map((name) => {
      const esc = escapeRegex(name)
      return new RegExp(
        `^\\s*(?:${esc}\\s*\\(.*\\)|functions\\.${esc}\\s*\\(.*\\)|\\[Calling ${esc}(?:\\s[^\\]]*)?\\]|Calling ${esc}.*|\\*uses ${esc}\\*)\\s*$`,
        'i'
      )
    })

    let i = 0
    while (i < lines.length) {
      const line = lines[i]!
      const fenceMatch = FENCE_START_RE.exec(line)
      if (fenceMatch) {
        const lang = fenceMatch[1]!.trim().toLowerCase()
        const blockLines: string[] = [line]
        i++
        while (i < lines.length && !FENCE_END_RE.test(lines[i]!)) {
          blockLines.push(lines[i]!)
          i++
        }
        if (i < lines.length) {
          blockLines.push(lines[i]!)
          i++
        }
        const isToolLang = lang === 'tool_code' || lang === 'tool_call' || lang === 'json'
        const body = blockLines
          .slice(1, blockLines.length - (FENCE_END_RE.test(blockLines[blockLines.length - 1]!) ? 1 : 0))
          .join('\n')
        if (isToolLang && isJsonToolBlock(body, toolSet)) {
          changed = true
          continue
        }
        keptLines.push(...blockLines)
        continue
      }

      if (toolPatterns.some((re) => re.test(line))) {
        changed = true
        i++
        continue
      }

      keptLines.push(line)
      i++
    }
    out = keptLines.join('\n')
  }

  if (!changed) return text
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Step 2 (markup): Remove stray markup tags outside code spans and fenced code, then collapse the blank lines
 * they leave to at most one. A tag is at most 60 characters, holds no `@` and no `://`, and starts with a letter
 * or an emoji after `<` or `</`, so addresses, autolinks, comparisons and faces survive.
 */
export function removeStrayMarkup(text: string): string {
  const stripTagged = (prose: string) =>
    prose.replace(/<\/?[\p{L}\p{Extended_Pictographic}][^<>\n]{0,58}>/gu, (tag) =>
      tag.length <= 60 && !tag.includes('@') && !tag.includes('://') ? '' : tag
    )

  const lines = text.split('\n')
  const stripped: string[] = []
  let inFence = false
  let changed = false

  for (const line of lines) {
    if (inFence) {
      stripped.push(line)
      if (FENCE_END_RE.test(line)) inFence = false
      continue
    }
    if (FENCE_START_RE.test(line)) {
      inFence = true
      stripped.push(line)
      continue
    }
    const withoutTags = line
      .split(/(`[^`\n]+`)/g)
      .map((part, i) => (i % 2 === 1 ? part : stripTagged(part)))
      .join('')
    if (withoutTags !== line) changed = true
    stripped.push(withoutTags)
  }

  if (!changed) return text

  const collapsed: string[] = []
  inFence = false
  for (const line of stripped) {
    if (inFence) {
      collapsed.push(line)
      if (FENCE_END_RE.test(line)) inFence = false
      continue
    }
    if (FENCE_START_RE.test(line)) {
      inFence = true
      collapsed.push(line)
      continue
    }
    if (line.trim() === '' && collapsed[collapsed.length - 1]?.trim() === '') continue
    collapsed.push(line)
  }

  return collapsed.join('\n')
}

/** Step 2: Remove speaker name tags and leading indentation. */
function removeSpeakerTagsOnly(text: string, speakerNames: string[]): string {
  const names = [...speakerNames, 'Assistant', 'AI'].filter((n) => n.length > 0).map(escapeRegex)
  const tagRe =
    names.length > 0
      ? new RegExp(`^(?:\\*\\*(?:${names.join('|')}):\\*\\*|(?:${names.join('|')}):)[ \\t]*`, 'i')
      : undefined

  const lines = text.split('\n')
  const out: string[] = []
  let inFence = false
  let afterListItem = false

  for (const rawLine of lines) {
    if (inFence) {
      out.push(rawLine)
      if (FENCE_END_RE.test(rawLine)) inFence = false
      continue
    }

    if (FENCE_START_RE.test(rawLine)) {
      inFence = true
      afterListItem = false
      out.push(rawLine)
      continue
    }

    let line = rawLine
    const isIndented = /^[ \t]+/.test(line)
    const isListItem = ANY_BULLET_LINE_RE.test(line) || ANY_ORDERED_LINE_RE.test(line)

    if (tagRe) {
      const stripped = line.replace(/^[ \t]+/, '')
      const withoutTag = stripped.replace(tagRe, '')
      if (withoutTag !== stripped) line = withoutTag
    }

    if (line.trim() === '') {
      afterListItem = false
      out.push('')
      continue
    }

    if (afterListItem && isIndented) {
      out.push(line)
      continue
    }

    line = line.replace(/^[ \t]+/, '')
    afterListItem = isListItem
    out.push(line)
  }

  return out.join('\n')
}

/**
 * Step 2 in full: speaker tags, then stray markup. The cleaning chain logs the two sub-steps separately, so it
 * calls `removeSpeakerTagsOnly` and `removeStrayMarkup` itself.
 */
export function removeSpeakerTags(text: string, speakerNames: string[]): string {
  return removeStrayMarkup(removeSpeakerTagsOnly(text, speakerNames))
}

interface FenceSpan {
  start: number
  end: number
}

function findFenceSpans(text: string): FenceSpan[] {
  const spans: FenceSpan[] = []
  const lines = text.split('\n')
  let offset = 0
  let inFence = false
  let fenceStart = 0

  for (const line of lines) {
    const lineEnd = offset + line.length
    if (!inFence && FENCE_START_RE.test(line)) {
      inFence = true
      fenceStart = offset
    } else if (inFence && FENCE_END_RE.test(line)) {
      spans.push({ start: fenceStart, end: lineEnd })
      inFence = false
    }
    offset = lineEnd + 1
  }

  if (inFence) spans.push({ start: fenceStart, end: text.length })
  return spans
}

/** Step 4: Enforce the reply shape's length. */
export function enforceLength(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text

  const spans = findFenceSpans(text)
  let ceiling = maxChars
  for (const span of spans) {
    if (span.start < ceiling && ceiling < span.end) {
      ceiling = span.start
      break
    }
  }

  const inCode = (idx: number) => spans.some((s) => idx >= s.start && idx < s.end)

  // Find last sentence end within ceiling
  let lastSentenceEnd = -1
  for (let i = 0; i < ceiling; i++) {
    if (inCode(i)) continue
    if (SENTENCE_PUNCT_RE.test(text[i]!)) {
      const next = text[i + 1]
      if (next === undefined || /\s/.test(next) || i + 1 === ceiling) {
        lastSentenceEnd = i + 1
      }
    }
  }

  if (lastSentenceEnd > 0) {
    const candidate = text.slice(0, lastSentenceEnd).trimEnd()
    if (candidate.length > 0) return candidate
  }

  // No sentence end fits: cut after last word that fits, with ellipsis appended
  const limitForWords = Math.max(0, ceiling - 1)
  const slice = text.slice(0, limitForWords)
  let lastSpace = -1
  for (let i = slice.length - 1; i >= 0; i--) {
    if (/\s/.test(slice[i]!)) {
      lastSpace = i
      break
    }
  }
  // Also check if a word ends right at limitForWords
  if (limitForWords < text.length && /\s/.test(text[limitForWords]!)) {
    const candidate = slice.trimEnd()
    if (candidate.length > 0) return candidate + ELLIPSIS
  }

  if (lastSpace > 0) {
    const candidate = slice.slice(0, lastSpace).trimEnd()
    if (candidate.length > 0) return candidate + ELLIPSIS
  }

  return slice.trimEnd() + ELLIPSIS
}

function listKind(line: string): 'bullet' | 'ordered' | undefined {
  if (ANY_BULLET_LINE_RE.test(line)) return 'bullet'
  if (ANY_ORDERED_LINE_RE.test(line)) return 'ordered'
  return undefined
}

/** Step 5: Repair list formatting outside fenced code blocks. */
function repairListsOnly(text: string): string {
  const lines = text.split('\n')
  const normalized: string[] = []
  let inFence = false

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!
    if (inFence) {
      normalized.push(line)
      if (FENCE_END_RE.test(line)) inFence = false
      continue
    }
    if (FENCE_START_RE.test(line)) {
      inFence = true
      normalized.push(line)
      continue
    }

    line = line.replace(LIST_MARKER_LINE_RE, '$1- $2')
    line = line.replace(ORDERED_PAREN_RE, '$1. $2')

    const lone = LONE_LIST_MARKER_RE.exec(line)
    if (lone && i + 1 < lines.length) {
      const next = lines[i + 1]!
      if (next.trim() !== '' && !FENCE_START_RE.test(next) && listKind(next) === undefined) {
        let marker = lone[1]!.replace(new RegExp(`[${BULLET_CHARS}]$`), '-')
        marker = marker.replace(/\)$/, '.')
        normalized.push(`${marker} ${next.trim()}`)
        i++
        continue
      }
    }

    normalized.push(line)
  }

  // Remove blank lines between two items of the same list
  const result: string[] = []
  inFence = false
  for (let i = 0; i < normalized.length; i++) {
    const line = normalized[i]!
    if (inFence) {
      result.push(line)
      if (FENCE_END_RE.test(line)) inFence = false
      continue
    }
    if (FENCE_START_RE.test(line)) {
      inFence = true
      result.push(line)
      continue
    }

    if (line.trim() === '') {
      let prevIdx = result.length - 1
      while (prevIdx >= 0 && result[prevIdx]!.trim() === '') prevIdx--
      let nextIdx = i + 1
      while (nextIdx < normalized.length && normalized[nextIdx]!.trim() === '') nextIdx++

      const prevKind = prevIdx >= 0 ? listKind(result[prevIdx]!) : undefined
      const nextKind = nextIdx < normalized.length ? listKind(normalized[nextIdx]!) : undefined
      if (prevKind !== undefined && prevKind === nextKind) continue
    }

    result.push(line)
  }

  return result.join('\n')
}

/**
 * Step 5 (paragraphs): Turn a single line break between two prose lines into a blank line, when both lines hold
 * at least 30 characters, neither is indented, and the first ends with `.`, `!`, `?`, `~` or `)`. List items and
 * their indented continuations, quote lines, bare link lines, headings, code lines and `MEDIA:` lines are never
 * touched.
 */
export function insertParagraphBreaks(text: string): string {
  const lines = text.split('\n')
  const fenced: boolean[] = []
  let inFence = false
  for (const line of lines) {
    if (!inFence && FENCE_START_RE.test(line)) {
      fenced.push(true)
      inFence = true
    } else if (inFence) {
      fenced.push(true)
      if (FENCE_END_RE.test(line)) inFence = false
    } else {
      fenced.push(false)
    }
  }

  const isProse = (line: string) =>
    line.length >= 30 &&
    !/^[ \t]/.test(line) &&
    !ANY_BULLET_LINE_RE.test(line) &&
    !ANY_ORDERED_LINE_RE.test(line) &&
    !/^\s*>/.test(line) &&
    !/^\s*#/.test(line) &&
    !/^\s*(?:https?:\/\/|www\.)/i.test(line) &&
    !line.trimStart().startsWith('MEDIA:')

  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    out.push(line)
    const next = lines[i + 1]
    if (
      next !== undefined &&
      !fenced[i] &&
      !fenced[i + 1] &&
      isProse(line) &&
      isProse(next) &&
      /[.!?~)]\s*$/.test(line)
    ) {
      out.push('')
    }
  }
  return out.join('\n')
}

/**
 * Step 5 in full: repair lists, then insert paragraph breaks. The cleaning chain logs the two sub-steps
 * separately, so it calls `repairListsOnly` and `insertParagraphBreaks` itself.
 */
export function repairLists(text: string): string {
  return insertParagraphBreaks(repairListsOnly(text))
}

function extractWords(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

const FULL_WIDTH: Readonly<Record<string, string>> = { '*': '＊', _: '＿', '~': '～', '`': '｀' }

/** Run `transform` on the parts of `value` outside what `pattern` captures; the captures pass through unchanged. */
function outside(value: string, pattern: RegExp, transform: (prose: string) => string): string {
  return value
    .split(pattern)
    .map((part, i) => (i % 2 === 1 ? part : transform(part)))
    .join('')
}

/**
 * Step 6: hold a reply to this turn's face offer. A face is any face of the bound pack, matched longest first (a
 * known face may carry characters after its closing bracket), or a bracketed run of 1 to 20 characters holding a
 * symbol outside ASCII and no two ASCII letters or digits in a row, so `(e.g.)`, `(2026)`, `(a)`, `(see above)`
 * and a bracketed word such as `(东京)` are not faces. An offered face stays; any other face becomes the first offered face not already
 * in the reply, and is removed with one preceding space when none is left. Code spans and fenced blocks are
 * untouched.
 */
export function holdFaces(text: string, offered: string[], known: string[]): string {
  const offer = [...new Set(offered.filter((face) => face.length > 0))]
  const offeredSet = new Set(offer)
  const pool = [...new Set(known.filter((face) => face.length > 0))].sort((a, b) => b.length - a.length)
  const used = new Set<string>()

  const isBracketFace = (inner: string) =>
    [...inner].some((ch) => ch.charCodeAt(0) > 0x7f && /\p{S}/u.test(ch)) && !/[A-Za-z0-9]{2}/.test(inner)

  const hold = (prose: string): string => {
    let out = ''
    let index = 0
    while (index < prose.length) {
      let start = -1
      let length = 0
      for (const face of pool) {
        const at = prose.indexOf(face, index)
        if (at === -1) continue
        if (start === -1 || at < start || (at === start && face.length > length)) {
          start = at
          length = face.length
        }
      }
      const generic = /\(([^()\n]{1,20})\)/g
      generic.lastIndex = index
      let match = generic.exec(prose)
      while (match !== null && !isBracketFace(match[1]!)) match = generic.exec(prose)
      if (
        match !== null &&
        (start === -1 || match.index < start || (match.index === start && match[0].length > length))
      ) {
        start = match.index
        length = match[0].length
      }
      if (start === -1) {
        out += prose.slice(index)
        break
      }
      out += prose.slice(index, start)
      const face = prose.slice(start, start + length)
      if (offeredSet.has(face)) {
        out += face
      } else {
        const replacement = offer.find((candidate) => !used.has(candidate) && !text.includes(candidate))
        if (replacement !== undefined) {
          used.add(replacement)
          out += replacement
        } else if (out.endsWith(' ')) {
          out = out.slice(0, -1)
        }
      }
      index = start + length
    }
    return out
  }

  return outside(text, /(```[\s\S]*?```)/, (prose) => outside(prose, /(`[^`\n]+`)/, hold))
}

/**
 * Step 6: inside a kaomoji, markdown characters become their full-width forms, so neither WhatsApp nor the
 * gateway's Markdown conversion reads them as formatting. WhatsApp has no escape character. Code is left alone.
 */
export function guardFaces(text: string): string {
  const guard = (prose: string) =>
    prose
      .replace(/\([^()\n]{1,20}\)/g, (face) =>
        /[A-Za-z0-9]{2}/.test(face.slice(1, -1)) ? face : face.replace(/[*_~`]/g, (ch) => FULL_WIDTH[ch]!)
      )
      // The shrug's arms sit outside its brackets.
      .replace(/¯\\_\(/g, '¯\\＿(')
      .replace(/\)_\/¯/g, ')＿/¯')
  // A face's backtick becomes ｀ first, so it cannot pair with a real code span; then code is set aside.
  const faceTicks = (prose: string) =>
    prose.replace(/\(([^()\n`]{0,12})`([^()\n`]{0,12})\)/g, (face, before: string, after: string) =>
      /[A-Za-z0-9]{2}/.test(before + after) ? face : `(${before}｀${after})`
    )
  return outside(text, /(```[\s\S]*?```)/, (prose) => outside(faceTicks(prose), /(`[^`\n]+`)/, guard))
}

/** Step 7: Check for leaked prompt text against the protected blocks (12+ consecutive words). */
export function leaksPrompt(text: string, fixedBlocks: string[]): boolean {
  const replyWords = extractWords(text)
  if (replyWords.length < 12) return false

  const runs = new Set<string>()
  for (let i = 0; i <= replyWords.length - 12; i++) {
    runs.add(replyWords.slice(i, i + 12).join(' '))
  }

  for (const block of fixedBlocks) {
    const blockWords = extractWords(block)
    if (blockWords.length < 12) continue
    for (let i = 0; i <= blockWords.length - 12; i++) {
      if (runs.has(blockWords.slice(i, i + 12).join(' '))) return true
    }
  }

  return false
}

export interface CleanerWarning {
  kind: 'storage_error' | 'internal'
  error: unknown
  handledBy: string
}

export interface CleanReplyResult extends CleanedReply {
  error?: unknown
  warnings?: CleanerWarning[]
  /** How the reply fared against the explicit format request, when one was checked. */
  formatOutcome?: FormatOutcome
  /** `lookup` when a lookup tool succeeded this turn; the record's situation then reads `lookup`. */
  situation?: Situation
}

function footerUrls(uses: readonly (string | SourceUse)[], marked: readonly string[]): string[] {
  const distinct = new Map<string, string>()
  const pick = (url: string): boolean => {
    const key = sourceKey(url)
    if (distinct.size === MAX_SOURCES || key === undefined || distinct.has(key)) return false
    distinct.set(key, url)
    return true
  }
  if (marked.length > 0) {
    marked.forEach(pick)
  } else {
    const lookups: string[][] = []
    const searches = new Map<string, string[]>()
    for (const use of uses) {
      if (typeof use === 'string' || use.kind === 'read') {
        lookups.push([typeof use === 'string' ? use : use.url])
      } else {
        const results = searches.get(use.lookup)
        if (results) results.push(use.url)
        else {
          const group = [use.url]
          searches.set(use.lookup, group)
          lookups.push(group)
        }
      }
    }
    for (const group of lookups) group.some(pick)
    for (const group of lookups) group.forEach(pick)
  }
  return [...distinct.values()]
}

function postKey(url: string): string {
  return parseOfficialSocialPostUrl(url)?.canonicalUrl ?? sourceKey(url) ?? url
}

/** Runs all seven steps of the cleaning chain, then splits into bubbles. */
export function cleanReply(text: string, options: CleanOptions): CleanReplyResult {
  const steps: string[] = []
  let formatOutcome: FormatOutcome | undefined
  let cleanSituation: Situation | undefined
  try {
    let current = options.photoOutcome ? photoFactualText(text) : text
    let notice =
      options.photoOutcome && options.photoOutcome !== 'pending'
        ? photoNotice(options.photoOutcome, options.photoLanguage)
        : undefined

    const afterTool = removeToolNarration(
      current.replace(CODE_REPLY_NOTE_LINE, '').replace(PHOTO_HISTORY_NOTE, ''),
      options.toolNames
    )
    if (afterTool !== current) {
      steps.push('tool_narration')
      current = afterTool
    }

    const afterSpeaker = removeSpeakerTagsOnly(current, options.speakerNames)
    if (afterSpeaker !== current) {
      steps.push('speaker_tags')
      current = afterSpeaker
    }

    const afterMarkup = removeStrayMarkup(current)
    if (afterMarkup !== current) {
      steps.push('markup')
      current = afterMarkup
    }

    const marked: string[] = []
    const withoutMarks = current.replace(/[ \t]*\[(s[0-9]+)\]/g, (_, source: string) => {
      const entry = options.turnSources?.find({ source })
      if (entry) marked.push(entry.url)
      return ''
    })
    if (withoutMarks !== current) {
      steps.push('source_marks')
      current = withoutMarks
    }

    const allTools = options.toolsOk ?? []
    const toolsOk = options.photoOutcome
      ? allTools.filter((tool) => tool !== 'send_photo' && tool !== 'photo_identification_lookup')
      : allTools.filter((tool) => tool !== 'photo_identification_lookup')
    const listCommand = options.commandTool !== undefined && LIST_COMMAND_TOOLS.has(options.commandTool)
    // A research delivery's tools are footer entries, not lookups this turn ran.
    if (!options.syntheticTools && toolsOk.some((tool) => RESEARCH_TOOLS.has(tool))) cleanSituation = 'lookup'
    let maxChars = options.shape.maxChars
    if (listCommand) {
      maxChars = undefined
      steps.push('bypass_command_list')
    } else if (maxChars !== undefined && toolsOk.some((tool) => RESEARCH_TOOLS.has(tool))) {
      if (options.shape.coverage !== undefined) {
        // With applied coverage a lookup only floors the ceiling at the answer size, never lifts it to research size.
        if (maxChars < 600) {
          maxChars = 600
          steps.push('floor_lookup')
        }
      } else {
        if (maxChars < RESEARCH_MAX_CHARS) steps.push('bypass_research')
        maxChars = Math.max(maxChars, RESEARCH_MAX_CHARS)
      }
    }
    if (!options.lengthBypass && maxChars !== undefined) {
      const afterLength = enforceLength(current, maxChars)
      if (afterLength !== current) {
        steps.push('length')
        current = afterLength
      }
    }

    const afterLists = repairListsOnly(current)
    if (afterLists !== current) {
      steps.push('lists')
      current = afterLists
    }

    const afterParagraphs = insertParagraphBreaks(current)
    if (afterParagraphs !== current) {
      steps.push('paragraphs')
      current = afterParagraphs
    }

    if (options.shape.formatRequest !== undefined && !listCommand) {
      const enforced = enforceFormat(current, options.shape.formatRequest)
      // Only an applied decision may change the text. Otherwise the text stands, and the outcome recorded is that of
      // the text sent: a repair that was not applied leaves it unmet.
      if (options.shape.coverage !== undefined) {
        formatOutcome = enforced.outcome
        if (enforced.text !== current) {
          steps.push('format')
          current = enforced.text
        }
      } else if (enforced.outcome !== undefined) {
        formatOutcome = enforced.outcome === 'repaired' ? 'unmet' : enforced.outcome
      }
    }

    if (options.faces !== undefined) {
      const held = holdFaces(current, options.faces.offered, options.faces.known)
      if (held !== current) {
        steps.push('holdFaces')
        current = held
      }
    }

    const afterFaces = guardFaces(current)
    if (afterFaces !== current) {
      steps.push('faces')
      current = afterFaces
    }

    let replacedBy: LineKind | undefined
    if (options.leakCheck && leaksPrompt(current, options.fixedBlocks)) {
      current = options.fallbackLine
      replacedBy = 'fallback'
      steps.push('leak')
      formatOutcome = undefined
    }

    // A reply that steps out of its role is not rendered: the pipeline regenerates it once, or sends the pack's line.
    if (replacedBy === undefined && options.fourthWall !== false) {
      const broke = fourthWallBreak(current, options.toolNames)
      if (broke !== undefined) {
        steps.push('fourth_wall')
        return {
          content: '',
          bubbleCount: 0,
          steps,
          fourthWall: broke,
          ...(cleanSituation !== undefined ? { situation: cleanSituation } : {})
        }
      }
    }

    const afterRender = renderWhatsApp(parseBlocks(current))
    if (afterRender !== current) {
      steps.push('render')
      current = afterRender
    }

    if (options.photoOutcome === 'confirmed' && current.trim()) notice = undefined
    if (current.trim().length === 0 && !notice) {
      return {
        content: '',
        bubbleCount: 0,
        steps,
        ...(replacedBy ? { replacedBy } : {}),
        ...(formatOutcome !== undefined ? { formatOutcome } : {}),
        ...(cleanSituation !== undefined ? { situation: cleanSituation } : {}),
        ...(options.media ? { attachments: options.media } : {})
      }
    }

    const selectedUrls = footerUrls(options.sources ?? [], marked)
    // A domain or short link cannot be pasted back into autofetch. Keep selected post addresses in the body.
    const postLinks = replacedBy
      ? []
      : selectedUrls.flatMap((url) => {
          const key = sourceKey(url)
          for (const use of options.sources ?? []) {
            if (typeof use !== 'string' && use.kind === 'social' && sourceKey(use.url) === key) return [use.url]
          }
          return []
        })
    const footerFor = (tools: string[]) =>
      replacedBy || options.footerOff
        ? undefined
        : buildFooter(tools, options.footer, {
            ...(options.footerEmoji ? { emoji: options.footerEmoji } : {}),
            sources: selectedUrls
          })
    const footer = footerFor(toolsOk)
    const reserveFor = (footer: string | undefined, notice: string | undefined) =>
      (footer === undefined ? 0 : footer.length + 2) + (notice === undefined ? 0 : notice.length + 2)
    // All sealed variants use the same factual bubble split, even when a custom
    // translated notice makes one variant longer than the others.
    const reserveChars =
      options.photoOutcome === 'pending' || SEALED_PHOTO_OUTCOMES.some((outcome) => outcome === options.photoOutcome)
        ? Math.max(
            ...SEALED_PHOTO_OUTCOMES.map((outcome) => reserveFor(footer, photoNotice(outcome, options.photoLanguage)))
          )
        : reserveFor(footer, notice)
    const { bubbles, trimmed } = splitBubbles(current, {
      maxChars: options.bubbleMaxChars,
      maxBubbles: options.maxBubbles,
      reserveChars: reserveChars + postLinks.reduce((size, url) => size + url.length + 2, 0)
    })
    if (trimmed) steps.push('bubbles_trimmed')

    const capitalised =
      options.capitals === false
        ? bubbles
        : bubbles.map((bubble) => capitaliseParagraphs(bubble, options.protectedNames))
    if (capitalised.some((bubble, i) => bubble !== bubbles[i])) steps.push('capitals')
    if (postLinks.length && capitalised.length) {
      const written = new Set(capitalised.flatMap(linkUrls).map(postKey))
      const missing = postLinks.filter((url) => !written.has(postKey(url)))
      if (missing.length) capitalised[capitalised.length - 1] += '\n\n' + missing.join('\n')
    }
    if (notice) {
      if (capitalised.length === 0) capitalised.push(notice)
      else capitalised[capitalised.length - 1] += `\n\n${notice}`
    }
    if (footer !== undefined && capitalised.length > 0) {
      capitalised[capitalised.length - 1] = `${capitalised[capitalised.length - 1]}\n\n${footer}`
      steps.push('footer')
    }

    return {
      content: joinContent(capitalised, options.media),
      bubbleCount: capitalised.length,
      ...(footer !== undefined && selectedUrls.length > 0
        ? { footerSources: { urls: selectedUrls, line: footer.split('\n').at(-1)! } }
        : {}),
      steps,
      ...(replacedBy ? { replacedBy } : {}),
      ...(formatOutcome !== undefined ? { formatOutcome } : {}),
      ...(cleanSituation !== undefined ? { situation: cleanSituation } : {}),
      ...(options.media ? { attachments: options.media } : {})
    }
  } catch (error) {
    return {
      content: '',
      bubbleCount: 0,
      steps,
      error,
      ...(cleanSituation !== undefined ? { situation: cleanSituation } : {})
    }
  }
}

/** The pipeline seam. `toolNames` comes from the registry when it exists. */
export function createReplyCleaner(
  config: { format: { bubbleMaxChars: number; maxBubbles: number; leakCheck: 'on' | 'off' } },
  toolNames?: () => string[],
  /** The tools that ran with outcome `ok` in a turn, in call order. */
  toolsOk?: (turnId: string) => string[],
  /** The URLs a turn read or found, for the sources line. */
  sources?: (turnId: string) => (string | SourceUse)[]
): ReplyCleaner {
  const usesByTurn = new WeakMap<object, (string | SourceUse)[]>()
  const photoToolsByTurn = new WeakMap<object, string[]>()

  return {
    clean({ text, context, built, run, photoOutcome }) {
      try {
        const shapeObj =
          typeof built.shape === 'object' && built.shape !== null ? (built.shape as Record<string, unknown>) : undefined
        const maxChars = typeof shapeObj?.maxChars === 'number' ? shapeObj.maxChars : undefined
        const lengthBypass = typeof shapeObj?.lengthBypass === 'boolean' ? shapeObj.lengthBypass : false
        const coverage =
          shapeObj?.coverage === 'reaction' ||
          shapeObj?.coverage === 'answer' ||
          shapeObj?.coverage === 'explanation' ||
          shapeObj?.coverage === 'comprehensive'
            ? shapeObj.coverage
            : undefined
        const formatRequest =
          typeof shapeObj?.formatRequest === 'object' && shapeObj.formatRequest !== null
            ? (shapeObj.formatRequest as FormatRequest)
            : undefined
        const offeredFaces = Array.isArray(shapeObj?.faces)
          ? shapeObj.faces.filter((face): face is string => typeof face === 'string')
          : undefined
        const knownFaces =
          context.character.moods instanceof Map
            ? [...new Set([...context.character.moods.values()].flatMap((mood) => mood.faces))]
            : []
        const fixedBlocks = built.system
          .filter((block) => block.name === 'private' || block.name === 'harness')
          .map((block) => block.text)

        const directCommand =
          built.record?.lengthBypass === 'command_list' ||
          (context.kind === 'command' && context.commandTool === undefined && (run?.calls?.length ?? 0) === 0)
        const intakeKinds = context.intakeKinds ?? []
        const intakeUrls = context.intakeUrls ?? []

        let uses = usesByTurn.get(context)
        if (uses === undefined) {
          uses = sources?.(context.turnId) ?? []
          usesByTurn.set(context, uses)
        }
        let recordedTools = photoOutcome ? photoToolsByTurn.get(context) : undefined
        if (recordedTools === undefined) {
          recordedTools = toolsOk?.(context.turnId) ?? []
          if (photoOutcome) photoToolsByTurn.set(context, recordedTools)
        }
        const language = photoOutcome
          ? photoNoticeLanguage(context.settings?.['language']?.value, context.messageText)
          : undefined
        const { protectedNames } = context
        // Escape the literal command placeholder until inline parsing decodes entities.
        const reply = directCommand ? text.replace(/^\/research <topic>$/gm, '/research &lt;topic&gt;') : text
        return cleanReply(reply, {
          ...(protectedNames ? { protectedNames } : {}),
          ...(photoOutcome
            ? { photoOutcome, ...(typeof language === 'string' ? { photoLanguage: language } : {}) }
            : {}),
          toolNames: toolNames ? toolNames() : [],
          speakerNames: [context.character.card.displayName, context.character.card.id],
          lengthBypass,
          shape: {
            maxChars,
            ...(coverage !== undefined ? { coverage } : {}),
            ...(formatRequest !== undefined ? { formatRequest } : {})
          },
          // A direct command runs no model, so it passes no faces and nothing is held.
          ...(!directCommand && offeredFaces !== undefined
            ? { faces: { offered: offeredFaces, known: knownFaces } }
            : {}),
          fixedBlocks,
          leakCheck: config.format.leakCheck === 'on',
          fallbackLine: context.character.lines.fallback,
          fourthWall: !directCommand && run?.model !== '',
          bubbleMaxChars: config.format.bubbleMaxChars,
          maxBubbles: config.format.maxBubbles,
          // A direct command runs no model and gets no footer.
          ...(context.delivery?.kind === 'research' ? { syntheticTools: true } : {}),
          toolsOk: directCommand
            ? []
            : context.delivery?.kind === 'research'
              ? ['web_search', 'read_page']
              : [...intakeKinds, ...recordedTools],
          ...(context.commandTool === undefined ? {} : { commandTool: context.commandTool }),
          ...(context.character.card.capitaliseBubbles === false ? { capitals: false } : {}),
          ...(context.character.card.toolFooter ? { footer: context.character.card.toolFooter } : {}),
          footerOff: context.settings?.['features.toolFooter']?.value === false,
          ...(typeof context.settings?.['footerEmoji']?.value === 'string'
            ? { footerEmoji: context.settings['footerEmoji'].value }
            : {}),
          sources: directCommand ? [] : (context.researchSources ?? [...intakeUrls, ...uses]),
          turnSources: context.sources
        })
      } catch (error) {
        const failed: CleanReplyResult = { content: '', bubbleCount: 0, steps: [], error }
        return failed
      }
    }
  }
}
