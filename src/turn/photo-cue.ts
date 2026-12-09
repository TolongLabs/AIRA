// The model-free photo cue (docs/trd/tools.md#requested-web-photos). A cue only decides that a turn is owned by
// the photo route; the forced decision step decides whether a photo is wanted and of what.

export type PhotoCueKind = 'word' | 'photo-reply' | 'photo-follow-up'

export interface PhotoCueInput {
  /** The authored text, mentions and think prefix already removed. */
  text: string
  /** The message quotes a bot message that carried a delivered photo. */
  quotesBotPhoto: boolean
  /** The sender's previous turn in this chat was a photo turn, of any outcome, within 10 minutes. */
  recentPhotoTurn: boolean
}

/** Latin-script cue words and phrases (English, Malay and chat shorthand). Matched on word boundaries. */
const LATIN_CUES = [
  // Nouns for a picture.
  'photos?',
  'fotos?',
  'potos?',
  'pics?',
  'pix',
  'picc?s',
  'pictures?',
  'images?',
  'imgs?',
  'snapshots?',
  'wallpapers?',
  'gambar',
  'gmbr',
  'gamba',
  'gbr',
  // Asking to see.
  'show (?:me|us)',
  'shw me',
  'let me see',
  'lemme see',
  'can i see',
  'could i see',
  'may i see',
  'wanna see',
  'want to see',
  'i want to see',
  'what (?:does|do|did) .{1,60} look like',
  'how (?:does|do) .{1,60} look',
  'tunjuk(?:kan)?',
  'tengok',
  'nak tgk',
  'tgk',
  'rupa (?:dia|nya)',
  'macam mana rupa'
]

/** Han-script cue fragments (Simplified and Traditional). Matched anywhere. */
const HAN_CUES = [
  '照片',
  '相片',
  '图片',
  '圖片',
  '图',
  '圖',
  '看看',
  '看一下',
  '看一看',
  '发张',
  '發張',
  '来张',
  '來張',
  '长什么样',
  '長什麼樣'
]

const LATIN = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${LATIN_CUES.join('|')})(?=$|[^\\p{L}\\p{N}])`, 'iu')
const HAN = new RegExp(HAN_CUES.join('|'), 'u')
const CAMERA = /[\u{1F4F7}\u{1F4F8}\u{1F5BC}]/u

/** True when the text holds a cue word. Pure. */
export function hasPhotoCueWord(text: string): boolean {
  const folded = text.normalize('NFKC')
  return LATIN.test(folded) || HAN.test(folded) || CAMERA.test(folded)
}

/** The reason a message is owned by the photo route, or undefined when it is passed. Pure. */
export function photoCue(input: PhotoCueInput): PhotoCueKind | undefined {
  if (hasPhotoCueWord(input.text)) return 'word'
  if (input.quotesBotPhoto) return 'photo-reply'
  if (input.recentPhotoTurn) return 'photo-follow-up'
  return undefined
}
