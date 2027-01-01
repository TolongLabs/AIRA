import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildChatFlags } from '../../src/gateway/chat-flags.js'
import { createGatewayServer } from '../../src/gateway/server.js'
import {
  type Autofetch,
  type AutofetchMedia,
  type AutofetchOptions,
  createAutofetch
} from '../../src/media/autofetch.js'
import { createLinkReader } from '../../src/media/link-intake.js'
import { probeVideoDuration } from '../../src/media/video-compression.js'
import { claimAutofetchDelivery, noticeMid } from '../../src/records/autofetch.js'
import { createLogger } from '../../src/records/logger.js'
import { createRedactor } from '../../src/records/redact.js'
import { pruneRecords } from '../../src/records/retention.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import { parseFxTwitterResponse } from '../../src/social/parsers.js'
import { groupOperations, socialCapabilities } from '../../src/social/readers.js'
import type { SocialLookupTrace, SocialPost, SocialPostLookup } from '../../src/social/types.js'
import { findLinkTarget, parseOfficialSocialPostUrl, type SocialPostTarget } from '../../src/social/urls.js'
import { SocialPostViewer } from '../../src/social/viewer.js'
import type { Storage } from '../../src/storage/database.js'
import { createTregSearch } from '../../src/tools/treg.js'
import type { TurnService } from '../../src/turn/pipeline.js'
import { socialUrlPairs } from '../support/social-url-pairs.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const GROUP = '12345678901@g.us'
const DM = '1234567890@s.whatsapp.net'

function post(target: SocialPostTarget, overrides: Partial<SocialPost> = {}): SocialPost {
  return {
    platform: target.platform,
    id: target.id,
    canonicalUrl: target.canonicalUrl,
    target,
    authorHandle: 'poster_one',
    authorName: '',
    createdAt: null,
    text: 'a post',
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
    attachments: [
      ...(overrides.photoUrls ?? []).map((url) => ({ kind: 'image' as const, owner: target.lookupKey, url })),
      ...(overrides.video
        ? [{ kind: 'video' as const, owner: target.lookupKey, video: overrides.video, durationSec: 42 }]
        : [])
    ],
    ...overrides
  }
}

function setup(
  options: {
    posts?: Record<string, Partial<SocialPost>>
    on?: boolean
    type?: 'group' | 'dm'
    downloadShort?: AutofetchOptions['downloadShort']
    compressVideo?: AutofetchOptions['compressVideo']
    mirrors?: AutofetchOptions['mirrors']
  } = {}
) {
  const storage = tmpStorage()
  const waId = options.type === 'dm' ? DM : GROUP
  const chat = ensureChat(storage, { waId, type: options.type ?? 'group' })
  setChatStatus(storage, { chatId: chat.chatId, status: 'active', actor: 'test' })
  if (options.on !== false) {
    setSetting(storage, { level: 'chat', scope: chat.chatId, key: 'features.autofetch', value: true, actor: 'test' })
  }
  const lookups: string[] = []
  const viewer = {
    lookup: vi.fn(
      async (
        target: SocialPostTarget,
        _signal?: AbortSignal,
        _observe?: (trace: SocialLookupTrace) => void
      ): Promise<SocialPostLookup> => {
        lookups.push(target.lookupKey)
        const found = options.posts?.[target.lookupKey]
        return found
          ? { status: 'found', post: post(target, found) }
          : { status: 'failed', platform: target.platform, reason: 'http_404' }
      }
    )
  }
  const downloads: string[] = []
  const download = vi.fn(async (url: string, _signal: AbortSignal, maxBytes: number) => {
    downloads.push(url)
    if (url.includes('huge')) throw new Error(`body over ${maxBytes} bytes`)
    if (url.includes('page')) return { data: Buffer.from('<html>'), contentType: 'text/html' }
    if (url.endsWith('.mp4')) return { data: testMediaBytes('mp4', url), contentType: 'video/mp4' }
    if (url.endsWith('.png')) return { data: testMediaBytes('png', url), contentType: 'image/png' }
    return { data: testMediaBytes('jpg', url), contentType: 'image/jpeg' }
  })
  const dataDir = tmpDir('aira-autofetch-')
  let clock = new Date('2026-11-18T08:00:00Z')
  const logged: string[] = []
  const optionsForAutofetch = {
    storage,
    viewer,
    download,
    ...(options.downloadShort ? { downloadShort: options.downloadShort } : {}),
    ...(options.compressVideo ? { compressVideo: options.compressVideo } : {}),
    ...(options.mirrors ? { mirrors: options.mirrors } : {}),
    cacheDir: join(dataDir, 'cache', 'autofetch'),
    hostCacheDir: '/host/aira/data/cache/autofetch',
    logger: createLogger({ level: 'info', module: 'autofetch', sink: (line) => logged.push(line) }),
    now: () => clock
  }
  const autofetch = createAutofetch(optionsForAutofetch)
  return {
    storage,
    chat,
    waId,
    now: () => clock,
    restart: () => createAutofetch(optionsForAutofetch),
    options: optionsForAutofetch,
    autofetch: {
      ...autofetch,
      fetch: async (input: { chat: string; text: string }) => (await autofetch.fetch(input)).media,
      batch: autofetch.fetch
    },
    viewer,
    lookups,
    download,
    downloads,
    logged,
    dataDir,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms)
    }
  }
}

function jobRuns(storage: Storage) {
  return storage.read((db) =>
    db.prepare("SELECT chat_id, outcome, counts FROM job_run WHERE kind = 'autofetch' ORDER BY id").all()
  ) as { chat_id: string; outcome: string; counts: string }[]
}

function testMediaBytes(kind: 'jpg' | 'png' | 'mp4', url: string): Buffer {
  const signature = {
    jpg: 'ffd8ff',
    png: '89504e470d0a1a0a',
    mp4: '00000010667479706d70343200000000'
  }[kind]
  return Buffer.concat([Buffer.from(signature, 'hex'), Buffer.from(url)])
}

