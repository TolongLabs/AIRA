import { afterEach, describe, expect, it, vi } from 'vitest'
import { causeFor } from '../../src/media/failure-cause.js'
import { parseFacebookPage } from '../../src/social/facebook.js'
import { parseVxTwitterResponse } from '../../src/social/parsers.js'
import { resolveShareLink } from '../../src/social/share.js'
import { parseSocialPostUrl } from '../../src/social/urls.js'
import { SocialPostViewer, type SocialPostViewerDependencies } from '../../src/social/viewer.js'

const settings = { timeoutMs: 12_000, maxTextChars: 1500, cacheTtlMs: 0, maxCacheEntries: 2, ytDlpPath: 'unused' }
const viewer = (fetcher: typeof fetch, extra: SocialPostViewerDependencies = {}, mirrors = {}) =>
  new SocialPostViewer({ ...settings, mirrors }, { fetcher, lookup: async () => ['8.8.8.8'], warn: vi.fn(), ...extra })

afterEach(() => {
  vi.useRealTimers()
})

describe('a pfbid link of a named page (#719)', () => {
  const target = parseSocialPostUrl('https://www.facebook.com/ExamplePage/posts/pfbid0AbCdEf123')!
  const story = (postId: string, text: string) => ({
    __typename: 'Story',
    post_id: postId,
    actors: [{ __typename: 'User', name: 'Example Page', id: '100000000000001' }],
    attachments: [],
    message: { text }
  })
  const page = (canonical: string) =>
    `<html><head><link rel="canonical" href="${canonical}"></head><body>` +
    [story('222', 'Another post'), story('111', 'The linked post')]
      .map((node) => `<script type="application/json" data-sjs>${JSON.stringify({ node })}</script>`)
      .join('') +
    '</body></html>'

  it('takes the story the canonical link names when the page name matches', () => {
    const html = page('https://www.facebook.com/examplepage/posts/a-slug/111/')
    expect(parseFacebookPage(html, target, 1500)).toMatchObject({ text: 'The linked post' })
  })

  it.each([
    ['another page', 'https://www.facebook.com/OtherPage/posts/a-slug/111/'],
    ['no page name', 'https://www.facebook.com/permalink.php?story_fbid=111&id=1'],
    ['a post the page data lacks', 'https://www.facebook.com/ExamplePage/posts/333/']
  ])('returns no post for a canonical link with %s', (_name, canonical) => {
    expect(parseFacebookPage(page(canonical), target, 1500)).toBeNull()
  })

  it('finds the actor on a duplicate of the story, for a numeric owner', () => {
    const numeric = parseSocialPostUrl('https://www.facebook.com/100000000000001/posts/pfbid0AbCdEf123')!
    const bare = { ...story('111', 'The linked post'), actors: [] }
    const html = page('https://www.facebook.com/ExamplePage/posts/111/').replace(
      '<body>',
      `<body><script type="application/json" data-sjs>${JSON.stringify({ node: bare })}</script>`
    )
    expect(parseFacebookPage(html, numeric, 1500)).toMatchObject({ text: 'The linked post' })
  })

  it('waits up to eight seconds for the large page', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const html = page('https://www.facebook.com/ExamplePage/posts/111/')
    const slow = (async () =>
      new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(html)), 7000))) as typeof fetch
    const lookup = viewer(slow).lookup(target)
    await vi.advanceTimersByTimeAsync(7000)
    expect(await lookup).toMatchObject({ status: 'found', post: { text: 'The linked post' } })
  })
})

describe('a b23.tv share (#719)', () => {
  const share = parseSocialPostUrl('https://b23.tv/AbC1234')!
  const answerAfter = (ms: number) =>
    (async () =>
      new Promise<Response>((resolve) =>
        setTimeout(
          () =>
            resolve(
              new Response(null, {
                status: 302,
                headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD' }
              })
            ),
          ms
        )
      )) as typeof fetch

  it('has five seconds to resolve', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const resolved = resolveShareLink(share, answerAfter(4000))
    await vi.advanceTimersByTimeAsync(4000)
    expect(await resolved).toMatchObject({ id: 'BV1xx411c7mD' })
  })

  it('ends a lookup that reaches its limit as timeout', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const lookup = viewer(answerAfter(6000)).lookup(share)
    await vi.advanceTimersByTimeAsync(6000)
    expect(await lookup).toMatchObject({ status: 'failed', reason: 'timeout' })
  })

  it('ends a share with no redirect as redirect', async () => {
    const lookup = viewer(async () => new Response('')).lookup(share)
    expect(await lookup).toMatchObject({ status: 'failed', reason: 'redirect' })
  })
})

