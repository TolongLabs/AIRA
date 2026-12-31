import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { parseFacebookPage } from '../../src/social/facebook.js'
import { parseSocialPostUrl } from '../../src/social/urls.js'
import { createSocialPostViewer as buildViewer } from '../../src/social/viewer.js'

const settings = { timeoutMs: 1000, maxTextChars: 1500, cacheTtlMs: 0, maxCacheEntries: 2, ytDlpPath: 'yt-dlp' }

const photo = (id: string) => ({
  media: {
    __typename: 'Photo',
    id,
    image: { uri: `https://cdn.example/${id}-small.jpg`, width: 332, height: 590 },
    viewer_image: { uri: `https://cdn.example/${id}.jpg`, width: 1152, height: 2048 }
  }
})

function story(postId: string, attachment: Record<string, unknown>, text = 'I solved the RAM crisis.') {
  return {
    __typename: 'Story',
    post_id: postId,
    creation_time: 1794769142,
    actors: [{ __typename: 'User', name: 'Poster One', id: '1' }],
    attachments: [{ styles: { attachment } }],
    comet_sections: { content: { story: { comet_sections: { message: { story: { message: { text } } } } } } }
  }
}

// As measured on a public group post: the story is the query's `node`, its photos under all_subattachments.
function pageWith(...stories: Record<string, unknown>[]): string {
  const blocks = stories.map((node) => ({
    require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { result: { data: { node } } } }]]]
  }))
  return `<html>${blocks
    .map((block) => `<script type="application/json" data-sjs>${JSON.stringify(block)}</script>`)
    .join('')}</html>`
}

const permalink = parseSocialPostUrl('https://www.facebook.com/groups/12345/permalink/2921750018/')!
const album = story('2921750018', { all_subattachments: { count: 2, nodes: [photo('p1'), photo('p2')] } })
const photoPost = story('1234567890', { media: photo('1234567890').media }, 'A photo from the lab.')

describe('Facebook post links', () => {
  it.each([
    ['a post share link', 'https://www.facebook.com/share/p/1FrDwJtBqj/', 'facebook:post-share:1FrDwJtBqj'],
    [
      'a group permalink',
      'https://www.facebook.com/groups/12345/permalink/2921750018/?rdid=x',
      'facebook:post:2921750018'
    ],
    ['a group post', 'https://m.facebook.com/groups/12345/posts/2921750018/', 'facebook:post:2921750018'],
    ['a page post', 'https://www.facebook.com/example.page/posts/pfbid02AbC', 'facebook:post:pfbid02AbC'],
    [
      'a permalink.php link',
      'https://www.facebook.com/permalink.php?story_fbid=2921750018&id=4',
      'facebook:post:2921750018'
    ]
  ])('reads %s', (_name, url, lookupKey) => {
    expect(parseSocialPostUrl(url)).toMatchObject({ platform: 'facebook', lookupKey })
  })

  it('keeps a group permalink without its tracking parameters', () => {
    expect(
      parseSocialPostUrl('https://www.facebook.com/groups/12345/permalink/2921750018/?rdid=x&share_url=y')
    ).toMatchObject({ canonicalUrl: 'https://www.facebook.com/groups/12345/permalink/2921750018/', id: '2921750018' })
  })
})

describe('parseFacebookPage', () => {
  it('reads the text, author, date and every photo at full size', () => {
    expect(parseFacebookPage(pageWith(album), permalink, 1500)).toMatchObject({
      platform: 'facebook',
      authorName: 'Poster One',
      createdAt: '2026-11-15',
      text: 'I solved the RAM crisis.',
      photoCount: 2,
      photoUrls: ['https://cdn.example/p1.jpg', 'https://cdn.example/p2.jpg'],
      imageUrl: 'https://cdn.example/p1.jpg',
      video: null
    })
  })

  it('reads a single photo post', () => {
    const single = story('2921750018', { media: photo('p9').media })
    expect(parseFacebookPage(pageWith(single), permalink, 1500)?.photoUrls).toEqual(['https://cdn.example/p9.jpg'])
  })

  it('prefers the story with the linked post id over others on the page', () => {
    const other = story('777', { all_subattachments: { nodes: [photo('x1')] } }, 'Another post')
    expect(parseFacebookPage(pageWith(other, album), permalink, 1500)?.text).toBe('I solved the RAM crisis.')
  })

  it('does not use another story when the requested post is missing', () => {
    expect(parseFacebookPage(pageWith(photoPost), permalink, 1500)).toBeNull()
  })

  it('leaves a video post, or a page with no story, to yt-dlp', () => {
    const video = story('2921750018', { media: { __typename: 'Video', id: 'v1' } })
    expect(parseFacebookPage(pageWith(video), permalink, 1500)).toBeNull()
    expect(parseFacebookPage('<html></html>', permalink, 1500)).toBeNull()
  })
})