describe('autofetch', () => {
  it('accepts a pasted discovery link and sends only the media verified by the existing reader', async () => {
    const video = { url: 'https://v16m.tiktokcdn.com/clip.mp4', bytes: null, headers: null, hasAudio: true }
    const env = setup({
      mirrors: { tiktok: 'read_and_group' },
      posts: { 'tiktok:123': { video, videoCount: 1, durationSec: 42 } }
    })
    const search = createTregSearch('test-token', async () =>
      Response.json({
        output: { videos: [{ author: 'example', id: '123', caption: 'clip', cover: 'https://cdn.test/thumb.png' }] }
      })
    )
    const [post] = await search('tiktok', 'clip', new AbortController().signal)
    expect(env.lookups).toEqual([])
    const off = setup({ on: false })
    expect(await off.autofetch.fetch({ chat: off.waId, text: post!.url })).toEqual([])
    expect(off.lookups).toEqual([])
    const media = await env.autofetch.fetch({ chat: env.waId, text: post!.url })
    expect(media.map((item) => item.kind)).toEqual(['video'])
    expect(env.lookups).toEqual(['tiktok:123'])
    expect(env.downloads).toEqual([video.url])
  })

  it.each(Object.entries(socialUrlPairs))(
    'routes %s messages into watching and permitted DM deliveries',
    async (platform, [alias, canonical]) => {
      const target = parseOfficialSocialPostUrl('https://' + canonical)!
      const video = { url: 'https://media.example/fixture.mp4', bytes: null, headers: null, hasAudio: true }
      const env = setup({
        type: 'dm',
        mirrors: {
          apifyToken: 'fixture',
          reddit: 'read_and_group',
          tiktok: 'read_and_group',
          rednote: 'read_and_group',
          douyin: 'read_and_group',
          linkedin: 'read_and_group'
        },
        posts: { [target.lookupKey]: { video, videoCount: 1, durationSec: 42 } }
      })
      const watch = vi.fn(async () => ({
        reading: { description: 'A fixture clip.' },
        model: 'fixture',
        costUsd: 0,
        usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }
      }))
      const reader = createLinkReader({
        viewer: env.viewer,
        findTarget: (text) => findLinkTarget([text]),
        download: env.download,
        watcher: { watch, watchUrl: watch },
        model: 'fixture',
        limits: { maxBytes: 1024, maxVideoSeconds: 300, maxAudioSeconds: 600 }
      })
      // A fully qualified domain name and sentence punctuation exercise the same message entry points as WhatsApp.
      const dotted = new URL('https://' + alias)
      dotted.hostname += '.'
      const text = '看「' + dotted.href + '」。'
      const result = await reader.read([text], 1000, { media: true, social: true })
      expect(result.links?.[0]?.post).toMatchObject({ platform, id: target.id, canonicalUrl: target.canonicalUrl })
      expect(result.links?.[0]?.reading?.description).toContain('fixture clip')
      expect(watch).toHaveBeenCalled()
      const media = await env.autofetch.fetch({ chat: env.waId, text })
      if (platform === 'youtube') {
        expect(media).toEqual([])
        expect(env.lookups).toEqual([target.lookupKey])
      } else {
        expect(media.map((item) => item.kind)).toEqual(['video'])
        expect(env.lookups).toEqual([target.lookupKey, target.lookupKey])
        expect(await env.autofetch.fetch({ chat: env.waId, text: 'https://' + canonical })).toEqual([])
        expect(env.lookups).toHaveLength(2)
      }
    }
  )

  it('sends every photo of a post in order, as files in the cache the gateway reads by host path', async () => {
    const env = setup({
      posts: {
        'x:111': {
          photoCount: 2,
          imageUrl: 'https://img.example/a.jpg',
          photoUrls: ['https://img.example/a.jpg', 'https://img.example/b.png']
        }
      }
    })

    const media = await env.autofetch.fetch({ chat: env.waId, text: 'look https://x.com/someone/status/111 lol' })

    expect(media).toHaveLength(2)
    expect(media.every((item) => item.kind === 'image')).toBe(true)
    for (const item of media) {
      expect(item.path.startsWith('/host/aira/data/cache/autofetch/')).toBe(true)
      expect(item.path).not.toContain('..')
    }
    expect(new Set(media.map((item) => item.path)).size).toBe(2)
    const local = media.map((item) => join(env.dataDir, 'cache', 'autofetch', basename(item.path)))
    expect(readFileSync(local[0]!)).toEqual(testMediaBytes('jpg', 'https://img.example/a.jpg'))
    expect(readFileSync(local[1]!)).toEqual(testMediaBytes('png', 'https://img.example/b.png'))
    expect(jobRuns(env.storage)).toEqual([
      {
        chat_id: env.chat.chatId,
        outcome: 'ready',
        counts: JSON.stringify({ links: 1, images: 2, videos: 0, failed: 0 })
      }
    ])
  })

  it('sends a video first, then the photos, at most 10 files a post', async () => {
    const photoUrls = Array.from({ length: 12 }, (_, index) => `https://img.example/p${index}.jpg`)
    const env = setup({
      posts: {
        'x:222': {
          videoCount: 1,
          photoCount: 12,
          photoUrls,
          video: { url: 'https://video.example/clip.mp4', bytes: null, headers: null, hasAudio: true }
        }
      }
    })

    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/someone/status/222' })

    expect(media).toHaveLength(10)
    expect(media[0]?.kind).toBe('video')
    expect(media.slice(1).every((item) => item.kind === 'image')).toBe(true)
    expect(env.downloads).toEqual(['https://video.example/clip.mp4', ...photoUrls.slice(0, 9)])
  })

  it('never sends the one picture: a thumbnail, link card or avatar is not the post', async () => {
    const env = setup({ posts: { 'x:333': { imageUrl: 'https://img.example/avatar.jpg' } } })

    expect(await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/someone/status/333' })).toEqual([])
    expect(env.downloads).toEqual([])
    expect(jobRuns(env.storage)[0]?.outcome).toBe('nothing')
  })

  it('skips an avatar listed as a photo when the reader supplied no native attachment evidence', async () => {
    const env = setup({ posts: { 'x:333': { photoUrls: ['https://img.example/avatar.jpg'], attachments: [] } } })

    expect(await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/someone/status/333' })).toEqual([])
    expect(env.downloads).toEqual([])
  })

  it('requires a matching raw post and native type before downloading an apparent photo', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target) => ({
      status: 'found',
      post: parseFxTwitterResponse(
        {
          tweet: {
            id: target.id === '1' ? 'foreign' : target.id,
            media: {
              photos: [
                { type: 'avatar', url: 'https://img.example/avatar.jpg' },
                { type: 'photo', url: 'https://img.example/native.jpg' }
              ]
            },
            quote: { media: { photos: [{ type: 'photo', url: 'https://img.example/quoted.jpg' }] } }
          }
        },
        target,
        1000
      )
    }))
    const text = 'https://x.com/example/status/1 https://x.com/example/status/2'
    expect(await env.autofetch.fetch({ chat: env.waId, text })).toHaveLength(1)
    expect(env.downloads).toEqual(['https://img.example/native.jpg'])
  })

  it('fetches a Short in an opted-in DM while watch and live forms of the same ID are excluded', async () => {
    const id = 'fixture1234'
    const downloadShort = vi.fn(async () => ({ contentType: 'video/mp4', data: testMediaBytes('mp4', 'fixture') }))
    const env = setup({ type: 'dm', downloadShort, posts: { ['youtube:' + id]: { durationSec: 35 } } })
    for (const path of ['watch?v=' + id, 'live/' + id, 'embed/' + id]) {
      expect(await env.autofetch.fetch({ chat: env.waId, text: 'https://www.youtube.com/' + path })).toEqual([])
    }
    expect(env.lookups).toEqual([])
    const input = { chat: env.waId, text: 'https://www.youtube.com/shorts/' + id }
    expect(await env.autofetch.fetch(input)).toMatchObject([{ kind: 'video' }])
    expect(await env.autofetch.fetch(input)).toEqual([])
    expect(downloadShort).toHaveBeenCalledTimes(1)
    expect(env.downloads).toEqual([])
  })
  it('keeps three lookup slots after an invalid YouTube Shorts ID and records policy exclusions', async () => {
    const env = setup()
    const text =
      'https://youtube.com/shorts/abc_123 https://x.com/a/status/1 https://x.com/a/status/2 https://x.com/a/status/3'
    await env.autofetch.fetch({ chat: env.waId, text })
    expect(env.lookups).toEqual(['x:1', 'x:2', 'x:3'])
    expect(
      env.storage.read((db) =>
        db.prepare('SELECT platform, outcome, reason FROM social_lookup ORDER BY ordinal').all()
      )[0]
    ).toEqual({ platform: 'youtube', outcome: 'skipped', reason: 'platform_excluded' })
  })

  it.each([
    ['tiktok', 'https://www.tiktok.com/@example/video/1234567890'],
    ['tiktok', 'https://m.tiktok.com/@example/video/1234567890'],
    ['tiktok', 'https://vt.tiktok.com/Synthetic1/'],
    ['reddit', 'https://www.reddit.com/r/example/comments/abc123/a_post/'],
    ['reddit', 'https://m.reddit.com/r/example/comments/abc123/a_post/'],
    ['reddit', 'https://www.reddit.com/r/example/s/Synthetic2/']
  ])('applies the same group policy to %s links at %s', async (platform, text) => {
    const env = setup()

    expect(await env.autofetch.fetch({ chat: env.waId, text })).toEqual([])
    expect(env.viewer.lookup).not.toHaveBeenCalled()
    expect(env.download).not.toHaveBeenCalled()
    expect(env.storage.read((db) => db.prepare('SELECT platform, outcome, reason FROM social_lookup').all())).toEqual([
      { platform, outcome: 'skipped', reason: 'platform_excluded' }
    ])
  })

  it('keeps repeat reservations and disallows claiming an unclaimed batch after restart', async () => {
    const env = setup({ posts: { 'x:1': { photoUrls: ['https://img.example/a.jpg'] } } })
    const input = { chat: env.waId, text: 'https://x.com/example/status/1' }
    const batch = await env.autofetch.batch(input)
    const restarted = env.restart()
    expect(batch.deliveryKey).toBeTruthy()
    expect(claimAutofetchDelivery(env.storage, batch.deliveryKey!, env.now())).toBe(false)
    expect(await restarted.fetch(input)).toEqual({ media: [] })
    expect(env.lookups).toEqual(['x:1'])
  })

  it('records duration bands on both sides of the cutoff without rounding', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target) => {
      const seconds = target.id === '1' ? 180 : target.id === '2' ? 300.1 : undefined
      return {
        status: 'found',
        post: parseFxTwitterResponse(
          {
            tweet: {
              id: target.id,
              media: {
                videos: [
                  { type: 'video', format: 'video/mp4', url: 'https://video.example/clip.mp4', duration: seconds }
                ]
              }
            }
          },
          target,
          1000
        )
      }
    })
    await env.autofetch.fetch({
      chat: env.waId,
      text: ['1', '2', '3'].map((id) => `https://x.com/demo/status/${id}`).join(' ')
    })
    expect(
      env.storage.read((db) =>
        db.prepare('SELECT video_duration_band FROM social_lookup ORDER BY ordinal').pluck().all()
      )
    ).toEqual(['le_180', 'gt_180', 'unknown'])
    expect(env.downloads).toHaveLength(2)
  })

  it('rejects an image MIME header without an image signature', async () => {
    const env = setup({ posts: { 'x:555': { photoUrls: ['https://img.example/wrong.jpg'] } } })
    env.download.mockResolvedValueOnce({ data: Buffer.from('<html>'), contentType: 'image/jpeg' })
    expect(await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/example/status/555' })).toEqual([])
  })

  it('skips a file over its limit or of the wrong type, and keeps the rest', async () => {
    const env = setup({
      posts: {
        'x:444': {
          photoCount: 3,
          photoUrls: ['https://img.example/huge.jpg', 'https://img.example/page.jpg', 'https://img.example/ok.jpg'],
          video: { url: 'https://video.example/huge.mp4', bytes: null, headers: null, hasAudio: true }
        }
      }
    })

    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/someone/status/444' })

    expect(media.map((item) => item.kind)).toEqual(['image'])
    const [video] = env.download.mock.calls
    expect(video?.[2]).toBe(16_000_000)
    expect(env.download.mock.calls[1]?.[2]).toBe(8_000_000)
    expect(JSON.parse(jobRuns(env.storage)[0]!.counts)).toEqual({ links: 1, images: 1, videos: 0, failed: 3 })
  })

  it('reads up to 3 post links, skips YouTube, and sends a link again only after 10 minutes', async () => {
    const posts = Object.fromEntries(
      ['1', '2', '3', '4'].map((id) => [`x:${id}`, { photoCount: 1, photoUrls: [`https://img.example/${id}.jpg`] }])
    )
    const env = setup({ posts })
    const text = [
      'https://youtu.be/abc_123',
      ...['1', '2', '3', '4'].map((id) => `https://x.com/someone/status/${id}`),
      'https://x.com/someone/status/1'
    ].join(' ')

    expect(await env.autofetch.fetch({ chat: env.waId, text })).toHaveLength(3)
    expect(env.lookups).toEqual(['x:1', 'x:2', 'x:3'])

    expect(await env.autofetch.fetch({ chat: env.waId, text: 'again https://x.com/someone/status/1' })).toEqual([])
    expect(env.lookups).toHaveLength(3)

    env.advance(10 * 60_000 + 1)
    expect(await env.autofetch.fetch({ chat: env.waId, text: 'again https://x.com/someone/status/1' })).toHaveLength(1)
  })

  it('does nothing when the switch is off', async () => {
    const env = setup({
      on: false,
      posts: { 'x:1': { photoCount: 1, photoUrls: ['https://img.example/1.jpg'] } }
    })

    expect(await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/someone/status/1' })).toEqual([])
    expect(env.viewer.lookup).not.toHaveBeenCalled()
    expect(jobRuns(env.storage)).toEqual([])
  })

  it('sends files in an active opt-in DM, and not when off or muted', async () => {
    const posts = { 'x:1': { photoCount: 1, photoUrls: ['https://img.example/1.jpg'] } }
    const env = setup({ type: 'dm', posts })

    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/someone/status/1' })
    expect(media).toHaveLength(1)
    expect(media[0]?.kind).toBe('image')

    const off = setup({ type: 'dm', on: false, posts })
    expect(await off.autofetch.fetch({ chat: off.waId, text: 'https://x.com/someone/status/1' })).toEqual([])
    expect(off.viewer.lookup).not.toHaveBeenCalled()
    expect(jobRuns(off.storage)).toEqual([])

    setSetting(env.storage, {
      level: 'chat',
      scope: env.chat.chatId,
      key: 'muted',
      value: { by: 'someone', at: '2026-11-18T07:00:00.000Z' },
      actor: 'test'
    })
    expect(await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/someone/status/1' })).toEqual([])
  })

  it('does nothing in a muted group, a pending chat or an unknown chat', async () => {
    const env = setup({ posts: { 'x:1': { photoCount: 1, photoUrls: ['https://img.example/1.jpg'] } } })
    setSetting(env.storage, {
      level: 'chat',
      scope: env.chat.chatId,
      key: 'muted',
      value: { by: 'someone', at: '2026-11-18T07:00:00.000Z' },
      actor: 'test'
    })
    const pending = ensureChat(env.storage, { waId: '123456789012@g.us', type: 'group' })
    setSetting(env.storage, {
      level: 'chat',
      scope: pending.chatId,
      key: 'features.autofetch',
      value: true,
      actor: 'test'
    })

    for (const chat of [env.waId, pending.waId, '1234567890123@g.us']) {
      expect(await env.autofetch.fetch({ chat, text: 'https://x.com/someone/status/1' })).toEqual([])
    }
    expect(env.viewer.lookup).not.toHaveBeenCalled()
  })

  it('sends nothing for a post it cannot read, and records it', async () => {
    const env = setup()

    expect(await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/someone/status/9' })).toEqual([])
    expect(jobRuns(env.storage)).toEqual([
      {
        chat_id: env.chat.chatId,
        outcome: 'nothing',
        counts: JSON.stringify({ links: 1, images: 0, videos: 0, failed: 0 })
      }
    ])
    expect(existsSync(join(env.dataDir, 'cache', 'autofetch'))).toBe(false)
  })

  it('records the known duration band of a video without a deliverable attachment', async () => {
    const env = setup({
      posts: {
        'threads:DFixtur3abc': {
          durationSec: 45,
          videoCount: 1,
          video: { url: 'https://video.example/clip.mp4', bytes: null, headers: null, hasAudio: null },
          attachments: []
        }
      }
    })
    await env.autofetch.fetch({
      chat: env.waId,
      text: 'https://www.threads.com/@example/post/DFixtur3abc'
    })
    expect(env.storage.read((db) => db.prepare('SELECT video_duration_band FROM social_lookup').pluck().all())).toEqual(
      ['le_60']
    )
    expect(env.downloads).toEqual([])
  })

  it('enables both photos and video autofetch operations for Bluesky and Threads', () => {
    for (const platform of ['bluesky', 'threads'] as const) {
      expect(groupOperations(platform)).toEqual(['photos', 'video'])
      expect(groupOperations(platform, undefined, undefined, false)).toEqual(['photos', 'video'])
      expect(socialCapabilities(false)['features.autofetch'].find((entry) => entry.id === platform)).toEqual({
        id: platform,
        name: platform === 'bluesky' ? 'Bluesky' : 'Threads',
        operations: ['photos', 'video']
      })
    }
  })

  it('selects and downloads native video attachments from Bluesky and Threads readers', async () => {
    const did = 'did:plc:exampleauthortwo'
    const cid = 'bafkreifhuv36ji7vcq3tmdjltceyrfaat6vdccn2pklxf7j7dgsobdlgbm'
    const blueskyPost = {
      thread: {
        post: {
          uri: `at://${did}/app.bsky.feed.post/3mk4lzkrnk22d`,
          author: { did, handle: 'example_video.test', displayName: 'Example Person' },
          record: {
            createdAt: '2026-04-22T23:00:21.312Z',
            text: 'Bluesky video post',
            embed: {
              $type: 'app.bsky.embed.video',
              video: { $type: 'blob', ref: { $link: cid }, mimeType: 'video/mp4', size: 956983 }
            }
          },
          embed: {
            $type: 'app.bsky.embed.video#view',
            cid,
            thumbnail: 'https://cdn.bsky.app/video-cover'
          }
        }
      }
    }
    const threadsHtml = readFileSync(new URL('../fixtures/social/threads-post.html', import.meta.url), 'utf8')
    const pdsBlobUrl = `https://8.8.8.8/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`
    const threadsClipUrl = 'https://instagram.fkul4-3.fna.fbcdn.net/o1/v/fixture-clip.mp4'

    const viewer = new SocialPostViewer(
      { timeoutMs: 2000, cacheTtlMs: 0, maxCacheEntries: 4, maxTextChars: 1500, ytDlpPath: 'yt-dlp' },
      {
        lookup: async () => ['8.8.8.8'],
        fetcher: async (input) => {
          const url = String(input)
          if (url.startsWith('https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread')) {
            return Response.json(blueskyPost)
          }
          if (url === `https://plc.directory/${did}`) {
            return Response.json({
              service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://8.8.8.8/' }]
            })
          }
          if (url === 'https://www.threads.com/@poster_one/post/DFixtur3abc') {
            return new Response(threadsHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
          }
          return new Response(null, { status: 404 })
        }
      }
    )

    const env = setup()
    const lookupSpy = vi.spyOn(viewer, 'lookup')
    const autofetch = createAutofetch({
      ...env.options,
      viewer,
      download: async (url, signal, maxBytes) => {
        if (url === pdsBlobUrl) {
          env.downloads.push(url)
          return { data: testMediaBytes('mp4', url), contentType: 'video/mp4' }
        }
        return env.download(url, signal, maxBytes)
      },
      probeDuration: async () => 12
    })

    const blueskyMedia = await autofetch.fetch({
      chat: env.waId,
      text: `https://bsky.app/profile/${did}/post/3mk4lzkrnk22d`
    })
    expect(blueskyMedia.media.map((item) => item.kind)).toEqual(['video'])
    expect(env.downloads).toEqual([pdsBlobUrl])
    expect(await lookupSpy.mock.results[0]?.value).toMatchObject({
      status: 'found',
      post: {
        attachments: [
          {
            kind: 'video',
            owner: `bluesky:${did}:3mk4lzkrnk22d`,
            durationSec: null,
            video: { url: pdsBlobUrl, bytes: 956983, headers: null, hasAudio: null }
          }
        ]
      }
    })

    env.downloads.length = 0
    const threadsMedia = await autofetch.fetch({
      chat: env.waId,
      text: 'https://www.threads.com/@poster_one/post/DFixtur3abc'
    })
    expect(threadsMedia.media.map((item) => item.kind)).toEqual(['video', 'image', 'image'])
    expect(env.downloads[0]).toBe(threadsClipUrl)
    expect(await lookupSpy.mock.results[1]?.value).toMatchObject({
      status: 'found',
      post: {
        attachments: expect.arrayContaining([
          {
            kind: 'video',
            owner: 'threads:DFixtur3abc',
            durationSec: null,
            video: { url: threadsClipUrl, bytes: null, headers: null, hasAudio: true }
          }
        ])
      }
    })
  })

  it('downloads an X video and photo past 10 s within the 25 s asset timeout budget', async () => {
    vi.useFakeTimers()
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms)
      return controller.signal
    })
    try {
      const videoUrl = 'https://video.example/slow-x.mp4'
      const photoUrl = 'https://img.example/slow-x.jpg'
      const env = setup()
      env.viewer.lookup.mockImplementation(async (target) => ({
        status: 'found',
        post: parseFxTwitterResponse(
          {
            tweet: {
              id: target.id,
              media: {
                photos: [{ type: 'photo', url: photoUrl }],
                videos: [{ type: 'video', format: 'video/mp4', url: videoUrl, duration: 15 }]
              }
            }
          },
          target,
          1000
        )
      }))
      env.download.mockImplementation(
        (url: string, signal: AbortSignal) =>
          new Promise((resolve, reject) => {
            env.downloads.push(url)
            const timer = setTimeout(() => {
              resolve(
                url === videoUrl
                  ? { data: testMediaBytes('mp4', url), contentType: 'video/mp4' }
                  : { data: testMediaBytes('jpg', url), contentType: 'image/jpeg' }
              )
            }, 11_000)
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer)
                reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
              },
              { once: true }
            )
          })
      )

      const fetching = env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/someone/status/777' })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(11_000)
      const media = await fetching

      expect(timeoutSpy).toHaveBeenCalledWith(25_000)
      expect(media.map((item) => item.kind)).toEqual(['video', 'image'])
      expect(
        env.storage.read((db) => db.prepare('SELECT eligible_files, downloaded_files FROM social_lookup').get())
      ).toEqual({ eligible_files: 2, downloaded_files: 2 })
    } finally {
      timeoutSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('downloads a large verified TikTok mirror video in byte ranges with the mirror time limit', async () => {
    const tiktok = 'https://www.tiktok.com/@example/video/1234567890'
    const video = {
      url: 'https://v16m.tiktokcdn-us.com/clip.mp4',
      bytes: 9_000_000,
      headers: null,
      hasAudio: true,
      mirror: 'tiktok' as const
    }
    const env = setup({
      mirrors: { tiktok: 'read_and_group' },
      posts: { 'tiktok:1234567890': { video, durationSec: 42 } }
    })
    await env.autofetch.fetch({ chat: env.waId, text: tiktok })
    expect(env.download).toHaveBeenCalledWith(video.url, expect.any(AbortSignal), expect.any(Number), null, 9_000_000)
  })

  it('takes the photos of the post a Threads share link resolves to, and reserves it', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target: SocialPostTarget) => {
      env.lookups.push(target.lookupKey)
      const resolved = parseOfficialSocialPostUrl('https://www.threads.com/@poster_one/post/DFixtur3abc')!
      return { status: 'found', post: post(resolved, { photoUrls: ['https://img.example/a.jpg'] }) }
    })
    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://www.threads.com/share/BShare12x' })
    expect(media.map((item) => item.kind)).toEqual(['image'])
    await env.autofetch.fetch({ chat: env.waId, text: 'https://www.threads.com/@poster_one/post/DFixtur3abc' })
    expect(env.lookups).toHaveLength(1)
  })

  it('delivers one image of the photo a Facebook share resolves to', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target: SocialPostTarget) => {
      env.lookups.push(target.lookupKey)
      const photo = parseOfficialSocialPostUrl('https://www.facebook.com/photo/?fbid=1000000000000001')!
      return { status: 'found', post: post(photo, { photoUrls: ['https://img.example/a.jpg'] }) }
    })
    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://www.facebook.com/share/p/1FrDwJtBqj/' })
    expect(media.map((item) => item.kind)).toEqual(['image'])
    expect(env.downloads).toEqual(['https://img.example/a.jpg'])
  })

  it('takes nothing from a lookup whose canonical address is itself a share link', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target: SocialPostTarget) => {
      env.lookups.push(target.lookupKey)
      const share = parseOfficialSocialPostUrl('https://www.threads.com/share/BOther123')!
      return { status: 'found', post: post(share, { photoUrls: ['https://img.example/a.jpg'] }) }
    })
    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://www.threads.com/share/BShare12x' })
    expect(media).toEqual([])
    expect(env.storage.read((db) => db.prepare('SELECT count(*) FROM autofetch_repeat').pluck().get())).toBe(1)
  })

  it('reserves nothing for a direct link whose lookup names another post', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target: SocialPostTarget) => {
      env.lookups.push(target.lookupKey)
      const other = parseOfficialSocialPostUrl('https://x.com/other/status/2')!
      return { status: 'found', post: post(other, { attachments: [] }) }
    })
    await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/example/status/1' })
    await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/other/status/2' })
    expect(env.lookups).toEqual(['x:1', 'x:2'])
  })

  it('reserves the canonical post of a share link even when it has no media to send', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target: SocialPostTarget) => {
      env.lookups.push(target.lookupKey)
      const canonical = parseOfficialSocialPostUrl('https://www.reddit.com/r/example/comments/abc123/sample/')!
      return { status: 'found', post: post(canonical, { attachments: [] }) }
    })
    const scoped = createAutofetch({
      ...env.options,
      mirrors: { reddit: 'read_and_group', redditGroupChatIds: [env.chat.chatId] }
    })
    await scoped.fetch({ chat: env.waId, text: 'https://www.reddit.com/r/example/s/Fixture2/' })
    await scoped.fetch({ chat: env.waId, text: 'https://www.reddit.com/r/example/comments/abc123/sample/' })
    expect(env.lookups).toHaveLength(1)
    await scoped.fetch({ chat: env.waId, text: 'https://www.reddit.com/r/example/s/Fixture3/' })
    expect(
      env.storage.read((db) => db.prepare('SELECT outcome, reason FROM social_lookup ORDER BY rowid').all())
    ).toEqual([
      { outcome: 'readable', reason: 'no_media' },
      { outcome: 'skipped', reason: 'repeat' },
      { outcome: 'skipped', reason: 'repeat' }
    ])
  })

  it('fetches the verified Facebook video through the canonical post URL', async () => {
    const link = 'https://fbmirror.test/example_page/videos/12345678901234567'
    const failed = setup()
    expect(await failed.autofetch.fetch({ chat: failed.waId, text: link })).toEqual([])
    expect(failed.lookups).toEqual(['facebook:12345678901234567'])
    expect(failed.viewer.lookup).toHaveBeenCalledWith(
      expect.objectContaining({ canonicalUrl: 'https://www.facebook.com/example_page/videos/12345678901234567/' }),
      expect.anything(),
      expect.any(Function)
    )

    const found = setup({
      posts: {
        'facebook:12345678901234567': {
          video: { url: 'https://video.example/clip.mp4', bytes: null, headers: null, hasAudio: null }
        }
      }
    })
    const media = await found.autofetch.fetch({ chat: found.waId, text: link })
    expect(media.map((item) => item.kind)).toEqual(['video'])
    expect(found.downloads).toEqual(['https://video.example/clip.mp4'])
  })

  it('reports a link on an unknown host by platform and hostname only, to the logger it was given', async () => {
    const env = setup()
    await env.autofetch.fetch({ chat: env.waId, text: 'see https://ddinstagram.test/p/AbCdEfGhIjK?igsh=secret' })
    const reports = env.logged
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry['event'] === 'social.unknown_host')
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ module: 'autofetch', platform: 'instagram', hostname: 'ddinstagram.test' })
    expect(env.logged.join('\n')).not.toContain('AbCdEfGhIjK')
    expect(env.logged.join('\n')).not.toContain('secret')
  })
})

