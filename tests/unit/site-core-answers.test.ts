import { describe, expect, it } from 'vitest'
import { CHAT_SETTINGS, core, useCoreTransport } from '../../site/src/lib/core.js'

/* The answers Chat Settings rests on in standalone. A missing or mistyped field is a failed answer, never a page
   that draws part of it or a button that stays disabled without a reason. */

const answers = (status: number, body: unknown) =>
  useCoreTransport(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }))

// Every setting the page reads, as a chat with nothing stored is answered.
const settings = Object.fromEntries(
  Object.entries(CHAT_SETTINGS).map(([key, { preset }]) => [
    key,
    preset === undefined ? { level: 'unset' } : { level: 'default', value: preset }
  ])
)
const chat = {
  chatId: 'c_1',
  waId: 'fixture',
  type: 'dm',
  label: 'Fixture',
  storedLabel: '',
  status: 'pending',
  lastInboundAt: null,
  settingsRevision: 's',
  activationRevision: 'a',
  settings
}
const pack = { id: 'a', displayName: 'A', source: 'data', languages: ['en'], revision: 'r' }
const list = (row: object) => ({ characters: [row], faults: [], footerKinds: [] })

describe('checked chat and character answers', () => {
  it('accepts what a standalone core sends', async () => {
    answers(200, { chats: [chat, { ...chat, status: 'active', activationRevision: undefined }] })
    await expect(core.settingsChats()).resolves.toBeDefined()
    answers(200, list({ ...pack, revision: undefined }))
    await expect(core.checkedCharacters()).resolves.toBeDefined()
  })

  it.each([
    ['a pending chat without its activation revision', { activationRevision: undefined }],
    ['a numeric activation revision', { activationRevision: 4 }],
    ['no stored label', { storedLabel: undefined }],
    ['no settings revision', { settingsRevision: undefined }],
    ['a setting that is not an entry', { settings: { ...settings, language: 'en' } }]
  ])('refuses %s', async (_name, patch) => {
    answers(200, { chats: [{ ...chat, ...patch }] })
    await expect(core.settingsChats()).rejects.toMatchObject({ code: 'invalid_answer' })
  })

  it.each([
    ['a numeric revision', { revision: 4 }],
    ['a language that is not text', { languages: [{}] }],
    ['an alias that is not text', { aliases: [1] }]
  ])('refuses a pack with %s', async (_name, patch) => {
    answers(200, list({ ...pack, ...patch }))
    await expect(core.checkedCharacters()).rejects.toMatchObject({ code: 'invalid_answer' })
  })
})

describe('activation answers', () => {
  const choice = { character: 'a', characterRevision: 'r', expectedRevision: 'a' }

  it('takes only a complete receipt for this chat', async () => {
    answers(200, { chatId: 'c_1', status: 'active', changed: true })
    await expect(core.activateChat('c_1', choice)).resolves.toBeUndefined()
    for (const body of [{ chatId: 'c_1', status: 'active' }, { chatId: 'c_1', status: 'active', changed: 1 }, '{"ch']) {
      answers(200, body)
      await expect(core.activateChat('c_1', choice)).rejects.toMatchObject({ status: 502 })
    }
  })
})
