import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { ConfigError, IGNORED_OWNER_KEYS, loadConfig, parseConfig, requireDeployable } from '../../src/config/loader.js'
import { createLogger } from '../../src/records/logger.js'

const source = readFileSync('config.yml', 'utf8')

describe('config.yml', () => {
  it('parses the repository file', () => {
    const config = loadConfig('config.yml')
    expect(config.format.maxBubbles).toBe(1)
    expect(config.tools.maxCallsPerTurn).toBe(8)
    expect(config.gateway.hostDataDir).toBe('')
    // Exact rollback starts an older strict parser against this installer template.
    expect(parse(source).gateway).not.toHaveProperty('requireToken')
    expect(config.gateway.requireToken).toBe('warn')
    expect(parse(source)).not.toHaveProperty('agents')
    expect(config.agents.enabled).toBe('off')
    expect(config.storage.path).toBe('/data')
  })

  it('fills the defaults the TRD states for keys the file omits', () => {
    const config = parseConfig(source)
    expect(config.judge.timeoutMs).toBe(1500)
    expect(config.media.timeoutMs).toBe(30000)
  })

  it('stops on an unknown key', () => {
    expect(() => parseConfig(source + '\nsurprise:\n  key: 1\n')).toThrow(ConfigError)
    expect(() => parseConfig(source.replace('maxBubbles: 1', 'maxBubbles: 1\n  extra: 1'))).toThrow(/format/)
    expect(() => parseConfig(source + '\ndeploy:\n  checkEveryMin: 15\n  extra: 1\n')).toThrow(ConfigError)
    expect(() => parseConfig(source.replace('batchMs: 1500', 'batchMs: 1500\n  extra: 1'))).toThrow(/turn/)
  })

  it('an old config with turn.mediaWaitMs and deploy keys still loads, with one warning per key', () => {
    const oldSource =
      source.replace('batchMs: 1500', 'batchMs: 1500\n  mediaWaitMs: 8000') +
      '\ndeploy:\n  checkEveryMin: 15\n  waitForIdleMs: 120000\n  healthTimeoutMs: 60000\n'
    const logs: Record<string, unknown>[] = []
    const logger = createLogger({ level: 'debug', module: 'config', sink: (line) => logs.push(JSON.parse(line)) })
    const config = parseConfig(oldSource, { logger })
    expect(config.turn).toEqual({ batchMs: 1500 })
    expect('deploy' in config).toBe(false)
    expect(logs).toHaveLength(4)
    expect(logs.every((entry) => entry['level'] === 'warn' && entry['event'] === 'config.ignored_key')).toBe(true)
    expect(logs.map((entry) => entry['key'])).toEqual([
      'turn.mediaWaitMs',
      'deploy.checkEveryMin',
      'deploy.waitForIdleMs',
      'deploy.healthTimeoutMs'
    ])
  })

  it('drops both retired owner paths, warns once per key and keeps market settings', () => {
    const keys = [...IGNORED_OWNER_KEYS]
    expect(keys).toHaveLength(2)
    const paths = keys.map((key) => `  ${key}: fixture-path`).join('\n')
    const oldSource = source
      .replace('owner:', `owner:\n${paths}`)
      .replace("marketsConfig: ''", 'marketsConfig: fixture.yml')
    const logs: Record<string, unknown>[] = []
    const logger = createLogger({ level: 'debug', module: 'config', sink: (line) => logs.push(JSON.parse(line)) })
    expect(parseConfig(oldSource, { logger }).owner).toEqual({ marketsConfig: 'fixture.yml', timeoutMs: 15000 })
    expect(logs).toEqual(
      keys.map((key) => expect.objectContaining({ level: 'warn', event: 'config.ignored_key', key: `owner.${key}` }))
    )
    expect(() => parseConfig(source.replace('owner:', 'owner:\n  extra: 1'))).toThrow(/owner/)
  })

  it('stops on a wrong type and names the key', () => {
    expect(() => parseConfig(source.replace('maxBubbles: 1', "maxBubbles: 'three'"))).toThrow(/format\.maxBubbles/)
  })

  it('stops when the critical free space is not below the warn level', () => {
    expect(() => parseConfig(source.replace('criticalFreeMb: 512', 'criticalFreeMb: 4096'))).toThrow(/criticalFreeMb/)
  })

  it('stops on text that is not YAML and on a missing file', () => {
    expect(() => parseConfig('a: [1')).toThrow(ConfigError)
    expect(() => loadConfig('no-such-config.yml')).toThrow(ConfigError)
  })

  it('reads an external tool server entry, and refuses one with an unknown key', () => {
    const server = `mcp:
  servers:
    - id: example
      transport: stdio
      command: ['example-server']
      tools: ['lookup']
      chats: []
`
    const withServer = source.replace(/mcp:\n {2}servers: \[\][^\n]*\n/, server)
    expect(parseConfig(withServer).mcp.servers).toEqual([
      { id: 'example', transport: 'stdio', command: ['example-server'], tools: ['lookup'], chats: [], timeoutMs: 10000 }
    ])
    expect(() => parseConfig(withServer.replace('chats: []', 'chats: []\n      shell: true'))).toThrow(/mcp/)
  })

  it('refuses to deploy while gateway.hostDataDir is empty', () => {
    const config = parseConfig(source)
    expect(() => requireDeployable(config)).toThrow(/gateway\.hostDataDir/)
    const placed = { ...config, gateway: { ...config.gateway, hostDataDir: '/srv/aira-data' } }
    // config.yml carries the launch models, so a placed install is deployable.
    expect(() => requireDeployable(placed)).not.toThrow()
    const unset = { ...config.llm.main, provider: '' }
    expect(() => requireDeployable({ ...placed, llm: { ...config.llm, main: unset } })).toThrow(/llm\.main\.provider/)
  })

  it('keeps the port that a standalone install forwards to the public for agents alone', () => {
    const config = parseConfig(source)
    const placed = { ...config, gateway: { ...config.gateway, hostDataDir: '/srv/aira-data' } }
    for (const enabled of ['off', 'on'] as const) {
      const taken = { ...placed, agents: { ...config.agents, enabled }, site: { ...config.site, port: 9884 } }
      expect(() => requireDeployable(taken, 'standalone')).toThrow(/site\.port must not be 9884/)
      // Another agents.port does not free 9884: the forwarder still connects there.
      const moved = { ...taken, agents: { ...taken.agents, port: 9000 } }
      expect(() => requireDeployable(moved, 'standalone')).toThrow(/site\.port must not be 9884/)
      // A legacy host runs no forwarder of ours.
      expect(() => requireDeployable(taken)).not.toThrow()
    }
    expect(() => requireDeployable(placed, 'standalone')).not.toThrow()
  })
})

