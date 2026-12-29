import { describe, expect, it, vi } from 'vitest'
import { createTregSearch, createTregWebSearch } from '../../src/tools/treg.js'

const signal = new AbortController().signal
const start = Date.UTC(2026, 0, 1)
const web = () => Response.json({ output: { results: [{ title: 'Museum', url: 'https://example.test/art' }] } })

describe('Treg cooldown', () => {
  it.each([401, 402, 403, 429])('pauses only the affected route and instance on HTTP %i', async (status) => {
    let time = start
    const options = { now: () => time }
    const fetcher = vi
      .fn(async () => Response.json({ posts: [] }))
      .mockResolvedValueOnce(new Response('private', { status }))
    const search = createTregSearch('token', fetcher, options)
    await expect(search('x', 'museum', signal)).rejects.toThrow('social search unavailable')
    await expect(search('reddit', 'museum', signal)).resolves.toEqual([])
    await expect(createTregSearch('token', fetcher, options)('x', 'museum', signal)).resolves.toEqual([])
    time += 59_999
    await expect(search('x', 'art', signal)).rejects.toThrow('social search unavailable')
    expect(fetcher).toHaveBeenCalledTimes(3)
    time++
    await expect(search('x', 'art', signal)).resolves.toEqual([])
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it.each([
    { header: '1', seconds: 10 },
    { header: '90', seconds: 90 },
    { header: new Date(start + 120_000).toUTCString(), seconds: 120 },
    { header: '7200', seconds: 3600 }
  ])('resumes web after $seconds seconds with Retry-After $header', async ({ header, seconds }) => {
    let time = start
    const fetcher = vi
      .fn(async () => web())
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': header } }))
    const search = createTregWebSearch('token', fetcher, { now: () => time, cooldownSeconds: 10 })
    await expect(search('museum', signal)).rejects.toThrow()
    time += seconds * 1000 - 1
    await expect(search('museum', signal)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(1)
    time++
    await expect(search('museum', signal)).resolves.toHaveLength(1)
  })

  it('counts transport, malformed JSON and invalid social output, resetting on empty posts', async () => {
    const fetcher = vi
      .fn(async () => Response.json({ posts: 'private' }))
      .mockRejectedValueOnce(new Error('private'))
      .mockResolvedValueOnce(new Response('private'))
      .mockResolvedValueOnce(Response.json({ output: { posts: [] } }))
      .mockRejectedValueOnce(new Error('private'))
      .mockResolvedValueOnce(new Response('private'))
    const search = createTregSearch('token', fetcher, { now: () => start })
    const call = () => search('x', 'museum', signal)
    await expect(call()).rejects.toThrow('social search unavailable')
    await expect(call()).rejects.toThrow('social search unavailable')
    await expect(call()).resolves.toEqual([])
    for (let i = 0; i < 4; i++) await expect(call()).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(6)
  })

  it('resets on both empty and usable web arrays while empty web still throws', async () => {
    const bad = () => Response.json({ output: {} })
    const fetcher = vi
      .fn(async () => bad())
      .mockResolvedValueOnce(bad())
      .mockResolvedValueOnce(bad())
      .mockResolvedValueOnce(Response.json({ output: { results: [] } }))
      .mockResolvedValueOnce(bad())
      .mockResolvedValueOnce(bad())
      .mockResolvedValueOnce(web())
    const search = createTregWebSearch('token', fetcher, { now: () => start })
    const call = () => search('museum', signal)
    for (let i = 0; i < 5; i++) await expect(call()).rejects.toThrow('web search unavailable')
    await expect(call()).resolves.toHaveLength(1)
    for (let i = 0; i < 4; i++) await expect(call()).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(9)
  })

  it('ignores cancellation and rejected queries between provider failures', async () => {
    const controller = new AbortController()
    const failed = () => new Response(null, { status: 503 })
    const fetcher = vi
      .fn(async () => failed())
      .mockResolvedValueOnce(failed())
      .mockResolvedValueOnce(failed())
      .mockImplementationOnce(async () => {
        controller.abort()
        throw controller.signal.reason
      })
    const search = createTregWebSearch('token', fetcher, { now: () => start })
    await expect(search('museum', signal)).rejects.toThrow()
    await expect(search('museum', signal)).rejects.toThrow()
    await expect(search('museum @cafe', signal)).rejects.toThrow('public keywords only')
    await expect(search('museum', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(search('museum', signal)).rejects.toThrow()
    await expect(search('museum', signal)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(4)
  })
})
