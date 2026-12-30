import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureChat } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { accessFlow, PHONE, sleep, until } from '../fixtures/whatsapp-runtime/access.js'

// Damaged access state closes managed chats only (docs/trd/access-requests.md#request-record). Invented values only.

type Flow = Awaited<ReturnType<typeof accessFlow>>

const DAMAGE: [string, (f: Flow) => void][] = [
  ['key', (f) => writeFileSync(join(f.core().root, 'standalone', 'access.key'), 'damaged\n')],
  ['key check', (f) => f.run(`UPDATE access_meta SET key_check = '${'0'.repeat(64)}'`)],
  ['scope table', (f) => f.run('ALTER TABLE access_scope RENAME COLUMN state TO damaged')],
  ['mark table', (f) => f.run('DROP TABLE access_seen')],
  ['history table', (f) => f.run('DROP TABLE access_change')],
  ['block column', (f) => f.run('ALTER TABLE access_block RENAME COLUMN block_key TO damaged')]
]

/** The link answers `run`, or nothing, and never names a grant. */
async function syncs(f: Flow) {
  const from = f.answers.length
  await until(() => expect(f.answers.length).toBeGreaterThan(from + 3))
  return f.answers.slice(from + 1)
}

describe('damaged access state', () => {
  it('keeps both approved forms of a chat from a Hermes route, and lets another one through', async () => {
    const LID = '12345678@lid'
    const f = await accessFlow()
    await f.link()
    await f.emit([f.message('first', { alt: LID })])
    await f.approve()
    f.run('ALTER TABLE access_scope RENAME COLUMN lid TO damaged')
    await f.stop()
    const core = f.core()
    core.advance(10_000)
    const hermes = await f.attachHermes()
    for (const form of [PHONE, LID])
      expect(await hermes!.turn(form)).toMatchObject({ status: 409, body: { error: { code: 'managed_chat' } } })
    expect(await hermes!.turn('1234567890123456@lid')).toMatchObject({ status: 200 })
  }, 60_000)

  it.each(DAMAGE)(
    'closes managed chats only when the %s is damaged',
    async (name, damage) => {
      const f = await accessFlow()
      await f.link()
      await f.emit([f.message('first')])
      await f.approve()
      damage(f)
      // The core starts over the damage.
      await f.restartCore()
      const core = f.core()
      expect((await core.health()).body).toMatchObject({ status: 'ready', chatbot: 'inactive' })
      for (const answer of await syncs(f)) expect(answer.access?.grants ?? []).toEqual([])
      await f.emit([f.message('after damage')])
      await sleep(500)
      expect(f.sent()).toEqual([])
      expect(f.model.requests).toEqual([])
      expect((await core.access()).status).toBe(503)

      // Every other chat and route works.
      const other = ensureChat(core.app.storage, { waId: 'fixture-group', type: 'group' })
      const [pack] = core.app.packs().packs.values()
      setSetting(core.app.storage, {
        level: 'chat',
        scope: other.chatId,
        key: 'character',
        value: pack!.id,
        actor: 'site'
      })
      expect(await core.setStatus(other.chatId, 'pending')).toBe(200)
      expect(await core.setStatus(other.chatId, 'active')).toBe(200)
      expect((await core.call('chats')).status).toBe(200)
      expect((await core.owner()).status).toBe(200)
      // Where the chat can still be closed, no other writer opens it again.
      if (name.startsWith('key')) {
        const [managed] = f.rows<{ chat_id: string }>(`SELECT chat_id FROM chat WHERE wa_id = '${PHONE}'`)
        expect(await core.setStatus(managed!.chat_id, 'pending')).toBe(200)
        expect(await core.setStatus(managed!.chat_id, 'active')).toBe(409)
      }
      // Ending the link ends the grants, or closes the link when they cannot be ended. It never runs again.
      const { generation } = await core.view()
      expect([200, 503]).toContain((await core.owner('/unlink', { expectedGeneration: generation })).status)
      for (const answer of await syncs(f)) expect(answer.desired).not.toBe('run')

      // A Hermes route, attached after the runtime has gone, serves other chats and still not the managed one.
      await f.stop()
      core.advance(10_000)
      const hermes = await f.attachHermes()
      if (!hermes) return
      expect(await hermes.turn('1234567890123456@lid')).toMatchObject({ status: 200 })
      expect(await hermes.turn(PHONE)).toMatchObject({ status: 409, body: { error: { code: 'managed_chat' } } })
    },
    60_000
  )
})