describe('chat flags for autofetch', () => {
  it('declares autofetch for an active group with the switch on, and not while it is muted', () => {
    const env = setup()
    expect(buildChatFlags(env.storage).chats[GROUP]).toEqual({ autofetch: true })

    setSetting(env.storage, {
      level: 'chat',
      scope: env.chat.chatId,
      key: 'muted',
      value: { by: 'someone', at: '2026-11-18T07:00:00.000Z' },
      actor: 'test'
    })
    expect(buildChatFlags(env.storage).chats[GROUP]).toBeUndefined()
  })

  it('declares autofetch for an active opt-in DM, and not when off or muted', () => {
    const env = setup({ type: 'dm' })
    expect(buildChatFlags(env.storage).chats[DM]).toEqual({ autofetch: true })

    const off = setup({ type: 'dm', on: false })
    expect(buildChatFlags(off.storage).chats[DM]).toBeUndefined()

    setSetting(env.storage, {
      level: 'chat',
      scope: env.chat.chatId,
      key: 'muted',
      value: { by: 'someone', at: '2026-11-18T07:00:00.000Z' },
      actor: 'test'
    })
    expect(buildChatFlags(env.storage).chats[DM]).toBeUndefined()
  })
})

describe('POST /v1/aira/autofetch', () => {
  const servers: { close: () => void }[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
  })

  async function serve(options: {
    ready?: boolean
    autofetch?: Autofetch
    storage?: Storage
    now?: () => Date
    fetch?: (input: { chat: string; text: string }) => Promise<AutofetchMedia[]>
  }) {
    const storage = options.storage ?? tmpStorage()
    const server = createGatewayServer({
      turns: {} as TurnService,
      storage,
      logger: createLogger({ level: 'error', module: 'test', sink: () => {} }),
      redactor: createRedactor(),
      ready: () => options.ready ?? true,
      now: options.now,
      autofetch: options.autofetch ?? {
        claim: () => false,
        complete: () => false,
        abandon: () => {},
        fetch: async (input) => ({ media: (await options.fetch?.(input)) ?? [] })
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/aira/autofetch`
    return (body: unknown, action = '') =>
      fetch(url + action, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body)
      })
  }

  it('answers the media the core found for the chat and text', async () => {
    const fetchMedia = vi.fn(async () => [{ kind: 'image' as const, path: '/host/a.jpg' }])
    const post = await serve({ fetch: fetchMedia })

    const response = await post({ chat: GROUP, text: 'https://x.com/someone/status/1' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ media: [{ kind: 'image', path: '/host/a.jpg' }] })
    expect(fetchMedia).toHaveBeenCalledWith({ chat: GROUP, text: 'https://x.com/someone/status/1' })
  })

  it('counts only claimed adapter confirmations and exports telemetry without receipt keys', async () => {
    const env = setup({ posts: { 'x:1': { photoUrls: ['https://img.example/a.jpg', 'https://img.example/b.jpg'] } } })
    const post = await serve({
      autofetch: { ...env.autofetch, fetch: env.autofetch.batch },
      storage: env.storage,
      now: env.now
    })
    const batch = (await (
      await post({ chat: env.waId, text: 'https://x.com/example/status/1?secret=token' })
    ).json()) as {
      deliveryKey: string
      media: AutofetchMedia[]
    }
    const key = batch.deliveryKey
    const delivery = () => env.storage.read((db) => db.prepare('SELECT slots, outcomes FROM autofetch_delivery').get())
    const send = async (action: string, body: object) => (await post(body, action)).json()
    expect(batch.media).toHaveLength(2)
    expect(delivery()).toEqual({ slots: '["image","image"]', outcomes: null })
    expect(await send('/complete', { key, outcomes: [true, true] })).toEqual({ accepted: false })
    expect(await send('/claim', { key })).toEqual({ accepted: true })
    expect(await send('/claim', { key })).toEqual({ accepted: false })
    expect(await send('/complete', { key, outcomes: [true] })).toEqual({ accepted: false })
    const paths = batch.media.map((item) => join(env.options.cacheDir, basename(item.path)))
    expect(paths.every((path) => existsSync(path))).toBe(true)
    expect(await send('/complete', { key, outcomes: [true, false] })).toEqual({ accepted: true })
    expect(await send('/complete', { key, outcomes: [true, true] })).toEqual({ accepted: false })
    expect(paths.some((path) => existsSync(path))).toBe(false)
    expect(delivery()).toEqual({ slots: '["image","image"]', outcomes: '[true,false]' })
    expect(
      env.storage.read((db) => db.prepare('SELECT eligible_files, downloaded_files FROM social_lookup').get())
    ).toEqual({ eligible_files: 2, downloaded_files: 2 })

    const archived: Record<string, unknown> = {}
    const pruned = pruneRecords(
      env.storage,
      { retentionDays: 1, diagnosticsHours: 72, windowDays: 7 },
      {
        now: () => new Date('2026-12-01T00:00:00Z'),
        beforeDelete: (table, rows) => {
          archived[table] = rows
        }
      }
    )
    expect(Object.keys(archived)).toEqual(['social_lookup', 'autofetch_delivery', 'job_run'])
    expect(pruned.counts).toMatchObject({ social_lookup: 1, autofetch_delivery: 1 })
    expect(JSON.stringify(archived)).not.toMatch(/http|secret|token|digest|expires_at|example/)
    expect(delivery()).toBeUndefined()
  })

  it.each([
    ['not JSON', 'nope'],
    ['no chat', { text: 'x' }],
    ['a text that is not a string', { chat: GROUP, text: 1 }],
    ['a body over 64 KiB', { chat: GROUP, text: 'a'.repeat(70_000) }]
  ])('refuses %s with 400', async (_name, body) => {
    const post = await serve({})
    expect((await post(body)).status).toBe(400)
  })

  it('closes the connection on a body over 1 MiB without reading it all', async () => {
    const post = await serve({})
    await expect(post({ chat: GROUP, text: 'a'.repeat(1_100_000) })).rejects.toThrow()
  })

  it('answers 503 while the core is not ready', async () => {
    const post = await serve({ ready: false })
    expect((await post({ chat: GROUP, text: '' })).status).toBe(503)
  })

  it('answers an empty list when the work fails', async () => {
    const post = await serve({
      fetch: async () => {
        throw new Error('boom')
      }
    })
    const response = await post({ chat: GROUP, text: 'https://x.com/someone/status/1' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ media: [] })
  })
})

it('caches the bounded compressed MP4 and keeps gateway delivery pending', async () => {
  const clipUrl = 'https://video.example/oversized.mp4'
  const output = testMediaBytes('mp4', clipUrl)
  const input = Buffer.alloc(16_000_001)
  output.copy(input)
  const compressVideo = vi.fn<NonNullable<AutofetchOptions['compressVideo']>>(async () => output)
  const env = setup({
    posts: { 'x:1': { video: { url: clipUrl, bytes: input.length, headers: null, hasAudio: false } } },
    compressVideo
  })
  env.download.mockResolvedValueOnce({ data: input, contentType: 'video/mp4' })
  const result = await env.autofetch.batch({ chat: env.waId, text: 'https://x.com/example/status/1' })
  expect(env.download).toHaveBeenCalledWith(clipUrl, expect.any(AbortSignal), 48_000_000, null)
  expect(compressVideo).toHaveBeenCalledTimes(1)
  const args = compressVideo.mock.calls[0]!
  expect(args[0] === input).toBe(true)
  expect(args.slice(1)).toEqual([16_000_000, 300, expect.any(AbortSignal)])
  expect(result.deliveryKey).toBeTruthy()
  expect(result.media).toHaveLength(1)
  const delivered = result.media[0]!
  expect(delivered.kind).toBe('video')
  expect(delivered.path.startsWith('/host/aira/data/cache/autofetch/')).toBe(true)
  expect(delivered.path).not.toContain('..')
  expect(readFileSync(join(env.dataDir, 'cache', 'autofetch', basename(delivered.path)))).toEqual(output)
  expect(env.storage.read((db) => db.prepare('SELECT downloaded_files FROM social_lookup').get())).toEqual({
    downloaded_files: 1
  })
  expect(env.storage.read((db) => db.prepare('SELECT outcomes FROM autofetch_delivery').get())).toEqual({
    outcomes: null
  })
})

it('skips a disabled platform before lookup and preserves its repeat eligibility', async () => {
  const env = setup({
    posts: {
      'x:1': { photoUrls: ['https://img.example/x.jpg'] },
      'bluesky:a:abc123': { photoUrls: ['https://img.example/b.jpg'] }
    }
  })
  const settings = { level: 'chat' as const, scope: env.chat.chatId, key: 'autofetch.platforms.x', actor: 'test' }
  setSetting(env.storage, { ...settings, value: false })
  const xUrl = 'https://x.com/demo/status/1'
  await env.autofetch.fetch({ chat: env.waId, text: xUrl + ' https://bsky.app/profile/a/post/abc123' })
  expect(env.lookups).toEqual(['bluesky:a:abc123'])
  expect(env.downloads).toEqual(['https://img.example/b.jpg'])
  expect(
    env.storage.read((db) =>
      db.prepare('SELECT platform,outcome,reason,attempts FROM social_lookup ORDER BY ordinal').all()
    )[0]
  ).toEqual({ platform: 'x', outcome: 'skipped', reason: 'platform_disabled', attempts: '[]' })
  setSetting(env.storage, { ...settings, value: true })
  await env.autofetch.fetch({ chat: env.waId, text: xUrl })
  expect(env.lookups.at(-1)).toBe('x:1')
})

it('skips a disabled platform share before lookup and preserves slots and repeat eligibility', async () => {
  const ids = [1, 2, 3]
  const photos = ids.map((id) => 'https://img.example/' + id + '.jpg')
  const env = setup({ posts: Object.fromEntries(ids.map((id, i) => ['x:' + id, { photoUrls: [photos[i]!] }])) })
  setSetting(env.storage, {
    level: 'type',
    scope: 'group',
    key: 'autofetch.platforms.threads',
    value: false,
    actor: 'test'
  })
  const media = await env.autofetch.fetch({
    chat: env.waId,
    text: [
      'https://www.threads.com/share/BShare12x',
      'https://youtu.be/dQw4w9WgXcQ',
      ...ids.map((id) => 'https://x.com/someone/status/' + id)
    ].join(' ')
  })
  expect(media).toHaveLength(3)
  expect(env.lookups).toEqual(['x:1', 'x:2', 'x:3'])
  expect(env.downloads).toEqual(photos)
  expect(
    env.storage.read((db) =>
      db.prepare('SELECT platform,outcome,reason,attempts FROM social_lookup ORDER BY ordinal').all()
    )[0]
  ).toEqual({ platform: 'threads', outcome: 'skipped', reason: 'platform_disabled', attempts: '[]' })
  await env.autofetch.fetch({ chat: env.waId, text: 'https://www.threads.com/share/BShare12x' })
  expect(env.lookups).toEqual(['x:1', 'x:2', 'x:3'])
  expect(env.storage.read((db) => db.prepare('SELECT count(*) FROM autofetch_repeat').pluck().get())).toBe(3)
})

describe('delivery file lifetime', () => {
  const photo = { photoUrls: ['https://img.example/a.jpg'] }
  const textFor = (id: number) => 'https://x.com/example/status/' + id
  it('isolates identical files in concurrent deliveries', async () => {
    const env = setup({ posts: { 'x:1': photo, 'x:2': photo } })
    const [first, second] = await Promise.all(
      [1, 2].map((id) => env.autofetch.batch({ chat: env.waId, text: textFor(id) }))
    )
    const pathFor = (item: AutofetchMedia) => join(env.options.cacheDir, basename(item.path))
    const firstPath = pathFor(first!.media[0]!)
    const secondPath = pathFor(second!.media[0]!)
    expect(firstPath).not.toBe(secondPath)
    expect(readFileSync(firstPath)).toEqual(readFileSync(secondPath))
    expect(env.autofetch.claim(first!.deliveryKey!)).toBe(true)
    expect(env.autofetch.complete(first!.deliveryKey!, [true])).toBe(true)
    expect(existsSync(firstPath)).toBe(false)
    expect(existsSync(secondPath)).toBe(true)
    expect(existsSync(join(env.dataDir, 'files'))).toBe(false)
  })

  it('removes files at ten minutes while idle', async () => {
    vi.useFakeTimers()
    try {
      const env = setup({ posts: { 'x:1': photo } })
      const batch = await env.autofetch.batch({ chat: env.waId, text: textFor(1) })
      const path = join(env.options.cacheDir, basename(batch.media[0]!.path))
      env.advance(599999)
      await vi.advanceTimersByTimeAsync(599999)
      expect(existsSync(path)).toBe(true)
      env.advance(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(existsSync(path)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('removes outstanding and legacy files on startup', async () => {
    const env = setup({ posts: { 'x:1': photo } })
    const batch = await env.autofetch.batch({ chat: env.waId, text: textFor(1) })
    expect(batch.media).toHaveLength(1)
    writeFileSync(join(env.options.cacheDir, 'ab'.repeat(32) + '.jpg'), Buffer.from('legacy'))
    const restarted = env.restart()
    expect(readdirSync(env.options.cacheDir)).toEqual([])
    expect(restarted.claim(batch.deliveryKey!)).toBe(false)
  })
})

describe('autofetch video duration and compression', () => {
  const runFfmpeg = promisify(execFile)
  async function makeClip(seconds: number): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'aira-clip-'))
    try {
      const out = join(dir, 'clip.mp4')
      await runFfmpeg('ffmpeg', [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=size=16x16:rate=1:duration=' + seconds,
        '-c:v',
        'mpeg4',
        out
      ])
      return await readFile(out)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  function videoPost(target: SocialPostTarget, duration: number | undefined, url: string): SocialPost {
    return parseFxTwitterResponse(
      {
        tweet: {
          id: target.id,
          media: { videos: [{ type: 'video', format: 'video/mp4', url, duration }] }
        }
      },
      target,
      1000
    )
  }

  it('sends a 300s native video and skips 300.1s before downloading', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target: SocialPostTarget) => ({
      status: 'found',
      post: videoPost(target, target.id === '180' ? 300 : 300.1, `https://video.example/clip-${target.id}.mp4`)
    }))
    const media = await env.autofetch.fetch({
      chat: env.waId,
      text: 'https://x.com/demo/status/180 https://x.com/demo/status/181'
    })

    expect(media).toHaveLength(1)
    expect(media[0]?.kind).toBe('video')
    expect(env.downloads).toEqual(['https://video.example/clip-180.mp4'])
    expect(
      env.storage.read((db) =>
        db.prepare('SELECT video_duration_band FROM social_lookup ORDER BY ordinal').pluck().all()
      )
    ).toEqual(['gt_180', 'gt_180'])
    expect(
      env.storage.read((db) => db.prepare('SELECT reason FROM social_lookup ORDER BY ordinal').pluck().all())
    ).toEqual([null, 'too_long'])
    expect(
      env.storage.read((db) =>
        db.prepare("SELECT json_extract(counts, '$.failed') FROM job_run WHERE kind = 'autofetch'").pluck().get()
      )
    ).toBe(0)
  })

  it('sends an unknown-duration video once a real probe succeeds', async () => {
    const clip = await makeClip(1)
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target: SocialPostTarget) => ({
      status: 'found',
      post: videoPost(target, undefined, 'https://video.example/unknown.mp4')
    }))
    env.download.mockImplementation(async (url: string, _signal: AbortSignal, _maxBytes: number) => {
      env.downloads.push(url)
      return { data: clip, contentType: 'video/mp4' }
    })
    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/demo/status/7' })

    expect(env.downloads).toEqual(['https://video.example/unknown.mp4'])
    expect(media).toHaveLength(1)
    expect(media[0]?.kind).toBe('video')
    expect(env.storage.read((db) => db.prepare('SELECT video_duration_band FROM social_lookup').pluck().all())).toEqual(
      ['le_60']
    )
    expect(env.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').pluck().all())).toEqual([null])
  })

  it('rejects unprobeable bytes as unknown_duration', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target: SocialPostTarget) => ({
      status: 'found',
      post: videoPost(target, undefined, 'https://video.example/broken.mp4')
    }))
    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/demo/status/8' })

    expect(env.downloads).toEqual(['https://video.example/broken.mp4'])
    expect(media).toEqual([])
    expect(env.storage.read((db) => db.prepare('SELECT video_duration_band FROM social_lookup').pluck().all())).toEqual(
      ['unknown']
    )
    expect(env.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').pluck().all())).toEqual([
      'unknown_duration'
    ])
  })

  it('measures a long unknown-duration video after download and keeps its sibling photos', async () => {
    const clip = await makeClip(305)
    const env = setup()
    const photoA = 'https://img.example/kept-a.jpg'
    const photoB = 'https://img.example/kept-b.jpg'
    const videoUrl = 'https://video.example/long-unknown.mp4'
    env.viewer.lookup.mockImplementation(async (target: SocialPostTarget) => ({
      status: 'found',
      post: parseFxTwitterResponse(
        {
          tweet: {
            id: target.id,
            media: {
              photos: [
                { type: 'photo', url: photoA },
                { type: 'photo', url: photoB }
              ],
              videos: [{ type: 'video', format: 'video/mp4', url: videoUrl }]
            }
          }
        },
        target,
        1000
      )
    }))
    env.download.mockImplementation(async (url: string, _signal: AbortSignal, _maxBytes: number) => {
      env.downloads.push(url)
      if (url === videoUrl) return { data: clip, contentType: 'video/mp4' }
      return { data: testMediaBytes('jpg', url), contentType: 'image/jpeg' }
    })
    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/demo/status/9' })

    expect(media.map((item) => item.kind)).toEqual(['image', 'image'])
    expect(env.downloads).toContain(videoUrl)
    expect(env.storage.read((db) => db.prepare('SELECT video_duration_band FROM social_lookup').pluck().all())).toEqual(
      ['gt_180']
    )
    expect(env.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').pluck().all())).toEqual(['too_long'])
  }, 120_000)

  it('attempts compression only once for an oversized video and keeps sibling photos on failure', async () => {
    const videoUrl = 'https://video.example/oversized.mp4'
    const photoA = 'https://img.example/kept-a.jpg'
    const photoB = 'https://img.example/kept-b.jpg'
    const compressVideo = vi.fn<NonNullable<AutofetchOptions['compressVideo']>>(async () => undefined)
    const env = setup({
      posts: {
        'x:1': {
          photoCount: 2,
          photoUrls: [photoA, photoB],
          video: { url: videoUrl, bytes: null, headers: null, hasAudio: true }
        }
      },
      compressVideo
    })
    const head = testMediaBytes('mp4', videoUrl)
    const big = Buffer.concat([head, Buffer.alloc(16_000_001 - head.length)])
    env.download.mockImplementation(async (url: string, _signal: AbortSignal, _maxBytes: number) => {
      env.downloads.push(url)
      if (url === videoUrl) return { data: big, contentType: 'video/mp4' }
      return { data: testMediaBytes('jpg', url), contentType: 'image/jpeg' }
    })
    const media = await env.autofetch.fetch({ chat: env.waId, text: 'https://x.com/example/status/1' })

    expect(env.download.mock.calls[0]?.[2]).toBe(48_000_000)
    expect(compressVideo).toHaveBeenCalledTimes(1)
    expect(media.map((item) => item.kind)).toEqual(['image', 'image'])
    expect(env.storage.read((db) => db.prepare('SELECT video_duration_band FROM social_lookup').pluck().all())).toEqual(
      ['le_60']
    )
    expect(env.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').pluck().all())).toEqual([
      'compression_failed'
    ])
  })
})

