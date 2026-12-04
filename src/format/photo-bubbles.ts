import { BUBBLE_BREAK, NO_REPLY } from '../gateway/response.js'
import { GATEWAY_CHUNK_LIMIT } from './bubbles.js'

/** The exact ordered text units the owned v3 adapter sends. No replay or semantic cleanup. */
export function photoReplyBubbles(content: string): string[] | null {
  if (content.length > 32768 || content === NO_REPLY) return null
  const bubbles = content.split(`\n${BUBBLE_BREAK}\n`)
  if (
    bubbles.length > 32 ||
    bubbles.some(
      (part) =>
        !part.trim() ||
        part.length >= GATEWAY_CHUNK_LIMIT ||
        part.includes(BUBBLE_BREAK) ||
        part.split(/\r?\n/).some((line) => line.trimStart().startsWith('MEDIA:'))
    )
  )
    return null
  return bubbles
}
