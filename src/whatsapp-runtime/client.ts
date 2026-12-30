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
        const text = await response.text()
        if (response.ok || response.status === 400) return true
        // A refusal of the event itself is final. A lease held by another runtime says nothing about the event.
        return response.status === 409 && JSON.parse(text)?.error?.code !== 'runtime_conflict'
      } catch {
        return false
      }
    }
  }
}