// Trimmed from a real logged-out photo page: the photo is split over three objects, only one of them a `Photo`.
describe('parseFacebookPage on a photo page', () => {
  const html = readFileSync(new URL('../fixtures/social/facebook-photo.html', import.meta.url), 'utf8')
  const linked = parseSocialPostUrl('https://www.facebook.com/photo/?fbid=1000000000000001')!
  const picture = 'https://scontent.example.net/v/t39.30808-6/1000000000000001_n.jpg?stp=fixture&oh=fixture'
  const extra = (value: Record<string, unknown>) =>
    html.replace('</body>', `<script type="application/json" data-sjs>${JSON.stringify(value)}</script></body>`)
  const image = (name: string, size: number) => ({ uri: `https://cdn.example/${name}.jpg`, width: size, height: size })

  it('reads the caption, author, date and the one photo', () => {
    expect(parseFacebookPage(html, linked, 1500)).toMatchObject({
      authorName: 'Fixture Museum',
      createdAt: '2026-12-29',
      text: 'An invented caption about a star cluster. 🌟 Second paragraph.',
      photoCount: 1,
      videoCount: 0,
      photoUrls: [picture],
      imageUrl: picture,
      attachments: [{ kind: 'image', owner: 'facebook:photo:1000000000000001', url: picture }]
    })
  })

  it('takes the largest image of the linked photo and never another photo', () => {
    const page = extra({
      nodes: [
        { __typename: 'Photo', id: linked.id, image: image('small', 100) },
        { __typename: 'Photo', id: '1000000000000003', image: image('other', 9000) }
      ]
    })
    expect(parseFacebookPage(page, linked, 1500)?.photoUrls).toEqual([picture])
    const larger = extra({ __typename: 'Photo', id: linked.id, image: image('larger', 4000) })
    expect(parseFacebookPage(larger, linked, 1500)?.photoUrls).toEqual(['https://cdn.example/larger.jpg'])
  })

  it('returns null when no photo matches, even beside another photo', () => {
    const missing = parseSocialPostUrl('https://www.facebook.com/photo/?fbid=1000000000000009')!
    const page = extra({ __typename: 'Photo', id: '1000000000000003', image: image('other', 9000) })
    expect(parseFacebookPage(page, missing, 1500)).toBeNull()
  })

  it('does not take an image from a video or cover with the linked id', () => {
    const video = `<script type="application/json" data-sjs>${JSON.stringify({
      __typename: 'Video',
      id: linked.id,
      image: image('cover', 100)
    })}</script>`
    expect(parseFacebookPage(video, linked, 1500)).toBeNull()
  })

  it("names the photo's owner when the page lists no actors", () => {
    const page = html.replaceAll('"actors":', '"other":')
    expect(page).not.toBe(html)
    expect(parseFacebookPage(page, linked, 1500)?.authorName).toBe('Fixture Museum')
  })

  it("names the owner's actor when the owner has no name", () => {
    const page = html.replace('"name": "Fixture Museum", "id": "100000000000009" }', '"id": "100000000000009" }')
    expect(page).not.toBe(html)
    expect(parseFacebookPage(page, linked, 1500)?.authorName).toBe('Fixture Museum')
  })

  it('does not name an actor who is not the owner', () => {
    const unnamed = html.replace('"name": "Fixture Museum", "id": "100000000000009" }', '"id": "100000000000009" }')
    const page = unnamed.replace(/("actors": \[\s*\{\s*"__typename": "User",\s*"id": )"\d+"/g, '$1"5"')
    expect(page).not.toBe(html)
    expect(parseFacebookPage(page, linked, 1500)?.authorName).toBe('')
  })

  it('reads a photo without a caption', () => {
    const page = html.replace('"message":', '"other":')
    expect(parseFacebookPage(page, linked, 1500)).toMatchObject({ text: '', photoUrls: [picture] })
  })
})

describe('SocialPostViewer on Facebook posts', () => {
  it.each([
    ['the linked story', '701', '701', permalink.canonicalUrl, true],
    ['a neighbouring story', '701', '702', permalink.canonicalUrl, false],
    ['a mismatched video', '701', '703', permalink.canonicalUrl, false],
    ['another group', '701', '701', permalink.canonicalUrl.replace('/12345/', '/98765/'), false]
  ] as const)(
    'verifies the extracted video against %s after resolving a video share',
    async (_, attached, extracted, page, allowed) => {
      const share = parseSocialPostUrl('https://www.facebook.com/share/v/Example/')!
      const video = (id: string) => ({ media: { __typename: 'Video', id } })
      const viewer = buildViewer(settings, {
        fetcher: async (input) =>
          String(input).includes('/share/')
            ? new Response(null, { status: 302, headers: { location: permalink.canonicalUrl } })
            : new Response(pageWith(story(permalink.id, video(attached)), story('999', video('702')))),
        lookup: async () => ['8.8.8.8'],
        runExtractor: async () => ({
          metadata: {
            _type: 'video',
            id: extracted,
            extractor_key: 'Facebook',
            webpage_url: page,
            title: 'Fixture video',
            duration: 49,
            formats: [
              { url: 'https://cdn.example/clip.mp4', ext: 'mp4', protocol: 'https', vcodec: 'h264', acodec: 'aac' }
            ]
          }
        })
      })
      const result = await viewer.lookup(share)
      expect(result.status).toBe('found')
      if (result.status === 'found') expect(result.post.attachments ?? []).toHaveLength(allowed ? 1 : 0)
    }
  )

  it('follows a post share link to its permalink and reads the page, without yt-dlp', async () => {
    const share = parseSocialPostUrl('https://www.facebook.com/share/p/1FrDwJtBqj/')!
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      String(input).includes('/share/')
        ? new Response(null, {
            status: 302,
            headers: {
              location: 'https://www.facebook.com/groups/12345/permalink/2921750018/?rdid=x&share_url=y'
            }
          })
        : new Response(pageWith(album))
    )
    const runExtractor = vi.fn(async () => ({ reason: 'unused' }))
    const viewer = buildViewer(settings, { fetcher, runExtractor, lookup: async () => ['8.8.8.8'] })

    expect(await viewer.lookup(share)).toMatchObject({
      status: 'found',
      post: {
        canonicalUrl: 'https://www.facebook.com/groups/12345/permalink/2921750018/',
        target: { lookupKey: 'facebook:post-share:1FrDwJtBqj' },
        photoCount: 2
      }
    })
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      'https://www.facebook.com/share/p/1FrDwJtBqj/',
      'https://www.facebook.com/groups/12345/permalink/2921750018/'
    ])
    expect(runExtractor).not.toHaveBeenCalled()
  })

  it('refuses a share link that redirects to a foreign host, without calling the extractor', async () => {
    const share = parseSocialPostUrl('https://www.facebook.com/share/p/1FrDwJtBqj/')!
    const runExtractor = vi.fn(async () => ({ metadata: { title: 'From yt-dlp' } }))
    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } })),
      runExtractor,
      lookup: async () => ['8.8.8.8']
    })

    expect(await viewer.lookup(share)).toEqual({ status: 'failed', platform: 'facebook', reason: 'redirect' })
    expect(runExtractor).not.toHaveBeenCalled()
  })

  it('falls back to yt-dlp on the resolved official permalink when the resolved page has no story', async () => {
    const share = parseSocialPostUrl('https://www.facebook.com/share/p/1FrDwJtBqj/')!
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({
      metadata: { title: 'From yt-dlp', uploader: 'Example Page' }
    }))
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      String(input).includes('/share/')
        ? new Response(null, {
            status: 302,
            headers: {
              location: 'https://www.facebook.com/groups/12345/permalink/2921750018/?rdid=x&share_url=y'
            }
          })
        : new Response('<html></html>')
    )
    const viewer = buildViewer(settings, { fetcher, runExtractor, lookup: async () => ['8.8.8.8'] })

    expect(await viewer.lookup(share)).toMatchObject({ status: 'found', post: { text: 'From yt-dlp' } })
    expect(runExtractor).toHaveBeenCalledOnce()
    expect(runExtractor).toHaveBeenCalledWith(
      'yt-dlp',
      'https://www.facebook.com/groups/12345/permalink/2921750018/',
      expect.any(Number)
    )
    const timeoutArg = runExtractor.mock.calls[0]![2]
    expect(timeoutArg).toBeGreaterThan(0)
    expect(timeoutArg).toBeLessThanOrEqual(settings.timeoutMs)
  })

  it.each([
    ['a photo link', 'https://www.facebook.com/photo/?fbid=1234567890'],
    ['a photo.php link', 'https://www.facebook.com/photo.php?fbid=1234567890']
  ])('reads %s from its logged-out page, with no profile and no yt-dlp', async (_name, url) => {
    const fetcher = vi.fn(async (_input: string | URL | Request) => new Response(pageWith(photoPost)))
    const runExtractor = vi.fn(async () => ({ reason: 'unused' }))
    const viewer = buildViewer(settings, { fetcher, runExtractor, lookup: async () => ['8.8.8.8'] })

    expect(await viewer.lookup(parseSocialPostUrl(url)!)).toMatchObject({
      status: 'found',
      post: {
        photoUrls: ['https://cdn.example/1234567890.jpg'],
        photoCount: 1,
        imageUrl: 'https://cdn.example/1234567890.jpg',
        target: { lookupKey: 'facebook:photo:1234567890' }
      }
    })
    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
      'https://www.facebook.com/photo/?fbid=1234567890'
    ])
    expect(runExtractor).not.toHaveBeenCalled()
  })

  it('reads a photo link when yt-dlp is not installed', async () => {
    const photoLink = parseSocialPostUrl('https://www.facebook.com/photo/?fbid=1234567890')!
    const runExtractor = vi.fn(async () => ({ reason: 'binary_missing' }))
    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async (_input: string | URL | Request) => new Response(pageWith(photoPost))),
      runExtractor,
      lookup: async () => ['8.8.8.8']
    })
    viewer.setYtDlpAvailable(false)

    expect(await viewer.lookup(photoLink)).toMatchObject({ status: 'found', post: { photoCount: 1 } })
    expect(runExtractor).not.toHaveBeenCalled()
  })

  it('follows a share link that resolves to a photo, and reads the photo without yt-dlp', async () => {
    const share = parseSocialPostUrl('https://www.facebook.com/share/p/1FrDwJtBqj/')!
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      String(input).includes('/share/')
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://www.facebook.com/photo/?fbid=1234567890&set=a.1' }
          })
        : new Response(pageWith(photoPost))
    )
    const runExtractor = vi.fn(async () => ({ reason: 'unused' }))
    const viewer = buildViewer(settings, { fetcher, runExtractor, lookup: async () => ['8.8.8.8'] })

    expect(await viewer.lookup(share)).toMatchObject({
      status: 'found',
      post: {
        photoUrls: ['https://cdn.example/1234567890.jpg'],
        target: { lookupKey: 'facebook:post-share:1FrDwJtBqj' }
      }
    })
    expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
      'https://www.facebook.com/share/p/1FrDwJtBqj/',
      'https://www.facebook.com/photo/?fbid=1234567890'
    ])
    expect(runExtractor).not.toHaveBeenCalled()
  })

  it('falls back to yt-dlp on the photo link when its page holds no post', async () => {
    const photoLink = parseSocialPostUrl('https://www.facebook.com/photo/?fbid=1234567890')!
    const runExtractor = vi.fn(async (_binaryPath: string, _url: string, _timeoutMs: number) => ({
      metadata: { title: 'From yt-dlp' }
    }))
    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async (_input: string | URL | Request) => new Response('<html></html>')),
      runExtractor,
      lookup: async () => ['8.8.8.8']
    })

    expect(await viewer.lookup(photoLink)).toMatchObject({ status: 'found', post: { text: 'From yt-dlp' } })
    expect(runExtractor).toHaveBeenCalledOnce()
    expect(runExtractor).toHaveBeenCalledWith(
      'yt-dlp',
      'https://www.facebook.com/photo/?fbid=1234567890',
      expect.any(Number)
    )
    const timeoutArg = runExtractor.mock.calls[0]![2]
    expect(timeoutArg).toBeGreaterThan(0)
    expect(timeoutArg).toBeLessThanOrEqual(settings.timeoutMs)
  })

  it('matches a pfbid post by canonical numeric post_id and matching numeric owner', () => {
    const pfbidTarget = parseSocialPostUrl('https://www.facebook.com/100000000000001/posts/pfbid0AbCdEf123')!
    const matchingStory = {
      ...story('1234567890123456', { media: photo('p1').media }, 'Pfbid post'),
      actors: [{ __typename: 'User', name: 'Page One', id: '100000000000001' }]
    }
    const html = pageWith(matchingStory).replace(
      '<html>',
      '<html><head><link href="https://www.facebook.com/Page/posts/some-slug/1234567890123456/?a=1&amp;b=2" rel="canonical"></head>'
    )
    expect(parseFacebookPage(html, pfbidTarget, 1500)).toMatchObject({
      text: 'Pfbid post',
      photoUrls: ['https://cdn.example/p1.jpg']
    })

    const otherOwnerStory = {
      ...matchingStory,
      actors: [{ __typename: 'User', name: 'Other Page', id: '999999999999999' }]
    }
    const otherHtml = pageWith(otherOwnerStory).replace(
      '<html>',
      '<html><head><link rel="canonical" href="https://www.facebook.com/Page/posts/some-slug/1234567890123456/"></head>'
    )
    expect(parseFacebookPage(otherHtml, pfbidTarget, 1500)).toBeNull()
  })

  it('takes the pfbid post id only from a post address in the head', () => {
    const pfbidTarget = parseSocialPostUrl('https://www.facebook.com/100000000000001/posts/pfbid0AbCdEf123')!
    const owned = (id: string) => ({
      ...story(id, { media: photo('p1').media }, 'Post ' + id),
      actors: [{ __typename: 'User', name: 'Page One', id: '100000000000001' }]
    })
    const withHead = (head: string, body = '') =>
      pageWith(owned('222')).replace('<html>', `<html><head>${head}</head>${body}`)
    const link = (href: string) => `<link rel="canonical" href="${href}">`

    expect(
      parseFacebookPage(withHead(link('https://www.facebook.com/Page/photos/a.1/222/')), pfbidTarget, 1500)
    ).toBeNull()
    expect(
      parseFacebookPage(withHead(link('https://www.facebook.com/permalink.php?story_fbid=222&id=1')), pfbidTarget, 1500)
    ).toMatchObject({ text: 'Post 222' })
    // Every entity form of `&` in the canonical link decodes.
    for (const amp of ['&amp;', '&#38;', '&#x26;']) {
      expect(
        parseFacebookPage(
          withHead(link(`https://www.facebook.com/permalink.php?id=1${amp}story_fbid=222`)),
          pfbidTarget,
          1500
        )
      ).toMatchObject({ text: 'Post 222' })
    }
    expect(
      parseFacebookPage(
        withHead('', `<script>{"t":"<link rel='canonical' href='https://www.facebook.com/p/posts/222/'>"}</script>`),
        pfbidTarget,
        1500
      )
    ).toBeNull()
  })

  it('reports gated when a Facebook page canonical link is a group /about/ page', async () => {
    const groupTarget = parseSocialPostUrl('https://www.facebook.com/groups/12345/permalink/2921750018/')!
    const html = '<html><head><link rel="canonical" href="https://www.facebook.com/groups/12345/about/"></head></html>'
    const runExtractor = vi.fn(async () => ({ reason: 'exit_1' }))
    const viewer = buildViewer(settings, {
      fetcher: vi.fn(async () => new Response(html)),
      runExtractor,
      lookup: async () => ['8.8.8.8'],
      warn: vi.fn()
    })
    expect(await viewer.lookup(groupTarget)).toMatchObject({ status: 'failed', reason: 'gated' })
    expect(runExtractor).not.toHaveBeenCalled()
  })
})
