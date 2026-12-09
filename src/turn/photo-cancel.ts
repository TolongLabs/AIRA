import { hasPhotoCueWord } from './photo-cue.js'

const SCOPED_CANCELLATION =
  /^(?:actually,?\s+)?(?:please\s+)?(?:cancel\s+(?:that|it)|scratch\s+that|forget\s+it|(?:(?:i|i['’]ve)\s+)?changed\s+my\s+mind|batalkan(?:\s+(?:itu|yang tadi))?|tak jadi|(?:saya\s+)?(?:(?:dah|sudah)\s+)?(?:ubah|tukar) fikiran|算了|取消(?:那个|那個|刚才的|剛才的)?|我?改[变變]?主意了?)(?:,?\s+please)?[.!。！]*$/iu
const NEGATED = [
  /\b(?:no\s+(?:(?:more\s+)?(?:photos?|pics?|pictures?|images?|portraits?)|need|thanks)|do\s+not|don['’]?t|never|not\s+(?:send|show|need|want|now|yet|a\s+photo))\b/iu,
  /\b(?:without|skip)\s+(?:a\s+|the\s+)?(?:photos?|pictures?|images?|portraits?)\b/iu,
  /\bwithout\s+(?:sending|showing|attaching)\b/iu,
  /\b(?:(?:text|facts?|words?|description)\s+only|only\s+(?:text|facts?|words?)|changed my mind|cancel (?:that|it)|scratch that|forget it)\b/iu,
  /\b(?:jangan|tak\s+(?:nak|mahu|perlu|payah|usah)|tidak\s+(?:mahu|perlu|usah))\b|不要|不用|不需要|不必|别发|別發|别再|別再|不想|无需|無需/iu
]

export function isPhotoCancellation(text: string): boolean {
  const normalized = text.trim()
  return (
    SCOPED_CANCELLATION.test(normalized) ||
    (hasPhotoCueWord(normalized) && NEGATED.some((pattern) => pattern.test(normalized)))
  )
}
