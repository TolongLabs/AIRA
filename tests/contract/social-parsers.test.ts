import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  parseBlueskyThread,
  parseFxTwitterResponse,
  parseVxTwitterResponse,
  parseYouTubeOEmbed,
  parseYtDlpMetadata
} from '../../src/social/parsers.js'
import type { SocialPostTarget } from '../../src/social/urls.js'
import { parseSocialPostUrl } from '../../src/social/urls.js'

const fxTwitterFixture = JSON.parse(readFileSync(new URL('../fixtures/social/fxtwitter.json', import.meta.url), 'utf8'))
const blueskyFixture = JSON.parse(
  readFileSync(new URL('../fixtures/social/bluesky-thread.json', import.meta.url), 'utf8')
)
const fxTwitterVideoFixture = JSON.parse(
  readFileSync(new URL('../fixtures/social/fxtwitter-video.json', import.meta.url), 'utf8')
)
const redditVideoFixture = JSON.parse(
  readFileSync(new URL('../fixtures/social/reddit-video.json', import.meta.url), 'utf8')
)
const blueskyVideoFixture = JSON.parse(
  readFileSync(new URL('../fixtures/social/bluesky-video-thread.json', import.meta.url), 'utf8')
)

const xTarget: SocialPostTarget = {
  platform: 'x',
  id: '665052190608723968',
  lookupKey: 'x:665052190608723968',
  canonicalUrl: 'https://x.com/i/status/665052190608723968',
  extractorUrl: 'https://x.com/i/status/665052190608723968',
  profile: 'example_user'
}

const blueskyTarget: SocialPostTarget = {
  platform: 'bluesky',
  id: '3mx7uc3l6i22k',
  lookupKey: 'bluesky:3mx7uc3l6i22k',
  canonicalUrl: 'https://bsky.app/profile/example.test/post/3mx7uc3l6i22k',
  extractorUrl: 'https://bsky.app/profile/example.test/post/3mx7uc3l6i22k',
  profile: 'example.test'
}

const vxFixture = (kind: string) =>
  JSON.parse(readFileSync(new URL(`../fixtures/social/vxtwitter-${kind}.json`, import.meta.url), 'utf8'))
const vxTarget = parseSocialPostUrl('https://x.com/example_user/status/1000000000000000001')!
const vxPhoto = (n: number) => `https://pbs.twimg.com/media/fixture-${n}.jpg`

