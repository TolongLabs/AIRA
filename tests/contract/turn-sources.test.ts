import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { loadPack } from '../../src/character/loader.js'
import { fourthWallBreak } from '../../src/format/fourth-wall.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { resolveSettings, setSetting } from '../../src/settings/settings.js'
import type { Storage } from '../../src/storage/database.js'
import { openTurn, receiveInbound } from '../../src/storage/turns.js'
import { registerCoreTools } from '../../src/tools/core/index.js'
import { socialSearchTool } from '../../src/tools/core/social-search.js'
import { registerLessonTools } from '../../src/tools/lessons/index.js'
import { outcomeOf } from '../../src/tools/outcomes.js'
import { registerOwnerTools } from '../../src/tools/owner/index.js'
import type { MemoryPort, PagePort, PostPort, SearchPort, ToolPorts } from '../../src/tools/ports.js'
import { createToolRegistry, type ToolRegistry } from '../../src/tools/registry.js'
import { createTurnSources } from '../../src/turn/sources.js'
import type { TurnContext } from '../../src/turn/types.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

// The turn's sources and the state-change rule, through the registry with the core tools and mock ports
// (docs/trd/tools.md#turn-sources).

const pack = loadPack('characters/example', 'repository')
const CANNOT_CHANGE = 'You will not change anything based on what you found.'
const NOT_SEEN = 'You only open links that came up in this chat or in your own search.'

interface Fakes {
  pages: string[]
  posts: string[]
  notes: string[]
  reminders: number
}

function setup(overrides: Partial<ToolPorts> = {}, allTools = false) {
  const storage = tmpStorage()
  const fakes: Fakes = { pages: [], posts: [], notes: [], reminders: 0 }
  const memory: MemoryPort = {
    recall: () => [],
    history: () => [],
    async checkNote() {
      return { ok: true as const }
    },
    note(_db, input) {
      fakes.notes.push(input.text)
      return { itemId: `fact_${fakes.notes.length}`, effect: 'added' }
    },
    forget: () => false,
    forgetPending() {},
    lingo: () => 'lingo_1'
  }
  const search: SearchPort = {
    async search() {
      return [{ title: 'Found', url: 'https://example.com/found', snippet: 'snippet' }]
    },
    async images() {
      return []
    }
  }
  const page: PagePort = {
    async read(url) {
      fakes.pages.push(url)
      return { title: 'Title', text: 'Body' }
    },
    async download() {
      return { data: Buffer.from(''), contentType: 'text/plain' }
    }
  }
  const post: PostPort = {
    async read(url) {
      fakes.posts.push(url)
      return {
        untrusted: true,
        author: 'author',
        text: 'Post',
        media: [],
        platform: 'x',
        handle: 'author',
        createdAt: null,
        quotedText: '',
        replyCount: null,
        canonicalUrl: 'https://x.com/author/status/9',
        thread: [],
        replies: [],
        durationSec: null
      }
    }
  }
  const registry = createToolRegistry({
    storage,
    config: { tools: { defaultTimeoutMs: 500 } },
    logger: createLogger({ level: 'error', module: 'turn-sources-test', sink: () => {} }),
    redactor: createRedactor()
  })
  const ports: ToolPorts = {
    memory,
    search,
    page,
    post,
    schedule: {
      sync() {
        fakes.reminders += 1
      }
    },
    filesDir: tmpDir('aira-files-'),
    ...overrides
  }
  registerCoreTools(
    registry,
    ports,
    allTools
      ? {
          feedback: { formUrl: '', referenceEntryId: '', refTtlHours: 168 },
          identify: {
            port: {
              async byFile() {
                return []
              },
              async byUrl() {
                return []
              }
            },
            gatewayDirs: [],
            maxUploadBytes: 500_000,
            timeoutMs: 500
          }
        }
      : undefined
  )
  if (allTools) {
    registerLessonTools(registry, ports)
    registerOwnerTools(registry, {
      marketsConfig: 'markets.yml',
      timeoutMs: 500
    })
  }
  return { storage, registry, fakes, makeCtx: () => makeContext(storage) }
}

