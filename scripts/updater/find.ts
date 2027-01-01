// Which release comes next (docs/trd/deployment.md#finding-a-release). It runs inside the verified image, without a
// mount or a token, and answers one JSON line. Nothing here changes anything.
import { X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { bundleFromJSON } from '@sigstore/bundle'
import { TrustedRoot } from '@sigstore/protobuf-specs'
import { toSignedEntity, toTrustMaterial, Verifier } from '@sigstore/verify'
import { createVerifier } from 'sigstore'
import { z } from 'zod'

const REPOSITORY = 'TolongLabs/AIRA'
const IMAGE = 'ghcr.io/tolonglabs/aira'
const ASSET = 'release-record.json'
const ISSUER = 'https://token.actions.githubusercontent.com'
const IDENTITY = `https://github.com/${REPOSITORY}/.github/workflows/promote.yml@refs/heads/main`
export const READY_TYPE = `https://github.com/${REPOSITORY}/attestations/release-ready/v1`
const PAGES = 3
/** Far above any real record. */
const RECORD_BYTES = 64 * 1024
const TIMEOUT_MS = 20_000

export interface Installed {
  /** Undefined or null when nothing says which version runs. */
  version: string | null
  /** The repository digests of the image that runs. */
  digests: string[]
}

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const version = z.string().regex(/^\d+\.\d+\.\d+$/)
/** A record may hold more fields. The two new ones are missing from releases up to v1.9.0. */
const shape = z.looseObject({
  version,
  tag: z.string(),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  digest,
  predecessor: z.looseObject({ version, digest }).optional(),
  operator: z.looseObject({ manual: z.array(z.string()), afterwards: z.array(z.string()) }).optional()
})
export type ReleaseRecord = z.infer<typeof shape>

export interface Request {
  installed: Installed
  /** A release the owner named, as vX.Y.Z. */
  target?: string
  /** Releases, as vX.Y.Z, that a standalone installation will not retry by itself. A host sends none. */
  rejected?: string[]
  /** Records already read, by digest. */
  records?: Record<string, ReleaseRecord> | undefined
}

export interface Answer {
  result: 'up_to_date' | 'candidate' | 'hold' | 'pending' | 'unavailable'
  reason?: string
  version?: string
  tag?: string
  digest?: string
  commit?: string
  /** The exact bytes of the release's record asset, which the signature matched. */
  record?: string
  recordUrl?: string
  /** The candidate's predecessor is what runs here. */
  follows?: boolean
  manual?: string[]
  afterwards?: string[]
  records?: Record<string, ReleaseRecord>
  /** Manual lines seen, by digest. */
  held?: Record<string, string[]>
}

export interface Verified {
  predicate: unknown
  digest: string
}

export interface Deps {
  api: string
  fetch: typeof fetch
  /** Resolves to a check of one bundle. The check throws when the bundle is not ours. */
  verifier(): Promise<(bundle: unknown) => Promise<Verified>>
}

/** The same rule as the release notes: such a line holds a release. */
export const isManualLine = (line: string) => /^\s*manual(:|\s*$)/i.test(line)

const manualLines = (body: string) =>
  body
    .split(/\r?\n/)
    .filter(isManualLine)
    .map((line) => line.replace(/^\s*manual:?\s*/i, '').trim())

/** JSON that names no key twice in one object. */
function strictJson(text: string): unknown {
  const value = JSON.parse(text)
  const open: (Set<string> | null)[] = []
  for (const [token, string, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\]]/g)) {
    if (token === '{') open.push(new Set())
    else if (token === '[') open.push(null)
    else if (token === '}' || token === ']') open.pop()
    else if (colon) {
      const key = JSON.parse(string!) as string
      const keys = open.at(-1)!
      if (keys.has(key)) throw new Error('A key is named twice')
      keys.add(key)
    }
  }
  return value
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, entry) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
      : entry
  )

const statement = z.looseObject({
  predicateType: z.string(),
  predicate: z.unknown(),
  subject: z.array(z.looseObject({ name: z.string(), digest: z.looseObject({ sha256: z.string() }) })).length(1)
})