describe('social post parsers', () => {
  it('reads text, author and date from vxTwitter', () => {
    expect(parseVxTwitterResponse(vxFixture('text'), vxTarget, 300)).toMatchObject({
      authorHandle: 'example_user',
      authorName: 'Example Institution',
      createdAt: '2026-12-29',
      text: 'A fixture post with no media.',
      photoCount: 0,
      videoCount: 0,
      video: null,
      attachments: []
    })
  })

  it('keeps every vxTwitter photo in order', () => {
    const post = parseVxTwitterResponse(vxFixture('photos'), vxTarget, 300)
    expect(post.photoUrls).toEqual([vxPhoto(1), vxPhoto(2)])
    expect(post.imageUrl).toBe(vxPhoto(1))
    expect(post.attachments).toMatchObject([
      { kind: 'image', url: vxPhoto(1) },
      { kind: 'image', url: vxPhoto(2) }
    ])
  })

  it('reads a vxTwitter video with its duration and keeps a GIF unattached', () => {
    const payload = vxFixture('video')
    const post = parseVxTwitterResponse(payload, vxTarget, 300)
    expect(post).toMatchObject({ videoCount: 1, durationSec: 91.724, imageUrl: vxPhoto(1) })
    expect(post.video?.url).toBe(payload.media_extended[0].url)
    expect(post.attachments).toMatchObject([{ kind: 'video', durationSec: 91.724 }])
    payload.media_extended[0] = { ...payload.media_extended[0], type: 'gif', duration_millis: 0 }
    const gif = parseVxTwitterResponse(payload, vxTarget, 300)
    expect(gif).toMatchObject({ videoCount: 1, durationSec: null, attachments: [] })
    expect(gif.video?.url).toBe(payload.media_extended[0].url)
  })

  it('reads vxTwitter quoted text without its media', () => {
    const post = parseVxTwitterResponse(vxFixture('quote'), vxTarget, 300)
    expect(post).toMatchObject({
      quotedText: 'The quoted fixture post has a photo.',
      quotedAuthorHandle: 'example_quoted',
      photoUrls: [],
      imageUrl: null,
      attachments: []
    })
  })

  // Shapes of real answers of 1 Jan 2027: a link card's picture and an old player card carry no `id_str`.
  it.each([
    { type: 'image', url: 'https://pbs.twimg.com/card_img/1/fixture?format=jpg', size: { height: 419, width: 800 } },
    { type: 'video', url: 'https://player.example/fixture.mp4', size: { height: 435, width: 435 } }
  ])('takes no media from a vxTwitter card $type', (card) => {
    const post = parseVxTwitterResponse({ ...vxFixture('text'), media_extended: [card] }, vxTarget, 300)
    expect(post).toMatchObject({ photoCount: 0, videoCount: 0, photoUrls: [], imageUrl: null, attachments: [] })
    expect(post.video ?? null).toBeNull()
    expect(post.text).not.toBe('')
  })

  it.each(['photos', 'video'])('attaches no %s of a post that vxTwitter says is a repost', (kind) => {
    const retweetURL = 'https://twitter.com/i/status/1000000000000000009'
    expect(parseVxTwitterResponse({ ...vxFixture(kind), retweetURL }, vxTarget, 300).attachments).toEqual([])
    const retweet = { tweetID: '1000000000000000009' }
    expect(parseVxTwitterResponse({ ...vxFixture(kind), retweet }, vxTarget, 300).attachments).toEqual([])
  })

  it('normalizes the recorded FxTwitter response without profile metadata', () => {
    expect(parseFxTwitterResponse(fxTwitterFixture, xTarget, 300)).toMatchObject({
      platform: 'x',
      id: '665052190608723968',
      authorHandle: 'example_user',
      authorName: 'Example Story',
      createdAt: '2015-11-13',
      text: 'A new beginning is coming December 18. Watch the official 60 second #TV spot for #StarWars: #TheForceAwakens. https://amp.twimg.com/v/93ad3568-03d2-47b9-a57b-624b88693acd',
      photoCount: 0,
      videoCount: 0
    })
  })

  it('uses the quote text and first photo while counting all X media', () => {
    const post = parseFxTwitterResponse(
      {
        tweet: {
          id: '123',
          text: 'post',
          author: { screen_name: 'example_user', name: 'Example Person' },
          media: {
            photos: [{ url: 'https://pbs.twimg.com/photo-1' }, { url: 'https://pbs.twimg.com/photo-2' }],
            videos: [{ thumbnail_url: 'https://pbs.twimg.com/video-1' }]
          },
          quote: { text: 'quoted text', author: { screen_name: 'quotee', name: 'Quotee' } }
        }
      },
      { ...xTarget, id: '123', lookupKey: 'x:123' },
      100
    )

    expect(post).toMatchObject({
      text: 'post',
      quotedText: 'quoted text',
      quotedAuthorHandle: 'quotee',
      photoCount: 2,
      videoCount: 1,
      imageUrl: 'https://pbs.twimg.com/photo-1',
      photoUrls: ['https://pbs.twimg.com/photo-1', 'https://pbs.twimg.com/photo-2']
    })
  })

  it('keeps no photos for an X video, only its thumbnail as the one picture', () => {
    const post = parseFxTwitterResponse(
      { tweet: { id: '124', text: 'clip', media: { videos: [{ thumbnail_url: 'https://pbs.twimg.com/video-1' }] } } },
      { ...xTarget, id: '124', lookupKey: 'x:124' },
      100
    )

    expect(post).toMatchObject({ photoUrls: [], imageUrl: 'https://pbs.twimg.com/video-1', thread: [] })
  })

  it('normalizes a recorded Bluesky thread and external card', () => {
    expect(parseBlueskyThread(blueskyFixture, blueskyTarget, 300)?.post).toMatchObject({
      platform: 'bluesky',
      id: '3mx7uc3l6i22k',
      authorHandle: 'example.test',
      authorName: 'Example Developers',
      createdAt: '2026-10-06',
      text: "We've added transcripts to Off Protocol. They're autogenerated using a local model with some QA, please let us know if something looks off. example.test/off-protocol",
      externalTitle: 'Off Protocol - AT Protocol',
      imageUrl:
        'https://cdn.bsky.app/img/feed_thumbnail/plain/did:plc:exampleauthorone/bafkreiaro4wxenxl3dd245otuv3g47ycxiik7rlrorsqmkii43th4jimeq'
    })
  })

  it('prefers Bluesky photo embeds and extracts video cover images and quotes', () => {
    const base = blueskyFixture.thread.post
    const images = parseBlueskyThread(
      {
        thread: {
          post: {
            ...base,
            embed: {
              $type: 'app.bsky.embed.recordWithMedia#view',
              record: {
                $type: 'app.bsky.embed.record#view',
                record: {
                  author: { handle: 'quotee.bsky.social' },
                  value: { text: 'quoted bsky post' }
                }
              },
              media: {
                $type: 'app.bsky.embed.images#view',
                images: [
                  { fullsize: 'https://cdn.bsky.app/img/one', alt: 'first' },
                  { fullsize: 'https://cdn.bsky.app/img/two', alt: 'second' }
                ]
              }
            }
          }
        }
      },
      blueskyTarget,
      100
    )
    const video = parseBlueskyThread(
      {
        thread: {
          post: {
            ...base,
            embed: { $type: 'app.bsky.embed.video#view', thumbnail: 'https://cdn.bsky.app/video-cover' }
          }
        }
      },
      blueskyTarget,
      100
    )

    expect(images?.post).toMatchObject({
      imageUrl: 'https://cdn.bsky.app/img/one',
      photoUrls: ['https://cdn.bsky.app/img/one', 'https://cdn.bsky.app/img/two'],
      quotedText: 'quoted bsky post'
    })
    expect(video?.post).toMatchObject({ imageUrl: 'https://cdn.bsky.app/video-cover', photoUrls: [], videoCount: 1 })
  })

  it('selects the lowest bitrate MP4 variant from FxTwitter', () => {
    expect(parseFxTwitterResponse(fxTwitterVideoFixture, xTarget, 300)).toMatchObject({
      durationSec: 15.474,
      video: {
        url: 'https://video.twimg.com/amplify_video/820082508054179840/vid/240x240/b6ImBrQddohap5-6.mp4',
        bytes: null,
        headers: null,
        hasAudio: null
      }
    })
  })

  it('falls back from unusable FxTwitter variants to formats and then the primary URL', () => {
    const formats = parseFxTwitterResponse(
      {
        tweet: {
          media: {
            videos: [
              {
                variants: [{ url: 'https://media.example/playlist.m3u8', content_type: 'application/x-mpegURL' }],
                formats: [{ url: 'https://media.example/formats.mp4', container: 'mp4', bitrate: 10 }],
                url: 'https://media.example/primary.mp4',
                format: 'video/mp4'
              }
            ]
          }
        }
      },
      xTarget,
      100
    )
    const primary = parseFxTwitterResponse(
      {
        tweet: {
          media: {
            videos: [
              {
                variants: [{ url: 'https://media.example/playlist.m3u8', content_type: 'application/x-mpegURL' }],
                url: 'https://media.example/primary.mp4',
                format: 'video/mp4'
              }
            ]
          }
        }
      },
      xTarget,
      100
    )

    expect(formats.video?.url).toBe('https://media.example/formats.mp4')
    expect(primary.video?.url).toBe('https://media.example/primary.mp4')
  })

  it('selects the smallest supported Reddit video-only MP4 by bitrate', () => {
    const reddit = parseSocialPostUrl('https://www.reddit.com/r/videos/comments/abc123/a_post/')!
    const post = parseYtDlpMetadata(redditVideoFixture, reddit, 300)

    expect(post).toMatchObject({
      durationSec: 12,
      video: {
        url: 'https://v.redd.it/zv89llsvexdz/DASH_600_K',
        bytes: null,
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' },
        hasAudio: false
      }
    })
    expect(post.video?.url).not.toContain('.m3u8')
  })

  it('prefers a muxed yt-dlp MP4 over a smaller video-only MP4', () => {
    const youtube = parseSocialPostUrl('https://youtu.be/abcdefghijk')!
    const post = parseYtDlpMetadata(
      {
        title: 'Video',
        duration: 20,
        formats: [
          {
            url: 'https://media.example/silent.mp4',
            ext: 'mp4',
            protocol: 'https',
            vcodec: 'h264',
            acodec: 'none',
            filesize: 100,
            tbr: 200
          },
          {
            url: 'https://media.example/muxed.mp4',
            ext: 'mp4',
            protocol: 'https',
            vcodec: 'h264',
            acodec: 'aac',
            filesize: 200,
            tbr: 400
          }
        ]
      },
      youtube,
      100
    )

    expect(post.video).toMatchObject({ url: 'https://media.example/muxed.mp4', bytes: 200, hasAudio: true })
  })

  it('reads a YouTube video the same from selected fields as from the full output', () => {
    const youtube = parseSocialPostUrl('https://youtu.be/abcdefghijk')!
    const selected = {
      id: 'abcdefghijk',
      extractor_key: 'Youtube',
      webpage_url: 'https://www.youtube.com/watch?v=abcdefghijk',
      title: 'An invented talk',
      description: 'About nothing real.',
      channel: 'Fixture Museum',
      uploader_id: '@fixturemuseum',
      upload_date: '20261220',
      duration: 459,
      thumbnail: 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg',
      formats: [{ url: 'https://media.example/muxed.mp4', ext: 'mp4', protocol: 'https', vcodec: 'h264' }],
      is_live: false,
      live_status: 'not_live'
    }
    const full = { ...selected, _type: 'video', automatic_captions: { en: [] }, thumbnails: [] }
    const post = parseYtDlpMetadata(selected, youtube, 1500)

    expect(post).toEqual(parseYtDlpMetadata(full, youtube, 1500))
    expect(post).toMatchObject({
      durationSec: 459,
      text: 'An invented talk — About nothing real.',
      authorName: 'Fixture Museum',
      createdAt: '2026-12-20',
      imageUrl: selected.thumbnail,
      video: { url: 'https://media.example/muxed.mp4' }
    })
  })

  it('keeps approximate yt-dlp sizes and unknown audio status', () => {
    const youtube = parseSocialPostUrl('https://youtu.be/abcdefghijk')!
    const post = parseYtDlpMetadata(
      {
        title: 'Video',
        formats: [
          {
            url: 'https://media.example/video.mp4',
            ext: 'mp4',
            protocol: 'https',
            vcodec: 'h264',
            filesize_approx: 250,
            tbr: 100
          }
        ]
      },
      youtube,
      100
    )

    expect(post.video).toMatchObject({ url: 'https://media.example/video.mp4', bytes: 250, hasAudio: null })
  })

  it('leaves YouTube oEmbed duration and video unknown', () => {
    const youtube = parseSocialPostUrl('https://youtu.be/abcdefghijk')!

    expect(parseYouTubeOEmbed({ title: 'Video' }, youtube, 100)).toMatchObject({ durationSec: null, video: null })
  })

  it('returns a Bluesky video blob for PDS resolution without putting it on the post', () => {
    const parsed = parseBlueskyThread(blueskyVideoFixture, blueskyTarget, 300)

    expect(parsed).toMatchObject({
      post: { videoCount: 1, durationSec: null, video: null },
      blueskyBlob: {
        did: 'did:plc:exampleauthortwo',
        cid: 'bafkreifhuv36ji7vcq3tmdjltceyrfaat6vdccn2pklxf7j7dgsobdlgbm',
        bytes: 956983
      }
    })
    expect(parsed?.post).not.toHaveProperty('blueskyBlob')
  })

  it('reads a Bluesky video blob inside a recordWithMedia embed', () => {
    const record = blueskyVideoFixture.thread.post.record
    const parsed = parseBlueskyThread(
      {
        thread: {
          post: {
            ...blueskyVideoFixture.thread.post,
            record: {
              ...record,
              embed: { $type: 'app.bsky.embed.recordWithMedia', media: { video: record.embed.video } }
            }
          }
        }
      },
      blueskyTarget,
      300
    )

    expect(parsed?.blueskyBlob?.cid).toBe('bafkreifhuv36ji7vcq3tmdjltceyrfaat6vdccn2pklxf7j7dgsobdlgbm')
  })

  it('tolerates missing response fields and truncates post text', () => {
    expect(parseFxTwitterResponse({ tweet: {} }, xTarget, 4)).toMatchObject({
      text: '',
      authorHandle: '',
      photoCount: 0
    })
    expect(parseFxTwitterResponse({ tweet: { text: 'longer than cap' } }, xTarget, 4).text).toBe('long')
    expect(parseBlueskyThread({}, blueskyTarget, 4)).toBeNull()
  })

  // Field names as the live APIs return them: FxTwitter `replies`, Bluesky `replyCount`, yt-dlp `comment_count`.
  it('reads the reply count each source reports', () => {
    const youtube = parseSocialPostUrl('https://youtu.be/abcdefghijk')!

    expect(parseFxTwitterResponse({ tweet: { replies: 193 } }, xTarget, 100).replyCount).toBe(193)
    expect(
      parseBlueskyThread({ thread: { post: { ...blueskyFixture.thread.post, replyCount: 4 } } }, blueskyTarget, 100)
        ?.post.replyCount
    ).toBe(4)
    expect(parseYtDlpMetadata({ title: 'Video', comment_count: 0 }, youtube, 100).replyCount).toBe(0)
  })

  it('leaves the reply count unknown when the source omits it', () => {
    const youtube = parseSocialPostUrl('https://youtu.be/abcdefghijk')!

    expect(parseFxTwitterResponse({ tweet: {} }, xTarget, 100).replyCount).toBeNull()
    expect(parseBlueskyThread(blueskyFixture, blueskyTarget, 100)?.post.replyCount).toBeNull()
    expect(parseYtDlpMetadata({ title: 'Video' }, youtube, 100).replyCount).toBeNull()
    expect(parseYouTubeOEmbed({ title: 'Video' }, youtube, 100)?.replyCount).toBeNull()
  })

  it('parses yt-dlp upload dates in YYYYMMDD format', () => {
    const target = parseSocialPostUrl('https://youtu.be/abcdefghijk')!

    expect(parseYtDlpMetadata({ title: 'Video', upload_date: '20261006' }, target, 100).createdAt).toBe('2026-10-06')
  })

  // Field shapes as yt-dlp returned them in production: YouTube's uploader_id already carries the @, Reddit's
  // channel_id is the subreddit, and TikTok's uploader_id is a numeric account id.
  it.each([
    [
      'https://youtu.be/jNQXAC9IVRw',
      { uploader: 'example_creator', uploader_id: '@example_creator', channel_id: 'UC4QobU6STFB0P71PMvOGN5A' },
      'example_creator'
    ],
    [
      'https://www.reddit.com/r/videos/comments/6rrwyj/x/',
      { uploader: 'example_poster', channel_id: 'videos' },
      'example_poster'
    ],
    [
      'https://www.tiktok.com/@example_collector/video/7059698374567611694',
      { uploader: 'example_collector', uploader_id: '6820838815978423302' },
      'example_collector'
    ],
    [
      'https://www.instagram.com/reel/DeMQyX2BTS0/',
      { uploader: 'Example Person', uploader_id: '57371225913', channel: 'example_reeler' },
      'example_reeler'
    ]
  ])('names the posting account for %s', (url, fields, handle) => {
    const target = parseSocialPostUrl(url)!

    expect(parseYtDlpMetadata({ title: 'Post', ...fields }, target, 100).authorHandle).toBe(handle)
  })

  // yt-dlp gives an Instagram reel no duration, so Example Person was told "1 photo" for a reel she could have watched.
  it('counts an Instagram reel with a playable video as a video, not a photo', () => {
    const target = parseSocialPostUrl('https://www.instagram.com/reel/DeMQyX2BTS0/')!
    const post = parseYtDlpMetadata(
      {
        title: 'Reel',
        thumbnail: 'https://scontent.cdninstagram.com/cover.jpg',
        formats: [
          {
            url: 'https://scontent.cdninstagram.com/reel.mp4',
            ext: 'mp4',
            protocol: 'https',
            vcodec: 'avc1',
            acodec: 'mp4a'
          }
        ]
      },
      target,
      100
    )

    expect(post).toMatchObject({ photoCount: 0, videoCount: 1 })
  })

  // yt-dlp lists a reel's muxed MP4s with no codecs at all, beside VP9 DASH streams that carry no sound.
  it('picks an Instagram muxed MP4 with unknown codecs over a silent video-only DASH stream', () => {
    const target = parseSocialPostUrl('https://www.instagram.com/reel/DeMQyX2BTS0/')!
    const post = parseYtDlpMetadata(
      {
        title: 'Reel',
        formats: [
          {
            url: 'https://scontent.cdninstagram.com/a.m4a',
            ext: 'm4a',
            protocol: 'https',
            vcodec: 'none',
            acodec: 'mp4a.40.5'
          },
          { url: 'https://scontent.cdninstagram.com/1.mp4', ext: 'mp4', protocol: 'https', vcodec: null, acodec: null },
          {
            url: 'https://scontent.cdninstagram.com/v.mp4',
            ext: 'mp4',
            protocol: 'https',
            vcodec: 'vp09.00.30.08',
            acodec: 'none'
          }
        ]
      },
      target,
      100
    )

    expect(post.video).toMatchObject({ url: 'https://scontent.cdninstagram.com/1.mp4', hasAudio: null })
  })

  it('still counts an Instagram photo post as one photo', () => {
    const target = parseSocialPostUrl('https://www.instagram.com/p/AbCd123/')!

    expect(
      parseYtDlpMetadata({ title: 'Photo', thumbnail: 'https://scontent.cdninstagram.com/p.jpg' }, target, 100)
    ).toMatchObject({
      photoCount: 1,
      videoCount: 0
    })
  })
})