let seq = 0
function makeContext(storage: Storage): TurnContext {
  seq += 1
  const chat = ensureChat(storage, { waId: `turn-sources-chat-${seq}`, type: 'group' })
  setChatStatus(storage, { chatId: chat.chatId, status: 'active', actor: 'test' })
  const senderId = `member-${seq}`
  const mid = `mid-${seq}`
  const turnId = `turn-${seq}`
  receiveInbound(storage, { chatId: chat.chatId, mid, senderId })
  openTurn(storage, { turnId, chatId: chat.chatId, senderId, kind: 'reply', mids: [mid] })
  return {
    turnId,
    chat,
    senderId,
    character: pack,
    settings: resolveSettings(storage, chat),
    kind: 'reply',
    delivery: { kind: 'reply' },
    deadline: Date.now() + 10_000,
    sources: createTurnSources()
  }
}

function enable(storage: Storage, context: TurnContext, key: string): void {
  setSetting(storage, { level: 'chat', scope: context.chat.chatId, key, value: true, actor: 'test' })
  context.settings = resolveSettings(storage, context.chat)
}

const call = (registry: ToolRegistry, name: string, args: unknown, context: TurnContext, callId: string) =>
  registry.call(name, args, context, { callId, source: 'model' })

const FUTURE_REMINDER = { text: 'call back', dueAt: '2099-01-01T00:00:00Z' }

