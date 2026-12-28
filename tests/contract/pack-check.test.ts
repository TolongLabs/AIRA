import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'
import { checkPack, formatPackCheck } from '../../src/character/check.js'
import { linesSchema } from '../../src/character/schema.js'
import { loadConfig } from '../../src/config/loader.js'
import { tmpDir } from '../support/tmp.js'

describe('pack check', () => {
  const { agents, ...base } = linesSchema.parse(parse(readFileSync('characters/example/lines.yml', 'utf8')))
  function checkLines(block?: Record<string, unknown>) {
    const repositoryDir = tmpDir('aira-lines-')
    const dir = join(repositoryDir, 'example')
    cpSync('characters/example', dir, { recursive: true })
    writeFileSync(join(dir, 'lines.yml'), stringify(block ? { ...base, agents: block } : base))
    return checkPack({ id: 'example', repositoryDir, config: loadConfig('config.yml') })
  }

  it('accepts legacy lines without an agents block and rejects unknown keys', () => {
    expect(checkLines().ok).toBe(true)
    expect(linesSchema.safeParse({ ...base, unexpected: 'extra' }).success).toBe(false)
    expect(linesSchema.safeParse({ ...base, agents: { ...agents, extra: ['extra'] } }).success).toBe(false)
  })

  it('locates missing moments, slots and oversized lines', () => {
    const result = checkLines({
      ...agents,
      finished: undefined,
      question: ['{project}'],
      failed: ['{session} {session}'],
      saved: ['x'.repeat(161)],
      confirm: ['{session}']
    })
    expect(result.ok).toBe(false)
    for (const key of ['finished', 'question', 'failed', 'saved', 'confirm'])
      expect(formatPackCheck(result)).toContain('agents.' + key)
  })

  it('requires one to five single-line variants', () => {
    for (const file of [[], Array<string>(6).fill('sample'), [' '], ['two\nlines'], ['bad}'], ['{bad']])
      expect(linesSchema.safeParse({ ...base, agents: { ...agents, file } }).success).toBe(false)
    expect(linesSchema.safeParse({ ...base, agents: { ...agents, file: ['x'.repeat(160)] } }).success).toBe(true)
  })

  it('warns about factual claims without rejecting the pack', () => {
    const result = checkLines({ ...agents, file: ['Try 3', 'https://sample.invalid', 'Tests', 'Deployed'] })
    expect(result.ok).toBe(true)
    expect(result.warnings).toHaveLength(4)
    expect(formatPackCheck(result)).toContain('warning: lines.yml agents.file[3]')
  })

  it('passes for the shipped example pack and reports prompt size under the ceiling', () => {
    const config = loadConfig('config.yml')
    const result = checkPack({
      id: 'example',
      repositoryDir: 'characters',
      config
    })
    expect(result.ok).toBe(true)
    expect(result.faults).toEqual([])
    expect(result.promptTokens).toBeGreaterThan(0)
    expect(result.promptTokens).toBeLessThanOrEqual(result.ceiling)
    expect(formatPackCheck(result)).toContain('pack example: ok')
  })

  it('fails for an unknown pack id', () => {
    const config = loadConfig('config.yml')
    const result = checkPack({
      id: 'no-such-pack',
      repositoryDir: 'characters',
      config
    })
    expect(result.ok).toBe(false)
    expect(result.faults[0]).toContain('unknown pack')
  })

  it('reports the loader fault when a pack in the data folder has a broken lines.yml', () => {
    const dataDir = tmpDir('aira-pack-check-')
    const packDir = join(dataDir, 'broken')
    mkdirSync(dataDir, { recursive: true })
    cpSync('characters/example', packDir, { recursive: true })
    writeFileSync(join(packDir, 'lines.yml'), 'not: [valid\n', 'utf8')

    const config = loadConfig('config.yml')
    const result = checkPack({
      id: 'broken',
      repositoryDir: 'characters',
      dataDir,
      config
    })
    expect(result.ok).toBe(false)
    expect(result.faults[0]).toContain('lines.yml')
  })

  it('reports prompt over the ceiling when maxSystemTokens is 10', () => {
    const config = loadConfig('config.yml')
    config.prompt.maxSystemTokens = 10
    const result = checkPack({
      id: 'example',
      repositoryDir: 'characters',
      config
    })
    expect(result.ok).toBe(false)
    expect(result.faults).toContain('prompt over the ceiling')
  })
})
