const yes = /^(?:ye+s+|ye+p+|yeah+|yup+|sure(?: thing)?|ok+|okay+|sounds good|ya|boleh)$/
const send = /^(?:send(?: it| this)?|go ahead(?: and send it)?|go for it|do it|confirm|teruskan|hantar)$/
const cancel = /^(?:no+|nope|nah|cancel(?: it| this)?|stop|don'?t send(?: it)?|do not send(?: it)?|tak|batal)$/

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
    .replace(/^(?:please|pls|plz) (?!do$)/, '')
    .replace(/ (?:please|pls|plz|thanks|thank you)$/, '')
  if (yes.test(words) || send.test(words) || /^(?:1|✅|👍[🏻-🏿]?|please do)$/u.test(words)) return 'send'
  if (cancel.test(words) || /^(?:2|❌|👎[🏻-🏿]?)$/u.test(words)) return 'cancel'
  const rest = words.replace(/^(?:ye+s+|yep|yeah|yup|sure|ok|okay|1) (?:please |pls |plz )?/, '')
  if (rest !== words && send.test(rest)) return 'send'
  if (/^(?:no|nope|2) cancel(?: it)?$/.test(words)) return 'cancel'
  if (/^(?:1|2|yes|no|yep|yeah|sure|ok|okay|maybe|wait|go ahead|send|cancel|not yet)\b/.test(words)) return 'unclear'
}
