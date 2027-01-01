import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { causeFor } from '../../src/media/failure-cause.js'
import { createLogger } from '../../src/records/logger.js'
import { pageHoldsPost } from '../../src/social/meta.js'
import { parseSocialPostUrl } from '../../src/social/urls.js'
import { createSocialPostViewer } from '../../src/social/viewer.js'
import { createAlerter } from '../../src/turn/alerts.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const fixture = (name: string) => readFileSync(new URL(`../fixtures/social/${name}`, import.meta.url), 'utf8')
const page = (data: unknown) =>
  `<html><body><script type="application/json" data-sjs>${JSON.stringify(data)}</script></body></html>`
const settings = { timeoutMs: 1000, maxTextChars: 1500, cacheTtlMs: 0, maxCacheEntries: 2, ytDlpPath: 'unused' }

// Real pages of public posts, each with one key the parser needs renamed.
const PHOTO = 'https://www.facebook.com/photo/?fbid=1000000000000001'
const brokenPhoto = fixture('facebook-photo.html').replaceAll('"__typename": "Photo"', '"__typename": "XFBPhoto"')
// The real page names the post on two objects; the trimmed one keeps one.
const brokenThreads = fixture('threads-post.html')
  .replaceAll('"caption"', '"body"')
  .replace('</body>', `<script type="application/json" data-sjs>{"code":"DFixtur3abc"}</script></body>`)
const brokenReel = page({
  xig_media: { code: 'AbCdEfGhIjK', items: [{ shortcode: 'AbCdEfGhIjK' }] }
})

function read(url: string, html: string) {
  const onUnrecognisedLayout = vi.fn()
  const viewer = createSocialPostViewer(settings, {
    fetcher: vi.fn(async () => new Response(html)),
    runExtractor: vi.fn(async () => ({ reason: 'exit_1' })),
    lookup: async () => ['8.8.8.8'],
    warn: vi.fn(),
    onUnrecognisedLayout
  })
  return { onUnrecognisedLayout, lookup: viewer.lookup(parseSocialPostUrl(url)!) }
}

describe('pageHoldsPost', () => {
  // The counts of real and made-up posts, measured on 1 Jan 2027: photo, reel, Instagram reel, Threads post.
  it.each([
    [14, true],
    [22, true],
    [4, true],
    [2, true],
    [1, false],
    [0, false]
  ])('%i objects with the id: %s', (count, holds) => {
    const keys = ['id', 'code', 'shortcode', 'video_id']
    const data = Array.from({ length: count }, (_, index) => ({ [keys[index % 4]!]: 'wanted' }))
    expect(pageHoldsPost(page([...data, { id: 'other' }]), 'wanted')).toBe(holds)
  })
})

describe('a Threads page', () => {
  // A real post page (1 Jan 2027): one object in the route's parameters, one media object.
  const route = { routePath: '/{vanity}/post/{shortcode}/', params: { shortcode: 'wanted' } }
  it.each([
    ['the media object alone', [{ code: 'wanted' }], true],
    ['the route and the media object', [route, { code: 'wanted' }], true],
    ['the route alone', [route], false],
    ['two routes and no media object', [route, route], false]
  ])('%s: %s', (_name, data, holds) => {
    expect(pageHoldsPost(page(data), 'wanted', 'threads')).toBe(holds)
  })
})

describe('the layout alert when a later reader opens the post', () => {
  async function opened(metadata: Record<string, unknown>) {
    const onUnrecognisedLayout = vi.fn()
    const viewer = createSocialPostViewer(settings, {
      fetcher: vi.fn(async () => new Response(brokenPhoto)),
      runExtractor: vi.fn(async () => ({ metadata })),
      lookup: async () => ['8.8.8.8'],
      warn: vi.fn(),
      onUnrecognisedLayout
    })
    let attempts: readonly { readerId: string; reason?: string }[] = []
    const lookup = await viewer.lookup(parseSocialPostUrl(PHOTO)!, undefined, (trace) => {
      attempts = trace.attempts
    })
    return { lookup, attempts, onUnrecognisedLayout }
  }

  it('stays quiet when the whole post was read, and keeps the finding in the attempts', async () => {
    const { lookup, attempts, onUnrecognisedLayout } = await opened({ uploader: 'Museum', description: 'Opening day' })
    expect(lookup).toMatchObject({ status: 'found' })
    expect(lookup).not.toHaveProperty('missing')
    expect(attempts[0]).toMatchObject({ readerId: 'facebook.page', reason: 'unrecognised_layout' })
    expect(onUnrecognisedLayout).not.toHaveBeenCalled()
  })

  it('alerts when the post stays partly filled', async () => {
    const { lookup, onUnrecognisedLayout } = await opened({ description: 'Opening day' })
    expect(lookup).toMatchObject({ status: 'found', missing: ['author', 'media'] })
    expect(onUnrecognisedLayout).toHaveBeenCalledTimes(1)
  })
})