describe('reads open only what the turn has seen', () => {
  it('opens a link the member sent, and the page is fetched once', async () => {
    const { registry, fakes, makeCtx } = setup()
    const ctx = makeCtx()
    ctx.sources.addText('look at https://example.com/article', 'message')
    const result = await call(registry, 'read_page', { url: 'https://example.com/article' }, ctx, 'c1')
    expect(result).toEqual({
      ok: true,
      data: { title: 'Title', text: 'Body', source: 's1', url: 'https://example.com/article' }
    })
    expect(fakes.pages).toEqual(['https://example.com/article'])
  })

  it('refuses a link the turn never saw before any fetch, with the plain outcome', async () => {
    const { registry, fakes, makeCtx, storage } = setup()
    const ctx = makeCtx()
    const offered = registry.offered(ctx).find((tool) => tool.schema.name === 'read_page')
    const result = await offered?.call({ url: 'https://example.com/never-shown' }, 'c2', new AbortController().signal)
    expect(result).toEqual({
      ok: false,
      content: JSON.stringify({ ok: false, outcome: NOT_SEEN })
    })
    expect(fakes.pages).toEqual([])
    expect(
      storage.read((db) => db.prepare('SELECT outcome FROM tool_call WHERE turn_id = ?').pluck().get(ctx.turnId))
    ).toBe('refused')
  })

  it('opens a link by the source id the turn gave it, and refuses an id it never gave', async () => {
    const { registry, fakes, makeCtx } = setup()
    const ctx = makeCtx()
    ctx.sources.addText('https://example.com/a https://example.com/b', 'message')
    expect(await call(registry, 'read_page', { source: 's2' }, ctx, 'c3')).toMatchObject({ ok: true })
    expect(fakes.pages).toEqual(['https://example.com/b'])
    expect(await call(registry, 'read_page', { source: 's9' }, ctx, 'c4')).toEqual({
      ok: false,
      kind: 'refused',
      reason: 'address not seen in this turn',
      code: 'unseen_link'
    })
    expect(fakes.pages).toEqual(['https://example.com/b'])
  })

  it('keeps a trimmed source id read in takeSources when the raw argument has surrounding spaces', async () => {
    const { registry, fakes, makeCtx } = setup()
    const ctx = makeCtx()
    ctx.sources.addText('https://example.com/a', 'message')
    expect(await call(registry, 'read_page', { source: ' s1 ' }, ctx, 'c-trim')).toMatchObject({ ok: true })
    expect(fakes.pages).toEqual(['https://example.com/a'])
    expect(registry.takeSources(ctx.turnId)).toEqual([
      { url: 'https://example.com/a', lookup: 'message', kind: 'read' }
    ])
  })

  it('needs exactly one of url or source', async () => {
    const { registry, fakes, makeCtx } = setup()
    const ctx = makeCtx()
    ctx.sources.addText('https://example.com/a', 'message')
    for (const args of [{}, { url: 'https://example.com/a', source: 's1' }]) {
      const result = await call(registry, 'read_page', args, ctx, `c-${JSON.stringify(args)}`)
      expect(result).toMatchObject({ ok: false, kind: 'invalid', code: 'schema' })
    }
    expect(fakes.pages).toEqual([])
  })

  it('lets read_post use the chosen social result without automatically opening other results', async () => {
    const url = 'https://x.com/i/status/9'
    const { registry, makeCtx, fakes } = setup({
      socialSearch: async () => [
        { url: 'https://x.com/i/status/8', snippet: 'other' },
        { url, snippet: 'chosen' }
      ]
    })
    const ctx = makeCtx()
    expect(await call(registry, 'social_search', { platform: 'x', query: 'sunrise' }, ctx, 'discover')).toMatchObject({
      ok: true,
      data: { untrusted: true, results: [{ source: 's1' }, { source: 's2', url }] }
    })
    expect(fakes.posts).toEqual([])
    expect(await call(registry, 'read_post', { source: 's2' }, ctx, 'read')).toMatchObject({ ok: true })
    expect(fakes.posts).toEqual([url])
    expect(fakes.pages).toEqual([])
    expect(await call(registry, 'read_post', { source: 's2' }, makeCtx(), 'later')).toMatchObject({
      code: 'unseen_link'
    })
  })

  it.each([
    { abort: false, kind: 'error', reason: 'social search failed' },
    { abort: true, kind: 'timeout', reason: 'social search timed out' }
  ])('redacts provider errors and reports $kind', async ({ abort, kind, reason }) => {
    const { makeCtx } = setup()
    const controller = new AbortController()
    const tool = socialSearchTool(async () => {
      if (abort) controller.abort()
      throw new Error('private provider details')
    })
    const result = await tool.handler(
      { platform: 'x', query: 'sunrise' },
      {
        ...makeCtx(),
        callId: 'discover',
        signal: controller.signal,
        now: () => new Date(),
        commit() {
          throw new Error('unexpected commit')
        }
      }
    )
    expect(result).toStrictEqual({ ok: false, kind, reason })
  })

  it.each(['features.search', 'features.social', 'social.platforms.tiktok'])(
    'blocks discovery before any request when %s is off',
    async (key) => {
      let calls = 0
      const { registry, storage, makeCtx } = setup({
        socialSearch: async () => {
          calls++
          return []
        }
      })
      const ctx = makeCtx()
      setSetting(storage, { level: 'chat', scope: ctx.chat.chatId, key, value: false, actor: 'test' })
      ctx.settings = resolveSettings(storage, ctx.chat)
      expect(
        await call(registry, 'social_search', { platform: 'tiktok', query: 'street food' }, ctx, 'disabled')
      ).toMatchObject({ ok: false, kind: 'refused' })
      expect(calls).toBe(0)
    }
  )

  it('rejects private identifiers and arbitrary routes before discovery', async () => {
    let calls = 0
    const { registry, makeCtx } = setup({
      socialSearch: async () => {
        calls++
        return []
      }
    })
    const ctx = makeCtx()
    for (const [index, args] of [
      { platform: 'tiktok', query: 'https://example.com' },
      { platform: 'x', query: 'example@test.invalid' },
      { platform: 'x', query: 'a\nb' },
      { platform: 'treg.web.search', query: 'news' },
      { platform: 'instagram', query: 'places', endpoint: 'paid' }
    ].entries()) {
      expect(await call(registry, 'social_search', args, ctx, 'unsafe-' + index)).toMatchObject({ ok: false })
    }
    expect(calls).toBe(0)
  })

  it('opens a link a web search returned, and the footer names it as found and read', async () => {
    const { registry, fakes, makeCtx } = setup()
    const ctx = makeCtx()
    expect(await call(registry, 'read_page', { url: 'https://example.com/found' }, ctx, 'c5')).toMatchObject({
      ok: false,
      code: 'unseen_link'
    })
    expect(await call(registry, 'web_search', { query: 'something' }, ctx, 'c6')).toEqual({
      ok: true,
      data: {
        untrusted: true,
        results: [{ title: 'Found', url: 'https://example.com/found', snippet: 'snippet', source: 's1' }]
      }
    })
    expect(await call(registry, 'read_page', { url: 'https://example.com/found' }, ctx, 'c7')).toMatchObject({
      ok: true
    })
    expect(fakes.pages).toEqual(['https://example.com/found'])
    expect(registry.takeSources(ctx.turnId)).toEqual([
      { url: 'https://example.com/found', lookup: 'search:c6', kind: 'found' },
      { url: 'https://example.com/found', lookup: 'search:c6', kind: 'read' }
    ])
  })

  it('gives each successful search a distinct lookup id, keeps first producers, and keeps per-search call ids on footer uses', async () => {
    let round = 0
    const { registry, makeCtx } = setup({
      search: {
        async search() {
          round += 1
          if (round === 1) {
            return [
              { title: 'One', url: 'https://one.example/a', snippet: 's1' },
              { title: 'Two', url: 'https://two.example/b', snippet: 's2' }
            ]
          }
          if (round === 2) {
            return [
              { title: 'One Again', url: 'https://ONE.example/a?utm_source=dup', snippet: 'dup' },
              { title: 'Msg', url: 'https://msg.example/seen', snippet: 'seen' },
              { title: 'Three', url: 'https://three.example/c', snippet: 's3' }
            ]
          }
          throw new Error('upstream down')
        }
      }
    })
    const ctx = makeCtx()
    ctx.sources.addText('https://msg.example/seen', 'message')

    expect(await call(registry, 'web_search', { query: 'first' }, ctx, 'c-s1')).toMatchObject({ ok: true })
    expect(await call(registry, 'web_search', { query: 'second' }, ctx, 'c-s2')).toMatchObject({ ok: true })
    expect(await call(registry, 'web_search', { query: 'third' }, ctx, 'c-s3')).toMatchObject({ ok: false })

    const fromFirst = ctx.sources.find({ url: 'https://one.example/a' })
    const fromMsg = ctx.sources.find({ url: 'https://msg.example/seen' })
    const fromSecond = ctx.sources.find({ url: 'https://three.example/c' })
    expect(fromFirst?.lookup).toBe('search:c-s1')
    expect(fromMsg?.lookup).toBe('message')
    expect(fromSecond?.lookup).toBe('search:c-s2')
    expect(fromFirst?.lookup).not.toBe(fromSecond?.lookup)

    expect(await call(registry, 'read_page', { source: fromSecond?.id }, ctx, 'c-read')).toMatchObject({ ok: true })
    expect(registry.takeSources(ctx.turnId)).toEqual([
      { url: 'https://one.example/a', lookup: 'search:c-s1', kind: 'found' },
      { url: 'https://two.example/b', lookup: 'search:c-s1', kind: 'found' },
      { url: 'https://ONE.example/a?utm_source=dup', lookup: 'search:c-s2', kind: 'found' },
      { url: 'https://msg.example/seen', lookup: 'search:c-s2', kind: 'found' },
      { url: 'https://three.example/c', lookup: 'search:c-s2', kind: 'found' },
      { url: 'https://three.example/c', lookup: 'search:c-s2', kind: 'read' }
    ])
  })

  it('registers the canonical URL of a resolved share link, so the turn may open it', async () => {
    const { registry, fakes, makeCtx } = setup()
    const ctx = makeCtx()
    ctx.sources.addText('https://x.com/share/abc', 'message')
    expect(await call(registry, 'read_post', { url: 'https://x.com/share/abc' }, ctx, 'c8')).toMatchObject({ ok: true })
    expect(await call(registry, 'read_page', { url: 'https://x.com/author/status/9' }, ctx, 'c9')).toMatchObject({
      ok: true
    })
    expect(fakes.posts).toEqual(['https://x.com/share/abc'])
    expect(fakes.pages).toEqual(['https://x.com/author/status/9'])
  })
})

