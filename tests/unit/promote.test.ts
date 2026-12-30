import { describe, expect, it } from 'vitest'
import { realOps } from '../../scripts/release/ops.js'
import {
  BUDGET,
  CANDIDATE_TYPE,
  createPromotion,
  type Inputs,
  type Ops,
  PENDING,
  type PullRequest,
  READY_TYPE,
  RELEASE_AUTHOR,
  RELEASE_BRANCH,
  type Release,
  releaseNotes,
  TAGGED
} from '../../scripts/release/promote.js'

const sha = (letter: string) => letter.repeat(40)
const hex = (letter: string) => `sha256:${letter.repeat(64)}`
const COMMIT = sha('b')
const PRIOR = sha('a')
const INDEX = hex('1')
const AMD = hex('2')
const ARM = hex('3')
const OLD = hex('4')
const OTHER = hex('5')
const inputs: Inputs = { tag: 'v1.8.1', commit: COMMIT, digest: INDEX }
const changelog = `# Changelog

## [1.8.1](https://example.test/compare) (2026-12-30)

### Bug Fixes

* a fix

## [1.8.0](https://example.test/compare) (2026-11-26)

* before
`
const child = (architecture: string, digest: string) => ({ digest, platform: { os: 'linux', architecture } })
const index = {
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: [child('amd64', AMD), child('arm64', ARM)]
}
const release = (tag: string, assets: string[] = []): Release => ({
  tag,
  draft: false,
  prerelease: false,
  body: 'notes',
  assets
})

const pull = (change: Partial<PullRequest> = {}): PullRequest => ({
  number: 9,
  merged: true,
  base: 'main',
  head: `${RELEASE_BRANCH}--components--aira`,
  author: RELEASE_AUTHOR,
  labels: ['keep', PENDING],
  ...change
})

class Interrupted extends Error {}

