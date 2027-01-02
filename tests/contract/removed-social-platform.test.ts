import { describe, expect, it } from 'vitest'
import { ensureChat } from '../../src/settings/chats.js'
import { resolveSettings } from '../../src/settings/settings.js'
import { switchablePlatforms } from '../../src/social/readers.js'
import { findSocialPostTargets, readPolicyTarget, unrecognisedPostLinks } from '../../src/social/urls.js'
import { tmpStorage } from '../support/tmp.js'

const LINKS = [
  'https://www.lemon8-app.com/@sample/7234567890123456789',
  'https://lemon8-app.com/%40sample/7234567890123456789?region=us',
  'https://s.lemon8-app.com/s/AbC123xYz',
  'https://v.lemon8-app.com/al/AbC123xYz'
]

describe('Lemon8, a platform that is no longer read (#777)', () => {
  it.each(LINKS)('treats %s as an ordinary web link', (link) => {
    expect(findSocialPostTargets(link)).toEqual([])
    expect(readPolicyTarget(link)).toBeNull()
    expect(unrecognisedPostLinks(link)).toEqual([])
  })

  it('offers no switch for it', () => {
    const { read, fetch } = switchablePlatforms()
    expect([...read, ...fetch]).not.toContain('lemon8')
  })

  it('ignores a switch that an older release stored', () => {
    const storage = tmpStorage()
    const chat = ensureChat(storage, { waId: 'fake-dm-removed', type: 'dm' })
    storage.tx((db) => {
      db.prepare(
        `INSERT INTO setting (level, scope, key, value, updated_at)
         VALUES ('chat', ?, 'social.platforms.lemon8', 'false', '2026-12-01T00:00:00.000Z')`
      ).run(chat.chatId)
    })
    expect(Object.keys(resolveSettings(storage, chat))).not.toContain('social.platforms.lemon8')
  })
})