interface Policy {
  identity?: string
  type?: string
  /** Given for an offline check. Without it the trusted root is fetched. */
  trustedRoot?: unknown
}

async function signatureCheck(policy: Policy) {
  const identity = policy.identity ?? IDENTITY
  if (policy.trustedRoot === undefined) {
    const online = await createVerifier({
      certificateIssuer: ISSUER,
      certificateIdentityURI: identity,
      tufCachePath: join(tmpdir(), 'sigstore')
    })
    return (bundle: never) => online.verify(bundle)
  }
  const offline = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(policy.trustedRoot)))
  const expected = { subjectAlternativeName: identity, extensions: { issuer: ISSUER } }
  return (bundle: never) => offline.verify(toSignedEntity(bundleFromJSON(bundle)), expected)
}

/** Builds the check of one attestation bundle: signature, signer, type and subject. */
async function checker(policy: Policy = {}) {
  const signed = await signatureCheck(policy)
  return async (bundle: unknown): Promise<Verified> => {
    signed(bundle as never)
    const parts = bundle as {
      dsseEnvelope: { payload: string }
      verificationMaterial: {
        certificate?: { rawBytes: string }
        x509CertificateChain?: { certificates: { rawBytes: string }[] }
      }
    }
    const material = parts.verificationMaterial
    const leaf = material.certificate ?? material.x509CertificateChain!.certificates[0]!
    // The library takes the identity as a pattern, so the certificate's own name is compared as a string.
    const name = new X509Certificate(Buffer.from(leaf.rawBytes, 'base64')).subjectAltName
    if (name !== `URI:${policy.identity ?? IDENTITY}`) throw new Error('Another signer')
    const body = statement.parse(strictJson(Buffer.from(parts.dsseEnvelope.payload, 'base64').toString('utf8')))
    const [subject] = body.subject
    if (body.predicateType !== (policy.type ?? READY_TYPE) || subject!.name !== IMAGE) throw new Error('Another record')
    return { predicate: body.predicate, digest: `sha256:${subject!.digest.sha256}` }
  }
}

export const verifyRecord = async (bundle: unknown, policy: Policy = {}) => (await checker(policy))(bundle)

/** Offline: the packed v1.9.0 record, with its packed trusted root. */
export async function selfTest(): Promise<void> {
  const packed = JSON.parse(await readFile(new URL('./self-test.json', import.meta.url), 'utf8'))
  const { predicate, digest: subject } = await verifyRecord(packed.bundle, { trustedRoot: packed.trustedRoot })
  const record = shape.parse(strictJson(packed.record))
  if (canonical(predicate) !== canonical(record) || subject !== record.digest) throw new Error('The self-test failed')
}

export const realDeps: Deps = {
  api: 'https://api.github.com',
  fetch: (...args) => fetch(...args),
  async verifier() {
    return checker()
  }
}

class Stop extends Error {
  constructor(readonly answer: Answer) {
    super(answer.reason)
  }
}
/** `version` is the release an owner could apply, where there is one. */
const hold = (reason: string, version?: string) => new Stop({ result: 'hold', reason, ...(version ? { version } : {}) })

const releases = z.array(
  z.looseObject({
    tag_name: z.string(),
    draft: z.boolean(),
    prerelease: z.boolean(),
    body: z.string().nullable().optional(),
    assets: z.array(z.looseObject({ name: z.string(), browser_download_url: z.string() }))
  })
)

interface Release {
  version: string
  body: string
  url: string | undefined
}

const numbers = (value: string) => value.split('.').map(Number)
function compare(a: string, b: string): number {
  const [left, right] = [numbers(a), numbers(b)]
  return left[0]! - right[0]! || left[1]! - right[1]! || left[2]! - right[2]!
}