/** GitHub and the registry in memory. Every effective write goes into `writes`; `log` keeps the order. */
function world() {
  const state = {
    now: 0,
    head: COMMIT,
    latest: 'v1.8.0',
    main: new Set([PRIOR, COMMIT]),
    files: {
      'package.json': JSON.stringify({ version: '1.8.1' }),
      '.release-please-manifest.json': JSON.stringify({ '.': '1.8.1' }),
      'CHANGELOG.md': changelog
    } as Record<string, string>,
    tags: new Map([['v1.8.0', PRIOR]]),
    releases: [release('v1.8.0')],
    images: new Map([
      ['v1.8.0', OLD],
      ['v1.8', OLD],
      ['stable', OLD]
    ]),
    index: structuredClone(index) as { mediaType: string; manifests: ReturnType<typeof child>[] },
    provenance: new Map([INDEX, AMD, ARM].map((digest) => [digest, { workflow: 'ci.yml', commit: COMMIT }])),
    records: new Map<string, unknown[]>(),
    assets: new Map<string, string>(),
    pulls: [pull()],
    runs: [
      { id: 7, headSha: COMMIT, headBranch: 'main', event: 'push', status: 'completed', conclusion: 'success' }
    ] as ReturnType<Ops['ciRuns']>,
    jobs: new Map([[7, [{ name: 'deploy', conclusion: 'success' as string | null }]]]),
    writes: [] as string[],
    log: [] as string[],
    interruptAfter: 0,
    timeoutAfter: new Set<string>(),
    failBefore: new Map<string, number>(),
    onRead: undefined as { dest: string; run: () => void } | undefined,
    afterWrite: undefined as ((count: number) => void) | undefined,
    dead: false
  }

  const alive = () => {
    if (state.dead) throw new Interrupted('process stopped')
  }
  const read = (dest: string) => {
    alive()
    const hook = state.onRead
    if (hook?.dest === dest) {
      state.onRead = undefined
      hook.run()
    }
    state.log.push(`read ${dest}`)
  }
  const write = (dest: string, apply: () => void) => {
    alive()
    const failures = state.failBefore.get(dest) ?? 0
    if (failures) {
      state.failBefore.set(dest, failures - 1)
      throw new Error('request failed')
    }
    apply()
    state.writes.push(dest)
    state.log.push(`write ${dest}`)
    state.afterWrite?.(state.writes.length)
    if (state.writes.length === state.interruptAfter) {
      state.dead = true
      throw new Interrupted('process stopped')
    }
    if (state.timeoutAfter.has(dest)) throw new Error('timed out')
  }

  const ops: Ops = {
    now: () => state.now,
    sleep: (ms) => {
      state.now += ms
    },
    readFile: (commit, path) => {
      alive()
      expect(commit).toBe(COMMIT)
      return state.files[path]!
    },
    tree: () => sha('c'),
    mainHead: () => state.head,
    onMain: (commit) => state.main.has(commit),
    tagCommit: (tag) => {
      read(`release:${tag}`)
      return state.tags.get(tag) ?? null
    },
    releases: () => {
      read(`release:${inputs.tag}`)
      state.log.push(`read asset:${inputs.tag}`)
      return structuredClone(state.releases)
    },
    latestTag: () => state.latest,
    ciRuns: () => structuredClone(state.runs),
    ciJobs: (run) => state.jobs.get(run) ?? [],
    createRelease: ({ tag, commit, tagExists, notes }) =>
      write(`release:${tag}`, () => {
        expect(tagExists).toBe(state.tags.has(tag))
        expect(state.releases.some((entry) => entry.tag === tag)).toBe(false)
        if (!tagExists) state.tags.set(tag, commit)
        state.releases.push({ ...release(tag), body: notes })
        state.latest = tag
      }),
    readAsset: (tag) => state.assets.get(tag)!,
    uploadAsset: (tag, content) =>
      write(`asset:${tag}`, () => {
        expect(state.assets.has(tag)).toBe(false)
        state.assets.set(tag, content)
        state.releases.find((entry) => entry.tag === tag)!.assets.push('release-record.json')
      }),
    imageDigest: (tag) => {
      read(`image:${tag}`)
      return state.images.get(tag) ?? null
    },
    imageIndex: () => state.index,
    tagImage: (tag, digest) => write(`image:${tag}`, () => state.images.set(tag, digest)),
    verifyProvenance: (digest, commit) => {
      const signed = state.provenance.get(digest)
      if (signed?.workflow !== 'ci.yml' || signed.commit !== commit) throw new Error(`no provenance for ${digest}`)
    },
    records: (type, digest) => {
      read(`record:${type}`)
      return structuredClone(state.records.get(`${type} ${digest}`) ?? [])
    },
    pulls: (commit) => {
      expect(commit).toBe(COMMIT)
      read('tagged:9')
      read('pending:9')
      return structuredClone(state.pulls)
    },
    addLabel: (number, label) =>
      write(`tagged:${number}`, () => state.pulls.find((entry) => entry.number === number)!.labels.push(label)),
    removeLabel: (number, label) =>
      write(`pending:${number}`, () => {
        const found = state.pulls.find((entry) => entry.number === number)!
        found.labels = found.labels.filter((name) => name !== label)
      })
  }

  const attest = (type: string, record: unknown) =>
    write(`record:${type}`, () => {
      const key = `${type} ${INDEX}`
      state.records.set(key, [...(state.records.get(key) ?? []), structuredClone(record)])
    })

  /** The three script phases with the two `actions/attest` steps between them, as the workflow runs them. */
  const run = () => {
    state.dead = false
    const promotion = createPromotion(ops, inputs, state.now + BUDGET.deadlineMs)
    const prepared = promotion.prepare()
    if (!prepared.signed) attest(CANDIDATE_TYPE, prepared.candidate)
    const published = promotion.publish()
    if (!published.signed) attest(READY_TYPE, published.ready)
    promotion.finish()
  }

  const snapshot = () => ({
    tags: [...state.tags],
    releases: state.releases,
    images: [...state.images].sort(),
    records: [...state.records],
    assets: [...state.assets],
    pulls: state.pulls
  })

  return { state, ops, attest, run, snapshot }
}

const ALL = [
  `record:${CANDIDATE_TYPE}`,
  'image:v1.8.1',
  'release:v1.8.1',
  'image:v1.8',
  'image:stable',
  `record:${READY_TYPE}`,
  'asset:v1.8.1',
  'tagged:9',
  'pending:9'
]

type World = ReturnType<typeof world>

