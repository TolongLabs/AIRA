import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseYtDlpMetadata } from '../../src/social/parsers.js'
import { parseSocialPostUrl, type SocialPostTarget } from '../../src/social/urls.js'
import { createSocialPostViewer } from '../../src/social/viewer.js'
import {
  buildYtDlpArgs,
  isYtDlpAvailable,
  MAX_YTDLP_STDOUT_BYTES,
  runYtDlp,
  YOUTUBE_FIELDS
} from '../../src/social/yt-dlp.js'

const tempDirs: string[] = []

async function fakeBinary(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aira-yt-dlp-test-'))
  tempDirs.push(dir)
  const path = join(dir, 'fake-yt-dlp')
  await writeFile(path, `#!${process.execPath}\n${source}\n`)
  await chmod(path, 0o755)
  return path
}

const target: SocialPostTarget = {
  platform: 'youtube',
  id: 'abc_123',
  lookupKey: 'youtube:abc_123',
  canonicalUrl: 'https://www.youtube.com/watch?v=abc_123',
  extractorUrl: 'https://www.youtube.com/watch?v=abc_123'
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('yt-dlp metadata runner', () => {
  it('checks availability with a fake binary and reports a missing path', async () => {
    const binary = await fakeBinary('process.exit(0)')
    expect(await isYtDlpAvailable(binary)).toBe(true)
    expect(await isYtDlpAvailable(join(binary, 'missing'))).toBe(false)
    expect(await runYtDlp(join(binary, 'missing'), target.extractorUrl, 1000)).toEqual({ reason: 'spawn_error' })
    expect(await runYtDlp(join(tempDirs[0]!, 'absent'), target.extractorUrl, 1000)).toEqual({
      reason: 'binary_missing'
    })
  })

  it('isolates configuration and temporary files in a disposable home directory', async () => {
    const binary = await fakeBinary(`require('node:fs').writeSync(1, JSON.stringify({
      home: process.env.HOME, cwd: process.cwd(), cache: process.env.XDG_CACHE_HOME,
      config: process.env.XDG_CONFIG_HOME, temp: process.env.TMPDIR, names: Object.keys(process.env)
    }))`)
    const result = await runYtDlp(binary, target.extractorUrl, 1000)
    expect(result).toHaveProperty('metadata')
    if (!('metadata' in result)) throw new Error('expected metadata')
    const data = result.metadata as {
      home: string
      cwd: string
      cache: string
      config: string
      temp: string
      names: string[]
    }
    expect(data.home).toContain('aira-social-')
    expect(data).toMatchObject({ cwd: data.home, cache: data.home, config: data.home, temp: data.home })
    expect(data.names.sort()).toEqual(['HOME', 'PATH', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME'].sort())
    const { access } = await import('node:fs/promises')
    await expect(access(data.home)).rejects.toThrow()
  })
  it('uses only the pinned metadata arguments and canonical URL', () => {
    expect(buildYtDlpArgs('https://www.youtube.com/watch?v=abc_123', 6000)).toEqual([
      '--ignore-config',
      '--no-plugin-dirs',
      '--no-cache-dir',
      '--no-playlist',
      '--no-warnings',
      '--socket-timeout',
      '6',
      '--retries',
      '0',
      '--extractor-retries',
      '0',
      '--js-runtimes',
      'node',
      '--dump-json',
      '--skip-download',
      'https://www.youtube.com/watch?v=abc_123'
    ])
  })

  it('parses one JSON record from a fake binary', async () => {
    const binary = await fakeBinary("require('node:fs').writeSync(1, JSON.stringify({title:'sample'}))")

    await expect(runYtDlp(binary, target.extractorUrl, 1000)).resolves.toEqual({ metadata: { title: 'sample' } })
  })

  it('kills a timed out child', async () => {
    const binary = await fakeBinary("setTimeout(() => require('node:fs').writeSync(1, '{}'), 5000)")

    await expect(runYtDlp(binary, target.extractorUrl, 50)).resolves.toEqual({ reason: 'timeout' })
  })

  it('kills a child that exceeds the 8 MiB stdout cap', async () => {
    expect(MAX_YTDLP_STDOUT_BYTES).toBe(8 * 1024 * 1024)
    const binary = await fakeBinary("require('node:fs').writeSync(1, 'x'.repeat(8 * 1024 * 1024 + 1))")

    await expect(runYtDlp(binary, target.extractorUrl, 1000)).resolves.toEqual({ reason: 'output_too_large' })
  })

  it('returns a bounded failure for a non-zero exit', async () => {
    const binary = await fakeBinary("process.stderr.write('private URL detail'); process.exit(4)")

    await expect(runYtDlp(binary, target.extractorUrl, 1000)).resolves.toEqual({ reason: 'exit_4' })
  })

  it('keeps signed format URLs out of normalized metadata', () => {
    const post = parseYtDlpMetadata(
      {
        title: 'Video title',
        description: 'Description',
        uploader: 'Creator',
        upload_date: '20261006',
        duration: 12,
        thumbnail: 'https://i.ytimg.com/vi/abc_123/hqdefault.jpg',
        formats: [{ url: 'https://media.example/signed?token=secret' }]
      },
      target,
      1500
    )

    expect(JSON.stringify(post)).not.toContain('signed')
    expect(JSON.stringify(post)).not.toContain('token=secret')
    expect(post.text).toBe('Video title — Description')
  })
})

describe('buildYtDlpArgs extra arguments', () => {
  it('inserts extra arguments just before the URL and leaves the default call unchanged', () => {
    const plain = buildYtDlpArgs('https://www.instagram.com/p/abc/', 6000)
    const withComments = buildYtDlpArgs('https://www.instagram.com/p/abc/', 6000, ['--write-comments'])

    expect(withComments).toEqual([...plain.slice(0, -1), '--write-comments', 'https://www.instagram.com/p/abc/'])
  })
})

describe('selected YouTube fields', () => {
  const url = target.extractorUrl

  it('prints only the fields AIRA reads in place of the full output', () => {
    const args = buildYtDlpArgs(url, 6000, [], YOUTUBE_FIELDS)
    expect(args.slice(-4)).toEqual(['--print', YOUTUBE_FIELDS, '--skip-download', url])
    expect(args).not.toContain('--dump-json')
    expect(YOUTUBE_FIELDS).not.toContain('captions')
  })

  it('keeps the 8 MiB cap on selected output', async () => {
    const binary = await fakeBinary("require('node:fs').writeSync(1, 'x'.repeat(8 * 1024 * 1024 + 1))")

    await expect(runYtDlp(binary, url, 1000, [], YOUTUBE_FIELDS)).resolves.toEqual({ reason: 'output_too_large' })
  })

  it.each([
    ['https://youtu.be/abcdefghijk', [[], YOUTUBE_FIELDS]],
    ['https://www.facebook.com/reel/1234567890', []],
    ['https://www.bilibili.com/video/BV1xx411c7mD', []],
    ['https://www.tiktok.com/@poster_one/video/1234567890', []],
    ['https://www.instagram.com/p/DPost00001/', []],
    ['https://www.reddit.com/comments/abc123/', []]
  ])('asks for fields only for YouTube: %s', async (address, extra) => {
    const runExtractor = vi.fn(async () => ({ reason: 'exit_1' }))
    const viewer = createSocialPostViewer(
      { timeoutMs: 1000, maxTextChars: 1500, cacheTtlMs: 0, maxCacheEntries: 1, ytDlpPath: 'yt-dlp' },
      {
        fetcher: vi.fn(async () => new Response('', { status: 404 })),
        runExtractor,
        lookup: async () => ['8.8.8.8'],
        warn: vi.fn()
      }
    )
    const linked = parseSocialPostUrl(address)!
    await viewer.lookup(linked)
    expect(runExtractor.mock.calls).toEqual([['yt-dlp', linked.extractorUrl, expect.any(Number), ...extra]])
  })
})