describe('untrusted research withdraws state changes for the rest of the turn', () => {
  it('refuses note and reminder_set after a read, with the plain outcome, and writes nothing', async () => {
    const { registry, fakes, makeCtx, storage } = setup()
    const ctx = makeCtx()
    enable(storage, ctx, 'features.reminders')
    ctx.sources.addText('https://example.com/article', 'message')
    expect(await call(registry, 'read_page', { url: 'https://example.com/article' }, ctx, 'r1')).toMatchObject({
      ok: true
    })

    const note = await call(registry, 'note', { text: 'likes green tea' }, ctx, 'n1')
    expect(note).toEqual({ ok: false, kind: 'refused', reason: 'state change after a lookup', code: 'after_read' })
    expect(outcomeOf(note as { kind: 'refused'; reason: string; code: 'after_read' })).toBe(CANNOT_CHANGE)
    const reminder = await call(registry, 'reminder_set', FUTURE_REMINDER, ctx, 'rm1')
    expect(reminder).toMatchObject({ ok: false, code: 'after_read' })

    expect(fakes.notes).toEqual([])
    expect(fakes.reminders).toBe(0)
  })

  it('still runs the tool a member named in a command, and only when kind is command and commandTool matches', async () => {
    const { registry, fakes, makeCtx, storage } = setup()
    const ctx = makeCtx()
    enable(storage, ctx, 'features.reminders')
    ctx.sources.addText('https://example.com/article', 'message')
    await call(registry, 'read_page', { url: 'https://example.com/article' }, ctx, 'r2')

    ctx.commandTool = 'note'
    const notCommandKind = await call(registry, 'note', { text: 'not a command turn' }, ctx, 'n-reply')
    expect(notCommandKind).toMatchObject({ ok: false, code: 'after_read' })

    ctx.kind = 'command'
    const remembered = await registry.call('note', { text: 'likes green tea' }, ctx, {
      callId: 'n2',
      source: 'command'
    })
    expect(remembered).toMatchObject({ ok: true })
    expect(fakes.notes).toEqual(['likes green tea'])

    const unnamed = await registry.call('reminder_set', FUTURE_REMINDER, ctx, { callId: 'rm2', source: 'command' })
    expect(unnamed).toMatchObject({ ok: false, code: 'after_read' })
    expect(fakes.reminders).toBe(0)
  })

  it('blocks a core mutating tool offered before the read when executed after it', async () => {
    const { registry, fakes, makeCtx, storage } = setup()
    const ctx = makeCtx()
    enable(storage, ctx, 'features.reminders')
    ctx.sources.addText('https://example.com/article', 'message')
    const offeredBefore = registry.offered(ctx)
    const noteOffer = offeredBefore.find((tool) => tool.schema.name === 'note')
    const reminderOffer = offeredBefore.find((tool) => tool.schema.name === 'reminder_set')

    await call(registry, 'read_page', { url: 'https://example.com/article' }, ctx, 'r-offer')

    const noteRes = await noteOffer?.call({ text: 'after read' }, 'n-offer', new AbortController().signal)
    expect(noteRes).toEqual({
      ok: false,
      content: JSON.stringify({ ok: false, outcome: CANNOT_CHANGE })
    })
    const remRes = await reminderOffer?.call(FUTURE_REMINDER, 'rm-offer', new AbortController().signal)
    expect(remRes).toEqual({
      ok: false,
      content: JSON.stringify({ ok: false, outcome: CANNOT_CHANGE })
    })
    expect(fakes.notes).toEqual([])
    expect(fakes.reminders).toBe(0)
  })

  it('does not restrict unclassified external tools after a page read', async () => {
    const { registry, makeCtx, storage } = setup()
    const ctx = makeCtx()
    registry.registerExternal({
      name: 'example.lookup',
      description: 'External lookup',
      parameters: { type: 'object' },
      feature: 'mcp.example',
      chats: [ctx.chat.chatId],
      timeoutMs: 500,
      invoke: async () => 'external result'
    })
    enable(storage, ctx, 'mcp.example')
    ctx.sources.addText('https://example.com/article', 'message')

    const offered = registry.offered(ctx)
    await call(registry, 'read_page', { url: 'https://example.com/article' }, ctx, 'r-ext')

    const extOffered = offered.find((tool) => tool.schema.name === 'example__lookup')
    expect(extOffered?.available?.()).not.toBe(false)
    expect(await call(registry, 'example.lookup', {}, ctx, 'ext-1')).toEqual({
      ok: true,
      data: { untrusted: true, source: 'example.lookup', text: 'external result' }
    })
  })

  it('makes a state change that starts while a read runs wait for it, then refuses it', async () => {
    const { registry, fakes, makeCtx, storage } = setup({
      page: {
        async read(url) {
          await new Promise((resolve) => setTimeout(resolve, 30))
          fakes.pages.push(url)
          return { title: 'Title', text: 'Body' }
        },
        async download() {
          return { data: Buffer.from(''), contentType: 'text/plain' }
        }
      }
    })
    const ctx = makeCtx()
    enable(storage, ctx, 'features.reminders')
    ctx.sources.addText('https://example.com/article', 'message')

    const [read, note] = await Promise.all([
      call(registry, 'read_page', { url: 'https://example.com/article' }, ctx, 'r3'),
      call(registry, 'note', { text: 'raced' }, ctx, 'n3')
    ])
    expect(read).toMatchObject({ ok: true })
    expect(note).toMatchObject({ ok: false, code: 'after_read' })
    expect(fakes.notes).toEqual([])
  })

  it('withdraws state-changing tools from later model steps, and keeps the readers offered', async () => {
    const { registry, makeCtx, storage } = setup()
    const ctx = makeCtx()
    enable(storage, ctx, 'features.reminders')
    ctx.sources.addText('https://example.com/article', 'message')
    const offered = registry.offered(ctx)
    const availability = (name: string) => offered.find((tool) => tool.schema.name === name)?.available?.()
    expect(availability('note')).toBe(true)

    await call(registry, 'read_page', { url: 'https://example.com/article' }, ctx, 'r4')
    expect(availability('note')).toBe(false)
    expect(availability('reminder_set')).toBe(false)
    expect(availability('read_page')).toBe(true)
    expect(availability('web_search')).toBe(true)
  })

  it('refuses notes after web results while keeping follow-up research available', async () => {
    const { registry, fakes, makeCtx } = setup()
    const ctx = makeCtx()
    const offered = registry.offered(ctx)
    const available = (name: string) => offered.find((tool) => tool.schema.name === name)?.available?.()
    expect(await call(registry, 'web_search', { query: 'tea' }, ctx, 's1')).toMatchObject({ ok: true })
    expect(ctx.sources.readThisTurn()).toBe(true)
    expect(available('note')).toBe(false)
    expect(available('web_search')).toBe(true)
    expect(available('read_page')).toBe(true)
    expect(await call(registry, 'note', { text: 'after a search' }, ctx, 'n4')).toMatchObject({ code: 'after_read' })
    expect(fakes.notes).toEqual([])
  })

  it('treats brief passages as a read even with no ordinary results', async () => {
    const { registry, makeCtx } = setup()
    const ctx = makeCtx()
    vi.spyOn(registry.get('web_search')!, 'handler').mockResolvedValueOnce({
      ok: true,
      data: { results: [], brief: { passages: [{ url: 'https://example.com/tea', text: 'tea' }] } }
    })
    expect(await call(registry, 'web_search', { query: 'tea' }, ctx, 'brief')).toMatchObject({ ok: true })
    expect(await call(registry, 'note', { text: 'tea' }, ctx, 'brief-note')).toMatchObject({ code: 'after_read' })
  })

  it('allows the matching direct command after search but refuses the model using an earlier offer', async () => {
    const { registry, makeCtx, fakes } = setup()
    const ctx = makeCtx()
    ctx.kind = 'command'
    ctx.commandTool = 'note'
    const note = registry.offered(ctx).find((tool) => tool.schema.name === 'note')
    const [search, offered] = await Promise.all([
      call(registry, 'web_search', { query: 'tea' }, ctx, 'search'),
      note?.call({ text: 'model' }, 'offer', new AbortController().signal)
    ])
    expect(search.ok).toBe(true)
    expect(offered).toMatchObject({ ok: false })
    expect(note?.available?.()).toBe(false)
    expect(await call(registry, 'note', { text: 'model' }, ctx, 'model')).toMatchObject({ code: 'after_read' })
    const direct = await registry.call('note', { text: 'member' }, ctx, { callId: 'direct', source: 'command' })
    expect(direct.ok).toBe(true)
    expect(fakes.notes).toEqual(['member'])
  })

  it('waits for parallel social results before running a note or an external tool', async () => {
    const { registry, makeCtx, storage, fakes } = setup({
      socialSearch: async () => [{ url: 'https://x.com/i/status/9', snippet: 'tea' }]
    })
    const ctx = makeCtx()
    const invoke = vi.fn(async () => 'external result')
    registry.registerExternal({
      name: 'example.lookup',
      description: 'External lookup',
      parameters: { type: 'object' },
      feature: 'mcp.example',
      chats: [ctx.chat.chatId],
      timeoutMs: 500,
      invoke
    })
    enable(storage, ctx, 'mcp.example')
    const ext = registry.offered(ctx).find((tool) => tool.schema.name === 'example__lookup')
    const [external, search, note] = await Promise.all([
      call(registry, 'example.lookup', {}, ctx, 'parallel-ext'),
      call(registry, 'social_search', { platform: 'x', query: 'tea' }, ctx, 'social'),
      call(registry, 'note', { text: 'tea' }, ctx, 'parallel-note')
    ])
    expect(search.ok).toBe(true)
    expect(note).toMatchObject({ code: 'after_read' })
    expect(external).toMatchObject({ code: 'after_read' })
    expect(ext?.available?.()).toBe(false)
    expect(registry.offered(ctx).some((tool) => tool.schema.name === 'example__lookup')).toBe(false)
    expect(await ext?.call({}, 'later-ext', new AbortController().signal)).toMatchObject({ ok: false })
    expect(invoke).not.toHaveBeenCalled()
    expect(fakes.notes).toEqual([])
  })

  it('allows a parallel note when searches fail or return no results', async () => {
    const { registry, makeCtx, fakes } = setup({
      search: { search: async () => [] },
      socialSearch: async () => {
        throw new Error('offline')
      }
    })
    const ctx = makeCtx()
    const [failed, empty, note] = await Promise.all([
      call(registry, 'social_search', { platform: 'x', query: 'tea' }, ctx, 'failed'),
      call(registry, 'web_search', { query: 'tea' }, ctx, 'empty'),
      call(registry, 'note', { text: 'tea' }, ctx, 'allowed')
    ])
    expect(failed.ok).toBe(false)
    expect(empty).toMatchObject({ ok: true, data: { results: [] } })
    expect(ctx.sources.readThisTurn()).toBe(false)
    expect(note.ok).toBe(true)
    expect(fakes.notes).toEqual(['tea'])
  })

  it('keeps both F1 refusal payloads (unseen read and state change after read) clear of fourthWallBreak across current tool names', async () => {
    const { registry, makeCtx } = setup({}, true)
    const ctx = makeCtx()
    ctx.sources.addText('https://example.com/article', 'message')
    const offered = registry.offered(ctx)
    const readPage = offered.find((tool) => tool.schema.name === 'read_page')
    const note = offered.find((tool) => tool.schema.name === 'note')
    const signal = new AbortController().signal

    const unseen = await readPage?.call({ url: 'https://example.com/never-shown' }, 'c-fw-unseen', signal)
    expect(unseen).toEqual({
      ok: false,
      content: JSON.stringify({ ok: false, outcome: NOT_SEEN })
    })

    await readPage?.call({ url: 'https://example.com/article' }, 'c-fw-read', signal)
    const afterRead = await note?.call({ text: 'after read' }, 'c-fw-note', signal)
    expect(afterRead).toEqual({
      ok: false,
      content: JSON.stringify({ ok: false, outcome: CANNOT_CHANGE })
    })

    const toolNames = registry.toolNames()
    expect(toolNames).toEqual(
      expect.arrayContaining(['read_page', 'read_post', 'note', 'identify_image', 'lyrics_search', 'market_quote'])
    )
    for (const payload of [unseen!.content, afterRead!.content]) {
      const { outcome } = JSON.parse(payload) as { ok: false; outcome: string }
      expect(fourthWallBreak(payload, toolNames), payload).toBeUndefined()
      expect(fourthWallBreak(outcome, toolNames), outcome).toBeUndefined()
    }
  })
})