describe('media in config.yml', () => {
  it('names the media model and keeps the gateway folders empty in the repository', () => {
    const config = parseConfig(source)
    expect(config.media.watcher.model).toBe('gemini-3.5-flash-lite')
    expect(config.media.gatewayDirs).toEqual([])
  })

  it('reads the gateway folder pairs of a host', () => {
    const pairs = `  gatewayDirs:
    - { host: /home/user/.hermes/cache, container: /gateway/cache }
    - { host: /home/user/.hermes/audio_cache, container: /gateway/audio_cache }
`
    const config = parseConfig(source.replace(/ {2}gatewayDirs: \[\]\n/, pairs))
    expect(config.media.gatewayDirs).toEqual([
      { host: '/home/user/.hermes/cache', container: '/gateway/cache' },
      { host: '/home/user/.hermes/audio_cache', container: '/gateway/audio_cache' }
    ])
  })

  it('refuses a pair that is relative, the root, holds .. or has an unknown key', () => {
    const pair = (value: string) => source.replace(/ {2}gatewayDirs: \[\]\n/, `  gatewayDirs:\n    - ${value}\n`)
    expect(() => parseConfig(pair('{ host: cache, container: /gateway/cache }'))).toThrow(/gatewayDirs/)
    expect(() => parseConfig(pair('{ host: /, container: /gateway/cache }'))).toThrow(/gatewayDirs/)
    expect(() => parseConfig(pair('{ host: /home/user/../etc, container: /gateway/cache }'))).toThrow(/gatewayDirs/)
    expect(() => parseConfig(pair('{ host: /home/user/.hermes/cache, container: /gateway/cache, rw: true }'))).toThrow(
      /gatewayDirs/
    )
  })
  it('reads the repository backup.offsite settings and rejects mismatched prefixes', () => {
    const config = loadConfig('config.yml')
    expect(config.backup.offsite).toEqual({ kind: 'off', checkEveryHours: 24, staleAlertMin: 60 })

    const replaceOffsite = (yamlBlock: string) => source.replace(/ {2}offsite:\n(?: {4}.*\n)*/, yamlBlock)
    expect(
      parseConfig(
        replaceOffsite("  offsite:\n    kind: 'rest'\n    repository: 'rest:http://offsite.invalid:8000/aira'\n")
      ).backup.offsite
    ).toEqual({
      kind: 'rest',
      repository: 'rest:http://offsite.invalid:8000/aira',
      checkEveryHours: 24,
      staleAlertMin: 60
    })
    expect(
      parseConfig(replaceOffsite("  offsite:\n    kind: 's3'\n    repository: 's3:https://r2.invalid/bucket/aira'\n"))
        .backup.offsite
    ).toEqual({
      kind: 's3',
      repository: 's3:https://r2.invalid/bucket/aira',
      checkEveryHours: 24,
      staleAlertMin: 60
    })
    expect(() => parseConfig(replaceOffsite("  offsite:\n    kind: 'rest'\n"))).toThrow(/backup\.offsite\.repository/)
    expect(() =>
      parseConfig(replaceOffsite("  offsite:\n    kind: 'rest'\n    repository: 's3:wrong-prefix'\n"))
    ).toThrow(/backup\.offsite\.repository/)
    expect(() =>
      parseConfig(replaceOffsite("  offsite:\n    kind: 's3'\n    repository: 'rest:wrong-prefix'\n"))
    ).toThrow(/backup\.offsite\.repository/)
  })

  it('an old string offsite value still parses as off', () => {
    const legacy = source.replace(/ {2}offsite:\n(?: {4}.*\n)*/, "  offsite: 'off'\n")
    expect(parseConfig(legacy).backup.offsite).toEqual({ kind: 'off', checkEveryHours: 24, staleAlertMin: 60 })
    expect(() => parseConfig(source.replace(/ {2}offsite:\n(?: {4}.*\n)*/, "  offsite: 'invalid'\n"))).toThrow(
      /backup\.offsite/
    )
  })
})

describe('deploy/compose.yml', () => {
  it('gives the container a stop grace period longer than shutdown.graceMs', () => {
    const compose = parse(readFileSync('deploy/compose.yml', 'utf8')) as {
      services: { aira: { stop_grace_period: string } }
    }
    const match = /^(\d+)s$/.exec(compose.services.aira.stop_grace_period)
    expect(match).not.toBeNull()
    expect(Number(match?.[1]) * 1000).toBeGreaterThan(loadConfig('config.yml').shutdown.graceMs)
  })
})
