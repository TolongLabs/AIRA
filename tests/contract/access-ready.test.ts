import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { accessFlow, PHONE } from '../fixtures/whatsapp-runtime/access.js'

// Readiness of a managed installation (docs/trd/system.md#standalone-service-readiness). It is reported; it opens no
// route of the gateway that a disconnected Hermes route keeps closed. Invented values only.

const scope = { schemaVersion: 2, profile: 'fixture', routeId: randomUUID() }
const turn = { platform: 'whatsapp', kind: 'dm', chat: PHONE, sender: PHONE, mid: 'fixture-mid', text: 'words' }
const delivery = { ...scope, chat: PHONE, mid: 'fixture-mid', id: randomUUID() }
const photo = { schemaVersion: 3, profile: 'fixture', routeId: randomUUID(), chat: PHONE, kind: 'dm' }

const REQUESTS: [string, unknown][] = [
  ['/v1/aira/turn', { schemaVersion: 1, profile: 'fixture', ...turn }],
  ['/v2/aira/turn', { ...scope, ...turn }],
  ['/v2/aira/media-turn', { ...scope, ...turn, media: {} }],
  ['/v2/aira/delivery/claim', delivery],
  ['/v2/aira/delivery/ack', { ...delivery, outcome: 'confirmed' }],
  ['/v2/aira/reminders/poll', scope],
  ['/v2/aira/reminders/claim', { ...scope, id: randomUUID() }],
  ['/v2/aira/reminders/ack', { ...scope, id: randomUUID(), outcome: 'confirmed' }],
  ['/v3/aira/photo/ingress', photo],
  ['/v3/aira/photo/claim', photo],
  ['/v1/chat/completions', { messages: [] }],
  ['/v1/aira/context', {}],
  ['/v1/aira/autofetch', {}],
  ['/v1/aira/autofetch/claim', {}]
]

describe('managed readiness', () => {
  it('is ready with a model and a ready link, and opens no Hermes route by that', async () => {
    const f = await accessFlow()
    const core = f.core()
    const health = async () => (await (await fetch(core.gatewayUrl + '/health')).json()) as Record<string, unknown>
    const answers = async () => {
      const found: unknown[] = []
      for (const [path, body] of REQUESTS) {
        const response = await fetch(core.gatewayUrl + path, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + f.token('gateway.token'), 'content-type': 'application/json' },
          body: JSON.stringify(body)
        })
        found.push([path, response.status, await response.json()])
      }
      return found
    }
    expect(await health()).toMatchObject({ chatbot: 'inactive', chatbotReason: 'hermes_disconnected' })
    expect(core.app.chatbotReady()).toBe(false)
    const before = await answers()
    const written = () => f.rows('SELECT (SELECT count(*) FROM chat) + (SELECT count(*) FROM turn) AS n')

    await f.link()
    const ready = { configuration: 'configured', chatbot: 'ready', chatbotReason: null }
    expect(await health()).toMatchObject(ready)
    expect((await core.health()).body).toMatchObject({
      ...ready,
      capabilities: { gatewayConnection: false, scheduler: false, outboundPhotos: false, inboundMedia: false }
    })
    expect(core.app.chatbotReady()).toBe(true)
    expect(await answers()).toEqual(before)
    expect(written()).toEqual([{ n: 0 }])

    const { generation } = await core.view()
    await core.owner('/unlink', { expectedGeneration: generation })
    expect(await health()).toMatchObject({ chatbot: 'inactive', chatbotReason: 'hermes_disconnected' })
  }, 60_000)

  it('is not ready while the access state cannot be read', async () => {
    const f = await accessFlow()
    await f.link()
    expect(f.core().app.chatbotReady()).toBe(true)
    writeFileSync(join(f.core().root, 'standalone', 'access.key'), 'damaged\n')
    expect(f.core().app.chatbotReady()).toBe(false)
  }, 60_000)
})
