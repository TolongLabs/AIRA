import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'
import { realOps } from '../../scripts/release/ops.js'
import {
  BUDGET,
  CANDIDATE_TYPE,
  createPromotion,
  type Inputs,
  LEGACY,
  type Ops,
  PENDING,
  type PullRequest,
  READY_TYPE,
  RELEASE_AUTHOR,
  RELEASE_BRANCH,
  type Release,
  releaseBody,
  releaseNotes,
  TAGGED,
  TransportError,
  WriteRejected
} from '../../scripts/release/promote.js'
import { isManualLine } from '../../scripts/updater/find.js'
import { releaseNotesFile } from '../support/release-notes.js'

const sha = (letter: string) => letter.repeat(40)
const hex = (letter: string) => `sha256:${letter.repeat(64)}`
const COMMIT = sha('b')
const PRIOR = sha('a')
const INDEX = hex('1')
const AMD = hex('2')
const ARM = hex('3')
const OLD = hex('4')
const OTHER = hex('5')
const OLDER = hex('6')
const NO_LINES = { manual: [] as string[], afterwards: [] as string[] }
/** The ready record of v1.8.0, the predecessor of the release under test. */
const PREVIOUS = {
  version: '1.8.0',
  tag: 'v1.8.0',
  commit: PRIOR,
  digest: OLD,
  predecessor: { version: '1.7.0', digest: OLDER },
  operator: NO_LINES
}
const REHEARSED = `Rehearse from 1.8.0 ${OLD}`
const SHA_TAG = `sha-${COMMIT.slice(0, 7)}`
const inputs: Inputs = { tag: 'v1.8.1', commit: COMMIT, digest: INDEX }
const changelog = `# Changelog

## [1.8.1](https://example.test/compare) (2026-12-30)

### Bug Fixes

* a fix

## [1.8.0](https://example.test/compare) (2026-11-26)

* before
`
const NOTES = 'docs/releases/1.8.1.md'
const child = (architecture: string, digest: string) => ({ digest, platform: { os: 'linux', architecture } })
const CI = '.github/workflows/ci.yml'
const WORKFLOW = readFileSync(CI, 'utf8')
/** Its rehearsal job alone. The tests that stop a promotion at every call read it hundreds of times. */
const REHEARSAL = stringify({ jobs: { 'qa-deploy': parse(WORKFLOW).jobs['qa-deploy'] } })
const index = {
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: [child('amd64', AMD), child('arm64', ARM)]
}
const BODY = releaseBody(
  { readFile: (_, path) => (path === NOTES ? releaseNotesFile('1.8.1') : changelog) },
  COMMIT,
  '1.8.1'
)
const release = (tag: string, assets: string[] = []): Release => ({
  tag,
  draft: false,
  prerelease: false,
  body: tag === 'v1.8.1' ? BODY : 'notes',
  assets
})

const pull = (change: Partial<PullRequest> = {}): PullRequest => ({
  number: 9,
  merged: true,
  mergeCommit: COMMIT,
  base: 'main',
  head: `${RELEASE_BRANCH}--components--aira`,
  author: RELEASE_AUTHOR,
  labels: ['keep', PENDING],
  ...change
})

class Interrupted extends Error {}

