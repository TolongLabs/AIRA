// Checks a reply against an explicit format request and repairs what can be repaired without
// rewriting meaning (docs/trd/prompt-engine.md#format-requests): renumber a bulleted list, rebuild
// prose as a list, or cut at the last whole sentence inside a word or sentence limit.
import type { FormatRequest } from './request.js'

export type FormatOutcome = 'met' | 'repaired' | 'unmet'

/** Prose becomes a list only from 3 sentences; a list the model already wrote counts from 2 items. */
const MIN_LIST_ITEMS = 3
const MIN_EXISTING_ITEMS = 2
/** Words a period follows without ending the sentence, even before a lowercase word. */
const ABBREVIATIONS = new Set(['e.g', 'i.e', 'etc', 'vs', 'mr', 'mrs', 'ms', 'dr', 'st', 'approx', 'a.m', 'p.m', 'cf'])
const MIN_LIST_SHARE = 0.5

const BULLET_LINE = /^\s*[-*•]\s+\S/
const NUMBERED_LINE = /^\s*\d+[.)]\s+\S/
const ANY_LIST_LINE = /^\s*(?:[-*•]|\d+[.)])\s+\S/
const FACE_PREFIX = /^\(([^()\n]{1,20})\)[ \t]*/
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

function isFaceInner(inner: string): boolean {
  return !/[A-Za-z0-9]{2}/.test(inner)
}

/** Words counted by whitespace for Latin text and by character for CJK text. */
function countWords(text: string): number {
  let count = 0
  let inWord = false
  for (const ch of text) {
    if (CJK.test(ch)) {
      count++
      inWord = false
    } else if (/\s/u.test(ch)) {
      inWord = false
    } else if (!inWord) {
      count++
      inWord = true
    }
  }
  return count
}

interface Span {
  text: string
  start: number
  end: number
}

/** Sentence spans of one prose segment, past ellipses, decimals and lowercase continuations. */
function splitSegment(segment: string, offset: number): Span[] {
  const spans: Span[] = []
  const skipSpace = (i: number) => {
    let at = i
    while (at < segment.length && /\s/.test(segment.charAt(at))) at++
    return at
  }
  let start = skipSpace(0)
  for (let i = start; i < segment.length; i++) {
    const ch = segment.charAt(i)
    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '。' && ch !== '！' && ch !== '？') continue

    if (ch === '.') {
      const prev = segment.charAt(i - 1)
      const next = segment.charAt(i + 1)
      if (prev === '.' || next === '.') continue
      if (/\d/.test(prev) && /\d/.test(next)) continue
      // A period inside a word, such as a domain or a file name, never ends a sentence.
      if (/[\p{L}\p{N}]/u.test(next)) continue
      // A list marker such as "2." at the start of a line is not the end of a sentence.
      const lineStart = segment.lastIndexOf('\n', i - 1) + 1
      if (/^\s*\d{1,3}$/.test(segment.slice(lineStart, i))) continue
    }

    let end = i + 1
    while (
      end < segment.length &&
      (segment.charAt(end) === '!' ||
        segment.charAt(end) === '?' ||
        segment.charAt(end) === '！' ||
        segment.charAt(end) === '？')
    ) {
      end++
    }
    while (end < segment.length && /['"”’)\]]/.test(segment.charAt(end))) end++

    const afterSpace = segment.slice(end).match(/^[^\S\n]*([\s\S])/)
    const afterChar = afterSpace?.[1]
    // A lowercase word after a period continues the sentence only after an abbreviation or a single letter.
    if (afterChar !== undefined && /\p{Ll}/u.test(afterChar) && ch === '.') {
      const token = (segment.slice(0, i).match(/([A-Za-z.]+)$/)?.[1] ?? '').toLowerCase()
      if (token.length === 1 || ABBREVIATIONS.has(token)) {
        i = end - 1
        continue
      }
    }

    if (start < end) spans.push({ text: segment.slice(start, end), start: offset + start, end: offset + end })
    start = skipSpace(end)
    i = start - 1
  }

  let tailEnd = segment.length
  while (tailEnd > start && /\s/.test(segment.charAt(tailEnd - 1))) tailEnd--
  if (start < tailEnd) {
    spans.push({ text: segment.slice(start, tailEnd), start: offset + start, end: offset + tailEnd })
  }
  return spans
}

/** A trailing face belongs to the sentence before it, never to the next one. */
function attachFaces(text: string, spans: Span[]): Span[] {
  const out: Span[] = []
  for (const span of spans) {
    let current = span
    while (out.length > 0) {
      const match = current.text.match(FACE_PREFIX)
      const inner = match?.[1]
      if (match === null || inner === undefined || !isFaceInner(inner)) break
      const prev = out[out.length - 1]
      if (prev === undefined || text.slice(prev.end, current.start).trim() !== '') break
      prev.end = current.start + inner.length + 2
      prev.text = text.slice(prev.start, prev.end)
      const rest = current.text.slice(match[0].length)
      current = { text: rest, start: current.start + match[0].length, end: current.end }
      if (rest.trim() === '') break
    }
    if (current.text.trim() !== '') out.push(current)
  }
  return out
}

/** Sentence spans over the whole text; a code block is never split and holds no sentences. */
function sentenceSpans(text: string): Span[] {
  const spans: Span[] = []
  let pos = 0
  for (const match of text.matchAll(/```[\s\S]*?(?:```|$)/g)) {
    spans.push(...splitSegment(text.slice(pos, match.index), pos))
    pos = match.index + match[0].length
  }
  spans.push(...splitSegment(text.slice(pos), pos))
  return attachFaces(text, spans)
}

