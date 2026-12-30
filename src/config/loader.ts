import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { parse } from 'yaml'
import { createLogger, type Logger } from '../records/logger.js'
import type { InstallationMode } from './installation-mode.js'
import { type Config, configSchema } from './schema.js'

/** A deployment fault in config.yml. Start-up stops with this one message. */
export class ConfigError extends Error {
  override name = 'ConfigError'
}

export interface LoadConfigOptions {
  origin?: string
  logger?: Logger
}

const IGNORED_TURN_KEYS = new Set(['mediaWaitMs'])
export const IGNORED_OWNER_KEYS: ReadonlySet<string> = new Set(['claudeProjectsDir', 'noticeRoutesFile'])
const IGNORED_DEPLOY_KEYS = new Set(['checkEveryMin', 'waitForIdleMs', 'healthTimeoutMs'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function withoutKeys(
  obj: Record<string, unknown>,
  drop: ReadonlySet<string>
): { rest: Record<string, unknown>; removed: string[] } {
  const rest: Record<string, unknown> = {}
  const removed: string[] = []
  for (const [key, value] of Object.entries(obj)) {
    if (drop.has(key)) removed.push(key)
    else rest[key] = value
  }
  return { rest, removed }
}

function stripIgnoredKeys(raw: unknown): { value: unknown; ignored: string[] } {
  if (!isRecord(raw)) return { value: raw, ignored: [] }
  const ignored: string[] = []
  let cleaned: Record<string, unknown> = { ...raw }

  if (isRecord(cleaned['turn'])) {
    const { rest, removed } = withoutKeys(cleaned['turn'], IGNORED_TURN_KEYS)
    if (removed.length > 0) {
      cleaned['turn'] = rest
      for (const key of removed) ignored.push(`turn.${key}`)
    }
  }

  if (isRecord(cleaned['owner'])) {
    const { rest, removed } = withoutKeys(cleaned['owner'], IGNORED_OWNER_KEYS)
    cleaned['owner'] = rest
    for (const key of removed) ignored.push(`owner.${key}`)
  }

  if (isRecord(cleaned['deploy'])) {
    const { rest, removed } = withoutKeys(cleaned['deploy'], IGNORED_DEPLOY_KEYS)
    for (const key of removed) ignored.push(`deploy.${key}`)
    if (removed.length > 0 && Object.keys(rest).length === 0) {
      const { deploy: _deploy, ...withoutDeploy } = cleaned
      cleaned = withoutDeploy
    } else {
      cleaned['deploy'] = rest
    }
  }

  return { value: cleaned, ignored }
}

export function parseConfig(source: string, originOrOptions: string | LoadConfigOptions = 'config.yml'): Config {
  const origin = typeof originOrOptions === 'string' ? originOrOptions : (originOrOptions.origin ?? 'config.yml')
  const logger = typeof originOrOptions === 'string' ? undefined : originOrOptions.logger
  let raw: unknown
  try {
    raw = parse(source)
  } catch (cause) {
    throw new ConfigError(`${origin} is not valid YAML: ${(cause as Error).message}`)
  }
  const { value, ignored } = stripIgnoredKeys(raw)
  const result = configSchema.safeParse(value)
  if (!result.success) {
    const lines = result.error.issues.map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    throw new ConfigError(`${origin} is invalid:\n${lines.join('\n')}`)
  }
  if (ignored.length > 0) {
    const log = logger ?? createLogger({ level: 'warn', module: 'config' })
    for (const key of ignored) log.warn('config.ignored_key', { key })
  }
  return result.data
}

export function loadConfig(path: string, options: { logger?: Logger } = {}): Config {
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (cause) {
    throw new ConfigError(`cannot read ${path}: ${(cause as Error).message}`)
  }
  return parseConfig(source, { origin: path, ...(options.logger ? { logger: options.logger } : {}) })
}

/** The container port the agents forwarder connects to (deploy/agents/). The core's own port is 9881. */
const AGENTS_FORWARD_PORT = 9884

/**
 * Checks the values that are empty in the repository and set at install.
 * The service calls this at start-up; tests and the harness load the file without it.
 * In standalone mode the main model is optional at boot and the transport is api only
 * (docs/trd/models.md#standalone-model-readiness): a missing key or model is setup state, not a fault.
 */
export function requireDeployable(config: Config, mode: InstallationMode = 'legacy'): void {
  if (!isAbsolute(config.gateway.hostDataDir)) {
    throw new ConfigError('gateway.hostDataDir must be set to the absolute path of the data volume on the host')
  }
  if (mode === 'standalone') {
    // `aira agents setup` publishes whatever listens here. Only the agents listener may, also while agents are off.
    if (config.site.port === AGENTS_FORWARD_PORT) {
      throw new ConfigError(`site.port must not be ${AGENTS_FORWARD_PORT} on a standalone install`)
    }
    if (config.llm.transport !== 'api' || config.llm.fallbackTransport !== 'api') {
      throw new ConfigError('standalone installation supports only the api transport')
    }
    return
  }
  if (config.llm.transport === 'api' && config.llm.main.provider !== 'aira-router') {
    for (const key of ['provider', 'model', 'baseUrl'] as const) {
      if (config.llm.main[key] === '') throw new ConfigError(`llm.main.${key} must be set for the api transport`)
    }
  }
}
