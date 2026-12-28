import { describe, expect, it } from 'vitest'
import { createTregSearch } from '../../src/tools/treg.js'

const video = {
  goto: 'av',
  uri: 'bilibili://video/12345?foo=bar',
  param: '12345',
  av: { title: 'Cool <em>video</em>', cover: 'https://example.org/cover' }
}

function search(videos: unknown[]) {
  const provider = createTregSearch('test-token', async () => Response.json({ output: { videos } }))
  return provider('bilibili', 'video', new AbortController().signal)
}

describe('Treg Bilibili video search', () => {
  it('rebuilds the official link and cleans the nested title', async () => {
    await expect(search([{ ...video, title: 'Outer title' }])).resolves.toEqual([
      { url: 'https://www.bilibili.com/video/av12345', snippet: 'Cool video' }
    ])
  })

  it('keeps large IDs exact without a query', async () => {
    const param = '9007199254740993'
    await expect(search([{ ...video, param, uri: 'bilibili://video/' + param }])).resolves.toEqual([
      { url: 'https://www.bilibili.com/video/av9007199254740993', snippet: 'Cool video' }
    ])
  })

  it.each([
    { param: '54321' },
    { param: 12345 },
    { uri: 'https://video/12345' },
    { goto: 'article' },
    { uri: 'bilibili://video/' },
    { uri: 'bilibili://video/abc', param: 'abc' },
    { uri: 'bilibili://video/12345/extra' },
    { uri: 'bilibili://video/0', param: '0' },
    { uri: 'bilibili://video/123456789012345678901', param: '123456789012345678901' },
    { av: null },
    { av: [] }
  ])('rejects an invalid video row with %j', async (override) => {
    await expect(search([{ ...video, ...override }])).rejects.toThrow('no usable social links')
  })

  it('prefers existing web links and bvids with their original titles', async () => {
    const url = 'https://www.bilibili.com/video/av42'
    const videos = [
      { ...video, url, title: 'Web' },
      { ...video, bvid: 'BV1abc234567', title: 'BV' }
    ]
    await expect(search(videos)).resolves.toEqual([
      { url, snippet: 'Web' },
      { url: 'https://www.bilibili.com/video/BV1abc234567', snippet: 'BV' }
    ])
  })
})