function publishedAtStart(w: World) {
  w.state.tags.set('v1.8.1', COMMIT)
  w.state.releases.push(release('v1.8.1'))
  w.state.latest = 'v1.8.1'
  w.state.images.set('v1.8.1', INDEX)
}

function newerRelease(w: World, tag = 'v1.8.2') {
  w.state.releases.push(release(tag))
  w.state.tags.set(tag, sha('d'))
  w.state.latest = tag
}

describe('a complete promotion', () => {
  it('writes every destination once, in order, with stable as the last registry write', () => {
    const w = world()
    w.run()
    expect(w.state.writes).toEqual(ALL)
    expect(w.state.writes.filter((dest) => dest.startsWith('image:')).at(-1)).toBe('image:stable')
    for (const tag of ['v1.8.1', 'v1.8', 'stable']) expect(w.state.images.get(tag)).toBe(INDEX)
    expect(w.state.tags.get('v1.8.1')).toBe(COMMIT)
    expect(w.state.releases.at(-1)!.body).toContain('* a fix')
    expect(w.state.releases.at(-1)!.body).not.toContain('before')
    const record = JSON.parse(w.state.assets.get('v1.8.1')!)
    expect(record).toMatchObject({
      version: '1.8.1',
      commit: COMMIT,
      tree: sha('c'),
      ciRun: 7,
      digest: INDEX,
      platforms: { 'linux/amd64': AMD, 'linux/arm64': ARM },
      channels: ['v1.8.1', 'v1.8', 'stable'],
      published: { versionTag: INDEX, stable: INDEX, minorTag: { tag: 'v1.8', digest: INDEX } }
    })
  })

  it('reads each destination after the previous write and before writing it', () => {
    const w = world()
    w.run()
    let since: string[] = []
    for (const entry of w.state.log) {
      const [kind, dest] = entry.split(' ') as [string, string]
      if (kind === 'read') since.push(dest)
      else {
        expect(since, dest).toContain(dest)
        since = []
      }
    }
  })

  it('writes nothing when run again after completion', () => {
    const w = world()
    w.run()
    w.state.head = sha('d')
    w.run()
    expect(w.state.writes).toEqual(ALL)
  })

  it('has no operation that builds or deploys', () => {
    const names = Object.keys(world().ops).sort()
    expect(Object.keys(realOps(1)).sort()).toEqual(names)
    expect(names.join(' ')).not.toMatch(/build|deploy|push|dispatch|delete|edit/i)
  })
})

describe('interrupted and uncertain writes', () => {
  const complete = world()
  complete.run()
  const end = complete.snapshot()

  it.each(ALL.map((dest, at) => [dest, at + 1]))('resumes after a stop following the %s write', (_, count) => {
    const w = world()
    w.state.interruptAfter = count as number
    expect(() => w.run()).toThrow(Interrupted)
    expect(w.state.writes).toHaveLength(count as number)
    w.run()
    w.run()
    expect(w.state.writes).toEqual(ALL)
    expect(w.snapshot()).toEqual(end)
  })

  it.each(ALL.filter((dest) => !dest.startsWith('record:')))('accepts a %s write that reports a timeout', (dest) => {
    const w = world()
    w.state.timeoutAfter.add(dest)
    w.run()
    expect(w.state.writes).toEqual(ALL)
    expect(w.snapshot()).toEqual(end)
  })

  it.each(ALL.filter((dest) => !dest.startsWith('record:')))('retries an absent %s write only once', (dest) => {
    const once = world()
    once.state.failBefore.set(dest, 1)
    once.run()
    expect(once.state.writes).toEqual(ALL)
    const twice = world()
    twice.state.failBefore.set(dest, 2)
    expect(() => twice.run()).toThrow(/not written after 2 attempts/)
    expect(twice.state.writes).toEqual(ALL.slice(0, ALL.indexOf(dest)))
  })

  it('stops when a failed write left a different value', () => {
    const w = world()
    w.ops.tagImage = (tag) => {
      w.state.images.set(tag, OTHER)
      throw new Error('timed out')
    }
    expect(() => w.run()).toThrow(/unexpected value/)
  })

  it('uses an existing git tag when the release itself was not created', () => {
    const w = world()
    w.state.tags.set('v1.8.1', COMMIT)
    w.run()
    expect(w.state.writes).toEqual(ALL)
  })

  it.each(ALL.slice(1))('does not write %s twice when a second run overtakes the first', (dest) => {
    const w = world()
    w.state.onRead = { dest: dest.startsWith('asset:') ? 'release:v1.8.1' : dest, run: () => w.run() }
    w.run()
    expect([...w.state.writes].sort()).toEqual([...ALL].sort())
  })
})

