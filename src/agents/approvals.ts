const yes = /^(?:ye+s+|ye+p+|yeah+|yup+|sure(?: thing)?|ok+|okay+|sounds good|ya|boleh|please do)$/
const send = /^(?:send(?: it| this)?|go ahead(?: and send it)?|go for it|do it|confirm|teruskan|hantar)$/
const cancel = /^(?:no+|nope|nah|cancel(?: it| this)?|stop|don'?t send(?: it)?|do not send(?: it)?|tak|batal)$/

function polite(words: string) {
  return words.replace(/^(?:please|pls|plz) (?!do$)/, '').replace(/ (?:please|pls|plz|thanks|thank you)$/, '')
}

/** Match a whole decision. Extra words, questions and mixed instructions never authorize a send. */
export function decision(text: string): 'send' | 'cancel' | 'unclear' | undefined {
  if (text.trim().length > 96) return
  const words = text
    .trim()
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/[,.!\s]+/gu, ' ')
    .trim()
    .replace(/ ?🙏[🏻-🏿]?$/u, '')
  if (/^(?:1|✅|👍[🏻-🏿]?)$/u.test(words)) return 'send'
  if (/^(?:2|❌|👎[🏻-🏿]?)$/u.test(words)) return 'cancel'

  // Strip only matching signals. A conflicting number or emoji must still prevent a match.
  const positive = polite(words.replace(/^1 /, '').replace(/ ?(?:👍[🏻-🏿]?|✅)$/u, ''))
  const action = positive.replace(/^(?:ye+s+|yep|yeah|yup|sure|ok|okay) (?:please |pls |plz )?/, '')
  if (yes.test(positive) || send.test(action)) return 'send'
  const negative = polite(words.replace(/^2 /, '').replace(/ ?(?:👎[🏻-🏿]?|❌)$/u, ''))
  if (cancel.test(negative) || /^(?:no|nope) cancel(?: it)?$/.test(negative)) return 'cancel'
  if (/^(?:1|2|yes|no|yep|yeah|sure|ok|okay|maybe|wait|go ahead|send|cancel|not yet)\b/.test(words)) return 'unclear'
}
