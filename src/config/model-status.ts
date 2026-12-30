import type { Storage } from '../storage/database.js'
import type { ModelRoleStatus, ModelStatus } from './dashboard-types.js'
import type { Config } from './schema.js'

// Live per-role model status for the Models tab (docs/trd/site.md#model-status). The check is free: it lists
// models or reads the key, never a model call, and its answer never carries a key or provider text.

export interface ModelStatusDeps {
  config: Config
  /** The core's environment, where each role's key lives. */
  env: () => NodeJS.ProcessEnv
  storage: Storage
  fetch?: typeof fetch
  now?: () => number
  /** A standalone core contacts a provider only for a refresh. */
  liveOnRefreshOnly?: boolean
  /** The standalone model revision this process runs, named in every answer. */
  revision?: string | null
  /** When a host-managed process applied its configuration, named in every answer. */
  appliedAt?: string
}

type Role = 'main' | 'fallback'
type Target = Config['llm']['main']
type CheckState = ModelRoleStatus['check']['state']
type Balance = NonNullable<ModelRoleStatus['balance']>

interface RoleDef {
  role: Role
  target: Target
  keyName: string
  subscription: boolean
}

interface LiveCheck {
  state: CheckState
  detail?: string
  balance?: Balance
}

interface CachedCheck {
  atMs: number
  check: ModelRoleStatus['check']
  balance?: Balance
}

const CACHE_MS = 60_000
const REFRESH_MIN_MS = 10_000
const TIMEOUT_MS = 5_000

const cents = (usd: number): number => Math.round(usd * 100) / 100

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function isOpenRouter(url: string): boolean {
  try {
    return new URL(url).hostname === 'openrouter.ai'
  } catch {
    return false
  }
}

/** Whether a live request can check this role. The aira-router and the subscription transport have no key to check. */
function checkable(target: Target, subscription: boolean): boolean {
  if (subscription) return false
  return target.provider === 'anthropic' || target.provider === 'openai-compatible'
}

type Probe = { kind: 'ok'; body?: unknown } | { kind: 'auth' } | { kind: 'timeout' } | { kind: 'error' }

