import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseSocialPostUrl } from '../../src/social/urls.js'
import { SocialPostViewer } from '../../src/social/viewer.js'

const seed = 'x-580-v1'
const id = '580'
const target = parseSocialPostUrl(`https://x.com/fixture_580/status/${id}`)!
const primary = `https://api.fxtwitter.com/status/${id}`
const fallback = `https://api.vxtwitter.com/Twitter/status/${id}`
const author = { screen_name: 'fixture_580' }
const cold = { ms: 3900, body: { tweet: { id, author, text: seed } } }
const found = { status: 'found', post: { platform: 'x', id, text: seed } }
const timeout = { status: 'failed', platform: 'x', reason: 'timeout' }
const success = { readerId: 'x.fxtwitter', ok: true, ms: 3900 }
const refused = { ms: 100, status: 403 }

type Reply = { ms: number; body?: unknown; status?: number } | 'stall'

function fixture(replies: Reply[], timeoutMs = 12_000) {
  const urls: string[] = []
  const aborted: number[] = []
  const start = Date.now()
  const viewer = new SocialPostViewer(
    { timeoutMs, maxTextChars: 1500, cacheTtlMs: 60_000, maxCacheEntries: 2, ytDlpPath: 'unused' },
    {
      lookup: async () => ['8.8.8.8'],
      warn: vi.fn(),
      fetcher: async (input, init) => {
        const reply = replies[urls.length]
        urls.push(String(input))
        const signal = init?.signal
        if (!reply || !signal) throw new Error('Unexpected fetch or missing reader signal')
        return new Promise<Response>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | undefined
          const abort = () => {
            aborted.push(Date.now() - start)
            clearTimeout(timer)
            reject(signal.reason)
          }
          signal.addEventListener('abort', abort, { once: true })
          if (reply === 'stall') return
          timer = setTimeout(() => {
            signal.removeEventListener('abort', abort)
            resolve(Response.json(reply.body ?? {}, { status: reply.status ?? 200 }))
          }, reply.ms)
        })
      }
    }
  )
  return { viewer, urls, aborted }
}

