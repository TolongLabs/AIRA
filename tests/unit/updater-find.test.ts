// The release check (docs/trd/deployment.md#finding-a-release). The signature cases use the real v1.9.0 record.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { find, type Installed, isManualLine, READY_TYPE, selfTest, verifyRecord } from '../../scripts/updater/find.js'

const fixture = JSON.parse(readFileSync(new URL('../../scripts/updater/self-test.json', import.meta.url), 'utf8'))
const REAL = JSON.parse(fixture.record)

const digest = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`
const record = (minor: number, extra: object = {}) => ({
  version: `1.${minor}.0`,
  tag: `v1.${minor}.0`,
  commit: 'a'.repeat(40),
  digest: digest(minor - 8),
  predecessor: { version: `1.${minor - 1}.0`, digest: digest(minor - 9) },
  operator: { manual: [], afterwards: [] },
  ...extra
})
const at = (minor: number): Installed => ({ version: `1.${minor}.0`, digests: [digest(minor - 8)] })

interface World {
  records: ReturnType<typeof record>[]
  bodies?: Record<string, string>
  /** Versions whose release has no record asset yet. */
  bare?: string[]
  /** What the signed list holds, when it differs from the asset. */
  signed?: Record<string, object[]>
  status?: number
}

function world(options: World) {
  const asked: string[] = []
  const fetch = (async (url: string) => {
    asked.push(url)
    if (options.status) return new Response('{}', { status: options.status })
    const { pathname, searchParams } = new URL(url)
    if (pathname.endsWith('/releases'))
      return Response.json(
        options.records.map((item) => ({
          tag_name: item.tag,
          draft: false,
          prerelease: false,
          body: options.bodies?.[item.version] ?? '',
          assets: options.bare?.includes(item.version)
            ? []
            : [{ name: 'release-record.json', browser_download_url: `http://api/asset/${item.tag}` }]
        }))
      )
    if (pathname.startsWith('/asset/'))
      return new Response(JSON.stringify(options.records.find((item) => pathname.endsWith(item.tag))))
    expect(searchParams.get('predicate_type')).toBe(READY_TYPE)
    const wanted = decodeURIComponent(pathname.split('/').at(-1)!)
    const item = options.records.find((entry) => entry.digest === wanted)!
    const list = options.signed?.[item.version] ?? [item]
    return Response.json({ attestations: list.map((predicate) => ({ bundle: { predicate, digest: item.digest } })) })
  }) as typeof globalThis.fetch
  // The signature itself is verified against the real record below.
  const verify = async (bundle: unknown) => {
    const { predicate } = bundle as { predicate: object }
    return { predicate, digest: (bundle as { digest: string }).digest }
  }
  return { asked, deps: { api: 'http://api', fetch, verifier: async () => verify } }
}

const chain = () => [record(12), record(11), record(10)]

