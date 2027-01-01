import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import {
  formatSocialResults,
  loadSocialCases,
  parseSocialCases,
  runSocialCheck,
  type SocialCase
} from '../../src/live/social.js'
import type { SocialPost, SocialPostLookup } from '../../src/social/types.js'
import type { SocialPostTarget } from '../../src/social/urls.js'

const post = (target: SocialPostTarget, fields: Partial<SocialPost> = {}): SocialPostLookup => ({
  status: 'found',
  post: {
    platform: target.platform,
    id: target.id,
    canonicalUrl: target.canonicalUrl,
    target,
    authorHandle: 'agency',
    authorName: '',
    createdAt: null,
    text: 'hello',
    quotedText: '',
    quotedAuthorHandle: '',
    photoCount: 0,
    videoCount: 0,
    imageUrl: null,
    photoUrls: [],
    thread: [],
    externalTitle: '',
    replyCount: null,
    durationSec: null,
    video: null,
    ...fields
  }
})

const failed = (target: SocialPostTarget): SocialPostLookup => ({
  status: 'failed',
  platform: target.platform,
  reason: 'no_post_data'
})

const x = (id: number, extra: Partial<SocialCase> = {}): SocialCase => ({
  platform: 'x',
  type: 'text',
  url: `https://x.com/agency/status/${id}`,
  expect: ['text'],
  ...extra
})

/** A viewer that answers from a table and names one reader attempt. */
function viewer(answers: (target: SocialPostTarget) => SocialPostLookup, attempt?: string) {
  const asked: string[] = []
  return {
    asked,
    async lookup(target: SocialPostTarget, _signal?: AbortSignal, observe?: (trace: never) => void) {
      asked.push(target.id)
      const lookup = answers(target)
      observe?.({
        attempts: [{ readerId: 'x.first', ok: lookup.status === 'found', reason: attempt, ms: 1 }]
      } as never)
      return lookup
    }
  }
}

it('passes, fails and reports a missing post apart from a broken reader', async () => {
  const ok = await runSocialCheck([x(1)], viewer(post))
  expect(ok[0]).toMatchObject({ result: 'pass', reader: 'x.first', platform: 'x', type: 'text' })

  const short = await runSocialCheck([x(2, { expect: ['text', 'video'] })], viewer(post))
  expect(short[0]).toMatchObject({ result: 'fail', reason: 'no video' })

  const broken = await runSocialCheck([x(3)], viewer(failed, 'no_post_data'))
  expect(broken[0]).toMatchObject({ result: 'fail' })

  const gone = await runSocialCheck([x(4)], viewer(failed, 'http_404'))
  expect(gone[0]).toMatchObject({ result: 'gone', reason: 'case needs a new link' })
})

it('wants a made-up post to fail with an answer', async () => {
  const made = x(5, { expect: 'unavailable' })
  for (const gone of ['missing_post', 'http_404', 'http_410']) {
    expect((await runSocialCheck([made], viewer(failed, gone)))[0]!.result).toBe('pass')
  }
  // A refusal, a bot check or a broken extractor says nothing about the post.
  for (const unclear of ['http_403', 'http_429', 'exit_1', 'no_post_data', 'gated', 'bot_check']) {
    const results = await runSocialCheck([made], viewer(failed, unclear))
    expect(results[0]!.result).toBe('inconclusive')
    expect(formatSocialResults(results)).toContain('0 pass, 0 fail, 0 need a new link, 1 inconclusive')
  }
  expect((await runSocialCheck([made], viewer(post)))[0]!.result).toBe('fail')
  const slow = viewer((t) => ({ status: 'failed', platform: t.platform, reason: 'timeout' }))
  expect((await runSocialCheck([made], slow))[0]!.result).toBe('fail')
})

it('passes a not-found case only when a reader says the post is not there', async () => {
  const made = x(8, { expect: 'not-found' })
  expect((await runSocialCheck([made], viewer(failed, 'http_404')))[0]!.result).toBe('pass')
  expect((await runSocialCheck([made], viewer(failed, 'no_post_data')))[0]).toMatchObject({ result: 'fail' })
  expect((await runSocialCheck([made], viewer(post)))[0]!.result).toBe('fail')
})

it('takes only an attachment the post owns', async () => {
  const one = x(6, { expect: ['attachment'] })
  const owned = (owner: string) =>
    viewer((t) => post(t, { attachments: [{ kind: 'image', url: 'https://example.invalid/a.jpg', owner }] }))
  expect((await runSocialCheck([one], owned('x:6')))[0]!.result).toBe('pass')
  expect((await runSocialCheck([one], owned('x:999')))[0]!.result).toBe('fail')
})

it('never runs a paid case', async () => {
  const fake = viewer(post)
  const results = await runSocialCheck([x(7, { paid: true })], fake)
  expect(results[0]!.result).toBe('skipped')
  expect(fake.asked).toEqual([])
})

it('reads one platform link at a time and waits between Reddit links', async () => {
  const waits: number[] = []
  let open = 0
  let most = 0
  const slow = {
    async lookup(target: SocialPostTarget) {
      most = Math.max(most, ++open)
      await Promise.resolve()
      open--
      return post(target)
    }
  }
  const reddit = (id: string): SocialCase => ({
    platform: 'reddit',
    type: 'text',
    url: `https://www.reddit.com/r/nasa/comments/${id}/title/`,
    expect: ['text']
  })
  await runSocialCheck([reddit('a1'), reddit('a2'), reddit('a3')], slow, {
    sleep: async (ms) => void waits.push(ms)
  })
  expect(waits).toEqual([60_000, 60_000])
  expect(most).toBe(1)
})

it('rejects unknown keys, a wrong platform and a repeated link', () => {
  const list = (body: string) => () => parseSocialCases(`cases:\n${body}`, 'cases.yml')
  const good = "  - { platform: x, type: text, url: 'https://x.com/a/status/1', expect: [text] }\n"
  expect(list(good)()).toHaveLength(1)
  expect(list(good.replace('expect', 'expects'))).toThrow(/invalid/)
  expect(list(good.replace('platform: x', 'platform: reddit'))).toThrow(/not a reddit link/)
  expect(list(good + good)).toThrow(/same link/)
})

it('ships a valid case list with a made-up post for each page platform', () => {
  const cases = loadSocialCases('live/social.yml')
  const madeUp = cases.filter((c) => c.expect === 'unavailable' || c.expect === 'not-found').map((c) => c.platform)
  expect([...new Set(madeUp)].sort()).toEqual(['facebook', 'instagram', 'lemon8', 'threads'])
  expect(cases.filter((c) => ['rednote', 'douyin', 'linkedin'].includes(c.platform) && !c.paid)).toEqual([])
})

it('puts the case list in the image', () => {
  expect(readFileSync('.dockerignore', 'utf8')).toMatch(/^!live\/social\.yml$/m)
  expect(readFileSync('deploy/Dockerfile', 'utf8')).toContain(
    'COPY --from=build /repo/live/social.yml ./live/social.yml'
  )
})

it('takes only a fixed word as a case type, because alerts repeat it', () => {
  const list = (type: string) =>
    `cases:\n  - { platform: x, type: '${type}', url: 'https://x.com/agency/status/1', expect: [text] }`
  expect(parseSocialCases(list('text'), 'list')).toHaveLength(1)
  expect(() => parseSocialCases(list('post 1234567890'), 'list')).toThrow('type')
})
