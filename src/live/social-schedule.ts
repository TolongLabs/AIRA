import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Logger } from '../records/logger.js'
import type { Redactor } from '../records/redact.js'
import { endJobRun, recordFailure, startJobRun } from '../records/turn-record.js'
import { type SocialPostSettings, SocialPostViewer } from '../social/viewer.js'
import type { Storage } from '../storage/database.js'
import type { Alerter } from '../turn/alerts.js'
import { loadSocialCases, runSocialCheck, type SocialCase, type SocialCheckResult } from './social.js'

// The weekly social link check (docs/trd/reliability.md#social-link-check).

const RETRY_MS = 10 * 60_000
const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS
const TICK_MS = 3_600_000

export interface SocialScheduleOptions {
  storage: Storage
  alerter: Alerter
  logger: Logger
  redactor: Redactor
  now: () => Date
  settings?: SocialPostSettings
  extractorAvailable?: boolean
  viewer?: Pick<SocialPostViewer, 'lookup'>
  cases?: () => SocialCase[]
  sleep?: (ms: number) => Promise<unknown>
}

/**
 * One type's result: 0 when a case failed, 1 when one passed, else the last result (an inconclusive case or one
 * missing post says nothing).
 * When every real post of a platform is missing at once, the reader is the likely cause and each type is 0.
 */
function typeResults(results: SocialCheckResult[], last: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const { platform, type, result } of results) {
    const key = `${platform}:${type}`
    if (result === 'fail') out[key] = 0
    else if (result === 'pass') out[key] ??= 1
  }
  for (const { platform, type, result } of results) {
    const key = `${platform}:${type}`
    if (result === 'inconclusive' && out[key] === undefined && last[key] !== undefined) out[key] = last[key]
    if (result !== 'gone' || out[key] !== undefined) continue
    const real = results.filter((row) => row.platform === platform && Array.isArray(row.case.expect))
    const read = real.filter((row) => row.result !== 'skipped')
    if (read.length > 1 && read.every((row) => row.result === 'gone')) out[key] = 0
    else if (last[key] !== undefined) out[key] = last[key]
  }
  return out
}

export function createSocialSchedule(options: SocialScheduleOptions) {
  const { storage, alerter, logger, redactor, now, settings } = options
  const abort = new AbortController()
  const sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: abort.signal }))
  let running: Promise<void> | undefined
  let timer: NodeJS.Timeout | undefined
  // Held in memory only, so the next start reads a fixed case list at once.
  let unlistedAt: number | undefined

  // Its own viewer: no cache, so nothing reaches the chats' cache, and no mirror key, so no paid reader.
  let viewer = options.viewer
  if (!viewer && settings) {
    const own = new SocialPostViewer(
      { ...settings, mirrors: { ...settings.mirrors, apifyToken: undefined }, cacheTtlMs: 0 },
      { logger }
    )
    own.setYtDlpAvailable(options.extractorAvailable ?? true)
    viewer = own
  }

  const lastCounts = (): string | undefined =>
    storage.read((db) =>
      db
        .prepare("SELECT counts FROM job_run WHERE kind = 'social_check' AND outcome = 'ok' ORDER BY id DESC LIMIT 1")
        .pluck()
        .get()
    ) as string | undefined

  const run = async (): Promise<void> => {
    const jobId = randomUUID()
    const last = JSON.parse(lastCounts() ?? '{}') as Record<string, number>
    const runId = storage.tx((db) => startJobRun(db, { kind: 'social_check', jobId }, now))
    let outcome = 'failed'
    let counts: Record<string, number> | undefined
    try {
      const check = { mirrors: settings?.mirrors, signal: abort.signal, sleep }
      let cases: SocialCase[]
      try {
        cases = (options.cases ?? (() => loadSocialCases('live/social.yml')))()
      } catch (error) {
        outcome = 'no_cases'
        unlistedAt = now().getTime()
        throw error
      }
      let results = await runSocialCheck(cases, viewer!, check)
      const misses = results.filter((row) => row.result === 'fail').map((row) => row.case)
      if (misses.length) {
        abort.signal.throwIfAborted()
        await sleep(RETRY_MS)
        const again = await runSocialCheck(misses, viewer!, check)
        results = results.map((row) => again.find((retry) => retry.case === row.case) ?? row)
      }
      abort.signal.throwIfAborted()
      for (const { platform, type, result } of results) {
        if (result === 'gone') logger.warn('social.check_needs_link', { jobId, platform, type })
        if (result === 'inconclusive') logger.warn('social.check_inconclusive', { jobId, platform, type })
      }
      counts = typeResults(results, last)
      const broken = Object.keys(counts).filter((key) => counts![key] === 0 && last[key] === 1)
      if (broken.length) alerter.raise('social_check', { jobId, types: broken.map((key) => key.replace(':', ' ')) })
      outcome = 'ok'
    } catch (error) {
      if (abort.signal.aborted) outcome = 'interrupted'
      else {
        logger.error('social.check_failed', { jobId, error })
        storage.tx((db) =>
          recordFailure(
            db,
            { jobId, stage: 'social_check', kind: 'internal', error, handledBy: 'social_check' },
            redactor,
            now
          )
        )
      }
    }
    storage.tx((db) => endJobRun(db, runId, { outcome, ...(counts ? { counts } : {}) }, now))
  }

  // A time in the future was recorded by a clock that was ahead. It must not hold the check back.
  const within = (since: number, gap: number): boolean => {
    const age = now().getTime() - since
    return age >= 0 && age < gap
  }

  /** A run that never ended, as after a crash, counts as started: it must not repeat the list at every start. */
  const ranRecently = (): boolean => {
    const row = storage.read((db) =>
      db
        .prepare(
          `SELECT started_at, outcome FROM job_run WHERE kind = 'social_check'
           AND (outcome IS NULL OR outcome IN ('ok','failed')) ORDER BY id DESC LIMIT 1`
        )
        .get()
    ) as { started_at: string; outcome: string | null } | undefined
    return row !== undefined && within(Date.parse(row.started_at), row.outcome === null ? DAY_MS : WEEK_MS)
  }

  const checkIfDue = (): Promise<void> => {
    if (running) return running
    const unlisted = unlistedAt !== undefined && within(unlistedAt, DAY_MS)
    if (abort.signal.aborted || unlisted || ranRecently()) return Promise.resolve()
    running = run()
      .catch((error: unknown) => logger.error('social.check_failed', { error }))
      .finally(() => {
        running = undefined
      })
    return running
  }

  return {
    checkIfDue,
    start(): void {
      void checkIfDue()
      timer = setInterval(() => void checkIfDue(), TICK_MS)
      timer.unref()
    },
    async stop(): Promise<void> {
      clearInterval(timer)
      abort.abort()
      await running
    }
  }
}
