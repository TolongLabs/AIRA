export const NOT_SENT_DELIMITER = '<<<if_not_shown>>>'
export const photoOfferSentence = 'You can show a photo of what the member asks to see.'

export type PhotoBriefOutcome = 'prepared' | 'not_found' | 'rate_limited' | 'switched_off' | 'no_request'

export function photoOutcomeBrief(outcome: PhotoBriefOutcome, subject?: string): string {
  const label = subject?.replace(/[<>]/gu, '').trim()
  const target = label ? ` of <photo_subject>${label}</photo_subject>` : ''
  const instructions: Record<PhotoBriefOutcome, string> = {
    prepared:
      `You are showing the member a photo${target} with this reply. Answer anything else they asked, or give a short reply in your own voice. Do not describe the photo. ` +
      `Finish your reply, then write ${NOT_SENT_DELIMITER} on its own line, followed by one short line in your own voice for when the photo does not reach the member.`,
    not_found:
      `You looked but found no good photo${target} this time. ` +
      'Say so briefly in your own words and answer any other question. ' +
      'No image will be shown. Do not draw, create, offer or claim a substitute picture or illustration.',
    rate_limited: 'You will show more photos in a little while. Tell the member briefly in your own words.',
    switched_off:
      'You do not show photos in this chat. Only if asked for one, say photos are off here in your own words. ' +
      'You did not search for a photo. If they declined a photo or just mentioned one, leave this out. ' +
      'Answer other questions normally.',
    no_request:
      'You can show real photos when asked. No photo goes with this reply. ' +
      'If they want a particular photo and more than one subject fits, ask which one they mean. ' +
      'Otherwise answer normally.'
  }
  if (outcome === 'switched_off') return instructions[outcome]
  return `${instructions[outcome]} If you ever said you could not show photos, you were mistaken; do not repeat it.`
}

export function splitNotSentLine(text: string): { reply: string; notSent?: string } {
  const [reply = '', alternate] = text.split(NOT_SENT_DELIMITER, 2)
  const notSent = alternate
    ?.split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 200)
  return { reply: reply.trim(), ...(notSent ? { notSent } : {}) }
}
