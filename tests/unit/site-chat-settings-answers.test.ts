import { readFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { isRefusal } from '../../site/src/dashboard/activation-state.js'
import { CHAT_FEATURE_DEFINITIONS } from '../../site/src/lib/chat-view-model.js'
import {
  activationReason,
  answerFailure,
  CHAT_SETTINGS,
  CoreError,
  core,
  defaultsSnapshot,
  useCoreTransport
} from '../../site/src/lib/core.js'
import { ACTIVATION_REFUSALS } from '../../src/api/chat-activation.js'

const answer = (status: number, body: unknown) =>
  useCoreTransport(async () => new Response(JSON.stringify(body), { status }))
afterAll(() => useCoreTransport((path, init) => fetch(path, init)))

const settings = Object.fromEntries(
  Object.entries(CHAT_SETTINGS).map(([key, rule]) => [
    key,
    rule.preset === undefined ? { level: 'unset' } : { level: 'default', value: rule.preset }
  ])
)
const row = {
  chatId: 'c_1',
  waId: 'fixture',
  label: '',
  storedLabel: '',
  type: 'dm',
  status: 'pending',
  settingsRevision: 's',
  activationRevision: 'a',
  settings
}
const chats = (patch: Record<string, unknown>) => {
  answer(200, { chats: [{ ...row, ...patch }] })
  return core.settingsChats()
}
const setting = (key: string, entry: unknown) => chats({ settings: { ...settings, [key]: entry } })

describe('chat settings answers', () => {
  it('accepts the defaults and every source level a setting can have', async () => {
    await expect(chats({})).resolves.toBeDefined()
    await expect(chats({ hasPortrait: true })).resolves.toBeDefined()
    for (const level of ['global', 'type', 'chat'])
      await expect(setting('allowedSenders', { level, value: ['one'] })).resolves.toBeDefined()
  })

  it.each([
    ['allowedSenders', { level: 'chat', value: 42 }],
    ['allowedSenders', { level: 'chat' }],
    ['allowedSenders', { level: 'unset' }],
    ['allowedSenders', { level: 'chat', value: [7] }],
    ['allowedSenders', undefined],
    ['language', { level: 'chat', value: null }],
    ['language', { level: 'elsewhere', value: 'en' }],
    ['character', { level: 'default', value: 'example' }],
    ['quietHours', { level: 'chat', value: { start: '01:00' } }],
    ['context.maxMessages', { level: 'chat', value: '40' }],
    ['muted', { level: 'chat', value: true }],
    ['muted', { level: 'chat', value: {} }],
    ['model', { level: 'chat', value: {} }],
    ['replyLength', { level: 'chat', value: 'huge' }],
    ['nameCall.names', { level: 'chat', value: 'one' }],
    ['social.platforms.youtube', { level: 'chat', value: 'yes' }]
  ])('takes a malformed %s as a failed read: %j', async (key, entry) => {
    await expect(setting(key, entry)).rejects.toMatchObject({ code: 'invalid_answer' })
  })

  it('takes a malformed portrait flag as a failed read', async () => {
    await expect(chats({ hasPortrait: 'yes' })).rejects.toMatchObject({ code: 'invalid_answer' })
    answer(200, {
      characters: [{ id: 'a', displayName: 'a', source: 'data', languages: [], hasPortrait: 1 }],
      faults: [],
      footerKinds: []
    })
    await expect(core.checkedCharacters()).rejects.toMatchObject({ code: 'invalid_answer' })
  })

  it('checks every setting that Chat Settings reads', () => {
    const sources = ['pages/chats.tsx', 'lib/chat-view-model.ts'].map((path) =>
      readFileSync(new URL('../../site/src/' + path, import.meta.url), 'utf8')
    )
    const patterns = [/settingValue(?:<[^(]*>)?\(\s*'([^']+)'/g, /settings\??\.?\['([^']+)'\]/g]
    patterns.push(/settings\.([a-zA-Z]+)\b/g, /\bname="([a-z][A-Za-z]*(?:\.[A-Za-z]+)?)"/g)
    const read = new Set(sources.flatMap((text) => patterns.flatMap((p) => [...text.matchAll(p)].map((m) => m[1]!))))
    for (const feature of CHAT_FEATURE_DEFINITIONS) read.add(feature.key)
    // Field names of the radio group and the like are not settings.
    read.delete('persona')
    expect(read.size).toBeGreaterThan(30)
    expect([...read].filter((key) => !CHAT_SETTINGS[key])).toEqual([])
  })
})

describe('activation refusals', () => {
  async function refusalOf(status: number, body: unknown) {
    answer(status, body)
    const choice = { character: 'a', characterRevision: 'r', expectedRevision: 'e' }
    return core.activateChat('c_1', choice).then(
      () => expect.fail('the answer was accepted'),
      (error: unknown) => error as CoreError
    )
  }

  it('counts a 4xx as a refusal only when the server supplied a nonblank code', async () => {
    for (const body of [{ error: '   ' }, { error: '' }, {}, null, { error: 7 }])
      expect(isRefusal(await refusalOf(409, body)), JSON.stringify(body)).toBe(false)
    expect(isRefusal(await refusalOf(409, { error: 'http_409' }))).toBe(true)
    expect(isRefusal(await refusalOf(500, { error: 'internal' }))).toBe(false)
  })

  it('calls a code its own when the answer supplied none', async () => {
    expect((await refusalOf(200, { chatId: 'c_1', status: 'active' })).coded).toBe(false)
    expect(new CoreError(502, 'invalid_answer').coded).toBe(false)
    expect((await refusalOf(409, { error: 'stale_revision' })).coded).toBe(true)
  })

  it('gives an answer with a blank or unusable code a stand-in that is not the server’s', () => {
    for (const body of [{ error: '   ' }, { error: 7 }, {}, null]) {
      const failure = answerFailure(new Response('', { status: 409 }), body)
      expect([failure.code, failure.coded], JSON.stringify(body)).toEqual(['http_409', false])
    }
  })

  it('leaves a standalone setting write unconfirmed without a receipt for it', async () => {
    const send = () => core.confirmSetting('chat', 'c_1', 'language', 'ms', 'r')
    const receipt = { level: 'chat', scope: 'c_1', key: 'language', value: 'ms', changed: false }
    answer(200, receipt)
    await expect(send()).resolves.toEqual({ changed: false })
    for (const body of [{}, null, 'ok', { ...receipt, changed: 'no' }, { ...receipt, key: 'muted' }]) {
      answer(200, body)
      await expect(send(), JSON.stringify(body)).rejects.toMatchObject({ code: 'unconfirmed_write' })
    }
  })

  it('takes a receipt that does not hold the submitted value as unconfirmed', async () => {
    const receipt = { level: 'chat', scope: 'c_1', key: 'allowedSenders', changed: true }
    const send = (value: unknown) => core.confirmSetting('chat', 'c_1', 'allowedSenders', value, 'r')
    for (const value of [['one'], null]) {
      answer(200, { ...receipt, value })
      await expect(send(value)).resolves.toEqual({ changed: true })
    }
    for (const body of [receipt, { ...receipt, value: 'all' }, { ...receipt, value: ['two'] }]) {
      answer(200, body)
      await expect(send(['one']), JSON.stringify(body)).rejects.toMatchObject({ code: 'unconfirmed_write' })
    }
  })

  it('calls a setting write refused only on a coded refusal', async () => {
    const send = () => core.confirmSetting('chat', 'c_1', 'allowedSenders', 'all', 'r')
    useCoreTransport(async () => Promise.reject(new TypeError('connection lost')))
    await expect(send()).rejects.toMatchObject({ code: 'unconfirmed_write' })
    for (const [status, body] of [
      [500, { error: 'internal' }],
      [502, {}],
      [409, {}]
    ] as const) {
      answer(status, body)
      await expect(send(), `${status} ${JSON.stringify(body)}`).rejects.toMatchObject({ code: 'unconfirmed_write' })
    }
    answer(409, { error: 'stale_revision' })
    await expect(send()).rejects.toMatchObject({ code: 'stale_revision' })
  })

  it('sends the reviewed pack revision with a character write, and none otherwise', async () => {
    const bodies: unknown[] = []
    useCoreTransport(async (_path, init) => {
      bodies.push(JSON.parse(String(init.body)))
      return new Response('{}', { status: 200 })
    })
    await core.confirmSetting('chat', 'c_1', 'character', 'a', 's', 'p').catch(() => undefined)
    await core.confirmSetting('chat', 'c_1', 'character', 'a', 's').catch(() => undefined)
    expect(bodies[0]).toMatchObject({ characterRevision: 'p' })
    expect(bodies[1]).not.toHaveProperty('characterRevision')
  })

  it('takes a Chat Defaults answer without its parts as a failed read', () => {
    const snapshot = { revision: 'r', values: {}, effective: settings }
    expect(defaultsSnapshot(snapshot, 'global')).toBe(snapshot)
    const own = { ...settings, language: { level: 'type', value: 'ms' } }
    expect(() => defaultsSnapshot({ ...snapshot, effective: own }, 'type')).not.toThrow()
    for (const body of [
      {},
      null,
      { ...snapshot, revision: undefined },
      { ...snapshot, values: undefined },
      { ...snapshot, effective: undefined },
      { ...snapshot, effective: {} },
      { ...snapshot, effective: { ...settings, language: null } },
      { ...snapshot, effective: { ...settings, character: { level: 'global' } } },
      { ...snapshot, effective: { ...settings, language: { level: 'global', value: 7 } } },
      { ...snapshot, effective: own },
      { ...snapshot, effective: { ...settings, language: { level: 'chat', value: 'ms' } } }
    ])
      expect(() => defaultsSnapshot(body, 'global'), JSON.stringify(body)).toThrow('invalid_answer')
  })

  it('checks every setting that Chat Defaults reads', () => {
    const text = readFileSync(new URL('../../site/src/dashboard/chat-defaults.tsx', import.meta.url), 'utf8')
    const read = [...text.matchAll(/(?:valueOf|row|draftKey)\('([^']+)'\)/g)].map((match) => match[1]!)
    expect(read.length).toBeGreaterThan(20)
    expect(read.filter((key) => !CHAT_SETTINGS[key])).toEqual([])
  })

  it('leaves a standalone status write unconfirmed without a coded refusal or a receipt for it', async () => {
    const send = () => core.confirmStatus('c_1', 'active')
    const receipt = { chatId: 'c_1', status: 'active', changed: true }
    answer(200, receipt)
    await expect(send()).resolves.toEqual({ changed: true })
    for (const body of [{}, { ...receipt, chatId: 'c_2' }, { ...receipt, status: 'pending' }]) {
      answer(200, body)
      await expect(send(), JSON.stringify(body)).rejects.toMatchObject({ code: 'unconfirmed_write' })
    }
    useCoreTransport(async () => Promise.reject(new TypeError('connection lost')))
    await expect(send()).rejects.toMatchObject({ code: 'unconfirmed_write' })
    answer(400, { error: 'missing_character' })
    await expect(send()).rejects.toMatchObject({ code: 'missing_character' })
  })

  it('words every refusal about the past', () => {
    const worded = Object.fromEntries(
      Object.entries(ACTIVATION_REFUSALS).map(([code, status]) => [code, activationReason(new CoreError(status, code))])
    )
    expect(worded).toEqual({
      unknown_character: 'That character was not loaded.',
      unverifiable_character: 'That character’s files could not be read in full, so this attempt activated nothing.',
      stale_character: 'That character had changed since you previewed it.',
      chat_not_pending: 'Another session had already turned replies on.',
      stale_revision: 'This chat had changed since the preview.',
      pack_lines_missing: 'That character had no agent lines. Add them in Character Studio or choose one that has them.'
    })
  })
})