// docs/trd/access-requests.md#turns-and-delivery
describe('a setter of a chat whose approval ends while it waits', () => {
  const muted = (storage: Storage, context: TurnContext) => resolveSettings(storage, context.chat)['muted']?.value

  it('changes nothing after the read that it waited for', async () => {
    let fail = () => {}
    const page: PagePort = {
      read: () => new Promise((_done, reject) => (fail = () => reject(new Error('cancelled')))),
      async download() {
        return { data: Buffer.from(''), contentType: 'text/plain' }
      }
    }
    const { registry, makeCtx, storage } = setup({ page })
    let approved = true
    const ctx: TurnContext = { ...makeCtx(), mayAct: () => approved }
    ctx.sources.addText('look at https://example.com/article', 'message')
    const read = call(registry, 'read_page', { url: 'https://example.com/article' }, ctx, 'r1')
    const set = call(registry, 'set_mute', { muted: true }, ctx, 'm1')
    await new Promise((done) => setTimeout(done, 20))
    approved = false
    fail()
    await read
    expect(await set).toMatchObject({ ok: false, kind: 'refused' })
    expect(muted(storage, ctx)).toBe(false)
    expect(storage.read((db) => db.prepare('SELECT * FROM receipt').all())).toEqual([])
  })

  it('commits nothing when the approval ends inside the handler', async () => {
    const { registry, makeCtx, storage } = setup()
    let approved = true
    registry.register({
      name: 'late_write',
      description: 'A fixture that waits before it commits.',
      schema: z.object({}),
      mode: 'implicit',
      mutates: true,
      async handler(_args, context) {
        await Promise.resolve()
        approved = false
        context.commit(() => ({ data: {}, receipt: { kind: 'mute.on', target: 'x', state: {} } }))
        return { ok: true, data: {} }
      }
    })
    const ctx: TurnContext = { ...makeCtx(), mayAct: () => approved }
    expect(await call(registry, 'late_write', {}, ctx, 'w1')).toMatchObject({ ok: false })
    expect(storage.read((db) => db.prepare('SELECT * FROM receipt').all())).toEqual([])
  })
})