async function get(deps: Deps, url: string): Promise<Response> {
  const response = await deps
    .fetch(url, { headers: { 'user-agent': 'aira-updater' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
    .catch(() => {
      throw new Stop({ result: 'unavailable', reason: 'offline' })
    })
  if (response.ok || response.status === 404) return response
  const limited = response.status === 403 || response.status === 429
  throw new Stop({ result: 'unavailable', reason: limited ? 'rate_limited' : 'offline' })
}

/** The published releases, newest version first. A list that may not be complete holds. */
async function published(deps: Deps): Promise<Release[]> {
  const found: Release[] = []
  let url: string | undefined = `${deps.api}/repos/${REPOSITORY}/releases?per_page=100`
  for (let page = 0; url; page += 1) {
    if (page === PAGES) throw hold('list_incomplete')
    const response = await get(deps, url)
    if (!response.ok) throw new Stop({ result: 'unavailable', reason: 'offline' })
    for (const item of releases.parse(await response.json())) {
      const tag = /^v(\d+\.\d+\.\d+)$/.exec(item.tag_name)?.[1]
      if (item.draft || item.prerelease || !tag) continue
      const url = item.assets.find((asset) => asset.name === ASSET)?.browser_download_url
      found.push({ version: tag, body: item.body ?? '', url })
    }
    url = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1]
  }
  return found.sort((a, b) => compare(b.version, a.version))
}

/** The record asset of a release, as bytes and parsed. Undefined when the release has none yet. */
async function asset(deps: Deps, release: Release) {
  if (!release.url) return undefined
  const response = await get(deps, release.url)
  if (!response.ok) return undefined
  const text = await response.text()
  if (Buffer.byteLength(text) > RECORD_BYTES) throw hold('invalid_record')
  let record: ReleaseRecord
  try {
    record = shape.parse(strictJson(text))
  } catch {
    throw hold('invalid_record')
  }
  if (record.version !== release.version || record.tag !== `v${release.version}`) throw hold('invalid_record')
  return { text, record }
}

/** Every listed record must verify and equal the asset. None yet is a publication that still runs. */
async function signed(deps: Deps, record: ReleaseRecord): Promise<boolean> {
  const query = `predicate_type=${encodeURIComponent(READY_TYPE)}&per_page=30`
  const response = await get(deps, `${deps.api}/repos/${REPOSITORY}/attestations/${record.digest}?${query}`)
  if (!response.ok) return false
  if (/rel="next"/.test(response.headers.get('link') ?? '')) throw hold('signature')
  const list = z.looseObject({ attestations: z.array(z.looseObject({ bundle: z.unknown() })) })
  const { attestations } = list.parse(await response.json())
  if (!attestations.length) return false
  // A trusted root that cannot be fetched says nothing about the signature.
  const verify = await deps.verifier().catch(() => {
    throw new Stop({ result: 'unavailable', reason: 'offline' })
  })
  for (const { bundle } of attestations) {
    const verified = await verify(bundle).catch(() => {
      throw hold('signature')
    })
    if (verified.digest !== record.digest || canonical(verified.predicate) !== canonical(record))
      throw hold('record_differs')
  }
  return true
}

const runs = (installed: Installed, release: { version: string; digest: string }) =>
  installed.version === release.version && installed.digests.includes(release.digest)

/** Only what the walk and the holds read, down to the nested fields, so that the cache stays small. */
const essential = ({ version, tag, commit, digest, predecessor, operator }: ReleaseRecord): ReleaseRecord => ({
  version,
  tag,
  commit,
  digest,
  predecessor: predecessor && { version: predecessor.version, digest: predecessor.digest },
  operator: operator && { manual: operator.manual, afterwards: operator.afterwards }
})

/**
 * Without a target: up to date only when the newest release runs here; else the predecessors are followed down to what
 * runs, and the last link is the candidate. Only the candidate's signature is checked.
 */
export async function find(request: Request, deps: Deps = realDeps): Promise<Answer> {
  const { installed, target } = request
  const records = Object.fromEntries(Object.entries(request.records ?? {}).map(([key, item]) => [key, essential(item)]))
  const held: Record<string, string[]> = {}
  const note = (release: Release, record: ReleaseRecord) => {
    records[record.digest] = essential(record)
    const lines = [...new Set([...(record.operator?.manual ?? []), ...manualLines(release.body)])]
    if (lines.length) held[record.digest] = lines
    return lines
  }
  try {
    const list = await published(deps)
    const byVersion = (wanted: string) => list.find((item) => item.version === wanted)
    /** The first release is always read as published now; a predecessor from the cache, by digest. */
    const read = async (release: Release, wanted?: string) =>
      (wanted ? records[wanted] : undefined) ?? (await asset(deps, release))?.record

    const start = target ? byVersion(target.replace(/^v/, '')) : list[0]
    if (!start) throw hold(target ? 'unknown_release' : 'no_release')
    let release = start
    let record = await read(release)
    if (!record) return { result: 'pending', version: release.version, records, held }
    note(release, record)
    if (!target) {
      if (!installed.version) throw hold('unknown_installed')
      if (runs(installed, record)) return { result: 'up_to_date', version: record.version, records, held }
      if (installed.version === record.version) throw hold('conflict')
      const newer: string[] = []
      while (true) {
        const before: ReleaseRecord['predecessor'] = record.predecessor
        if (!before) throw hold('gap', release.version)
        if (runs(installed, before)) break
        if (installed.version === before.version || installed.digests.includes(before.digest)) throw hold('conflict')
        if (compare(before.version, record.version) >= 0) throw hold('conflict')
        if (compare(before.version, installed.version) < 0) throw hold('gap', release.version)
        const older: Release | undefined = byVersion(before.version)
        const next: ReleaseRecord | undefined = older && (await read(older, before.digest))
        if (!older || !next) throw hold('missing_link')
        if (next.digest !== before.digest || next.version !== before.version) throw hold('conflict')
        newer.unshift(record.version)
        ;[release, record] = [older, next]
        note(release, record)
      }
      // Nothing follows a rejected release by itself: the first successor not rejected too is a gap.
      const skip = (version: string) => Boolean(request.rejected?.includes(`v${version}`))
      const successor = skip(record.version) ? newer.find((version) => !skip(version)) : undefined
      if (successor) throw hold('gap', successor)
    }
    // The candidate's own bytes, never the cached ones: they are what the installer compares with.
    const fresh = await asset(deps, release)
    // The record that is signed must itself follow what runs: the walk may have read a cached or an earlier one.
    if (fresh && !target) {
      const before = fresh.record.predecessor
      if (fresh.record.digest !== record.digest || !before || !runs(installed, before)) throw hold('conflict')
    }
    if (!fresh || !(await signed(deps, fresh.record)))
      return { result: 'pending', version: release.version, records, held }
    const manual = note(release, fresh.record)
    const { digest: image, commit, tag, predecessor, operator } = fresh.record
    return {
      result: 'candidate',
      version: release.version,
      tag,
      digest: image,
      commit,
      record: fresh.text,
      recordUrl: release.url!,
      follows: Boolean(predecessor && runs(installed, predecessor)),
      manual,
      afterwards: operator?.afterwards ?? [],
      records,
      held
    }
  } catch (err) {
    if (err instanceof Stop) return { ...err.answer, records, held }
    return { result: 'unavailable', reason: 'unreadable_answer', records, held }
  }
}

async function input(): Promise<string> {
  let text = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk
  return text
}

/** `find` reads its request from standard input. `self-test` needs no network. */
export async function main(argv: string[], deps: Deps = realDeps): Promise<void> {
  const [command] = argv
  if (command === 'self-test') {
    await selfTest()
    process.stdout.write('{"result":"ok"}\n')
  } else if (command === 'find') {
    process.stdout.write(`${JSON.stringify(await find(JSON.parse(await input()) as Request, deps))}\n`)
  } else throw new Error('find or self-test')
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  try {
    await main(process.argv.slice(2))
  } catch {
    // An error's text is not shown: it may quote what a server answered.
    process.stdout.write('{"result":"unavailable","reason":"failed"}\n')
    process.exit(1)
  }
}