describe('a Lemon8 bot check (#719)', () => {
  it('records a refusal, not missing post data', async () => {
    const target = parseSocialPostUrl('https://www.lemon8-app.com/@sample/7234567890123456789')!
    const check = '<html><body>Please wait...<p id="wci" class="_wafchallengeid"></p></body></html>'
    const fetcher = vi.fn(async () => new Response(check))
    expect(await viewer(fetcher).lookup(target)).toMatchObject({ status: 'failed', reason: 'bot_check' })
    // One request: the check is not retried or worked around.
    expect(fetcher).toHaveBeenCalledOnce()
  })
})

describe('Facebook photo lists (#734)', () => {
  it.each([
    'https://www.facebook.com/examplepage/photos/albums/1234567890',
    'https://www.facebook.com/examplepage/photos/albums/1234567890/',
    'https://www.facebook.com/examplepage/photos/tagged/1234567890',
    'https://www.facebook.com/examplepage/photos/Albums/1234567890',
    'https://www.facebook.com/examplepage/photos/TAGGED/1234567890'
  ])('does not read %s as a photo', (url) => {
    expect(parseSocialPostUrl(url)).toBeNull()
  })

  it.each([
    'https://www.facebook.com/examplepage/photos/a.123/456',
    'https://www.facebook.com/examplepage/photos/a-slug/456',
    'https://www.facebook.com/examplepage/photos/456'
  ])('still reads %s as a photo', (url) => {
    expect(parseSocialPostUrl(url)?.lookupKey).toBe('facebook:photo:456')
  })
})

describe('X answers (#739)', () => {
  const target = parseSocialPostUrl('https://x.com/fixture/status/739')!

  it.each([
    [404, 'http_404'],
    [410, 'http_410'],
    [500, 'timeout'],
    [200, 'timeout']
  ])('after an FxTwitter timeout, a vxTwitter %i ends as %s', async (status, reason) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const fetcher = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('vxtwitter')) return new Response('<html>Failed to scan your link!</html>', { status })
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('x'))))
    }) as typeof fetch
    const lookup = viewer(fetcher).lookup(target)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(await lookup).toMatchObject({ status: 'failed', reason })
  })

  const vx = (extra: Record<string, unknown>) =>
    parseVxTwitterResponse({ tweetID: '739', user_screen_name: 'fixture', text: 'Read this', ...extra }, target, 1500)

  it('reads an article title and preview as labelled text, and its cover never as media', () => {
    const post = vx({
      article: { title: 'A long story', preview_text: 'It starts here', image: 'https://pbs.twimg.com/media/a.jpg' }
    })
    expect(post.text).toBe('Read this Article: A long story — It starts here')
    expect(post).toMatchObject({ imageUrl: null, photoUrls: [], attachments: [] })
  })

  it('reads an article with a blank title without a dash', () => {
    expect(vx({ article: { title: '  ', preview_text: 'It starts here' } }).text).toBe(
      'Read this Article: It starts here'
    )
  })

  it('marks a repost and gives it its own cause', () => {
    expect(vx({ retweetURL: 'https://x.com/other/status/1' })).toMatchObject({ repost: true })
    expect(vx({}).repost).toBeUndefined()
    expect(causeFor('repost', 'x')).toBe('The post is a repost, so its photos or video belong to the original post.')
  })
})

