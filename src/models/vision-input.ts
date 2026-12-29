import type { PhotoRunPhase, ReplyVision } from '../turn/types.js'
import { ModelError, type ModelMessage } from './types.js'

/** Only a reply or a factual photo answer may use input images. Never expose them to preparation. */
export function visionForPhase(vision: ReplyVision | undefined, phase: PhotoRunPhase | undefined) {
  return vision?.images.length && (!phase || phase === 'photo-facts') ? vision : undefined
}

/** Bind once to the original question. Tool results can follow it without changing the image owner. */
export function bindImageInput(messages: ModelMessage[], vision: ReplyVision) {
  const current = messages[vision.messageIndex]
  if (current?.role !== 'user') throw new ModelError('transient', 'missing image user message')
  const replace = (message: ModelMessage) => {
    const copy = messages.slice()
    copy[vision.messageIndex] = message
    return copy
  }
  return {
    withPixels: () => replace({ role: 'user', content: current.content, images: vision.images }),
    withEvidence: (text: string) => replace({ role: 'user', content: current.content + '\n\n' + text })
  }
}
