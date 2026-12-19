import { expect, it } from 'vitest'
import { ensureChat } from '../../src/settings/chats.js'
import { definitionFor } from '../../src/settings/keys.js'
import { resolveSetting, SettingError, setSetting } from '../../src/settings/settings.js'
import { readWindow, storeUserMessage } from '../../src/turn/window.js'
import { tmpStorage } from '../support/tmp.js'

const at = (iso: string) => () => new Date(iso)
const NOW = '2026-01-10T00:00:00Z'

function fixture() {
  const storage = tmpStorage()
  const { chatId } = ensureChat(storage, { waId: 'window-fixture', type: 'group' }, at(NOW))
  const say = (mid: string, content: string, when: string) =>
    storage.tx((db) => storeUserMessage(db, { chatId, senderId: 'fixture-member', mid, content }, at(when)))
  return { storage, chatId, say }
}

it('leaves out messages before since and keeps the ones at and after it', () => {
  const { storage, chatId, say } = fixture()
  say('before', 'Before the change.', '2026-01-01T00:00:00Z')
  say('at', 'At the change.', '2026-01-05T00:00:00Z')
  say('after', 'After the change.', '2026-01-09T00:00:00Z')

  const window = readWindow(
    storage,
    chatId,
    { windowDays: 30, maxMessages: 40, since: '2026-01-05T00:00:00.000Z' },
    at(NOW)
  )

  expect(window.map((message) => message.content)).toEqual(['At the change.', 'After the change.'])
})

it('keeps the windowDays behaviour when since is unset', () => {
  const { storage, chatId, say } = fixture()
  say('stale', 'Older than the window.', '2025-12-01T00:00:00Z')
  say('recent', 'Inside the window.', '2026-01-09T00:00:00Z')

  const window = readWindow(storage, chatId, { windowDays: 7, maxMessages: 40 }, at(NOW))

  expect(window.map((message) => message.content)).toEqual(['Inside the window.'])
})

it('still applies windowDays when since is earlier than the window', () => {
  const { storage, chatId, say } = fixture()
  say('stale', 'Older than the window.', '2025-12-01T00:00:00Z')
  say('recent', 'Inside the window.', '2026-01-09T00:00:00Z')

  const window = readWindow(
    storage,
    chatId,
    { windowDays: 7, maxMessages: 40, since: '2025-11-01T00:00:00.000Z' },
    at(NOW)
  )

  expect(window.map((message) => message.content)).toEqual(['Inside the window.'])
})

it('accepts an ISO date-time for context.since, is unset by default, and rejects yesterday', () => {
  const { storage, chatId } = fixture()
  const chat = { chatId, type: 'group' as const }

  expect(definitionFor('context.since')).toBeDefined()
  expect(resolveSetting(storage, chat, 'context.since')).toEqual({ value: undefined, level: 'unset' })

  setSetting(storage, {
    level: 'chat',
    scope: chatId,
    key: 'context.since',
    value: '2026-01-05T00:00:00.000Z',
    actor: 'test'
  })
  expect(resolveSetting(storage, chat, 'context.since')).toEqual({ value: '2026-01-05T00:00:00.000Z', level: 'chat' })

  expect(() =>
    setSetting(storage, { level: 'chat', scope: chatId, key: 'context.since', value: 'yesterday', actor: 'test' })
  ).toThrow(SettingError)
  expect(resolveSetting(storage, chat, 'context.since')).toEqual({ value: '2026-01-05T00:00:00.000Z', level: 'chat' })
})