async function probe(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: boolean
): Promise<Probe> {
  try {
    // A redirect is never followed: some clients keep custom key headers across hosts.
    const response = await fetchFn(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (response.status >= 200 && response.status < 300) {
      let parsed: unknown
      if (body) {
        try {
          parsed = await response.json()
        } catch {
          parsed = undefined
        }
      }
      return { kind: 'ok', body: parsed }
    }
    if (response.status === 401 || response.status === 403) return { kind: 'auth' }
    return { kind: 'error' }
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name
    return name === 'TimeoutError' || name === 'AbortError' ? { kind: 'timeout' } : { kind: 'error' }
  }
}

function toLive(result: Probe): LiveCheck {
  if (result.kind === 'ok') return { state: 'ok' }
  if (result.kind === 'auth') return { state: 'auth_failed' }
  if (result.kind === 'timeout') return { state: 'unreachable', detail: 'No answer within 5 seconds' }
  return { state: 'unreachable', detail: 'Endpoint error' }
}

/**
 * OpenRouter reports the account balance on /credits (which may refuse a key that cannot manage the account) and the
 * key's own limit on /key. Each part stands alone; malformed bodies give nothing.
 */
function openRouterBalance(keyBody: unknown, creditsBody: unknown): Balance | undefined {
  const balance: Balance = {}
  const credits = isRecord(creditsBody) && isRecord(creditsBody.data) ? creditsBody.data : undefined
  const totalCredits = credits ? numberField(credits, 'total_credits') : undefined
  const totalUsage = credits ? numberField(credits, 'total_usage') : undefined
  if (totalCredits !== undefined && totalUsage !== undefined) balance.remainingUsd = cents(totalCredits - totalUsage)
  const keyData = isRecord(keyBody) && isRecord(keyBody.data) ? keyBody.data : undefined
  if (keyData && typeof keyData['limit'] === 'number') {
    const remaining = numberField(keyData, 'limit_remaining')
    if (remaining !== undefined) balance.keyLimitRemainingUsd = cents(remaining)
    const reset = keyData['limit_reset']
    if (typeof reset === 'string') balance.keyLimitReset = reset
  }
  return Object.keys(balance).length > 0 ? balance : undefined
}

export function createModelStatus(deps: ModelStatusDeps): { get(refresh: boolean): Promise<ModelStatus> } {
  const fetchFn = deps.fetch ?? globalThis.fetch
  const now = deps.now ?? (() => Date.now())
  const cache = new Map<Role, CachedCheck>()
  const pending = new Map<Role, Promise<CachedCheck>>()

  const roleDefs = (): RoleDef[] => [
    {
      role: 'main',
      target: deps.config.llm.main,
      keyName: 'LLM_API_KEY',
      subscription: deps.config.llm.transport === 'subscription'
    },
    {
      role: 'fallback',
      target: deps.config.llm.fallback,
      keyName: 'LLM_FALLBACK_API_KEY',
      subscription: deps.config.llm.fallbackTransport === 'subscription'
    }
  ]

  async function liveCheck(def: RoleDef, key: string): Promise<LiveCheck> {
    const target = def.target
    if (target.provider === 'anthropic') {
      // The same base the reply client uses, path prefix included.
      const url = `${trimSlash(target.baseUrl)}/v1/models`
      return toLive(await probe(fetchFn, url, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, false))
    }
    if (isOpenRouter(target.baseUrl)) {
      const headers = { authorization: `Bearer ${key}` }
      const keyResult = await probe(fetchFn, 'https://openrouter.ai/api/v1/key', headers, true)
      const live = toLive(keyResult)
      if (keyResult.kind !== 'ok') return live
      const creditsResult = await probe(fetchFn, 'https://openrouter.ai/api/v1/credits', headers, true)
      const balance = openRouterBalance(keyResult.body, creditsResult.kind === 'ok' ? creditsResult.body : undefined)
      return balance ? { ...live, balance } : live
    }
    return toLive(
      await probe(fetchFn, `${trimSlash(target.baseUrl)}/models`, { authorization: `Bearer ${key}` }, false)
    )
  }

  async function checked(def: RoleDef, key: string, refresh: boolean): Promise<CachedCheck> {
    const cached = cache.get(def.role)
    if (cached) {
      const ageMs = now() - cached.atMs
      if ((!refresh && ageMs < CACHE_MS) || (refresh && ageMs < REFRESH_MIN_MS)) return cached
    }
    const running = pending.get(def.role)
    if (running) return running
    const task = (async (): Promise<CachedCheck> => {
      const live = await liveCheck(def, key)
      const entry: CachedCheck = {
        atMs: now(),
        check: {
          state: live.state,
          checkedAt: new Date(now()).toISOString(),
          ...(live.detail ? { detail: live.detail } : {})
        },
        ...(live.balance ? { balance: live.balance } : {})
      }
      cache.set(def.role, entry)
      return entry
    })()
    pending.set(def.role, task)
    try {
      return await task
    } finally {
      pending.delete(def.role)
    }
  }

  function lastCallOf(role: Role): ModelRoleStatus['lastCall'] {
    const row = deps.storage.read(
      (db) =>
        db
          .prepare('SELECT started_at, failure_kind FROM model_call WHERE role = ? ORDER BY id DESC LIMIT 1')
          .get(role) as { started_at: string; failure_kind: string | null } | undefined
    )
    if (!row) return null
    return {
      at: row.started_at,
      ok: row.failure_kind === null,
      ...(row.failure_kind !== null ? { failureKind: row.failure_kind } : {})
    }
  }

  return {
    async get(refresh: boolean): Promise<ModelStatus> {
      const env = deps.env()
      // Both roles are checked at once, so a slow endpoint costs one timeout, not two.
      const roles = await Promise.all(
        roleDefs()
          .filter((def) => def.target.model !== '')
          .map(async (def): Promise<ModelRoleStatus> => {
            const key = env[def.keyName]
            let cachedResult: CachedCheck | undefined
            let check: ModelRoleStatus['check']
            if (def.subscription || !checkable(def.target, def.subscription) || !key) {
              const detail = def.subscription
                ? 'Subscription transport has no key to check'
                : !checkable(def.target, def.subscription)
                  ? 'Not checked for this provider'
                  : 'No API key here'
              check = { state: 'unsupported', checkedAt: new Date(now()).toISOString(), detail }
            } else {
              cachedResult = deps.liveOnRefreshOnly && !refresh ? cache.get(def.role) : await checked(def, key, refresh)
              check = cachedResult?.check ?? {
                state: 'unsupported',
                checkedAt: new Date(now()).toISOString(),
                detail: 'Not checked yet'
              }
            }
            return {
              role: def.role,
              model: def.target.model,
              check,
              lastCall: lastCallOf(def.role),
              ...(cachedResult?.balance ? { balance: cachedResult.balance } : {})
            }
          })
      )
      return {
        ...(deps.revision !== undefined ? { revision: deps.revision } : {}),
        ...(deps.appliedAt !== undefined ? { appliedAt: deps.appliedAt } : {}),
        roles
      }
    }
  }
}
