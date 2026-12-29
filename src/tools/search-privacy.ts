import type { Config } from '../config/schema.js'

export type SearchPrivacy = Config['search']['privacy']

/** Never include the input in the failure. A local refusal must not start a provider retry. */
export class PrivateSearchError extends Error {
  constructor() {
    super('public keywords only')
  }
}

const CONTACT = /[^\s@]+@[^\s@]+\.[^\s@]+|(?:^|[^\p{L}\d])(?:\+?\d[\s().-]*){9,15}(?!\d)/u
const CREDENTIAL =
  /\b(?:bearer\s+(?!authentication\b|authorization\b)[\w.-]{8,}|(?:treg_|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/i
const SECRET_VALUE =
  /(?:\b|_)(?:password|passcode|pin|otp|(?:access|verification|security|door|gate|login|one[- ]time)[ -]?code|(?:api|private)[ _-]?key|(?:access[ _-]?)?token|kata laluan|kod akses)\b(?:\s*[:=]\s*\S|\s+(?:(?:is|ialah)\s+\S|(?=\S*\d)\S{4,}))/i
const PRIVATE =
  /\b(?:confidential|strictly private|internal only|do not share|rahsia)\s*[:=-]|\b(?:confidential|private|internal)\s+(?:project|codename|memo|document)\s+\S/i

// Only generalise a numbered street when the remaining locality is supplied separately.
const STREET =
  /\b(?:no\.?\s*)?\d{1,5}[a-z]?\s*,?\s+(?:(?:jalan|jln\.?|lorong|persiaran|lebuhraya)\s+[^,\n]+|(?:[\p{L}\d.'/-]+\s+){1,5}(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd|court|ct|way|place|pl)\b\.?)/iu
const LOCALITY = /^,\s*([\p{L}][\p{L}\p{M} .'-]{1,60})$/u
const PERSONAL =
  /\b(?:unit|apartment|apt\.?|flat|suite)\s*[:#-]?\s*\d|\b(?:home address|my address|alamat rumah)(?:\s*[:=]|\s+(?:is\s+)?\d)/i

export function publicSearchText(input: string, privacy: SearchPrivacy = 'balanced'): string {
  const query = input.trim()
  const check = query.normalize('NFKC').replace(/\p{Cf}/gu, '')
  if (
    !check ||
    CONTACT.test(check) ||
    CREDENTIAL.test(check) ||
    SECRET_VALUE.test(check) ||
    PRIVATE.test(check) ||
    PERSONAL.test(check) ||
    /https?:\/\/[^\s/]*@/i.test(check)
  )
    throw new PrivateSearchError()

  const street = STREET.exec(check)
  if (!street) return query
  const locality = LOCALITY.exec(check.slice(street.index + street[0].length))
  if (privacy === 'strict' || !locality) throw new PrivateSearchError()
  return check.slice(0, street.index) + locality[1]
}