describe('refusals before the first write', () => {
  const refuses = (change: (w: World) => void, message: RegExp) => {
    const w = world()
    change(w)
    expect(() => w.run()).toThrow(message)
    expect(w.state.writes).toEqual([])
  }
  const ci = /No successful main push CI run/

  it.each([
    ['missing', (w: World) => (w.state.runs = [])],
    ['cancelled', (w: World) => (w.state.runs[0]!.conclusion = 'cancelled')],
    ['failed', (w: World) => (w.state.runs[0]!.conclusion = 'failure')],
    ['still running', (w: World) => (w.state.runs[0]!.status = 'in_progress')],
    ['for a pull request', (w: World) => (w.state.runs[0]!.event = 'pull_request')],
    ['with a failed deploy job', (w: World) => w.state.jobs.set(7, [{ name: 'deploy', conclusion: 'failure' }])],
    ['without a deploy job', (w: World) => w.state.jobs.set(7, [{ name: 'check', conclusion: 'success' }])]
  ])('refuses exact CI that is %s, whatever a neighbour commit shows', (_, change) => {
    refuses((w) => {
      change(w)
      w.state.runs.push({ ...w.state.runs[0]!, id: 8, headSha: PRIOR, status: 'completed', conclusion: 'success' })
      w.state.runs.at(-1)!.event = 'push'
      w.state.jobs.set(8, [{ name: 'deploy', conclusion: 'success' }])
    }, ci)
  })

  it.each([INDEX, AMD, ARM])('refuses missing or forged provenance for %s', (digest) => {
    refuses((w) => w.state.provenance.delete(digest), /no provenance/)
    refuses((w) => w.state.provenance.set(digest, { workflow: 'other.yml', commit: COMMIT }), /no provenance/)
    refuses((w) => w.state.provenance.set(digest, { workflow: 'ci.yml', commit: PRIOR }), /no provenance/)
  })

  it.each([
    ['a missing child', [child('amd64', AMD)]],
    ['an extra child', [child('amd64', AMD), child('arm64', ARM), child('s390x', OTHER)]],
    ['a repeated platform', [child('amd64', AMD), child('amd64', ARM)]],
    ['a wrong platform', [child('amd64', AMD), child('386', ARM)]],
    ['one child twice', [child('amd64', AMD), child('arm64', AMD)]]
  ])('refuses an index with %s', (_, manifests) => {
    refuses((w) => (w.state.index.manifests = manifests), /exactly one linux\/amd64/)
  })

  it.each([
    ['a different version digest', (w: World) => w.state.images.set('v1.8.1', OTHER), /already holds/],
    ['a moved git tag', (w: World) => w.state.tags.set('v1.8.1', PRIOR), /resolves to/],
    ['a commit off main', (w: World) => w.state.main.delete(COMMIT), /not on main/],
    ['a moved main head', (w: World) => (w.state.head = sha('d')), /no longer the head/],
    ['a newer release', (w: World) => newerRelease(w, 'v1.9.0'), /newer release/],
    ['a draft release', (w: World) => w.state.releases.push({ ...release('v1.8.1'), draft: true }), /draft/],
    [
      'another package version',
      (w: World) => (w.state.files['package.json'] = '{"version":"1.8.2"}'),
      /package\.json does not name/
    ],
    [
      'another manifest version',
      (w: World) => (w.state.files['.release-please-manifest.json'] = '{".":"1.8.0"}'),
      /manifest does not name/
    ],
    [
      'another changelog version',
      (w: World) => (w.state.files['CHANGELOG.md'] = changelog.replace('[1.8.1]', '[1.8.2]')),
      /newest entry/
    ],
    [
      'an undated changelog entry',
      (w: World) => (w.state.files['CHANGELOG.md'] = changelog.replace(' (2026-12-30)', '')),
      /has no date/
    ],
    [
      'a differing candidate record',
      (w: World) => w.state.records.set(`${CANDIDATE_TYPE} ${INDEX}`, [{ tag: 'v1.8.1' }]),
      /differs/
    ]
  ])('refuses %s', (_, change, message) => refuses(change, message))

  it.each([{ tag: 'latest' }, { tag: 'v1.8.01' }, { commit: 'bbbbbbb' }, { digest: 'stable' }])(
    'refuses the input %o',
    (bad) => {
      expect(() => createPromotion(world().ops, { ...inputs, ...bad }, 1)).toThrow(/input must/)
    }
  )

  it('refuses to write after the deadline', () => {
    const w = world()
    const promotion = createPromotion(w.ops, inputs, 1000)
    w.attest(CANDIDATE_TYPE, promotion.prepare().candidate)
    w.ops.tree = () => {
      w.state.now = 1000
      return sha('c')
    }
    expect(() => promotion.publish()).toThrow(/deadline/)
    expect(w.state.writes).toEqual([`record:${CANDIDATE_TYPE}`])
  })

  it('gives up on a record that never becomes readable', () => {
    const w = world()
    expect(() => createPromotion(w.ops, inputs, BUDGET.deadlineMs).publish()).toThrow(/not readable/)
    expect(w.state.now).toBe(BUDGET.recordWaitMs)
    expect(w.state.writes).toEqual([])
  })
})

