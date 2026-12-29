type Decision = 'send' | 'cancel' | 'unclear'

const phrases: [RegExp, Decision | 'polite'][] = [
  [/^(?:1|ye+s+|ye+p+|yeah+|yup+|sure(?: thing)?|ok+|okay+|sounds good|ya|boleh|✅|👍[🏻-🏿]?)(?: |$)/u, 'send'],
  [
    /^(?:send(?: it| this)?|go ahead(?: and send it)?|go for it|please do$|do it|confirm|teruskan|hantar)(?: |$)/,
    'send'
  ],
  [
    /^(?:2|no+|nope|nah|cancel(?: it| this)?|stop|don'?t send(?: it)?|do not send(?: it)?|tak|batal|❌|👎[🏻-🏿]?)(?: |$)/u,
    'cancel'
  ],
  [/^(?:please|pls|plz|thanks|thank you|🙏[🏻-🏿]?)(?: |$)/u, 'polite'],
  [/^(?:maybe|wait|not yet|later|not now|yet|but|or|hold on)(?: |$)/, 'unclear']
]

/** Consume whole phrases. Unrelated words belong to ordinary chat, even after “ok” or “2”. */
export function decision(text: string): Decision | undefined {
  if ([...text].length > 96) return
  let rest = text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/^\s*([12])\s*[):–—-](?=\s|$)/u, '$1 ')
    .replace(/(👍[🏻-🏿]?|👎[🏻-🏿]?|✅|❌|🙏[🏻-🏿]?)\uFE0F?/gu, ' $1 ')
    .replace(/[,.!?\s]+/gu, ' ')
    .trim()
  let choice: Decision | undefined
  while (rest) {
    const phrase = phrases.find(([pattern]) => pattern.test(rest))
    if (!phrase) return
    const [pattern, meaning] = phrase
    rest = rest.replace(pattern, '')
    if (meaning === 'polite') continue
    choice = choice && choice !== meaning ? 'unclear' : meaning
  }
  return choice && /[?？]/u.test(text) ? 'unclear' : choice
}