describe('mirror read_and_group in DMs', () => {
  it('fetches mirror media in an opted-in DM while keeping redditGroupChatIds scoping', async () => {
    const env = setup({
      type: 'dm',
      posts: {
        'tiktok:1234567890': {
          video: { url: 'https://v16m.tiktokcdn.com/clip.mp4', bytes: null, headers: null, hasAudio: true },
          durationSec: 42
        },
        'reddit:abc123': { photoUrls: ['https://img.example/a.jpg'] }
      }
    })
    const scoped = createAutofetch({
      ...env.options,
      mirrors: { tiktok: 'read_and_group', reddit: 'read_and_group', redditGroupChatIds: [env.chat.chatId] }
    })
    const batch = await scoped.fetch({
      chat: env.waId,
      text: 'https://www.tiktok.com/@example/video/1234567890 https://www.reddit.com/r/example/comments/abc123/a_post/'
    })
    expect(batch.media.map((item) => item.kind)).toEqual(['video', 'image'])
    expect(env.lookups).toEqual(['tiktok:1234567890', 'reddit:abc123'])
    expect(env.downloads).toEqual(['https://v16m.tiktokcdn.com/clip.mp4', 'https://img.example/a.jpg'])

    const excludedEnv = setup({
      type: 'dm',
      posts: {
        'tiktok:9999999999': {
          video: { url: 'https://v16m.tiktokcdn.com/other.mp4', bytes: null, headers: null, hasAudio: true },
          durationSec: 18
        },
        'reddit:xyz789': { photoUrls: ['https://img.example/b.jpg'] }
      }
    })
    const excludedReddit = createAutofetch({
      ...excludedEnv.options,
      mirrors: { tiktok: 'read_and_group', reddit: 'read_and_group', redditGroupChatIds: ['c_000000000000'] }
    })
    const partial = await excludedReddit.fetch({
      chat: excludedEnv.waId,
      text: 'https://www.tiktok.com/@example/video/9999999999 https://www.reddit.com/r/example/comments/xyz789/another_post/'
    })
    expect(partial.media.map((item) => item.kind)).toEqual(['video'])
    expect(excludedEnv.lookups).toEqual(['tiktok:9999999999'])
    expect(
      excludedEnv.storage.read((db) =>
        db.prepare('SELECT platform, outcome, reason FROM social_lookup ORDER BY ordinal').all()
      )
    ).toEqual([
      { platform: 'tiktok', outcome: 'readable', reason: null },
      { platform: 'reddit', outcome: 'skipped', reason: 'platform_excluded' }
    ])
  })
})