describe('native video ownership', () => {
  it.each([
    ['Facebook', 'https://www.facebook.com/reel/1234567890', '1234567890'],
    ['BiliBili', 'https://www.bilibili.com/video/BV1xx411c7mD?p=2', 'BV1xx411c7mD_p2']
  ])('requires the selected %s post, part and format', (extractor, address, id) => {
    const target = parseSocialPostUrl(address)!
    const videoUrl = 'https://video.example/clip.mp4'
    const envelope = {
      _type: 'video',
      extractor_key: extractor,
      id,
      webpage_url: address,
      duration: 63,
      formats: [{ url: videoUrl, ext: 'mp4', protocol: 'https', vcodec: 'avc1', acodec: 'mp4a' }]
    }
    const attachments = (overrides: Record<string, unknown>) =>
      parseYtDlpMetadata({ ...envelope, ...overrides }, target, 300).attachments ?? []
    expect(attachments({})).toEqual([
      { kind: 'video', owner: target.lookupKey, video: expect.objectContaining({ url: videoUrl }), durationSec: 63 }
    ])
    for (const invalid of [
      { extractor_key: 'Generic' },
      { id: 'different' },
      { webpage_url: 'https://example.test/other' },
      { is_live: true },
      { _type: 'playlist' },
      { playlist_index: 1 },
      { entries: [] }
    ])
      expect(attachments(invalid)).toEqual([])
    if (extractor === 'BiliBili') {
      const first = parseSocialPostUrl(address.replace('p=2', 'p=1'))!
      expect(first.lookupKey).not.toBe(target.lookupKey)
      expect(target.extractorUrl).toBe(address)
      expect(attachments({ webpage_url: first.canonicalUrl })).toEqual([])
      expect(attachments({ id: id.replace('_p2', '_p1') })).toEqual([])
      const bare = parseSocialPostUrl(address.split('?')[0]!)!
      expect(parseYtDlpMetadata({ ...envelope, webpage_url: bare.canonicalUrl }, bare, 300).attachments ?? []).toEqual(
        []
      )
    }
  })

  it('binds a Bilibili av link to the video whose old archive id names its number and part', () => {
    const videoUrl = 'https://video.example/clip.mp4'
    const attached = (address: string, id: string, archived: string[]) => {
      const envelope = {
        _type: 'video',
        extractor_key: 'BiliBili',
        id,
        _old_archive_ids: archived,
        webpage_url: address,
        formats: [{ url: videoUrl, ext: 'mp4', protocol: 'https', vcodec: 'avc1', acodec: 'mp4a' }]
      }
      return parseYtDlpMetadata(envelope, parseSocialPostUrl(address)!, 300).attachments?.length ?? 0
    }
    const bare = 'https://www.bilibili.com/video/av100'
    expect(attached(bare, 'BV1xx411c7mD', ['bilibili 100_part1'])).toBe(1)
    expect(attached(`${bare}?p=2`, 'BV1xx411c7mD_p2', ['bilibili 100_part2'])).toBe(1)
    expect(attached(bare, 'BV1xx411c7mD', ['bilibili 101_part1'])).toBe(0)
    expect(attached(bare, 'BV1xx411c7mD', [])).toBe(0)
    expect(attached(bare, 'BV1xx411c7mD_p1', ['bilibili 100_part1'])).toBe(0)
    expect(attached(`${bare}?p=2`, 'BV1xx411c7mD_p1', ['bilibili 100_part1'])).toBe(0)
  })

  it('requires the Bluesky record and view to name the same blob', () => {
    const fixture = structuredClone(blueskyVideoFixture)
    const view = fixture.thread.post
    const target = parseSocialPostUrl('https://bsky.app/profile/example.test/post/3mk4lzkrnk22d')!
    const parse = () => parseBlueskyThread(fixture, target, 300, view.author.did)
    view.embed.cid = view.record.embed.video.ref.$link
    expect(parse()?.nativeVideo).toBe(true)
    view.embed.cid = 'different'
    expect(parse()?.nativeVideo).toBe(false)
  })
})

it.each(['p=0', 'p=abc', 'p=', 'p=1&p=2', 'p=2&p=2'])(
  'keeps Bilibili policy active and refuses an ambiguous native part for %s',
  (query) => {
    const base = 'https://www.bilibili.com/video/BV1xx411c7mD'
    const target = parseSocialPostUrl(base + '?' + query)
    expect(target?.platform).toBe('bilibili')
    expect(target?.lookupKey).not.toBe(parseSocialPostUrl(base)!.lookupKey)
    expect(target?.lookupKey).not.toBe(parseSocialPostUrl(base + '?p=2')!.lookupKey)
    const envelope = {
      _type: 'video',
      extractor_key: 'BiliBili',
      id: 'BV1xx411c7mD',
      webpage_url: base,
      formats: [
        { url: 'https://video.example/clip.mp4', ext: 'mp4', protocol: 'https', vcodec: 'avc1', acodec: 'mp4a' }
      ]
    }
    expect(parseYtDlpMetadata(envelope, target!, 300).attachments ?? []).toEqual([])
  }
)