describe('finding the next release', () => {
  it('is up to date only when the newest published release runs here', async () => {
    expect(await find({ installed: at(12) }, world({ records: chain() }).deps)).toMatchObject({ result: 'up_to_date' })
  })

  it('follows the predecessors down to the next release and verifies only that one', async () => {
    const { deps, asked } = world({ records: chain() })
    const found = await find({ installed: at(9) }, deps)
    expect(found).toMatchObject({ result: 'candidate', tag: 'v1.10.0', digest: digest(2), follows: true })
    expect(found.record).toBe(JSON.stringify(record(10)))
    expect(found.recordUrl).toBe('http://api/asset/v1.10.0')
    expect(asked.filter((url) => url.includes('/attestations/'))).toHaveLength(1)
    expect(Object.keys(found.records ?? {})).toHaveLength(3)
  })

  it('reads no record again that the cache holds', async () => {
    const first = await find({ installed: at(9) }, world({ records: chain() }).deps)
    const { deps, asked } = world({ records: chain() })
    await find({ installed: at(9), records: first.records }, deps)
    // The list, the newest record again, the candidate's own bytes and its signature.
    expect(asked).toHaveLength(4)
  })

  it.each([
    ['a release is missing from the list', { records: [record(12), record(10)] }, at(9), 'missing_link'],
    ['a record is missing', { records: chain(), bare: ['1.11.0'] }, at(9), 'missing_link'],
    ['the chain passes the version that runs', { records: chain() }, { version: '1.9.5', digests: [digest(7)] }, 'gap'],
    [
      'the version runs with another image',
      { records: chain() },
      { version: '1.9.0', digests: [digest(7)] },
      'conflict'
    ],
    [
      'the image runs under another version',
      { records: chain() },
      { version: '1.8.0', digests: [digest(1)] },
      'conflict'
    ],
    ['nothing says which version runs', { records: chain() }, { version: null, digests: [] }, 'unknown_installed']
  ])('holds when %s', async (_, options, installed, reason) => {
    expect(await find({ installed }, world(options).deps)).toMatchObject({ result: 'hold', reason })
  })

  it.each([
    ['its successor', ['v1.10.0'], '1.11.0'],
    ['the next one, when that was rejected too', ['v1.10.0', 'v1.11.0'], '1.12.0']
  ])('names %s as a gap over a rejected release', async (_, rejected, version) => {
    const found = await find({ installed: at(9), rejected }, world({ records: chain() }).deps)
    expect(found).toMatchObject({ result: 'hold', reason: 'gap', version })
  })

  it('still answers with a rejected release that nothing follows, and with a named one', async () => {
    const newest = await find({ installed: at(11), rejected: ['v1.12.0'] }, world({ records: chain() }).deps)
    expect(newest).toMatchObject({ result: 'candidate', tag: 'v1.12.0' })
    const named = { installed: at(9), target: 'v1.11.0', rejected: ['v1.10.0'] }
    expect(await find(named, world({ records: chain() }).deps)).toMatchObject({ result: 'candidate', tag: 'v1.11.0' })
  })

  it('waits while the newest release is still being published', async () => {
    const { deps } = world({ records: chain(), bare: ['1.12.0'] })
    expect(await find({ installed: at(9) }, deps)).toMatchObject({ result: 'pending' })
    const unsigned = world({ records: chain(), signed: { '1.10.0': [] } })
    expect(await find({ installed: at(9) }, unsigned.deps)).toMatchObject({ result: 'pending' })
  })

  it('says so when GitHub cannot be asked', async () => {
    for (const [status, reason] of [
      [403, 'rate_limited'],
      [500, 'offline']
    ] as const) {
      const { deps } = world({ records: chain(), status })
      expect(await find({ installed: at(9) }, deps)).toMatchObject({ result: 'unavailable', reason })
    }
  })

  it('holds a signed record that differs from the asset, or from another signed one', async () => {
    for (const signed of [[record(10, { commit: 'b'.repeat(40) })], [record(10), record(10, { ciRun: 2 })]]) {
      const { deps } = world({ records: chain(), signed: { '1.10.0': signed } })
      expect(await find({ installed: at(9) }, deps)).toMatchObject({ result: 'hold', reason: 'record_differs' })
    }
  })

  it('reports signed operator lines, and lines in the release text of every release it walked', async () => {
    const records = [record(11), record(10, { operator: { manual: ['copy it'], afterwards: ['look'] } })]
    const { deps } = world({ records, bodies: { '1.11.0': 'Notes\nManual: withdrawn, do not use' } })
    const found = await find({ installed: at(9) }, deps)
    expect(found).toMatchObject({ result: 'candidate', manual: ['copy it'], afterwards: ['look'] })
    expect(found.held).toEqual({ [digest(3)]: ['withdrawn, do not use'], [digest(2)]: ['copy it'] })
  })

  it('answers for one named release, and says whether it follows what runs', async () => {
    const { deps } = world({ records: chain() })
    expect(await find({ installed: at(9), target: 'v1.12.0' }, deps)).toMatchObject({ tag: 'v1.12.0', follows: false })
    expect(await find({ installed: at(9), target: 'v1.10.0' }, deps)).toMatchObject({ tag: 'v1.10.0', follows: true })
    expect(await find({ installed: at(9), target: 'v9.9.9' }, deps)).toMatchObject({ reason: 'unknown_release' })
  })

  it('refuses a record that names one key twice', async () => {
    const { deps } = world({ records: chain() })
    const twice: typeof globalThis.fetch = async (url, init) => {
      if (!String(url).includes('/asset/v1.12.0')) return deps.fetch(url, init)
      return new Response(JSON.stringify(record(12)).replace('{', '{"version":"1.12.0",'))
    }
    expect(await find({ installed: at(9) }, { ...deps, fetch: twice })).toMatchObject({
      result: 'hold',
      reason: 'invalid_record'
    })
  })

  it('reads the newest record again, whatever the cache holds for its version', async () => {
    const stale = record(12, { digest: digest(7) })
    const { deps } = world({ records: chain() })
    const found = await find(
      { installed: { version: '1.12.0', digests: [digest(7)] }, records: { [digest(7)]: stale } },
      deps
    )
    expect(found).toMatchObject({ result: 'hold', reason: 'conflict' })
  })

  it('holds a candidate whose own record does not follow what runs', async () => {
    // The cached record says the candidate follows what runs; the record it is published with does not.
    const stale = { [digest(2)]: record(10) }
    const moved = world({ records: [record(11), record(10, { predecessor: { version: '1.9.5', digest: digest(5) } })] })
    expect(await find({ installed: at(9), records: stale }, moved.deps)).toMatchObject({
      result: 'hold',
      reason: 'conflict'
    })
  })

  it('caches only the fields it reads, also those handed back to it', async () => {
    const operator = { manual: [], afterwards: [], extra: 'x' }
    const predecessor = { version: '1.9.0', digest: digest(1), extra: 'x' }
    const records = [record(11), record(10, { operator, predecessor })]
    const kept = { predecessor: { version: '1.9.0', digest: digest(1) }, operator: { manual: [], afterwards: [] } }
    const found = await find({ installed: at(9) }, world({ records }).deps)
    expect(found.records![digest(2)]).toMatchObject(kept)
    expect(found.records![digest(2)]!.predecessor).not.toHaveProperty('extra')
    expect(found.records![digest(2)]!.operator).not.toHaveProperty('extra')
    const handed = { [digest(7)]: record(9, { predecessor, operator, padding: 'x' }) }
    const again = await find({ installed: at(9), records: handed }, world({ records }).deps)
    expect(again.records![digest(7)]!.predecessor).not.toHaveProperty('extra')
    expect(again.records![digest(7)]!.operator).not.toHaveProperty('extra')
    expect(again.records![digest(7)]).not.toHaveProperty('padding')
  })

  it('keeps what it saw when it ends pending', async () => {
    const { deps } = world({
      records: chain(),
      bodies: { '1.12.0': 'Manual: withdrawn' },
      signed: { '1.10.0': [] }
    })
    const found = await find({ installed: at(9) }, deps)
    expect(found).toMatchObject({ result: 'pending', held: { [digest(4)]: ['withdrawn'] } })
    expect(Object.keys(found.records ?? {})).toHaveLength(3)
  })

  it('refuses an oversized record and caches only the fields it reads', async () => {
    const big = world({ records: [record(10, { padding: 'x'.repeat(70_000) })] })
    expect(await find({ installed: at(9) }, big.deps)).toMatchObject({ result: 'hold', reason: 'invalid_record' })
    const extra = world({ records: [record(10, { padding: 'x' })] })
    const found = await find({ installed: at(9) }, extra.deps)
    expect(found.records![digest(2)]).not.toHaveProperty('padding')
  })

  it('names the release to apply over a gap', async () => {
    const { deps } = world({ records: chain() })
    const found = await find({ installed: { version: '1.9.5', digests: [digest(7)] } }, deps)
    expect(found).toMatchObject({ result: 'hold', reason: 'gap', version: '1.10.0' })
  })

  it('knows a Manual line by the rule the release notes use', () => {
    for (const line of ['Manual: x', '  manual', 'MANUAL:']) expect(isManualLine(line)).toBe(true)
    for (const line of ['Manually check', '- Manual: x']) expect(isManualLine(line)).toBe(false)
  })
})