describe('a removed Reddit post (#739)', () => {
  const target = parseSocialPostUrl('https://www.reddit.com/r/example/comments/abc123/slug/')!
  const row = { id: 'abc123', permalink: '/r/example/comments/abc123/slug/', title: 'Gone title', author: 'someone' }

  it.each([
    ['removed', { selftext: '[removed]' }],
    ['deleted', { selftext: '[deleted]' }],
    ['removed by a moderator', { selftext: '', removed_by_category: 'moderator' }]
  ])('a post %s ends as missing after a 429 and shows nothing', async (_name, change) => {
    const fetcher = (async (input: unknown) =>
      String(input).includes('arctic-shift')
        ? Response.json({ data: [{ ...row, ...change }] })
        : new Response('', { status: 429 })) as typeof fetch
    const runExtractor = vi.fn()
    const lookup = await viewer(fetcher, { runExtractor }, { reddit: 'read' }).lookup(target)
    expect(lookup).toEqual({ status: 'failed', platform: 'reddit', reason: 'missing_post' })
    expect(runExtractor).not.toHaveBeenCalled()
    expect(causeFor('missing_post', 'reddit')).not.toContain('again')
  })

  it('does not ask yt-dlp for a removed post after an unhelpful feed', async () => {
    const fetcher = (async (input: unknown) =>
      String(input).includes('arctic-shift')
        ? Response.json({ data: [{ ...row, selftext: '[removed]' }] })
        : new Response('', { status: 404 })) as typeof fetch
    const runExtractor = vi.fn(async () => ({ metadata: { title: 'Gone title' } }))
    const lookup = await viewer(fetcher, { runExtractor }, { reddit: 'read' }).lookup(target)
    expect(lookup).toMatchObject({ status: 'failed', reason: 'missing_post' })
    expect(runExtractor).not.toHaveBeenCalled()
  })
})

describe('an archive row of a Reddit post that is no longer up', () => {
  const target = parseSocialPostUrl('https://www.reddit.com/r/example/comments/abc123/slug/')!
  const row = {
    id: 'abc123',
    permalink: '/r/example/comments/abc123/slug/',
    title: 'A title',
    selftext: 'The body',
    author: 'someone',
    post_hint: 'image',
    url: 'https://i.redd.it/abc123.jpg'
  }
  const restored = { removed_by_category: 'automod_filtered', _meta: { was_initially_deleted: true } }
  const read = (change: Record<string, unknown>, limit = {}) => {
    const fetcher = (async (input: unknown) =>
      String(input).includes('arctic-shift')
        ? Response.json({ data: [{ ...row, ...change }] })
        : new Response('', { status: 429 })) as typeof fetch
    return new SocialPostViewer(
      { ...settings, ...limit, mirrors: { reddit: 'read_and_group' } },
      { fetcher, lookup: async () => ['8.8.8.8'], warn: vi.fn() }
    ).lookup(target)
  }

  it.each([
    ['title', { title: '[deleted by user]', selftext: '' }],
    ['body', { selftext: '[ Removed by Reddit ]' }]
  ])('is missing when the text limit cuts the placeholder in its %s', async (_name, change) => {
    expect(await read(change, { maxTextChars: 16 })).toMatchObject({ status: 'failed', reason: 'missing_post' })
  })

  it.each([
    ['deleted after it was archived', { _meta: { was_deleted_later: true, removal_type: 'deleted' } }],
    ['restored and deleted later', { ...restored, _meta: { was_initially_deleted: true, was_deleted_later: true } }],
    ['with a removal placeholder as its body', { selftext: '[ Removed by Reddit ]' }],
    [
      'with a longer placeholder as its title',
      { title: '[ Removed by Reddit on account of violating the content policy. ]', selftext: '' }
    ],
    ['deleted by its author, by its title', { title: '[deleted by user]', selftext: '' }],
    ['removed by a moderator, by its title', { title: '[ Removed by moderator ]', selftext: '' }],
    ['deleted later, with the mark as text', { _meta: { was_deleted_later: 'true' } }],
    ['filtered and never restored', { removed_by_category: 'automod_filtered' }],
    ['restored with no text to show for it', { ...restored, selftext: '' }],
    ['restored after a moderator removal', { ...restored, removed_by_category: 'moderator' }]
  ])('is missing when %s', async (_name, change) => {
    expect(await read(change)).toEqual({ status: 'failed', platform: 'reddit', reason: 'missing_post' })
  })

  it.each([
    ['the filter held and then approved', restored],
    ['with only a removal type', { _meta: { removal_type: 'automod_filtered' } }]
  ])('reads a post %s', async (_name, change) => {
    expect(await read(change)).toMatchObject({ status: 'found', post: { text: 'The body' } })
  })
})