it('refuses invalid or oversized input before starting a duration probe', async () => {
  const dir = tmpDir('aira-probe-command-')
  const calls = join(dir, 'calls')
  const executable = join(dir, 'ffprobe')
  writeFileSync(
    executable,
    `#!/bin/sh\nprintf x >> "$AIRA_PROBE_CALLS"\nprintf '{"format":{"duration":"1"},"streams":[{"codec_type":"video","width":2,"height":2}]}'\n`,
    { mode: 0o755 }
  )
  vi.stubEnv('PATH', dir + ':' + process.env.PATH)
  vi.stubEnv('AIRA_PROBE_CALLS', calls)
  try {
    const signal = new AbortController().signal
    const mp4 = testMediaBytes('mp4', 'probe')
    const oversized = Buffer.alloc(48_000_001)
    mp4.copy(oversized)
    expect(await probeVideoDuration(mp4, signal)).toBe(1)
    expect(await probeVideoDuration(oversized, signal)).toBeUndefined()
    expect(await probeVideoDuration(Buffer.from('non-MP4'), signal)).toBeUndefined()
    expect(readFileSync(calls, 'utf8')).toBe('x')
  } finally {
    vi.unstubAllEnvs()
  }
})

describe('transient failures and download reasons (ADR-0212)', () => {
  const xUrl = 'https://x.com/demo/status/1'

  it('releases the repeat reservation after a timeout, so a resend looks up again', async () => {
    const env = setup()
    env.viewer.lookup.mockResolvedValueOnce({ status: 'failed', platform: 'x', reason: 'timeout' })
    await env.autofetch.fetch({ chat: env.waId, text: xUrl })
    await env.autofetch.fetch({ chat: env.waId, text: xUrl })
    expect(env.viewer.lookup).toHaveBeenCalledTimes(2)
  })

  it('keeps the reservation after a permanent failure', async () => {
    const env = setup()
    await env.autofetch.fetch({ chat: env.waId, text: xUrl })
    await env.autofetch.fetch({ chat: env.waId, text: xUrl })
    expect(env.lookups).toEqual(['x:1'])
    expect(
      env.storage.read((db) => db.prepare('SELECT reason FROM social_lookup ORDER BY rowid').all()).at(-1)
    ).toEqual({ reason: 'repeat' })
  })

  it.each([
    ['https://img.example/huge.jpg', 'download_failed'],
    ['https://img.example/page.jpg', 'wrong_type']
  ])('records why %s was not saved', async (url, reason) => {
    const env = setup({ posts: { 'x:1': { photoUrls: [url] } } })
    expect(await env.autofetch.fetch({ chat: env.waId, text: xUrl })).toEqual([])
    expect(env.storage.read((db) => db.prepare('SELECT outcome, reason FROM social_lookup').get())).toEqual({
      outcome: 'readable',
      reason
    })
  })

  it('records a repost as its own empty post reason', async () => {
    const env = setup({
      posts: { 'x:1': { repost: true, photoUrls: ['https://img.example/a.jpg'], attachments: [] } }
    })
    await env.autofetch.fetch({ chat: env.waId, text: xUrl })
    expect(env.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').get())).toEqual({
      reason: 'repost'
    })
  })

  it('records a bot check as a refusal', async () => {
    const env = setup()
    env.viewer.lookup.mockResolvedValueOnce({ status: 'failed', platform: 'x', reason: 'bot_check' })
    await env.autofetch.fetch({ chat: env.waId, text: xUrl })
    expect(env.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').get())).toEqual({
      reason: 'access_refused'
    })
  })

  it('records specific empty post reasons and gated traces', async () => {
    const ownerEnv = setup({
      posts: { 'x:1': { attachments: [{ kind: 'image', owner: 'x:999', url: 'https://img.example/a.jpg' }] } }
    })
    await ownerEnv.autofetch.fetch({ chat: ownerEnv.waId, text: xUrl })
    expect(ownerEnv.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').get())).toEqual({
      reason: 'owner_mismatch'
    })

    const opExcludedEnv = setup()
    const tiktokTarget = parseOfficialSocialPostUrl('https://www.tiktok.com/@example_user/video/1234567890')!
    opExcludedEnv.viewer.lookup.mockResolvedValueOnce({
      status: 'found',
      post: post(tiktokTarget, {
        attachments: [{ kind: 'image', owner: 'tiktok:1234567890', url: 'https://img.example/a.jpg' }]
      })
    })
    await createAutofetch({ ...opExcludedEnv.options, mirrors: { tiktok: 'read_and_group' } }).fetch({
      chat: opExcludedEnv.waId,
      text: tiktokTarget.canonicalUrl
    })
    expect(
      opExcludedEnv.storage.read((db) =>
        db.prepare('SELECT reason FROM social_lookup ORDER BY rowid DESC LIMIT 1').get()
      )
    ).toEqual({ reason: 'operation_excluded' })

    const previewEnv = setup({ posts: { 'x:1': { imageUrl: 'https://img.example/a.jpg', attachments: [] } } })
    await previewEnv.autofetch.fetch({ chat: previewEnv.waId, text: xUrl })
    expect(previewEnv.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').get())).toEqual({
      reason: 'preview_only'
    })

    const emptyEnv = setup({ posts: { 'x:1': { attachments: [] } } })
    await emptyEnv.autofetch.fetch({ chat: emptyEnv.waId, text: xUrl })
    expect(emptyEnv.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').get())).toEqual({
      reason: 'no_media'
    })

    const gatedEnv = setup()
    gatedEnv.viewer.lookup.mockImplementationOnce(async (target, _signal, observe) => {
      observe?.({ reason: 'gated', attempts: [{ readerId: 'instagram.page', ok: true, reason: 'gated', ms: 5 }] })
      return { status: 'found', post: post(target, { attachments: [] }), missing: ['media'] }
    })
    await gatedEnv.autofetch.fetch({ chat: gatedEnv.waId, text: xUrl })
    expect(gatedEnv.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').get())).toEqual({
      reason: 'gated'
    })

    const cacheEnv = setup()
    cacheEnv.viewer.lookup.mockImplementationOnce(async (target, _signal, observe) => {
      observe?.({ reason: 'cache_hit', attempts: [] })
      return {
        status: 'found',
        post: post(target, { photoUrls: ['https://img.example/a.jpg'] })
      }
    })
    await cacheEnv.autofetch.fetch({ chat: cacheEnv.waId, text: xUrl })
    expect(cacheEnv.storage.read((db) => db.prepare('SELECT reason FROM social_lookup').get())).toEqual({
      reason: 'cache_hit'
    })
  })

  it('records unrecognised_link and link_limit audit rows without reserving repeat locks or calling the viewer', async () => {
    const auditOnly = setup()
    expect(await auditOnly.autofetch.fetch({ chat: auditOnly.waId, text: 'https://x.com/example_user' })).toEqual([])
    expect(auditOnly.viewer.lookup).not.toHaveBeenCalled()
    expect(auditOnly.storage.read((db) => db.prepare('SELECT outcome FROM job_run').get())).toEqual({
      outcome: 'nothing'
    })
    expect(
      auditOnly.storage.read((db) =>
        db.prepare('SELECT platform, input_form, outcome, reason FROM social_lookup').all()
      )
    ).toEqual([{ platform: 'x', input_form: 'direct', outcome: 'skipped', reason: 'unrecognised_link' }])

    const limitEnv = setup()
    const text = [
      'https://x.com/u/status/1',
      'https://x.com/u/status/2',
      'https://x.com/u/status/3',
      'https://x.com/u/status/4',
      'https://www.instagram.com/explore/tags/test/'
    ].join(' ')
    await limitEnv.autofetch.fetch({ chat: limitEnv.waId, text })
    expect(limitEnv.lookups).toEqual(['x:1', 'x:2', 'x:3'])
    expect(
      limitEnv.storage.read((db) =>
        db.prepare('SELECT platform, outcome, reason FROM social_lookup ORDER BY ordinal').all()
      )
    ).toEqual([
      { platform: 'x', outcome: 'failed', reason: 'not_found' },
      { platform: 'x', outcome: 'failed', reason: 'not_found' },
      { platform: 'x', outcome: 'failed', reason: 'not_found' },
      { platform: 'x', outcome: 'skipped', reason: 'link_limit' },
      { platform: 'instagram', outcome: 'skipped', reason: 'unrecognised_link' }
    ])
    await limitEnv.autofetch.fetch({ chat: limitEnv.waId, text: 'https://x.com/u/status/4' })
    expect(limitEnv.lookups).toEqual(['x:1', 'x:2', 'x:3', 'x:4'])
  })

  it('names the resolved link type and leads from the job to its notice turn, sent or not', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target, _signal, observe) => {
      // A share the reader resolved to a photo.
      observe?.({ attempts: [], ...(target.needsRedirect ? { linkType: 'photo' as const } : {}) })
      return { status: 'failed', platform: target.platform, reason: 'unrecognised_layout' }
    })
    // The notice turn takes the inbound row, whether or not it gives text.
    const notice = vi.fn(async (request: { mid: string }) => {
      env.storage.tx((db) => {
        db.prepare(
          `INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at, ended_at)
           VALUES (?, ?, 'fixture', 'reply', 'delivered', 'done', '2026-11-18', '2026-11-18')`
        ).run(`turn-${request.mid}`, env.chat.chatId)
        db.prepare(
          `INSERT INTO inbound_message (chat_id, mid, sender_id, state, turn_id, received_at, closed_at)
           VALUES (?, ?, 'fixture', 'answered', ?, '2026-11-18', '2026-11-18')`
        ).run(env.chat.chatId, noticeMid(request.mid), `turn-${request.mid}`)
      })
      return request.mid === 'm-1' ? 'sorry' : null
    })
    const fetcher = createAutofetch({ ...env.options, notice })
    const ask = (text: string, mid: string) => fetcher.fetch({ chat: env.waId, text, mid, addressed: false })
    await ask('https://www.facebook.com/share/p/AbC123/', 'm-1')
    env.advance(3 * 60_000)
    await ask('https://www.instagram.com/reel/AbCdEfGhIjK/', 'm-2')

    expect(
      env.storage.read((db) =>
        db
          .prepare(
            `SELECT link_type, turn_id, reason FROM social_lookup JOIN job_run ON job_run.id = job_run_id ORDER BY job_run_id`
          )
          .all()
      )
    ).toEqual([
      { link_type: 'photo', turn_id: 'turn-m-1', reason: 'unrecognised_layout' },
      { link_type: 'short', turn_id: 'turn-m-2', reason: 'unrecognised_layout' }
    ])
  })

  it('asks for a failure notice only for an unaddressed group link that sent nothing, once per window', async () => {
    const env = setup({ posts: { 'x:9': { photoUrls: ['https://img.example/a.jpg'] }, 'x:8': { attachments: [] } } })
    const notice = vi.fn(async (request: { causes: string[] }) => `Sorry, ${request.causes.join(' ')}`)
    const fetcher = createAutofetch({ ...env.options, notice })
    const ask = (text: string, extra: { mid?: string; addressed?: boolean }) =>
      fetcher.fetch({ chat: env.waId, text, ...extra })

    // A broken link in a message that did not address AIRA: one notice with the plain cause.
    const first = await ask('https://x.com/u/status/1', { mid: 'm-1', addressed: false })
    expect(first.notice).toBe('Sorry, The post looks deleted, private or the link is broken.')
    expect(notice).toHaveBeenCalledWith({
      chatWaId: env.waId,
      mid: 'm-1',
      text: 'https://x.com/u/status/1',
      causes: ['The post looks deleted, private or the link is broken.'],
      // The job's own 60 s deadline, from its start on the test clock.
      deadlineAt: Date.parse('2026-11-18T08:01:00Z')
    })

    // Within 2 minutes a second failure stays silent.
    env.advance(60_000)
    expect((await ask('https://x.com/u/status/2', { mid: 'm-2', addressed: false })).notice).toBeUndefined()
    env.advance(61_000)
    // Addressed, or with no gate decision: the reply explains it, so no notice.
    expect((await ask('https://x.com/u/status/3', { mid: 'm-3', addressed: true })).notice).toBeUndefined()
    expect((await ask('https://x.com/u/status/4', { mid: 'm-4' })).notice).toBeUndefined()
    // A link that sent a file, or a text-only post, stays silent.
    expect((await ask('https://x.com/u/status/9', { mid: 'm-9', addressed: false })).notice).toBeUndefined()
    expect((await ask('https://x.com/u/status/8', { mid: 'm-8', addressed: false })).notice).toBeUndefined()
    expect(notice).toHaveBeenCalledTimes(1)

    // A notice that throws is omitted and the batch still answers.
    notice.mockRejectedValueOnce(new Error('model down'))
    expect(await ask('https://x.com/u/status/5', { mid: 'm-5', addressed: false })).toEqual({ media: [] })
  })

  it("shows a read post's line in its notice, capped, and no line for a failed lookup", async () => {
    const env = setup()
    const caption = `Line one about the MRT ${'x'.repeat(600)}`
    env.viewer.lookup.mockImplementation(async (target, _signal, observe) => {
      if (target.lookupKey === 'x:2') return { status: 'failed', platform: target.platform, reason: 'http_404' }
      observe?.({ reason: 'gated', attempts: [{ readerId: 'instagram.page', ok: true, reason: 'gated', ms: 5 }] })
      return {
        status: 'found',
        post: post(target, { authorName: 'Daily News', text: caption, attachments: [] }),
        missing: ['media']
      }
    })
    const notice = vi.fn(async (_request: { causes: string[]; posts?: string[] }) => 'explained')
    const fetcher = createAutofetch({ ...env.options, notice })
    await fetcher.fetch({
      chat: env.waId,
      text: 'https://x.com/u/status/1 https://x.com/u/status/2',
      mid: 'p-1',
      addressed: false
    })
    const request = notice.mock.calls[0]![0]
    expect(request.causes).toHaveLength(2)
    expect(request.posts).toHaveLength(1)
    expect(request.posts![0]).toContain('@poster_one (Daily News)')
    expect(request.posts![0]).toContain('"Line one about the MRT x')
    expect(request.posts![0]).not.toContain('x'.repeat(500))
  })

  it('chooses the cause from the raw failure reason', async () => {
    const env = setup()
    env.viewer.lookup.mockImplementation(async (target) => ({
      status: 'failed',
      platform: target.platform,
      reason: target.lookupKey === 'x:1' ? 'http_429' : 'http_410'
    }))
    const notice = vi.fn(async (_request: { causes: string[] }) => 'ok')
    const fetcher = createAutofetch({ ...env.options, notice })
    await fetcher.fetch({ chat: env.waId, text: 'https://x.com/u/status/1', mid: 'r-1', addressed: false })
    env.advance(3 * 60_000)
    await fetcher.fetch({ chat: env.waId, text: 'https://x.com/u/status/2', mid: 'r-2', addressed: false })
    expect(notice.mock.calls.map(([request]) => request.causes)).toEqual([
      ['The platform did not answer in time. Sharing it again in a minute may work.'],
      ['The post looks deleted, private or the link is broken.']
    ])
  })

  it('asks for no notice in a direct chat', async () => {
    const env = setup({ type: 'dm' })
    const notice = vi.fn(async () => 'never')
    const fetcher = createAutofetch({ ...env.options, notice })
    const batch = await fetcher.fetch({
      chat: env.waId,
      text: 'https://x.com/u/status/1',
      mid: 'd-1',
      addressed: false
    })
    expect(batch.notice).toBeUndefined()
    expect(notice).not.toHaveBeenCalled()
  })

  it('explains to a DM or an addressed message only what its reply cannot see', async () => {
    const GONE = 'The post looks deleted, private or the link is broken.'
    const PREVIEW = 'Only a preview was visible, not the post’s own photos or video.'
    for (const type of ['dm', 'group'] as const) {
      const env = setup({ type, posts: { 'x:2': { imageUrl: 'https://img.example/a.jpg', attachments: [] } } })
      const notice = vi.fn(async (_request: { causes: string[] }) => 'explained')
      const fetcher = createAutofetch({ ...env.options, notice })
      // The first link's failed lookup is explained by the reply itself.
      const first = await fetcher.fetch({
        chat: env.waId,
        text: 'https://x.com/u/status/1',
        mid: `${type}-1`,
        addressed: true
      })
      expect(first.notice).toBeUndefined()
      expect(notice).not.toHaveBeenCalled()
      // A post that showed only a preview, and a failed second link, are invisible to that reply.
      env.advance(3 * 60_000)
      const second = await fetcher.fetch({
        chat: env.waId,
        text: 'https://x.com/u/status/2 https://x.com/u/status/3',
        mid: `${type}-2`,
        addressed: true
      })
      expect(second.notice).toBe('explained')
      expect(notice.mock.calls.at(-1)?.[0].causes).toEqual([PREVIEW, GONE])
    }
  })

  it("counts the link a reply reads under the chat's read switches", async () => {
    const GONE = 'The post looks deleted, private or the link is broken.'
    const env = setup({ type: 'dm' })
    // X reads are off for this chat, so the reply reads the Instagram link and explains its failure itself.
    setSetting(env.storage, {
      level: 'chat',
      scope: env.chat.chatId,
      key: 'social.platforms.x',
      value: false,
      actor: 'test'
    })
    env.viewer.lookup.mockImplementation(async (target) => {
      env.lookups.push(target.lookupKey)
      return { status: 'failed', platform: target.platform, reason: target.platform === 'x' ? 'http_404' : 'gated' }
    })
    const notice = vi.fn(async (_request: { causes: string[] }) => 'explained')
    const fetcher = createAutofetch({ ...env.options, notice })
    const batch = await fetcher.fetch({
      chat: env.waId,
      text: 'https://x.com/u/status/1 https://www.instagram.com/p/AbCdEf/',
      mid: 'sw-1',
      addressed: true
    })
    expect(batch.notice).toBe('explained')
    // Only the X link's cause: the reply never reads it, and it already names the Instagram one.
    expect(notice.mock.calls).toHaveLength(1)
    expect(notice.mock.calls[0]?.[0].causes).toEqual([GONE])
    expect(env.lookups).toEqual(['x:1', 'instagram:AbCdEf'])
  })

  it('stops waiting for a notice at the job deadline, so the media still goes out', async () => {
    const env = setup({ posts: { 'x:9': { photoUrls: ['https://img.example/a.jpg'] } } })
    env.viewer.lookup.mockImplementation(async (target) => {
      // Almost the whole 60 s job passes on the test clock before the lookups answer.
      env.advance(29_950)
      return target.lookupKey === 'x:9'
        ? { status: 'found', post: post(target, { photoUrls: ['https://img.example/a.jpg'] }) }
        : { status: 'failed', platform: target.platform, reason: 'gated' }
    })
    const notice = vi.fn(() => new Promise<string | null>(() => {}))
    const fetcher = createAutofetch({ ...env.options, notice })
    const started = Date.now()
    const batch = await fetcher.fetch({
      chat: env.waId,
      text: 'https://x.com/u/status/9 https://x.com/u/status/8',
      mid: 'q-1',
      addressed: false
    })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(batch.media).toHaveLength(1)
    expect(batch.notice).toBeUndefined()
    expect(env.logged.some((line) => line.includes('autofetch.notice_skipped'))).toBe(true)
  })
})