describe('the real v1.9.0 record', () => {
  const check = (bundle: unknown, options: object = {}) =>
    verifyRecord(bundle, { trustedRoot: fixture.trustedRoot, ...options })

  it('is accepted, and is what the self-test checks', async () => {
    expect((await check(fixture.bundle)).predicate).toEqual(REAL)
    await expect(selfTest()).resolves.toBeUndefined()
  })

  it.each([
    ['another workflow', 'https://github.com/TolongLabs/AIRA/.github/workflows/ci.yml@refs/heads/main'],
    ['a pattern that matches it', 'https://github.com/TolongLabs/AIRA/.github/workflows/promot..yml@refs/heads/main'],
    ['a prefix of it', 'https://github.com/TolongLabs/AIRA/.github/workflows/promote.yml']
  ])('is refused for %s', async (_, identity) => {
    await expect(check(fixture.bundle, { identity })).rejects.toThrow()
  })

  it('is refused for the candidate type and for a changed payload', async () => {
    await expect(check(fixture.bundle, { type: READY_TYPE.replace('ready', 'candidate') })).rejects.toThrow()
    const changed = structuredClone(fixture.bundle)
    const payload = Buffer.from(changed.dsseEnvelope.payload, 'base64').toString().replace('"1.9.0"', '"1.9.1"')
    changed.dsseEnvelope.payload = Buffer.from(payload).toString('base64')
    await expect(check(changed)).rejects.toThrow()
  })
})
