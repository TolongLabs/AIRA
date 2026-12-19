import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { loadPack, loadPacks, type Mood } from '../../src/character/loader.js'
import { loadConfig } from '../../src/config/loader.js'
import { buildSystemBlocks, estimateTokens, loadHarnessRules } from '../../src/prompt/builder.js'
import { FACE_LIMIT, LENGTH_CHARS } from '../../src/prompt/shape.js'
import { loadSituationText } from '../../src/prompt/situation-text.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { createToolRegistry, type ToolRegistry } from '../../src/tools/registry.js'
import type { ToolDefinition } from '../../src/tools/types.js'
import { createTurnSources } from '../../src/turn/sources.js'
import type { TurnContext } from '../../src/turn/types.js'
import { tmpStorage } from '../support/tmp.js'

function tool(name: string): ToolDefinition<{ q: string }> {
  return {
    name,
    description: `Does ${name}.`,
    schema: z.object({ q: z.string() }),
    mode: 'implicit',
    mutates: false,
    handler: async () => ({ ok: true, data: null })
  }
}

function registryWith(...names: string[]): ToolRegistry {
  return registryIn('on', ...names)
}

function registryIn(situational: 'off' | 'shadow' | 'on', ...names: string[]): ToolRegistry {
  const registry = createToolRegistry({
    storage: tmpStorage(),
    config: { tools: { defaultTimeoutMs: 1000 }, judge: { situational } },
    logger: createLogger({ level: 'info', module: 'test', sink: () => {} }),
    redactor: createRedactor()
  })
  for (const name of names) registry.register(tool(name))
  return registry
}

function context(): TurnContext {
  return {
    turnId: 't_1',
    chat: { chatId: 'c_1', waId: 'test-chat-1', type: 'dm', label: '', status: 'active' },
    senderId: 's_alice',
    character: loadPack('characters/example', 'repository'),
    settings: {},
    kind: 'reply',
    delivery: { kind: 'reply' },
    deadline: Date.now() + 30_000,
    sources: createTurnSources()
  }
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1

describe('loadSituationText', () => {
  it('returns undefined for chat and trimmed text for the three situations', () => {
    expect(loadSituationText('chat')).toBeUndefined()
    for (const situation of ['read', 'watched', 'lookup'] as const) {
      const text = loadSituationText(situation)
      expect(text).toBeTypeOf('string')
      expect(text?.length).toBeGreaterThan(0)
      expect(text).toEqual(text?.trim())
      expect(text?.length).toBeLessThan(700)
      // Cached: a second load returns the same text.
      expect(loadSituationText(situation)).toBe(text)
    }
  })

  it('carries the situation rules without word targets', () => {
    expect(loadSituationText('read')).toContain('Sum up the post or page you read')
    expect(loadSituationText('lookup')).toContain('without narrating the search')
    expect(loadSituationText('watched')).toContain('Never answer from the title, caption or thumbnail')
    expect(loadSituationText('watched')).toContain('say which part')
    for (const situation of ['read', 'watched', 'lookup'] as const) {
      expect(loadSituationText(situation)).not.toMatch(/\b(120|180)\s+words?\b/)
    }
  })
})

describe('rulesText lookup guidance', () => {
  it('appends the lookup text once, after the tool lines, when a lookup tool is offered', () => {
    const text = registryWith('web_search', 'read_page', 'read_post').rulesText(context())
    const lookup = loadSituationText('lookup')!
    expect(text.endsWith(lookup)).toBe(true)
    expect(occurrences(text, lookup)).toBe(1)
    expect(text.indexOf('- read_post:')).toBeLessThan(text.indexOf(lookup))
  })

  it('appends the lookup text when only one lookup tool is offered', () => {
    const text = registryWith('read_page').rulesText(context())
    expect(text.endsWith(loadSituationText('lookup')!)).toBe(true)
  })

  it('leaves the lookup text out unless situational depth is on, so off and shadow prompts stay as they were', () => {
    for (const mode of ['off', 'shadow'] as const) {
      expect(registryIn(mode, 'web_search').rulesText(context())).not.toContain(loadSituationText('lookup'))
    }
  })

  it('leaves the lookup text out when no lookup tool is offered', () => {
    const text = registryWith('noop_tool').rulesText(context())
    expect(text).toContain('- noop_tool: Does noop_tool.')
    expect(text).not.toContain('without narrating the search')
  })

  it('keeps the none-available line free of lookup guidance', () => {
    expect(registryWith().rulesText(context())).toBe('Tools: none available this turn.')
  })
})

// Mirrors the worst-case construction of the size gate in tests/contract/prompt-gates.test.ts (its helpers are
// local to that file), with the lookup tool rules included.
function longestOf(items: readonly string[]): string | undefined {
  let best: string | undefined
  for (const item of items) {
    if (best === undefined || item.length > best.length) best = item
  }
  return best
}

function longestShapeText(mood: Mood): string {
  const lines = ['Reply shape for this message:', `Keep the reply under ${LENGTH_CHARS.long} characters.`]
  const opener = longestOf(mood.openers)
  if (opener !== undefined) lines.push(`Open in the spirit of: "${opener}"`)
  const ending = longestOf(mood.endings)
  if (ending !== undefined) lines.push(`Close in the spirit of: "${ending}"`)
  if (mood.faces.length > 0) {
    const longestFaces = [...mood.faces].sort((a, b) => b.length - a.length).slice(0, FACE_LIMIT)
    lines.push(`You may use at most ${longestFaces.length} of these faces: ${longestFaces.join(' ')}`)
  }
  return lines.join('\n')
}

describe('system prompt size with lookup guidance', () => {
  it('stays within prompt.maxSystemTokens for every repository pack with all lookup tools on', () => {
    const config = loadConfig('config.yml')
    const harnessRules = loadHarnessRules()
    const { packs, faults } = loadPacks({ repositoryDir: 'characters' })
    expect(faults).toEqual([])
    expect(packs.size).toBeGreaterThan(0)
    const toolRules = registryWith('web_search', 'read_page', 'read_post').rulesText(context())
    expect(toolRules).toContain(loadSituationText('lookup')!)

    const recalled = Array.from({ length: 5 }, (_, i) => `item-${i}-${'x'.repeat(193)}`)
    const contextText = [
      'Chat type: group',
      'Time: 2026-01-02T03:04:05.000Z (Friday)',
      '<memory untrusted="true">',
      ...recalled.map((item) => `- ${item}`),
      '</memory>'
    ].join('\n')

    for (const pack of packs.values()) {
      for (const mood of pack.moods.values()) {
        const blocks = buildSystemBlocks({
          pack,
          harnessRules,
          toolRules,
          context: contextText,
          tone: mood.tone,
          shape: longestShapeText(mood)
        })
        const tokens = estimateTokens(blocks.map((block) => block.text).join('\n\n'))
        expect(tokens, `${pack.id}/${mood.key}`).toBeLessThanOrEqual(config.prompt.maxSystemTokens)
      }
    }
  })
})