function countSentences(text: string): number {
  return sentenceSpans(text).length
}

function checkList(text: string, linePattern: RegExp): boolean {
  const lines = text.split('\n')
  if (lines.filter((line) => linePattern.test(line)).length < MIN_EXISTING_ITEMS) return false

  let itemWords = 0
  let totalWords = 0
  for (const line of lines) {
    if (linePattern.test(line)) {
      const words = countWords(line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, ''))
      itemWords += words
      totalWords += words
    } else {
      totalWords += countWords(line)
    }
  }
  return totalWords > 0 && itemWords / totalWords >= MIN_LIST_SHARE
}

function checkScore(text: string, max: number): boolean {
  const plain = text.replace(/[*_]/g, '')
  const pattern = new RegExp(String.raw`(?<![\d.])(\d{1,3}(?:\.\d)?)\s*(?:/|out\s+of)\s*${max}\b`, 'gi')
  for (const match of plain.matchAll(pattern)) {
    const raw = match[1]
    if (raw !== undefined && Number.parseFloat(raw) <= max) return true
  }
  if (max === 100) {
    for (const match of plain.matchAll(/(?<![\d.])(\d{1,3})\s?%/g)) {
      const raw = match[1]
      if (raw !== undefined && Number.parseInt(raw, 10) <= 100) return true
    }
  }
  return false
}

function withinLength(text: string, length: NonNullable<FormatRequest['length']>): boolean {
  return length.unit === 'words' ? countWords(text) <= length.max : countSentences(text) <= length.max
}

function rebuildFromProse(text: string, list: 'bullets' | 'numbered'): string | null {
  if (text.includes('```')) return null
  if (text.split('\n').some((line) => ANY_LIST_LINE.test(line))) return null

  const sentences = sentenceSpans(text).map((span) => text.slice(span.start, span.end))
  if (sentences.length < MIN_LIST_ITEMS) return null

  const first = sentences[0]
  const last = sentences[sentences.length - 1]
  if (first === undefined || last === undefined) return null
  let lead: string | null = null
  let closer: string | null = null
  let items: string[]
  if (sentences.length === MIN_LIST_ITEMS) {
    items = sentences
  } else if (sentences.length >= MIN_LIST_ITEMS + 2) {
    lead = first
    closer = last
    items = sentences.slice(1, -1)
  } else {
    lead = first
    items = sentences.slice(1)
  }
  if (items.length < MIN_LIST_ITEMS) return null

  const listLines = items.map((item, index) => (list === 'numbered' ? `${index + 1}. ${item}` : `- ${item}`))
  const body = [...(lead === null ? [] : [lead]), ...listLines].join('\n')
  return closer === null ? body : `${body}\n\n${closer}`
}

function renumberBullets(text: string): string | null {
  const lines = text.split('\n')
  if (lines.filter((line) => BULLET_LINE.test(line)).length < MIN_EXISTING_ITEMS) return null

  let n = 0
  return lines
    .map((line) => {
      const match = line.match(/^(\s*)[-*•]\s+(\S.*)$/)
      if (!match) return line
      n++
      return `${match[1]}${n}. ${match[2]}`
    })
    .join('\n')
}

/** Cuts at the last whole sentence inside the limit; keeps the text when no sentence fits. */
function cutToLength(text: string, length: NonNullable<FormatRequest['length']>): { text: string; met: boolean } {
  if (withinLength(text, length)) return { text, met: true }
  if (length.max < 1) return { text, met: false }

  const spans = sentenceSpans(text)
  if (length.unit === 'sentences') {
    const keep = spans[length.max - 1]
    if (keep === undefined) return { text, met: false }
    return { text: text.slice(0, keep.end).trimEnd(), met: true }
  }

  let keep: Span | undefined
  for (const span of spans) {
    if (countWords(text.slice(0, span.end)) <= length.max) keep = span
    else break
  }
  if (keep === undefined) return { text, met: false }
  return { text: text.slice(0, keep.end).trimEnd(), met: true }
}

/**
 * Checks the reply against the request and repairs a list or an over-long reply in place.
 * The outcome is undefined when the request holds no list, score or length kind to check.
 */
export function enforceFormat(text: string, request: FormatRequest): { text: string; outcome?: FormatOutcome } {
  const list = request.list
  const score = request.score
  const length = request.length
  if (list === null && score === null && length === null) return { text, outcome: undefined }

  const linePattern = list === 'numbered' ? NUMBERED_LINE : ANY_LIST_LINE
  const allMet = (candidate: string): boolean =>
    (list === null || checkList(candidate, linePattern)) &&
    (score === null || checkScore(candidate, score.max)) &&
    (length === null || withinLength(candidate, length))

  if (allMet(text)) return { text, outcome: 'met' }

  let current = text
  if (list !== null && !checkList(current, linePattern)) {
    const fromBullets = list === 'numbered' ? renumberBullets(current) : null
    const rebuilt = fromBullets ?? rebuildFromProse(current, list)
    if (rebuilt !== null && checkList(rebuilt, linePattern)) current = rebuilt
  }
  if (length !== null) current = cutToLength(current, length).text

  return { text: current, outcome: allMet(current) ? 'repaired' : 'unmet' }
}
