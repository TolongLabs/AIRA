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

const WEEK_MS = 7 * 86_400_000
const RETRY_MS = 10 * 60_000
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
 * One type's result: 0 when a case failed, 1 when one passed, else the last result (one missing post says nothing).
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

  const lastRun = (column: 'started_at' | 'counts', outcomes: string): string | undefined =>
    storage.read((db) =>
      db
        .prepare(
          `SELECT ${column} FROM job_run WHERE kind = 'social_check' AND outcome IN (${outcomes})
           ORDER BY id DESC LIMIT 1`
        )
        .pluck()
        .get()
    ) as string | undefined

  const run = async (): Promise<void> => {
    const jobId = randomUUID()
    const last = JSON.parse(lastRun('counts', "'ok'") ?? '{}') as Record<string, number>
    const runId = storage.tx((db) => startJobRun(db, { kind: 'social_check', jobId }, now))
    let outcome = 'failed'
    let counts: Record<string, number> | undefined
    try {
      const check = { mirrors: settings?.mirrors, signal: abort.signal, sleep }
      const cases = (options.cases ?? (() => loadSocialCases('live/social.yml')))()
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

  const checkIfDue = (): Promise<void> => {
    if (running) return running
    const started = lastRun('started_at', "'ok','failed'")
    // A run dated in the future was recorded by a clock that was ahead. It must not hold the check back.
    const age = started ? now().getTime() - Date.parse(started) : WEEK_MS
    if (abort.signal.aborted || (age >= 0 && age < WEEK_MS)) return Promise.resolve()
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
