import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'
import { parseConfig } from '../../src/config/loader.js'
import { buildSystemBlocks, estimateTokens, loadHarnessRules } from '../../src/prompt/builder.js'

/* The part of a prompt that no character pack can shorten: the harness rules and the rule in code. */
const fixed = buildSystemBlocks({
  pack: { card: { coreIdentity: '', speechRules: [] } } as never,
  harnessRules: loadHarnessRules(),
  context: '',
  tone: '',
  shape: ''
}).find((block) => block.name === 'harness')!.text

const load = (ceiling: number) => {
  const doc = parse(readFileSync('config.yml', 'utf8')) as { prompt: { maxSystemTokens: number } }
  doc.prompt.maxSystemTokens = ceiling
  return parseConfig(stringify(doc))
}

describe('prompt.maxSystemTokens', () => {
  it('is refused below what the fixed rules need', () => {
    expect(() => load(estimateTokens(fixed) - 1)).toThrow('maxSystemTokens')
    expect(load(estimateTokens(fixed) + 100).prompt.maxSystemTokens).toBe(estimateTokens(fixed) + 100)
  })
})