describe('changes while promoting', () => {
  it.each(ALL.slice(0, -1).map((dest, at) => [dest, at + 1]))(
    'stops when a newer release appears after the %s write',
    (_, count) => {
      const w = world()
      w.state.afterWrite = (written) => {
        if (written === count) newerRelease(w)
      }
      expect(() => w.run()).toThrow(/newer release/)
      expect(w.state.writes).toEqual(ALL.slice(0, count as number))
    }
  )

  it('stops a new version once main has moved, after the staged image', () => {
    const w = world()
    w.state.afterWrite = (written) => {
      if (written === 2) w.state.head = sha('d')
    }
    expect(() => w.run()).toThrow(/no longer the head/)
    expect(w.state.writes).toEqual(ALL.slice(0, 2))
  })

  it('resumes a published version after main has moved', () => {
    const w = world()
    w.state.interruptAfter = 3
    expect(() => w.run()).toThrow(Interrupted)
    w.state.head = sha('d')
    w.run()
    expect(w.state.writes).toEqual(ALL)
  })

  it('repairs a stale stable tag from the named digest', () => {
    const w = world()
    w.run()
    w.state.images.set('stable', OLD)
    w.state.head = sha('d')
    w.run()
    expect(w.state.writes).toEqual([...ALL, 'image:stable'])
    expect(w.state.images.get('stable')).toBe(INDEX)
  })

  it('refuses a published release that is no longer latest', () => {
    const w = world()
    publishedAtStart(w)
    w.state.latest = 'v1.8.0'
    expect(() => w.run()).toThrow(/not the latest/)
    expect(w.state.writes).toEqual([])
  })

  it('refuses a ready record that differs', () => {
    const w = world()
    w.state.records.set(`${READY_TYPE} ${INDEX}`, [{ tag: 'v1.8.1' }])
    expect(() => w.run()).toThrow(/differs/)
    expect(w.state.writes).not.toContain('asset:v1.8.1')
  })

  it('never replaces a different release asset', () => {
    const w = world()
    publishedAtStart(w)
    w.state.releases.at(-1)!.assets.push('release-record.json')
    w.state.assets.set('v1.8.1', '{}\n')
    expect(() => w.run()).toThrow(/different value/)
    expect(w.state.assets.get('v1.8.1')).toBe('{}\n')
  })
})

