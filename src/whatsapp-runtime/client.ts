import { answerSchema, LINK_EVENT_PATH, LINK_SYNC_PATH, type LinkAnswer } from '../whatsapp/protocol.js'

export interface LinkClient {
  /** Undefined: no valid answer. */
  sync(body: unknown): Promise<LinkAnswer | undefined>
  /** False: the core did not judge the event, so it is sent again. */
  event(body: unknown): Promise<boolean>
}

export function createLinkClient(url: string, token: string, timeoutMs = 3000): LinkClient {
  const post = (path: string, body: unknown) =>
    fetch(new URL(path, url), {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    })
  return {
    async sync(body) {
      try {
        const response = await post(LINK_SYNC_PATH, body)
        const text = await response.text()
        return response.ok ? answerSchema.parse(JSON.parse(text)) : undefined
      } catch {
        return undefined
      }
    },
    async event(body) {
      try {
        const response = await post(LINK_EVENT_PATH, body)
        await response.text()
        // A refusal of the event itself is final.
        return response.ok || response.status === 400 || response.status === 409
      } catch {
        return false
      }
    }
  }
}
