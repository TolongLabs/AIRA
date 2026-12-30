import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { VERIFIED_STANDALONE_PHOTO_HELPERS } from '../../src/gateway/standalone-photo-pin.js'
import { setSetting } from '../../src/settings/settings.js'
import { accessFlow, PHONE, sleep, until } from '../fixtures/whatsapp-runtime/access.js'
import { queueModel } from '../support/app.js'

// A managed route delivers text only (docs/trd/access-requests.md#turns-and-delivery). Invented values only.

const NEEDS_MORE = ['send_photo', 'reminder_set', 'reminder_list', 'reminder_cancel', 'make_report']
const PROMISES = /photo|remind|document|\/doc|\/pdf|sticker|picture|voice note|video/i
const FEATURES = ['photos', 'reminders', 'reports', 'media', 'research', 'autofetch', 'voice', 'identify', 'feedback']

describe('a managed chat and what its route cannot deliver', () => {
  it('offers no tool that needs more than text, runs none, and claims nothing', async () => {
    const calls = NEEDS_MORE.map((name, n) => ({
      id: `call-${n}`,
      name,
      args: { subject: 'a fixture', count: 1, text: 'a fixture', when: 'in one minute', title: 'T', markdown: 'body' }
    }))
    const model = queueModel([{ toolCalls: calls }, { text: 'plain words' }])
    const f = await accessFlow(model)
    await f.link()
    await f.emit([f.message('first')])
    await f.approve()
    // Every switch that could promise more is on.
    const [chat] = f.rows<{ chat_id: string }>('SELECT chat_id FROM chat')
    for (const name of FEATURES)
      setSetting(f.core().app.storage, {
        level: 'chat',
        scope: chat!.chat_id,
        key: `features.${name}`,
        value: true,
        actor: 'site'
      })

    await f.emit([f.message('send a photo, remind me and write it as a document')])
    await until(() => expect(f.sent()).toHaveLength(1))
    const [asked] = model.requests
    expect(asked!.tools.map((tool) => tool.name).filter((name) => NEEDS_MORE.includes(name))).toEqual([])
    const system = asked!.system.map((block) => block.text).join('\n')
    for (const name of NEEDS_MORE) expect(system).not.toContain(name)
    expect(f.rows('SELECT * FROM reminder')).toEqual([])
    // Called all the same, none of them ran.
    expect(f.rows('SELECT * FROM tool_call')).toEqual([])
    expect(f.rows('SELECT kind FROM standalone_delivery')).toEqual([{ kind: 'text' }])

    const replies: string[] = []
    for (const command of ['/list', '/help', '/doc', '/remind', '/pdf']) {
      const turns = f.rows('SELECT * FROM turn').length
      await f.emit([f.message(command)])
      await until(() => expect(f.rows("SELECT * FROM turn WHERE state <> 'running'")).toHaveLength(turns + 1))
      await sleep(400)
      replies.push(
        f
          .sent()
          .slice(1 + replies.filter(Boolean).length)
          .map((s) => s.message)
          .join('\n')
      )
    }
    const [list, help, ...rest] = replies
    // What `/list` offers, without the names it says are off here.
    expect(list!.split('Off Here')[0]).not.toMatch(PROMISES)
    expect(list).toContain('Off Here')
    // `/mute` says what it stops; no command that would need more than text is offered.
    expect(help).not.toMatch(/\*\*\/(remind|reminders|cancel|doc|pdf|report|research|dev)\b/)
    expect(help).toContain('/list')
    expect(rest.join('\n')).not.toMatch(/\b(sent|set|saved|attached|scheduled|created)\b/i)
    expect(f.rows('SELECT * FROM reminder')).toEqual([])
    expect(f.rows("SELECT * FROM standalone_delivery WHERE kind <> 'text'")).toEqual([])
  }, 60_000)
})

describe('photo ingress and a managed chat', () => {
  const OTHER = '123456789@s.whatsapp.net'

  it('refuses it on an inactive photo route and on a connected one, and writes nothing', async () => {
    const f = await accessFlow()
    await f.link()
    await f.emit([f.message('first')])
    await f.approve()
    const { generation } = await f.core().view()
    await f.core().owner('/unlink', { expectedGeneration: generation })
    await f.stop()
    f.core().advance(10_000)
    const hermes = (await f.attachHermes())!
    const ingress = (routeId: string, chat: string) =>
      hermes.post('/v3/aira/photo/ingress', {
        schemaVersion: 3,
        routeId,
        profile: 'fixture',
        platform: 'whatsapp',
        kind: 'dm',
        chat,
        sender: chat,
        mid: randomUUID(),
        text: 'a photo please',
        eventAtMs: f.core().time(),
        provenance: 'authored'
      })
    const written = () =>
      f.rows(`SELECT (SELECT count(*) FROM web_photo_ingress p JOIN chat c ON c.chat_id = p.chat_id
        WHERE c.wa_id = '${PHONE}') AS n`)

    // No photo route yet: an ordinary chat passes, the managed one does not.
    expect(await ingress(randomUUID(), OTHER)).toMatchObject({ status: 200, body: { disposition: 'pass' } })
    expect((await ingress(randomUUID(), PHONE)).status).toBe(409)

    const attached = await hermes.post('/v3/aira/attach-photo', {
      schemaVersion: 3,
      adapterVersion: 'hermes-v0.23.4',
      profile: 'fixture',
      parentRouteId: hermes.routeId,
      helperSha256: VERIFIED_STANDALONE_PHOTO_HELPERS[0].helperSha256,
      action: 'connect',
      mimes: ['image/jpeg', 'image/png'],
      deadlineMs: f.core().time() + 9000
    })
    expect(attached.status).toBe(200)
    const { routeId } = (attached.body as unknown as { photo: { routeId: string } }).photo
    expect(await ingress(routeId, OTHER)).toMatchObject({ status: 200 })
    expect(await ingress(routeId, PHONE)).toMatchObject({
      status: 409,
      body: { error: { code: 'photo_binding_unavailable' } }
    })
    expect(written()).toEqual([{ n: 0 }])
    expect(f.model.requests).toEqual([])
  }, 60_000)
})