describe('release pull request label', () => {
  const labels = (w: World) => w.state.pulls[0]!.labels

  it('is replaced last, after stable and the ready record, keeping other labels', () => {
    const w = world()
    w.run()
    const at = (dest: string) => w.state.writes.indexOf(dest)
    expect(at('tagged:9')).toBeGreaterThan(at('image:stable'))
    expect(at('tagged:9')).toBeGreaterThan(at(`record:${READY_TYPE}`))
    expect(w.state.writes.slice(-2)).toEqual(['tagged:9', 'pending:9'])
    expect(labels(w)).toEqual(['keep', TAGGED])
  })

  it('is the only thing left to a rerun that stopped before it', () => {
    const w = world()
    w.state.failBefore.set('tagged:9', 2)
    expect(() => w.run()).toThrow(/not written after 2 attempts/)
    const published = [...w.state.writes]
    expect(published).toEqual(ALL.slice(0, -2))
    w.state.head = sha('d')
    w.run()
    expect(w.state.writes).toEqual([...published, 'tagged:9', 'pending:9'])
  })

  it('writes nothing when already tagged', () => {
    const w = world()
    w.state.pulls = [pull({ labels: [TAGGED] })]
    w.run()
    expect(w.state.writes).toEqual(ALL.slice(0, -2))
  })

  it.each([
    ['no pull request', []],
    ['two pull requests', [pull(), pull({ number: 10 })]],
    ['another author', [pull({ author: 'github-actions[bot]' })]],
    ['another branch', [pull({ head: 'fix/x' })]],
    ['an unmerged pull request', [pull({ merged: false })]]
  ])('fails on %s and changes nothing further', (_, pulls) => {
    const w = world()
    w.state.pulls = pulls
    expect(() => w.run()).toThrow(/Expected one merged release pull request/)
    expect(w.state.writes).toEqual(ALL.slice(0, -2))
  })

  it('ignores a same-prefix pull request by another author beside the real one', () => {
    const w = world()
    w.state.pulls.push(pull({ number: 10, author: 'someone' }))
    w.run()
    expect(w.state.writes).toEqual(ALL)
    expect(w.state.pulls[1]!.labels).toEqual(['keep', PENDING])
  })
})

describe('minor tag', () => {
  it('writes an absent minor tag', () => {
    const w = world()
    w.state.images.delete('v1.8')
    w.run()
    expect(w.state.images.get('v1.8')).toBe(INDEX)
  })

  it('stops when the owner of the minor tag cannot be determined', () => {
    const w = world()
    w.state.images.set('v1.8', OTHER)
    expect(() => w.run()).toThrow(/Cannot determine/)
    expect(w.state.images.get('v1.8')).toBe(OTHER)
    expect(w.state.writes).not.toContain('image:stable')
  })

  it('leaves a minor tag that a newer published patch owns', () => {
    const w = world()
    w.state.images.set('v1.8', OTHER)
    w.state.images.set('v1.8.2', OTHER)
    // The newer patch appears between the guard and the read of the alias.
    w.state.afterWrite = (written) => {
      if (written === 3) w.state.onRead = { dest: 'image:v1.8', run: () => newerRelease(w) }
    }
    expect(() => w.run()).toThrow(/newer release/)
    expect(w.state.images.get('v1.8')).toBe(OTHER)
    expect(w.state.images.get('stable')).toBe(OLD)
  })
})

describe('release notes', () => {
  it('returns only the dated section of the newest version', () => {
    expect(releaseNotes(changelog, '1.8.1')).toBe(changelog.slice(13, changelog.indexOf('## [1.8.0]')).trim())
    expect(() => releaseNotes(changelog, '1.8.0')).toThrow(/newest entry/)
  })
})

describe('time budget', () => {
  it('fits every wait inside the deadline', () => {
    const writes = BUDGET.writes * BUDGET.attempts * BUDGET.writeTimeoutMs
    const waits = BUDGET.records * BUDGET.recordWaitMs
    const attest = BUDGET.records * BUDGET.attestStepMinutes * 60_000
    expect(writes + waits + attest).toBeLessThanOrEqual(BUDGET.deadlineMs)
    expect(BUDGET.writes).toBe(ALL.filter((dest) => !dest.startsWith('record:')).length)
  })
})