describe('X reader timing (#580)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    try {
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('accepts a cold 3900 ms response and caches the matching post', async () => {
    const { viewer, urls } = fixture([cold])
    const observe = vi.fn()
    const lookup = viewer.lookup(target, undefined, observe)
    await vi.advanceTimersByTimeAsync(3900)
    expect(await lookup).toMatchObject(found)
    expect(observe).toHaveBeenCalledWith({ linkType: 'post', attempts: [success] })
    expect(await viewer.lookup(target, undefined, observe)).toMatchObject(found)
    expect(observe).toHaveBeenLastCalledWith({ linkType: 'post', reason: 'cache_hit', attempts: [] })
    expect(urls).toEqual([primary])
  })

  it.each([
    { total: 12_000, limit: 5000 },
    { total: 4500, limit: 3000 }
  ])('aborts a stall at $limit ms and leaves vxTwitter time within $total ms', async ({ total, limit }) => {
    const { viewer, urls, aborted } = fixture(
      ['stall', { ms: 1400, body: { tweetID: id, user_screen_name: 'fixture_580', text: seed } }],
      total
    )
    const observe = vi.fn()
    const lookup = viewer.lookup(target, undefined, observe)
    await vi.advanceTimersByTimeAsync(limit - 1)
    expect(urls).toEqual([primary])
    expect(aborted).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(aborted).toEqual([limit])
    expect(urls).toEqual([primary, fallback])
    await vi.advanceTimersByTimeAsync(1400)
    expect(await lookup).toMatchObject(found)
    expect(observe).toHaveBeenCalledWith({
      linkType: 'post',
      attempts: [
        { readerId: 'x.fxtwitter', ok: false, reason: 'timeout', ms: limit },
        { readerId: 'x.vxtwitter', ok: true, ms: 1400 }
      ]
    })
  })

  it('reports both a timeout and a vxTwitter refusal, then retries fresh', async () => {
    const { viewer, urls } = fixture(['stall', refused, cold])
    const observe = vi.fn()
    const lookup = viewer.lookup(target, undefined, observe)
    await vi.advanceTimersByTimeAsync(5100)
    expect(await lookup).toMatchObject(timeout)
    expect(observe).toHaveBeenCalledWith({
      linkType: 'post',
      attempts: [
        { readerId: 'x.fxtwitter', ok: false, reason: 'timeout', ms: 5000 },
        { readerId: 'x.vxtwitter', ok: false, reason: 'http_403', ms: 100 }
      ]
    })
    const retry = viewer.lookup(target, undefined, observe)
    await vi.advanceTimersByTimeAsync(3900)
    expect(await retry).toMatchObject(found)
    expect(observe).toHaveBeenLastCalledWith({ linkType: 'post', attempts: [success] })
    expect(urls).toEqual([primary, fallback, primary])
  })

  it('ends by the lookup deadline when both readers stall', async () => {
    const { viewer, aborted } = fixture(['stall', 'stall'])
    const observe = vi.fn()
    const lookup = viewer.lookup(target, undefined, observe)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(await lookup).toMatchObject(timeout)
    expect(aborted).toEqual([5000, 10_000])
    expect(observe).toHaveBeenCalledWith({
      linkType: 'post',
      attempts: [
        { readerId: 'x.fxtwitter', ok: false, reason: 'timeout', ms: 5000 },
        { readerId: 'x.vxtwitter', ok: false, reason: 'timeout', ms: 5000 }
      ]
    })
  })

  it('reports explicit refusals without waiting for either timeout', async () => {
    const { viewer, urls, aborted } = fixture([refused, refused])
    const observe = vi.fn()
    const lookup = viewer.lookup(target, undefined, observe)
    await vi.advanceTimersByTimeAsync(200)
    expect(await lookup).toMatchObject({ status: 'failed', reason: 'http_403' })
    expect(observe).toHaveBeenCalledWith({
      linkType: 'post',
      attempts: [
        { readerId: 'x.fxtwitter', ok: false, reason: 'http_403', ms: 100 },
        { readerId: 'x.vxtwitter', ok: false, reason: 'http_403', ms: 100 }
      ]
    })
    expect(urls).toEqual([primary, fallback])
    expect(aborted).toEqual([])
  })

  it('shares one cold lookup and its diagnostics across concurrent callers', async () => {
    const { viewer, urls } = fixture([cold])
    const observe = vi.fn()
    const read = () => viewer.lookup(target, undefined, observe)
    const results = Promise.all([read(), read()])
    await vi.advanceTimersByTimeAsync(3900)
    expect(await results).toMatchObject([found, found])
    const seen = [{ linkType: 'post', attempts: [success] }]
    expect(observe.mock.calls).toEqual([seen, seen])
    expect(urls).toEqual([primary])
  })

  it('lets a short caller leave without aborting the remaining caller', async () => {
    const { viewer, urls, aborted } = fixture([cold])
    const short = new AbortController()
    const first = viewer.lookup(target, short.signal)
    const second = viewer.lookup(target)
    await vi.advanceTimersByTimeAsync(500)
    short.abort()
    expect(await first).toMatchObject(timeout)
    await vi.advanceTimersByTimeAsync(3400)
    expect(await second).toMatchObject(found)
    expect(aborted).toEqual([])
    expect(urls).toEqual([primary])
  })

  it('aborts the active fetch when the last caller leaves and skips fallback', async () => {
    const { viewer, urls, aborted } = fixture(['stall'])
    const caller = new AbortController()
    const lookup = viewer.lookup(target, caller.signal)
    await vi.advanceTimersByTimeAsync(500)
    caller.abort()
    expect(await lookup).toMatchObject(timeout)
    await vi.advanceTimersByTimeAsync(0)
    expect(aborted).toEqual([500])
    expect(urls).toEqual([primary])
  })

  it('keeps the default 2500 ms HTTP timeout for Bluesky', async () => {
    const { viewer, aborted } = fixture(['stall'])
    const bluesky = parseSocialPostUrl('https://bsky.app/profile/did:plc:abcdef123/post/abc123')!
    const observe = vi.fn()
    const lookup = viewer.lookup(bluesky, undefined, observe)
    await vi.advanceTimersByTimeAsync(2500)
    expect(aborted).toEqual([2500])
    expect(await lookup).toMatchObject({ status: 'failed', platform: 'bluesky', reason: 'timeout' })
    expect(observe).toHaveBeenCalledWith({
      linkType: 'post',
      attempts: [{ readerId: 'bluesky.api', ok: false, reason: 'timeout', ms: 2500 }]
    })
  })
})
