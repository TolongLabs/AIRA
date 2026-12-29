import type { Config } from '../config/schema.js'

export type SearchPrivacy = Config['search']['privacy']

/** Never include the input in the failure. A local refusal must not start a provider retry. */
export class PrivateSearchError extends Error {
  constructor() {
    super('public keywords only')
  }
}

// Classify each digit run in context. Never remove numbers from the text sent to a provider.
export function hasPhoneNumber(query: string): boolean {
  const text = query.replace(/\b(?:19|20)\d{2}[-/]\d{2}[-/]\d{2}(?=T\d|\b)/gi, 'date')
  for (const match of text.matchAll(/\+?\d(?:[\s().+-]*\d){7,}/g)) {
    const run = match[0]
    const before = text.slice(0, match.index)
    if (/^(?:\+|0)|\d{8}/.test(run) || /\b(?:tel|phone|mobile|call|contact|whatsapp|number|sms|fax)\W*$/i.test(before))
      return true
    // Treat comparisons as separate tokens. Keep other separated phone formats protected.
    const otherDigits = run.replace(/\b(?:19|20)\d{2}(?:[\s-]+(?:19|20)\d{2})+\b/g, '').replace(/\D/g, '')
    if (otherDigits.length < 8) continue
    if (/^\d{4,5}(?:\s+\d{4,5})+$/.test(run) && /\p{L}\s+$/u.test(before)) continue
    if (/^\d{1,3}(?:\.\d{1,3})+(?:\s+(?:-\s+)?(?:\d{1,3}(?:\.\d{1,3})+|(?:19|20)\d{2}))+$/u.test(run)) continue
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
const ROAD =
  /^(?:(?:jalan|jln\.?|lorong|persiaran|lebuhraya)\s+[^,\n]+|((?:(?:[\p{L}.'/-]+|\d{1,3}(?:st|nd|rd|th))\s+){1,5})(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd|court|ct|way|place|pl)\b\.?)/iu
const QUANTITY = /^(?:sec(?:ond)?s?|mins?|minutes?|hrs?|hours?|days?|km|miles?|gb|tb|wheel|star)\b/i
const MONTH =
  /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\S/i

function streetAddress(query: string) {
  // Scan house numbers independently so skipping a year or quantity cannot hide a later address.
  for (const match of query.matchAll(/\b(no\.?\s*)?(\d{1,5}[a-z]?)(,?)\s+/gi)) {
    const [, marker, number, comma] = match
    const rest = query.slice(match.index + match[0].length)
    const road = ROAD.exec(rest)
    if (!road) continue
    const before = query.slice(0, match.index)
    const after = rest.slice(road[0].length)
    if (!marker && !comma) {
      if (/^(?:19|20)\d{2}$/.test(number!)) continue
      const name = road[1]
      if (name && (QUANTITY.test(name) || (Number(number) <= 31 && MONTH.test(name)))) continue
      if (name && /\b(?:near|from|at|in|to|by|on)\b/i.test(name)) continue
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