describe('a post page AIRA cannot read', () => {
  it.each([
    ['facebook', 'photo', 'facebook.page', PHOTO, brokenPhoto],
    ['instagram', 'short', 'instagram.page', 'https://www.instagram.com/reel/AbCdEfGhIjK/', brokenReel],
    ['threads', 'post', 'threads.page', 'https://www.threads.com/@poster_one/post/DFixtur3abc', brokenThreads]
  ])('%s %s: says so, and keeps the reason past a failed extractor', async (platform, linkType, reader, url, html) => {
    const { lookup, onUnrecognisedLayout } = read(url, html)
    expect(await lookup).toMatchObject({ status: 'failed', reason: 'unrecognised_layout' })
    // Exactly these three: no URL, post id, chat id or text.
    expect(onUnrecognisedLayout.mock.calls).toEqual([[{ platform, linkType, reader }]])
    expect(causeFor('unrecognised_layout', platform)).toBe('The post could not be opened.')
  })

  it('stays with the extractor’s reason for a page without the post', async () => {
    const { lookup, onUnrecognisedLayout } = read(PHOTO, page({ id: '1000000000000001' }))
    expect(await lookup).toMatchObject({ status: 'failed', reason: 'exit_1' })
    expect(onUnrecognisedLayout).not.toHaveBeenCalled()
  })

  it('lets a gate win', async () => {
    const id = 'AbCdEfGhIjK'
    const gated = page([{ xig_polaris_media: { code: id, if_not_gated_logged_out: null } }, { id }, { id }])
    const { lookup, onUnrecognisedLayout } = read(`https://www.instagram.com/p/${id}/`, gated)
    expect(await lookup).toMatchObject({ status: 'failed', reason: 'gated' })
    expect(onUnrecognisedLayout).not.toHaveBeenCalled()
  })

  it('leaves a Facebook video post to the extractor', async () => {
    const post_id = '1000000000000010'
    const video = { __typename: 'Video', id: post_id }
    const story = { __typename: 'Story', post_id, attachments: [{ styles: { attachment: { media: video } } }] }
    const url = `https://www.facebook.com/FixtureMuseum/posts/${post_id}`
    const { lookup, onUnrecognisedLayout } = read(url, page([story, { video_id: post_id }, { id: post_id }]))
    expect(await lookup).toMatchObject({ status: 'failed', reason: 'exit_1' })
    expect(onUnrecognisedLayout).not.toHaveBeenCalled()
  })

  it('leaves a video opened by a photo link to the extractor', async () => {
    const video = { __typename: 'Video', id: '1000000000000001' }
    const { lookup, onUnrecognisedLayout } = read(PHOTO, page([video, { video_id: video.id }, { id: video.id }]))
    expect(await lookup).toMatchObject({ status: 'failed', reason: 'exit_1' })
    expect(onUnrecognisedLayout).not.toHaveBeenCalled()
  })
})

it('alerts for each platform and link type, without one hiding another', () => {
  const file = join(tmpDir(), 'alerts.jsonl')
  const storage = tmpStorage()
  const alerter = createAlerter({
    storage,
    deliveryFile: file,
    minGapMs: 900_000,
    logger: createLogger({ module: 'alerts', level: 'debug', sink: () => {} })
  })
  const photo = { platform: 'facebook', linkType: 'photo', reader: 'facebook.page' }
  expect(alerter.raise('social_layout', photo)).toBe(true)
  expect(alerter.raise('social_layout', photo)).toBe(false)
  expect(alerter.raise('social_layout', { platform: 'instagram', linkType: 'short', reader: 'instagram.page' })).toBe(
    true
  )
  expect(alerter.raise('social_layout', { ...photo, linkType: 'post' })).toBe(true)
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  expect(JSON.parse(lines[0]!)).toEqual({ kind: 'social_layout', time: expect.any(String), ...photo })
  expect(lines).toHaveLength(3)
  expect(storage.read((db) => db.prepare('SELECT DISTINCT kind FROM failure').pluck().all())).toEqual([
    'media_unreadable'
  ])
})
