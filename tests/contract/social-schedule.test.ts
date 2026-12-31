import { expect, it } from 'vitest'
import { loadConfig } from '../../src/config/loader.js'
import type { SocialCase } from '../../src/live/social.js'
import { createSocialSchedule } from '../../src/live/social-schedule.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import type { SocialPost } from '../../src/social/types.js'
import type { SocialPostTarget } from '../../src/social/urls.js'
import { createAlerter } from '../../src/turn/alerts.js'
import { tmpStorage } from '../support/tmp.js'

const WEEK = 7 * 86_400_000
const cases: SocialCase[] = [
  { platform: 'x', type: 'text', url: 'https://x.com/agency/status/1', expect: ['text'] },
  { platform: 'bluesky', type: 'text', url: 'https://bsky.app/profile/agency.example/post/abc', expect: ['text'] }
]

function setup(list = cases) {
  const storage = tmpStorage()
  const logs: string[] = []
  const logger = createLogger({ level: 'debug', module: 'test', sink: (line) => logs.push(line) })
  const state = { time: Date.parse('2027-01-04T00:00:00Z'), answers: {} as Record<string, string>, asked: 0 }
  const waits: number[] = []
  const now = () => new Date(state.time)
  const schedule = createSocialSchedule({
    storage,
    cases: () => list,
    viewer: {
      async lookup(target: SocialPostTarget, _signal, observe) {
        state.asked++
        const answer = state.answers[target.platform] ?? 'ok'
        observe?.({ attempts: [{ readerId: 'r', ok: answer === 'ok', reason: answer, ms: 1 }] })
        if (answer !== 'ok') return { status: 'failed', platform: target.platform, reason: 'no_post_data' }
        return {
          status: 'found',
          post: {
            platform: target.platform,
            id: target.id,
            canonicalUrl: target.canonicalUrl,
            target,
            text: 'hello',
            externalTitle: '',
            photoUrls: []
          } as unknown as SocialPost
        }
      }
    },
    alerter: createAlerter({ storage, logger, minGapMs: 0, now }),
    logger,
    redactor: createRedactor({ secrets: {} }),
    now,
    sleep: async (ms) => void waits.push(ms)
  })
  const runs = () =>
    storage.read((db) =>
      db.prepare("SELECT outcome, counts FROM job_run WHERE kind = 'social_check' ORDER BY id").all()
    ) as { outcome: string; counts: string }[]
  const alerts = () => logs.filter((line) => line.includes('"social_check"') && line.includes('"alert"'))
  return { state, waits, schedule, runs, alerts }
}

it('is off by default', () => {
  expect(loadConfig('config.yml').social.check.enabled).toBe(false)
})

it('runs once a week and records each type', async () => {
  const { state, schedule, runs } = setup()
  await schedule.checkIfDue()
  state.time += WEEK - 1
  await schedule.checkIfDue()
  expect(runs()).toEqual([{ outcome: 'ok', counts: JSON.stringify({ 'x:text': 1, 'bluesky:text': 1 }) }])
  state.time += 1
  await schedule.checkIfDue()
  expect(runs()).toHaveLength(2)
})

it('alerts once when a type that passed fails twice', async () => {
  const { state, waits, schedule, alerts } = setup()
  await schedule.checkIfDue()
  state.answers['x'] = 'http_429'
  state.time += WEEK
  state.asked = 0
  await schedule.checkIfDue()
  expect(state.asked).toBe(3)
  expect(waits).toEqual([600_000])
  expect(alerts()).toHaveLength(1)
  expect(alerts()[0]).toContain('x text')
  expect(alerts()[0]).not.toContain('bluesky')
  state.time += WEEK
  await schedule.checkIfDue()
  expect(alerts()).toHaveLength(1)
})

it('raises no alert for a type that never passed or a post that is gone', async () => {
  const { state, schedule, runs, alerts } = setup()
  state.answers['x'] = 'timeout'
  await schedule.checkIfDue()
  state.answers['bluesky'] = 'http_404'
  state.time += WEEK
  await schedule.checkIfDue()
  expect(alerts()).toEqual([])
  expect(JSON.parse(runs()[1]!.counts)).toEqual({ 'x:text': 0, 'bluesky:text': 1 })
})

it('alerts when every post of a platform is gone at once', async () => {
  const { state, schedule, alerts } = setup([
    ...cases,
    { platform: 'x', type: 'photo', url: 'https://x.com/agency/status/2', expect: ['text'] },
    { platform: 'x', type: 'unavailable', url: 'https://x.com/agency/status/3', expect: 'unavailable' }
  ])
  await schedule.checkIfDue()
  state.answers['x'] = 'http_404'
  state.time += WEEK
  await schedule.checkIfDue()
  expect(alerts()).toHaveLength(1)
  expect(alerts()[0]).toContain('x text')
  expect(alerts()[0]).toContain('x photo')
})

it('runs again after a clock that was ahead is corrected', async () => {
  const { state, schedule, runs } = setup()
  state.time += 52 * WEEK
  await schedule.checkIfDue()
  state.time -= 52 * WEEK
  await schedule.checkIfDue()
  expect(runs()).toHaveLength(2)
  await schedule.checkIfDue()
  expect(runs()).toHaveLength(2)
})

it('ends a stopped run as interrupted', async () => {
  const { state, schedule, runs } = setup()
  state.answers['x'] = 'timeout'
  const run = schedule.checkIfDue()
  await schedule.stop()
  await run
  expect(runs().map((row) => row.outcome)).toEqual(['interrupted'])
})
