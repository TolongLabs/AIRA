import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseFacebookPage } from '../../src/social/facebook.js'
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

  it('stops at its limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const resolved = resolveShareLink(share, answerAfter(6000))
    await vi.advanceTimersByTimeAsync(5000)
    expect(await resolved).toBeNull()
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
    'https://www.facebook.com/examplepage/photos/tagged/1234567890'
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