const job = (name: string, attempt: number, startedAt: number, completedAt: number, conclusion = 'success') => ({
  name,
  run: 7,
  headSha: COMMIT,
  attempt,
  conclusion: conclusion as string | null,
  startedAt: startedAt as number | null,
  completedAt: completedAt as number | null,
  steps: name === 'qa-deploy' ? [{ name: REHEARSED, conclusion: 'success' as string | null }] : []
})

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
      'CHANGELOG.md': changelog,
      [CI]: REHEARSAL,
      [NOTES]: releaseNotesFile('1.8.1')
    } as Record<string, string>,
    tags: new Map([['v1.8.0', PRIOR]]),
    releases: [release('v1.8.0', ['release-record.json'])],
    images: new Map([
      ['v1.8.0', OLD],
      ['v1.8', OLD],
      ['stable', OLD],
      [SHA_TAG, INDEX]
    ]),
    index: structuredClone(index) as { mediaType: string; manifests: ReturnType<typeof child>[] },
    provenance: new Map(
      [INDEX, AMD, ARM].map((digest) => [digest, { workflow: 'ci.yml', commit: COMMIT, run: 7, attempt: 1 }])
    ),
    records: new Map<string, unknown[]>([[`${READY_TYPE} ${OLD}`, [PREVIOUS]]]),
    assets: new Map([['v1.8.0', JSON.stringify(PREVIOUS)]]),
    pulls: [pull()],
    runs: [
      {
        id: 7,
        attempt: 3,
        path: CI,
        headSha: COMMIT,
        headBranch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success'
      }
    ] as ReturnType<Ops['ciRuns']>,
    jobs: new Map([[7, [job('image-index', 1, 10, 20), job('qa-deploy', 1, 30, 40)]]]),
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
      throw new WriteRejected('request refused')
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
      alive()
      state.now += ms
    },
    readFile: (commit, path) => {
      alive()
      expect(commit).toBe(COMMIT)
      const content = state.files[path]
      if (content === undefined) throw new Error(`no ${path} at ${commit}`)
      return content
    },
    tree: () => sha('c'),
    mainHead: () => {
      read('main')
      return state.head
    },
    onMain: (commit) => state.main.has(commit),
    tagCommit: (tag) => {
      read(`release:${tag}`)
      state.log.push(`read tag:${tag}`)
      return state.tags.get(tag) ?? null
    },
    releases: () => {
      read(`release:${inputs.tag}`)
      state.log.push(`read asset:${inputs.tag}`)
      return structuredClone(state.releases)
    },
    latestTag: () => {
      read('latest')
      return state.latest
    },
    ciRuns: () => structuredClone(state.runs),
    ciJobs: (run) => state.jobs.get(run) ?? [],
    createTag: (tag, commit) =>
      write(`tag:${tag}`, () => {
        if (state.tags.has(tag)) throw new WriteRejected('Reference already exists')
        state.tags.set(tag, commit)
      }),
    createRelease: ({ tag, commit, notes }) =>
      write(`release:${tag}`, () => {
        expect(state.tags.get(tag)).toBe(commit)
        expect(state.releases.some((entry) => entry.tag === tag)).toBe(false)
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
      return [{ run: signed.run, attempt: signed.attempt }]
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
      write(`tagged:${number}`, () => {
        // As GitHub does: adding a label that is there changes nothing.
        const found = state.pulls.find((entry) => entry.number === number)!
        if (!found.labels.includes(label)) found.labels.push(label)
      }),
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

  /**
   * The three script phases with the two `actions/attest` steps between them, as the workflow runs them: every phase
   * is its own process, so it gets its own promotion object and remembers nothing.
   */
  const run = () => {
    state.dead = false
    const deadline = state.now + BUDGET.deadlineMs
    const phase = () => createPromotion(ops, inputs, deadline)
    const prepared = phase().prepare()
    if (!prepared.signed) attest(CANDIDATE_TYPE, prepared.candidate)
    const published = phase().publish()
    if (!published.signed) attest(READY_TYPE, published.ready)
    phase().finish()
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
  'tag:v1.8.1',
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
      ciAttempt: 1,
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

  it.each(ALL.filter((dest) => !dest.startsWith('record:')))(
    'never repeats a refused %s write; a rerun does',
    (dest) => {
      const w = world()
      w.state.failBefore.set(dest, 1)
      expect(() => w.run()).toThrow(/was refused; run the promotion again/)
      expect(w.state.writes).toEqual(ALL.slice(0, ALL.indexOf(dest)))
      w.run()
      expect(w.state.writes).toEqual(ALL)
    }
  )

  it('stops when a failed write left a different value', () => {
    const w = world()
    w.ops.tagImage = (tag) => {
      w.state.images.set(tag, OTHER)
      throw new Error('timed out')
    }
    expect(() => w.run()).toThrow(/unexpected value/)
  })

  it('resumes from a git tag at the commit that has no release', () => {
    const w = world()
    w.state.tags.set('v1.8.1', COMMIT)
    w.run()
    expect(w.state.writes).toEqual(ALL.filter((dest) => dest !== 'tag:v1.8.1'))
  })

  it.each(ALL.slice(1))('does not write %s twice when a second run overtakes the first', (dest) => {
    const w = world()
    // Armed once the candidate record exists, so the second run overtakes a run that is already publishing.
    during(w, 1, /^(asset|tag):/.test(dest) ? 'release:v1.8.1' : dest, () => w.run())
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
    [
      'with a failed qa-deploy job',
      (w: World) => w.state.jobs.set(7, [job('image-index', 1, 10, 20), job('qa-deploy', 1, 30, 40, 'failure')])
    ],
    ['without a qa-deploy job', (w: World) => w.state.jobs.set(7, [job('image-index', 1, 10, 20)])],
    ['without an image-index job', (w: World) => w.state.jobs.set(7, [job('qa-deploy', 1, 30, 40)])]
  ])('refuses exact CI that is %s, whatever a neighbour commit shows', (_, change) => {
    refuses((w) => {
      change(w)
      w.state.runs.push({ ...w.state.runs[0]!, id: 8, headSha: PRIOR, status: 'completed', conclusion: 'success' })
      w.state.runs.at(-1)!.event = 'push'
      const neighbour = [job('image-index', 1, 1, 2), job('qa-deploy', 1, 3, 4)]
      w.state.jobs.set(
        8,
        neighbour.map((entry) => ({ ...entry, run: 8, headSha: PRIOR }))
      )
    }, ci)
  })

  it.each([INDEX, AMD, ARM])('refuses missing or forged provenance for %s', (digest) => {
    refuses((w) => w.state.provenance.delete(digest), /no provenance/)
    const signed = { workflow: 'ci.yml', commit: COMMIT, run: 7, attempt: 1 }
    refuses((w) => w.state.provenance.set(digest, { ...signed, workflow: 'other.yml' }), /no provenance/)
    refuses((w) => w.state.provenance.set(digest, { ...signed, commit: PRIOR }), /no provenance/)
    refuses((w) => w.state.provenance.set(digest, { ...signed, run: 8 }), /does not name CI run 7 attempt 1/)
    refuses((w) => w.state.provenance.set(digest, { ...signed, attempt: 2 }), /does not name CI run 7 attempt 1/)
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
    w.attest(CANDIDATE_TYPE, createPromotion(w.ops, inputs, 1000).prepare().candidate)
    const promotion = createPromotion(w.ops, inputs, 1000)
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
    w.state.interruptAfter = 4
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
    expect(w.state.writes).toEqual([])
  })

  it('never replaces a different release asset', () => {
    const w = world()
    publishedAtStart(w)
    w.state.releases.at(-1)!.assets.push('release-record.json')
    w.state.assets.set('v1.8.1', '{}\n')
    expect(() => w.run()).toThrow(/different value/)
    expect(w.state.writes).toEqual([])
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
    w.state.failBefore.set('tagged:9', 1)
    expect(() => w.run()).toThrow(/was refused; run the promotion again/)
    const published = [...w.state.writes]
    expect(published).toEqual(ALL.slice(0, -2))
    w.state.head = sha('d')
    w.run()
    expect(w.state.writes).toEqual([...published, 'tagged:9', 'pending:9'])
  })

  it('writes no label when already tagged', () => {
    const w = world()
    publishedAtStart(w)
    w.state.pulls = [pull({ labels: [TAGGED] })]
    w.run()
    expect(w.state.writes).toEqual(ALL.slice(0, -2).filter((dest) => !/^(image|tag|release):v1\.8\.1$/.test(dest)))
  })

  it.each([
    ['no pull request', []],
    ['two pull requests', [pull(), pull({ number: 10 })]],
    ['another author', [pull({ author: 'github-actions[bot]' })]],
    ['another branch', [pull({ head: 'fix/x' })]],
    ['an unmerged pull request', [pull({ merged: false })]],
    ['a pull request merged as another commit', [pull({ mergeCommit: PRIOR })]]
  ])('fails on %s before the first write', (_, pulls) => {
    const w = world()
    w.state.pulls = pulls
    expect(() => w.run()).toThrow(/Expected one merged release pull request/)
    expect(w.state.writes).toEqual([])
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

  it.each(['v1.8', 'stable'])('stops before publication when the owner of %s cannot be determined', (channel) => {
    const w = world()
    w.state.images.set(channel, OTHER)
    expect(() => w.run()).toThrow(/Cannot determine/)
    expect(w.state.images.get(channel)).toBe(OTHER)
    expect(w.state.writes).toEqual([])
  })

  it('stops when a newer version that is not published holds a channel', () => {
    const w = world()
    w.state.images.set('v1.8.2', OTHER)
    w.state.images.set('stable', OTHER)
    expect(() => w.run()).toThrow(/Cannot determine/)
    expect(w.state.writes).toEqual([])
  })
})

/** Runs `change` at the nth read of `dest` after the given number of writes. */
function during(w: World, writes: number, dest: string, change: () => void, nth = 1) {
  const arm = (left: number) => {
    w.state.onRead = { dest, run: () => (left > 1 ? arm(left - 1) : change()) }
  }
  if (!writes) arm(nth)
  w.state.afterWrite = (written) => {
    if (written === writes) arm(nth)
  }
}

describe('channel tags', () => {
  it.each([
    ['v1.8', 4],
    ['stable', 5]
  ])('never overwrites a newer release that takes %s while it is being read', (channel, writes) => {
    for (const nth of [1, 2]) {
      const w = world()
      during(
        w,
        writes,
        `image:${channel}`,
        () => {
          newerRelease(w)
          w.state.images.set('v1.8.2', OTHER)
          w.state.images.set(channel, OTHER)
        },
        nth
      )
      expect(() => w.run()).toThrow()
      expect(w.state.images.get(channel)).toBe(OTHER)
      expect(w.state.writes).toEqual(ALL.slice(0, writes))
    }
  })

  it('does not move stable once the release was deleted', () => {
    const w = world()
    w.state.afterWrite = (written) => {
      if (written === 5) w.state.releases.pop()
    }
    expect(() => w.run()).toThrow()
    expect(w.state.images.get('stable')).toBe(OLD)
    expect(w.state.writes).toEqual(ALL.slice(0, 5))
  })

  it.each(['v1.8', 'stable'])('reads release, tag, version and channel, in that order, before writing %s', (name) => {
    const w = world()
    w.run()
    const at = w.state.log.indexOf(`write image:${name}`)
    const before = w.state.log.slice(0, at)
    const since = before.slice(before.findLastIndex((entry) => entry.startsWith('write ')) + 1)
    for (const read of ['read latest', 'read asset:v1.8.1', 'read tag:v1.8.1']) expect(since).toContain(read)
    expect(since.slice(-2)).toEqual(['read image:v1.8.1', `read image:${name}`])
  })
})

describe('the git tag at release time', () => {
  it.each([
    ['another commit takes the tag', (w: World) => w.state.tags.set('v1.8.1', PRIOR), /resolves to/],
    ['main moves', (w: World) => (w.state.head = sha('d')), /no longer the head/]
  ])('creates no release when %s after the first guard', (_, change, message) => {
    const w = world()
    during(w, 2, 'main', () => change(w), 2)
    expect(() => w.run()).toThrow(message)
    expect(w.state.writes).toEqual(ALL.slice(0, 2))
  })
})

describe('a lost or refused tag creation', () => {
  const create = (change: (w: World) => void) => {
    const w = world()
    w.ops.createTag = () => {
      change(w)
      throw new WriteRejected('Reference already exists')
    }
    return w
  }

  it('creates no release when another commit wins the tag', () => {
    const w = create((w) => w.state.tags.set('v1.8.1', PRIOR))
    expect(() => w.run()).toThrow(/resolves to|unexpected value/)
    expect(w.state.writes).toEqual(ALL.slice(0, 2))
  })

  it('goes on when the refused ref already names the commit', () => {
    const w = create((w) => w.state.tags.set('v1.8.1', COMMIT))
    w.run()
    expect(w.state.writes).toEqual(ALL.filter((dest) => dest !== 'tag:v1.8.1'))
  })
})

describe('the deployed build', () => {
  const rebuilt = (w: World) => {
    w.state.jobs.set(7, [job('image-index', 1, 10, 20), job('image-index', 2, 50, 60), job('qa-deploy', 2, 70, 80)])
    w.state.images.set(SHA_TAG, OTHER)
  }

  it('refuses the digest of an earlier attempt that was never deployed', () => {
    const w = world()
    rebuilt(w)
    expect(() => w.run()).toThrow(/sha-bbbbbbb does not hold/)
    // Even with the commit tag back on it, its provenance names the attempt that was not deployed.
    w.state.images.set(SHA_TAG, INDEX)
    expect(() => w.run()).toThrow(/does not name CI run 7 attempt 2/)
    expect(w.state.writes).toEqual([])
  })

  it('refuses a digest that the commit tag no longer holds', () => {
    const w = world()
    w.state.images.set(SHA_TAG, OTHER)
    expect(() => w.run()).toThrow(/sha-bbbbbbb/)
    expect(w.state.writes).toEqual([])
  })

  it('refuses a deployment that started before the newest index job completed', () => {
    const w = world()
    w.state.jobs.set(7, [job('image-index', 1, 10, 20), job('qa-deploy', 1, 30, 40), job('image-index', 2, 50, 60)])
    expect(() => w.run()).toThrow(/No successful main push CI run/)
    expect(w.state.writes).toEqual([])
  })

  it('takes the first attempt of an index job that a re-run only copied', () => {
    const w = world()
    w.state.jobs.set(7, [job('image-index', 2, 10, 20), job('image-index', 1, 10, 20), job('qa-deploy', 2, 30, 40)])
    w.run()
    expect(JSON.parse(w.state.assets.get('v1.8.1')!)).toMatchObject({ ciRun: 7, ciAttempt: 1 })
  })
})

describe('checks of an existing state before the first write', () => {
  const stops = (change: (w: World) => void, message: RegExp) => {
    const w = world()
    publishedAtStart(w)
    change(w)
    expect(() => w.run()).toThrow(message)
    expect(w.state.writes).toEqual([])
  }
  const body = (w: World) => w.state.releases.at(-1)!

  it('refuses a release body that was edited, and accepts other line endings', () => {
    stops((w) => (body(w).body = body(w).body.replace('* a fix', '')), /body differs/)
    stops((w) => (body(w).body += '\n'), /body differs/)
    const w = world()
    publishedAtStart(w)
    body(w).body = body(w).body.replace(/\n/g, '\r\n')
    w.run()
    expect(w.state.writes.at(-1)).toBe('pending:9')
  })

  it('refuses a missing release pull request, or one with neither label', () => {
    stops((w) => (w.state.pulls = []), /Expected one merged release pull request/)
    stops((w) => (w.state.pulls = [pull({ labels: ['keep'] })]), /label/)
  })

  it('refuses the tagged label or a ready record without a published release', () => {
    const tagged = world()
    tagged.state.pulls = [pull({ labels: [TAGGED] })]
    expect(() => tagged.run()).toThrow(/label/)
    expect(tagged.state.writes).toEqual([])

    const done = world()
    done.run()
    done.state.releases.pop()
    done.state.tags.delete('v1.8.1')
    done.state.latest = 'v1.8.0'
    done.state.pulls = [pull()]
    expect(() => done.run()).toThrow(/ready record/)
    expect(done.state.writes).toEqual(ALL)
  })
})

describe('a write with an unknown result', () => {
  const lost = (w: World, apply?: (digest: string) => void) => {
    let calls = 0
    let later: (() => void) | undefined
    w.ops.tagImage = (_, digest) => {
      calls++
      later = apply && (() => apply(digest))
      throw new Error('timed out')
    }
    const sleep = w.ops.sleep
    w.ops.sleep = (ms) => {
      sleep(ms)
      later?.()
    }
    return () => calls
  }

  it('reads back until the deadline and starts no other write', () => {
    const w = world()
    const calls = lost(w)
    expect(() => w.run()).toThrow(/unknown/)
    expect(calls()).toBe(1)
    expect(w.state.now).toBeGreaterThanOrEqual(BUDGET.deadlineMs)
    expect(w.state.writes).toEqual(ALL.slice(0, 1))
  })

  it('goes on once a late write is read back', () => {
    const w = world()
    const calls = lost(w, (digest) => w.state.images.set('v1.8.1', digest))
    w.ops.tagImage = ((original) => (tag: string, digest: string) => {
      if (tag === 'v1.8.1') return original(tag, digest)
      w.state.images.set(tag, digest)
    })(w.ops.tagImage)
    w.run()
    expect(calls()).toBe(1)
    expect(w.state.images.get('stable')).toBe(INDEX)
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
    const writes = BUDGET.writes * BUDGET.writeTimeoutMs
    const waits = BUDGET.records * BUDGET.recordWaitMs + BUDGET.settleMs
    const attest = BUDGET.records * BUDGET.attestStepMinutes * 60_000
    expect(writes + waits + attest).toBeLessThanOrEqual(BUDGET.deadlineMs)
    expect(BUDGET.writes).toBe(ALL.filter((dest) => !dest.startsWith('record:')).length)
  })
})

describe('a restart after an unresolved channel write', () => {
  /** The first run loses its `stable` write; `land` makes it arrive later. */
  const unresolved = () => {
    const w = world()
    const send = w.ops.tagImage
    w.ops.tagImage = (tag, digest) => {
      if (tag === 'stable') throw new Error('timed out')
      send(tag, digest)
    }
    expect(() => w.run()).toThrow(/unknown/)
    w.ops.tagImage = send
    return { w, land: () => w.state.images.set('stable', INDEX) }
  }

  it('reads the channels again after 30 seconds and writes nothing when one moved', () => {
    const { w, land } = unresolved()
    const before = [...w.state.writes]
    const sleep = w.ops.sleep
    w.ops.sleep = (ms) => {
      expect(ms).toBeGreaterThanOrEqual(30_000)
      expect(w.state.writes).toEqual(before)
      land()
      sleep(ms)
      w.ops.sleep = sleep
    }
    expect(() => w.run()).toThrow(/changed while settling/)
    expect(w.state.writes).toEqual(before)
    w.run()
    expect(w.state.writes).toEqual(ALL.filter((dest) => dest !== 'image:stable'))
  })

  it('waits only when a candidate record has no ready record', () => {
    const fresh = world()
    fresh.run()
    fresh.run()
    expect(fresh.state.now).toBe(0)
    const { w } = unresolved()
    const start = w.state.now
    w.run()
    expect(w.state.now - start).toBe(BUDGET.settleMs)
  })
})

describe('the qa-deploy job at the release commit', () => {
  /** The workflow of this repository with one change to its rehearsal. */
  const changed = (from: string | RegExp, to: string) => {
    const start = WORKFLOW.indexOf('\n  qa-deploy:')
    const job = WORKFLOW.slice(start).replace(from, to)
    expect(job, String(from)).not.toBe(WORKFLOW.slice(start))
    return WORKFLOW.slice(0, start) + job
  }
  const stops = (ci: string) => {
    const w = world()
    w.state.files[CI] = ci
    expect(() => w.run()).toThrow(/qa_deploy_not_by_digest/)
    expect(w.state.writes).toEqual([])
  }

  it('accepts the qa-deploy job of this repository', () => {
    const w = world()
    w.state.files[CI] = WORKFLOW
    w.run()
    expect(w.state.writes).toEqual(ALL)
  })

  const candidate = '--candidate "ghcr.io/tolonglabs/aira@$INDEX_DIGEST"'
  const named = 'name: Rehearse from'
  it.each<[string, string | RegExp, string]>([
    ['another candidate', /(Rehearse from[\s\S]*?needs\.)image-index/, '$1image-build'],
    ['no dependency on the index job', 'image, image-index]', 'image]'],
    ['a tag only', candidate, ''],
    ['another repository', /(Rehearse from[\s\S]*?)tolonglabs\/aira@\$INDEX/, '$1other/aira@$$INDEX'],
    [
      'the candidate as its own baseline',
      'aira@$BASELINE_DIGEST" --baseline-version',
      'aira@$INDEX_DIGEST" --baseline-version'
    ],
    [
      'another baseline in the environment',
      /BASELINE_DIGEST: \$\{\{ steps\.baseline\.outputs\.digest \}\}\n {10}CASES/,
      'BASELINE_DIGEST: ${{ needs.image-index.outputs.digest }}\n          CASES'
    ],
    ['fewer required cases', 'upgrade,bad-candidate', 'bad-candidate'],
    ['no report check', /jq -e --arg candidate[\s\S]*$/, 'true\n'],
    ['a report check that cannot fail', '> /dev/null\n', '> /dev/null || true\n'],
    ['a commented command', 'bun tests', '# bun tests'],
    ['a step that may fail', named, `continue-on-error: true\n        ${named}`],
    ['a disabled step', named, `if: false\n        ${named}`],
    ['a job that may fail', '    needs:', '    continue-on-error: true\n    needs:'],
    ['a disabled job', /\n {4}if: .*\n/, '\n    if: false\n'],
    ['no qa-deploy job', '  qa-deploy:', '  other:'],
    ['a qa-deploy job under another name', '  qa-deploy:\n', '  qa-deploy:\n    name: rehearsal\n'],
    ...[
      'Rehearse from 1.8.0 sha256:0',
      'Rehearse from ${{ steps.baseline.outputs.version }}',
      "${{ 'Rehearse' }} from 1.8.0"
    ].map((name): [string, string | RegExp, string] => [
      `a second step named ${name}`,
      '      - name: Pull both',
      `      - name: ${JSON.stringify(name)}\n        run: 'true'\n      - name: Pull both`
    ])
  ])('stops for %s', (_, from, to) => stops(changed(from, to)))

  it('stops for another job that is shown as qa-deploy', () =>
    stops(WORKFLOW.replace('\n  image-index:\n', '\n  image-index:\n    name: qa-deploy\n')))
})

describe('everything already written is checked before the next write', () => {
  it.each([3, 4, 5])('stops when the version tag changes after write %i', (count) => {
    const w = world()
    w.state.afterWrite = (written) => {
      if (written === count) w.state.images.set('v1.8.1', OTHER)
    }
    expect(() => w.run()).toThrow(/v1\.8\.1/)
    expect(w.state.writes).toEqual(ALL.slice(0, count))
  })

  it.each([4, 5, 6])('stops when the git tag moves after write %i', (count) => {
    const w = world()
    w.state.afterWrite = (written) => {
      if (written === count) w.state.tags.set('v1.8.1', PRIOR)
    }
    expect(() => w.run()).toThrow(/resolves to|unexpected value/)
    expect(w.state.writes).toEqual(ALL.slice(0, count))
  })

  it('reads the version image and then the tag last before it creates the release', () => {
    const w = world()
    w.run()
    const at = w.state.log.indexOf('write release:v1.8.1')
    expect(w.state.log.slice(at - 3, at)).toEqual(['read image:v1.8.1', 'read release:v1.8.1', 'read tag:v1.8.1'])
  })

  it('stops when the minor tag changes before stable moves', () => {
    const w = world()
    // After the minor tag was read back, while the checks before `stable` run.
    during(w, 5, 'latest', () => w.state.images.set('v1.8', OTHER))
    expect(() => w.run()).toThrow(/v1\.8 no longer/)
    expect(w.state.writes).toEqual(ALL.slice(0, 5))
  })
})

describe('a late write seen only by a later phase', () => {
  it.each(['v1.8', 'stable'])('never reports success when %s goes back between the two label writes', (channel) => {
    const w = world()
    w.state.afterWrite = (written) => {
      if (ALL[written - 1] === 'tagged:9') w.state.images.set(channel, OLD)
    }
    expect(() => w.run()).toThrow(`Image tag ${channel}`)
    expect(w.state.writes).toEqual(ALL.slice(0, -1))
  })

  it.each(['v1.8', 'stable'])('uploads no asset once %s went back while the ready record was read', (channel) => {
    const w = world()
    // The second read of the ready record after it was signed is the one that `finish` waits on.
    during(w, 7, `record:${READY_TYPE}`, () => w.state.images.set(channel, OLD), 2)
    expect(() => w.run()).toThrow(`Image tag ${channel}`)
    expect(w.state.writes).toEqual(ALL.slice(0, 7))
  })

  it('reads both channels once more after the last label write', () => {
    const w = world()
    w.run()
    const after = w.state.log.slice(w.state.log.indexOf('write pending:9'))
    expect(after).toEqual(expect.arrayContaining(['read image:v1.8', 'read image:stable']))
  })
})

/** Runs `change` just before the adapter call number `at`, counted over every phase. Returns what that call was. */
function atCall(w: World, at: number, change: () => void) {
  const seen = { calls: 0, name: '', writesBefore: 0 }
  const ops = w.ops as unknown as Record<string, (...args: unknown[]) => unknown>
  for (const [name, original] of Object.entries(ops))
    ops[name] = (...args) => {
      if (seen.calls++ === at) {
        seen.name = name
        seen.writesBefore = w.state.writes.length
        change()
      }
      return original(...args)
    }
  return seen
}

const outcome = (run: () => void) => {
  try {
    run()
    return 'success'
  } catch {
    return 'stopped'
  }
}

/** Every adapter call of one complete promotion, as the moment at which something else happens. */
const moments = () => {
  const w = world()
  const seen = atCall(w, -1, () => {})
  w.run()
  return Array.from({ length: seen.calls }, (_, at) => at)
}

describe('phase boundaries, at every adapter call', () => {
  it.each(['v1.8', 'stable'])('never succeeds, then writes, with an older %s that landed late', (channel) => {
    const broken = moments().filter((at) => {
      const w = world()
      const seen = atCall(w, at, () => w.state.images.set(channel, OLD))
      const result = outcome(w.run)
      // A landing after the last write may follow the last read; no run can see that.
      return result === 'success' && w.state.writes.length > seen.writesBefore && w.state.images.get(channel) !== INDEX
    })
    expect(broken).toEqual([])
  })

  it('never takes a channel from a newer release that finished in between, nor reports success', () => {
    const broken = moments().filter((at) => {
      const w = world()
      const seen = atCall(w, at, () => {
        newerRelease(w)
        for (const name of ['v1.8.2', 'v1.8', 'stable']) w.state.images.set(name, OTHER)
      })
      const result = outcome(w.run)
      // The one open instant: between the last read and the channel write itself.
      if (seen.name === 'tagImage') return false
      const taken = ['v1.8', 'stable'].some((name) => w.state.images.get(name) !== OTHER)
      return taken || (result === 'success' && w.state.writes.length > seen.writesBefore)
    })
    expect(broken).toEqual([])
  })

  const WRITES = ['createTag', 'createRelease', 'uploadAsset', 'addLabel', 'removeLabel', 'tagImage'] as const

  it.each(WRITES)('ends in one state when a %s request is lost and lands during a later run', (method) => {
    const complete = world()
    complete.run()
    const end = complete.snapshot()
    for (const at of moments()) {
      const w = world()
      const ops = w.ops as unknown as Record<string, (...args: unknown[]) => void>
      const send = ops[method]!
      let late: (() => void) | undefined
      ops[method] = (...args) => {
        ops[method] = send
        // A destination that already has the value, or the ref, takes the late request without a change.
        late = () => {
          const before = w.state.writes.length
          try {
            send(...args)
          } catch {}
          w.state.writes.length = before
        }
        // Nothing lands while this run polls, so its deadline may as well pass at once.
        w.ops.sleep = () => {
          w.state.now += BUDGET.deadlineMs
        }
        throw new Error('timed out')
      }
      const sleep = w.ops.sleep
      outcome(w.run)
      w.ops.sleep = sleep
      expect(late, method).toBeDefined()
      atCall(w, at, () => late!())
      outcome(w.run)
      w.run()
      expect(w.snapshot(), `${method} lands at call ${at}`).toEqual(end)
    }
  })
})

describe('a read-back that cannot be trusted', () => {
  const afterStable = (error: Error) => {
    const w = world()
    let armed = false
    const send = w.ops.tagImage
    w.ops.tagImage = (tag, digest) => {
      send(tag, digest)
      armed = tag === 'v1.8.1'
    }
    const read = w.ops.imageDigest
    w.ops.imageDigest = (tag) => {
      if (!armed) return read(tag)
      armed = false
      throw error
    }
    return w
  }

  it('stops on a malformed answer and writes nothing more', () => {
    const w = afterStable(new SyntaxError('Unexpected token'))
    expect(() => w.run()).toThrow(/Unexpected token/)
    expect(w.state.writes).toEqual(ALL.slice(0, 2))
  })

  it('reads again after a transport failure', () => {
    const w = afterStable(new TransportError('connection reset'))
    w.run()
    expect(w.state.writes).toEqual(ALL)
  })
})

describe('the CI evidence', () => {
  const stops = (change: (w: World) => void, message: RegExp) => {
    const w = world()
    change(w)
    expect(() => w.run()).toThrow(message)
    expect(w.state.writes).toEqual([])
  }
  const jobs = (w: World) => w.state.jobs.get(7)!

  it.each([
    ['another run', (w: World) => (jobs(w)[1]!.run = 8)],
    ['a neighbouring commit', (w: World) => (jobs(w)[1]!.headSha = PRIOR)],
    ['a later attempt than the run has', (w: World) => (jobs(w)[1]!.attempt = 4)]
  ])('stops on a job of %s', (_, change) => stops(change, /inconsistent/))

  it('refuses a deploy job of an earlier attempt than the index job', () => {
    stops(
      (w) => w.state.jobs.set(7, [job('image-index', 2, 10, 20), job('qa-deploy', 1, 30, 40)]),
      /No successful main push CI run/
    )
  })

  it('refuses a run of another workflow file', () => {
    stops((w) => (w.state.runs[0]!.path = '.github/workflows/other.yml'), /No successful main push CI run/)
  })
})

describe('signed records', () => {
  it('accepts identical copies, and stops on a different one', () => {
    const w = world()
    w.run()
    const key = `${CANDIDATE_TYPE} ${INDEX}`
    const [record] = w.state.records.get(key)!
    w.state.records.set(key, [record, structuredClone(record)])
    w.run()
    expect(w.state.writes).toEqual(ALL)
    w.state.records.get(key)!.push({ ...(record as object), ciRun: 8 })
    expect(() => w.run()).toThrow(/differs/)
  })

  it('signs again, harmlessly, when the first record is indexed late', () => {
    const w = world()
    const first = createPromotion(w.ops, inputs, BUDGET.deadlineMs).prepare()
    const again = createPromotion(w.ops, inputs, BUDGET.deadlineMs).prepare()
    expect([first.signed, again.signed]).toEqual([false, false])
    w.attest(CANDIDATE_TYPE, first.candidate)
    w.attest(CANDIDATE_TYPE, again.candidate)
    w.run()
    expect(w.state.writes).toEqual([`record:${CANDIDATE_TYPE}`, ...ALL])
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
  const attested = (predicate: unknown) => JSON.stringify([{ verificationResult: { statement: { predicate } } }])
  const attestation = attested({ a: 1 })
  const invocation = (id: string) => attested({ runDetails: { metadata: { invocationId: id } } })
  const provenance = invocation('https://github.com/TolongLabs/AIRA/actions/runs/7/attempts/2')

  /** The attestation list holds one entry; `verify` gives the answer. */
  const verifying = (answer: string) => adapter((args) => (args[0] === 'api' ? '[{"attestations":[{}]}]' : answer))

  it('binds provenance to the repository, signer workflow, ref and commit', () => {
    const { ops, calls } = verifying(provenance)
    expect(ops.verifyProvenance(AMD, COMMIT)).toEqual([{ run: 7, attempt: 2 }])
    expect(calls[1]!.args.join(' ')).toBe(
      `attestation verify oci://ghcr.io/tolonglabs/aira@${AMD} --repo TolongLabs/AIRA ` +
        '--signer-workflow TolongLabs/AIRA/.github/workflows/ci.yml --source-ref refs/heads/main ' +
        `--source-digest ${COMMIT} --limit 1000 --format json`
    )
    const elsewhere = invocation('https://github.com/other/repo/actions/runs/7/attempts/2')
    for (const answer of ['[]', '', 'null', '{}', attestation, elsewhere])
      expect(() => verifying(answer).ops.verifyProvenance(AMD, COMMIT)).toThrow()
  })

  it('verifies records against promote.yml, and tells absent from unreadable', () => {
    const found = adapter((args) => (args[0] === 'api' ? '[{"attestations":[{}]}]' : attestation))
    expect(found.ops.records(CANDIDATE_TYPE, INDEX)).toEqual([{ a: 1 }])
    expect(found.calls[1]!.args.join(' ')).toContain('.github/workflows/promote.yml')
    expect(found.calls[1]!.args).toContain(CANDIDATE_TYPE)
    expect(adapter(failing('gh: Not Found (HTTP 404)')).ops.records(READY_TYPE, INDEX)).toEqual([])
    expect(() => adapter(failing('gh: Server Error (HTTP 502)')).ops.records(READY_TYPE, INDEX)).toThrow()
    const missing = 'ERROR: ghcr.io/tolonglabs/aira:v1: not found\n'
    expect(adapter(failing(missing)).ops.imageDigest('v1')).toBeNull()
    expect(() => adapter(failing('exec: "docker-credential-x": not found')).ops.imageDigest('v1')).toThrow()
    expect(() => adapter(failing('ERROR: unauthorized')).ops.imageDigest('v1')).toThrow()
  })

  it.each(['', 'null', '{}', '[{"attestations":null}]', '[]'])('stops on the attestation list %j', (answer) => {
    expect(() => adapter(() => answer).ops.records(READY_TYPE, INDEX)).toThrow()
  })

  it.each(['', 'null', '{}', '"sha256:12"', `"${hex('g')}"`, `{"digest":"${INDEX}"}`])(
    'never reads the image answer %j as absent',
    (answer) => {
      expect(() => adapter(() => answer).ops.imageDigest('v1')).toThrow()
    }
  )

  it.each(['', 'null', '{}', '[{}]'])('stops on the malformed answer %j from every GitHub read', (answer) => {
    const { ops } = adapter(() => answer)
    const reads = [
      () => ops.mainHead(),
      () => ops.onMain(COMMIT),
      () => ops.releases(),
      () => ops.latestTag(),
      () => ops.ciRuns(COMMIT),
      () => ops.ciJobs(7),
      () => ops.pulls(COMMIT),
      () => ops.imageIndex(INDEX)
    ]
    for (const read of reads) expect(read).toThrow()
    if (answer !== '') expect(() => ops.tagCommit('v1.8.1')).toThrow()
  })

  const list = (length: number) => JSON.stringify([{ attestations: Array.from({ length }, () => ({})) }])
  const some = (length: number) => JSON.stringify(Array.from({ length }, () => JSON.parse(attestation)[0]))

  it.each([
    [2, 1],
    [1, 2]
  ])('stops when %i records are listed and %i verify', (listed, verified) => {
    const { ops } = adapter((args) => (args[0] === 'api' ? list(listed) : some(verified)))
    expect(() => ops.records(CANDIDATE_TYPE, INDEX)).toThrow(/records_mismatch/)
  })

  it('tells a transport failure from an answer it cannot parse', () => {
    expect(() => adapter(failing('ERROR: i/o timeout')).ops.imageDigest('v1')).toThrow(TransportError)
    expect(() => adapter(failing('gh: Server Error (HTTP 502)')).ops.releases()).toThrow(TransportError)
    expect(() => adapter(() => '', 5000, 5000).ops.releases()).toThrow(TransportError)
    for (const read of [() => adapter(() => '{').ops.releases(), () => adapter(() => '"x"').ops.imageDigest('v1')])
      expect(read).not.toThrow(TransportError)
  })

  it('reads every record, or stops', () => {
    const answering = (length: number) => adapter((args) => (args[0] === 'api' ? list(length) : some(length)))
    const many = answering(31)
    expect(many.ops.records(CANDIDATE_TYPE, INDEX)).toHaveLength(31)
    expect(many.calls[0]!.args).toEqual(expect.arrayContaining(['--paginate', '--slurp']))
    expect(many.calls[0]!.args.at(-1)).toContain('per_page=100')
    expect(many.calls[1]!.args.join(' ')).toContain('--limit 1000')
    expect(() => answering(1000).ops.records(CANDIDATE_TYPE, INDEX)).toThrow(/records_truncated/)
    expect(() => answering(1000).ops.verifyProvenance(AMD, COMMIT)).toThrow(/records_truncated/)
  })

  it('takes absence only from the exact answer for this reference', () => {
    const ref = 'ghcr.io/tolonglabs/aira:v1'
    expect(adapter(failing(`ERROR: ${ref}: manifest unknown\n`)).ops.imageDigest('v1')).toBeNull()
    for (const stderr of [
      `ERROR: ghcr.io/tolonglabs/aira@${OTHER}: manifest unknown`,
      'ERROR: manifest unknown',
      `ERROR: ${ref}0: not found`,
      `ERROR: ${ref}: not found\nERROR: unexpected status: 502 Bad Gateway`
    ])
      expect(() => adapter(failing(stderr)).ops.imageDigest('v1'), stderr).toThrow()
    const upstream = failing('gh: upstream said (HTTP 404) (HTTP 502)')
    expect(() => adapter(upstream).ops.latestTag()).toThrow()
  })

  it('stops on a job list that is shorter than its own count', () => {
    const { ops } = adapter(() => '[{"total_count":2,"jobs":[]}]')
    expect(() => ops.ciJobs(7)).toThrow(/incomplete/)
  })

  it('sends each write once, whatever the answer says', () => {
    for (const stderr of [
      'gh: Forbidden (HTTP 403)',
      'gh: POST "https://api.github.com/x":502 Bad Gateway (HTTP 403)',
      'gh: Server Error (HTTP 502)'
    ]) {
      const { ops, calls } = adapter(failing(stderr))
      expect(() => ops.addLabel(9, TAGGED)).toThrow()
      expect(calls).toHaveLength(1)
    }
  })

  it('stops early on an answer that speaks of a refusal, never on a timeout', () => {
    const label = (stderr: string) => () => adapter(failing(stderr)).ops.addLabel(9, TAGGED)
    expect(label('gh: Forbidden (HTTP 403)')).toThrow(WriteRejected)
    expect(label('ERROR: unexpected status from PUT request to https://ghcr.io/v2/x: 401 Unauthorized')).toThrow(
      WriteRejected
    )
    expect(label('gh: Server Error (HTTP 502)')).not.toThrow(WriteRejected)
    const late = adapter(() => {
      throw Object.assign(new Error('Command failed'), { stderr: 'HTTP 403', code: 'ETIMEDOUT' })
    })
    expect(() => late.ops.addLabel(9, TAGGED)).not.toThrow(WriteRejected)
  })

  it('creates the tag ref, then a release only for that existing tag', () => {
    const { ops, calls } = adapter(() => '')
    ops.createTag('v1.8.1', COMMIT)
    ops.createRelease({ tag: 'v1.8.1', commit: COMMIT, notes: 'n' })
    expect(calls[0]!.args.join(' ')).toBe(
      `api --method POST repos/TolongLabs/AIRA/git/refs -f ref=refs/tags/v1.8.1 -f sha=${COMMIT}`
    )
    expect(calls[1]!.args.slice(-4)).toEqual(['--latest', '--target', COMMIT, '--verify-tag'])
    expect(calls[1]).toMatchObject({ file: 'gh', input: 'n', timeout: BUDGET.writeTimeoutMs })
  })

  it('reads the run and attempt from a real `gh attestation verify` answer', () => {
    const answer = readFileSync('tests/fixtures/release/attestation-verify.json', 'utf8')
    expect(verifying(answer).ops.verifyProvenance(AMD, COMMIT)).toEqual([{ run: 7, attempt: 3 }])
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
        ? `[{"ref":"refs/tags/v1.8.1","object":{"type":"tag","sha":"${sha('e')}"}}]`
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

describe('hand-written release notes', () => {
  it.each([
    ['missing', undefined, 'cannot be read'],
    ['incomplete', releaseNotesFile('1.8.1').replace('## Recovery', '## Other'), 'notes_section_missing:recovery'],
    ['undated', releaseNotesFile('1.8.1').replace(/- \*\*Date.*\n/, ''), 'notes_undated']
  ])('stops before the first write when they are %s', (_name, content, message) => {
    const w = world()
    if (content === undefined) delete w.state.files[NOTES]
    else w.state.files[NOTES] = content
    expect(() => w.run()).toThrow(message)
    expect(w.state.writes).toEqual([])
  })

  it.each([
    ['None.', false],
    ['Manual: restart the timer.', true]
  ])('publishes the notes, then the changelog entry, which the updater reads: %s', (action, manual) => {
    const w = world()
    w.state.files[NOTES] = releaseNotesFile('1.8.1', action)
    w.run()
    const { body } = w.state.releases.at(-1)!
    expect(body).toBe(`${releaseNotesFile('1.8.1', action).trim()}\n\n${releaseNotes(changelog, '1.8.1')}`)
    expect(body.split('\n')).toContain(action)
    expect(body.replace(/\n/g, '\r\n').split(/\r?\n/).some(isManualLine)).toBe(manual)
  })
})

describe('the predecessor and operator lines of a record', () => {
  const recorded = (w: World) => JSON.parse(w.state.assets.get('v1.8.1')!)
  const refuses = (change: (w: World) => void, message: RegExp) => {
    const w = world()
    change(w)
    expect(() => w.run()).toThrow(message)
    expect(w.state.writes).toEqual([])
  }
  const previous = (w: World, record: object) => {
    w.state.assets.set('v1.8.0', JSON.stringify(record))
    w.state.records.set(`${READY_TYPE} ${OLD}`, [record])
  }

  it('signs the proven predecessor and the lines without their prefix', () => {
    const w = world()
    const action = 'Manual: move the key.\nAfterwards: restart the gateway.\nThen read the log.'
    w.state.files[NOTES] = releaseNotesFile('1.8.1', action)
    w.run()
    const added = {
      predecessor: { version: '1.8.0', digest: OLD },
      operator: { manual: ['move the key.'], afterwards: ['restart the gateway.'] }
    }
    expect(recorded(w)).toMatchObject(added)
    for (const type of [CANDIDATE_TYPE, READY_TYPE])
      expect(w.state.records.get(`${type} ${INDEX}`)).toEqual([expect.objectContaining(added)])
  })

  it('records empty lists when the notes ask for nothing', () => {
    const w = world()
    w.run()
    expect(recorded(w).operator).toEqual(NO_LINES)
  })

  it('takes the highest older published release, never a draft, a prerelease or itself on a rerun', () => {
    const w = world()
    w.state.releases.unshift(release('v1.7.0'), { ...release('v1.8.9'), draft: true })
    w.state.releases.push({ ...release('v1.8.0-rc.1'), prerelease: true })
    w.run()
    w.run()
    expect(recorded(w).predecessor).toEqual({ version: '1.8.0', digest: OLD })
    expect(w.state.writes).toEqual(ALL)
  })

  it.each<[string, (w: World) => void]>([
    ['no older release', (w) => (w.state.releases = [])],
    ['no record asset', (w) => (w.state.releases[0]!.assets = [])],
    ['an unreadable record', (w) => w.state.assets.set('v1.8.0', 'x')],
    ['an unsigned record', (w) => w.state.records.clear()],
    ['a differing signed record', (w) => w.state.records.set(`${READY_TYPE} ${OLD}`, [{ ...PREVIOUS, digest: OTHER }])],
    ['a record of another version', (w) => previous(w, { ...PREVIOUS, version: '1.7.0' })],
    ['a record of another commit', (w) => previous(w, { ...PREVIOUS, commit: COMMIT })],
    ['a record without the new fields', (w) => previous(w, { ...PREVIOUS, predecessor: undefined })]
  ])('refuses a predecessor with %s', (_, change) => refuses(change, /predecessor/))

  it('accepts a record without the new fields only as the pinned legacy baseline', () => {
    const { predecessor: _, operator: __, ...bare } = PREVIOUS
    for (const [digest, passes] of [
      [OLD, true],
      [OTHER, false]
    ] as const) {
      const w = world()
      previous(w, bare)
      const prepare = () => createPromotion(w.ops, inputs, BUDGET.deadlineMs, { version: '1.8.0', digest }).prepare()
      if (passes) expect(prepare().candidate.predecessor).toEqual({ version: '1.8.0', digest: OLD })
      else expect(prepare).toThrow(/predecessor/)
    }
  })

  it('pins v1.9.0 as the legacy baseline', () => {
    expect(LEGACY).toEqual({
      version: '1.9.0',
      digest: 'sha256:6d96c3cb1dfd1d3064caaa1aafd041f12095fe68359ac5977eb25a939d2e60de'
    })
  })

  it.each<[string, { name: string; conclusion: string }[]]>([
    ['no step', []],
    ['another version', [{ name: `Rehearse from 1.7.0 ${OLD}`, conclusion: 'success' }]],
    ['another digest', [{ name: `Rehearse from 1.8.0 ${OTHER}`, conclusion: 'success' }]],
    ['a skipped step', [{ name: REHEARSED, conclusion: 'skipped' }]]
  ])('refuses a rehearsal with %s', (_, steps) => {
    refuses((w) => (w.state.jobs.get(7)![1]!.steps = steps), /did not rehearse from 1\.8\.0/)
  })
})

describe('the rehearsal that counts', () => {
  const OTHER_BASE = `Rehearse from 1.8.0 ${OTHER}`
  const index = job('image-index', 1, 10, 20)
  const rehearsed = (attempt: number, at: number, name = REHEARSED, conclusion = 'success') => ({
    ...job('qa-deploy', attempt, at, at + 10, conclusion),
    steps: [{ name, conclusion }]
  })
  const attempt = (...jobs: ReturnType<typeof rehearsed>[]) => {
    const w = world()
    w.state.jobs.set(7, [index, ...jobs])
    return w
  }

  it.each<[string, ReturnType<typeof rehearsed>]>([
    ['another baseline', rehearsed(2, 50, OTHER_BASE)],
    ['a failure', rehearsed(2, 50, REHEARSED, 'failure')]
  ])('is the latest one run, so an older pass does not cover %s', (_, later) => {
    for (const jobs of [
      [rehearsed(1, 30), later],
      [later, rehearsed(1, 30)]
    ]) {
      const w = attempt(...jobs)
      expect(() => w.run()).toThrow(/qa-deploy/)
      expect(w.state.writes).toEqual([])
    }
  })

  it.each<[string, string[]]>([
    ['only another', [OTHER_BASE, OTHER_BASE]],
    ['the right one and another', [REHEARSED, OTHER_BASE]],
    ['another and then the right one', [OTHER_BASE, REHEARSED]],
    ['the right one twice', [REHEARSED, REHEARSED]]
  ])('has exactly one rehearsal step, not %s', (_, names) => {
    const both = { ...rehearsed(1, 30), steps: names.map((name) => ({ name, conclusion: 'success' })) }
    const w = attempt(both)
    expect(() => w.run()).toThrow(/did not rehearse from 1\.8\.0/)
    expect(w.state.writes).toEqual([])
  })

  it('reads a copied job by the time it really ran', () => {
    const w = attempt(rehearsed(1, 30, OTHER_BASE), rehearsed(2, 50), rehearsed(3, 30, OTHER_BASE))
    w.run()
    expect(w.state.writes).toEqual(ALL)
  })
})
