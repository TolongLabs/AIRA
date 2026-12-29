import type { Config } from '../config/schema.js'

export type SearchPrivacy = Config['search']['privacy']

/** Never include the input in the failure. A local refusal must not start a provider retry. */
export class PrivateSearchError extends Error {
  constructor() {
    super('public keywords only')
  }
}

// Dates and side-by-side years, model numbers or versions are not one dialling sequence.
export function hasPhoneNumber(query: string): boolean {
  const text = query
    .replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, 'date')
    .replace(/\b\d{1,2}\.\d{1,2}(?:\s+\d{1,2}\.\d{1,2})+\b/g, 'versions')
  for (const [run] of text.matchAll(/\+?\d(?:[\s().+-]*\d){7,}/g)) {
    if (/^\d{4}(?:\s+\d{4})+$/.test(run) && /\b(?:19|20)\d{2}\b/.test(run)) continue
    return true
  }
  return false
}

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/
const CREDENTIAL =
  /\b(?:bearer\s+(?!authentication\b|authorization\b)[\w.-]{8,}|(?:treg_|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/i
const SECRET_VALUE =
  /(?:\b|_)(?:password|passcode|pin|otp|(?:access|verification|security|door|gate|login|one[- ]time)[ -]?code|(?:api|private)[ _-]?key|(?:access[ _-]?)?token|kata laluan|kod akses)\b(?:\s*[:=]\s*\S|\s+(?:(?:is|ialah)\s+\S|(?=\S*\d)\S{4,}))/i
const PRIVATE =
  /\b(?:confidential|strictly private|internal only|do not share|rahsia)\s*[:=-]|\b(?:confidential|private|internal)\s+(?:project|codename|memo|document)\s+\S/i

// Only generalise a numbered street when the remaining locality is supplied separately.
const STREET =
  /\b(no\.?\s*)?(\d{1,5}[a-z]?)(,?)\s+(?:(?:jalan|jln\.?|lorong|persiaran|lebuhraya)\s+[^,\n]+|((?:[\p{L}\d.'/-]+\s+){1,5})(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd|court|ct|way|place|pl)\b\.?)/giu

function streetAddress(query: string) {
  for (const match of query.matchAll(STREET)) {
    const [, marker, number, comma, name] = match
    const before = query.slice(0, match.index)
    const after = query.slice(match.index + match[0].length)
    if (!marker && !comma) {
      if (/^(?:19|20)\d{2}$/.test(number!)) continue
      // A count or duration can precede a public place or phrase such as "3 day road trip".
      if (name && /\b(?:near|from|at|in|to|by)\b/i.test(name)) continue
      if (name && after && !after.startsWith(',') && !/\b(?:near|at|to|from|dekat|di)\s+$/i.test(before)) continue
    }
    return { before, after }
  }
  return undefined
}

const LOCALITY = /^,\s*([\p{L}][\p{L}\p{M} .'-]{1,60})$/u
const PERSONAL =
  /\b(?:unit|apartment|apt\.?|flat|suite)\s*[:#-]?\s*\d|\b(?:home address|my address|alamat rumah)(?:\s*[:=]|\s+(?:is\s+)?\d)/i

export function publicSearchText(input: string, privacy: SearchPrivacy = 'balanced'): string {
  const query = input.trim()
  const check = query.normalize('NFKC').replace(/\p{Cf}/gu, '')
  if (
    !check ||
    EMAIL.test(check) ||
    hasPhoneNumber(check) ||
    CREDENTIAL.test(check) ||
    SECRET_VALUE.test(check) ||
    PRIVATE.test(check) ||
    PERSONAL.test(check) ||
    /https?:\/\/[^\s/]*@/i.test(check)
  )
    throw new PrivateSearchError()

  const street = streetAddress(check)
  if (!street) return query
  const locality = LOCALITY.exec(street.after)
  if (privacy === 'strict' || !locality) throw new PrivateSearchError()
  return street.before + locality[1]
}