describe('real adapter', () => {
  type Call = { file: string; args: string[]; timeout: number; input?: string }
  const adapter = (answer: (args: string[]) => string, deadline = 10 * BUDGET.deadlineMs, now = 0) => {
    const calls: Call[] = []
    const ops = realOps(
      deadline,
      (file, args, options) => {
        calls.push({ file, args, ...options })
        return answer(args)
      },
      () => now
    )
    return { ops, calls }
  }
  const failing = (stderr: string) => () => {
    throw Object.assign(new Error('Command failed'), { stderr })
  }
  const attestation = JSON.stringify([{ verificationResult: { statement: { predicate: { a: 1 } } } }])

  it('binds provenance to the repository, signer workflow, ref and commit', () => {
    const { ops, calls } = adapter(() => attestation)
    ops.verifyProvenance(AMD, COMMIT)
    expect(calls[0]!.args.join(' ')).toBe(
      `attestation verify oci://ghcr.io/tolonglabs/aira@${AMD} --repo TolongLabs/AIRA ` +
        '--signer-workflow TolongLabs/AIRA/.github/workflows/ci.yml --source-ref refs/heads/main ' +
        `--source-digest ${COMMIT} --format json`
    )
    expect(() => adapter(() => '[]').ops.verifyProvenance(AMD, COMMIT)).toThrow(/No verified attestation/)
  })

  it('verifies records against promote.yml, and tells absent from unreadable', () => {
    const found = adapter((args) => (args[0] === 'api' ? '{"attestations":[{}]}' : attestation))
    expect(found.ops.records(CANDIDATE_TYPE, INDEX)).toEqual([{ a: 1 }])
    expect(found.calls[1]!.args.join(' ')).toContain('.github/workflows/promote.yml')
    expect(found.calls[1]!.args).toContain(CANDIDATE_TYPE)
    expect(adapter(failing('gh: Not Found (HTTP 404)')).ops.records(READY_TYPE, INDEX)).toEqual([])
    expect(() => adapter(failing('gh: Server Error (HTTP 502)')).ops.records(READY_TYPE, INDEX)).toThrow()
    expect(adapter(failing(`ERROR: ghcr.io/x:v1: not found\n`)).ops.imageDigest('v1')).toBeNull()
    expect(() => adapter(failing('ERROR: unauthorized')).ops.imageDigest('v1')).toThrow()
  })

  it('creates a release at the exact commit, or on the verified tag', () => {
    const { ops, calls } = adapter(() => '')
    ops.createRelease({ tag: 'v1.8.1', commit: COMMIT, tagExists: false, notes: 'n' })
    ops.createRelease({ tag: 'v1.8.1', commit: COMMIT, tagExists: true, notes: 'n' })
    expect(calls[0]!.args.slice(-3)).toEqual(['--latest', '--target', COMMIT])
    expect(calls[1]!.args.slice(-2)).toEqual(['--latest', '--verify-tag'])
    expect(calls[0]).toMatchObject({ file: 'gh', input: 'n', timeout: BUDGET.writeTimeoutMs })
  })

  it('re-tags by digest and never calls anything that builds or deploys', () => {
    const { ops, calls } = adapter(() => '')
    ops.tagImage('stable', INDEX)
    expect(calls[0]!.args).toEqual([
      ...['buildx', 'imagetools', 'create', '--prefer-index=false', '-t', 'ghcr.io/tolonglabs/aira:stable'],
      `ghcr.io/tolonglabs/aira@${INDEX}`
    ])
  })

  it('changes one label at a time', () => {
    const { ops, calls } = adapter(() => '')
    ops.addLabel(9, TAGGED)
    ops.removeLabel(9, PENDING)
    expect(calls.map((call) => call.args.join(' '))).toEqual([
      `api --method POST repos/TolongLabs/AIRA/issues/9/labels -f labels[]=${TAGGED}`,
      'api --method DELETE repos/TolongLabs/AIRA/issues/9/labels/autorelease%3A%20pending'
    ])
  })

  it('follows an annotated tag to its commit', () => {
    const { ops } = adapter((args) =>
      args[1]!.includes('matching-refs')
        ? '[{"ref":"refs/tags/v1.8.1","object":{"type":"tag","sha":"t"}}]'
        : `{"object":{"type":"commit","sha":"${COMMIT}"}}`
    )
    expect(ops.tagCommit('v1.8.1')).toBe(COMMIT)
  })

  it('caps every call by the time left and refuses one after the deadline', () => {
    const near = adapter(() => sha('c'), 5000)
    near.ops.tree(COMMIT)
    expect(near.calls[0]!.timeout).toBe(5000)
    const late = adapter(() => '', 5000, 5000)
    expect(() => late.ops.tagImage('stable', INDEX)).toThrow(/deadline/)
    expect(late.calls).toEqual([])
  })
})
