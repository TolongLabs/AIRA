// The rehearsal harness with a fake Docker: what it starts, as whom, and from which image (host-upgrade.ts).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { isolate } from '../../scripts/updater/rehearsal.js'
import { tmpDir } from '../support/tmp.js'

const [CANDIDATE, BASELINE] = ['fixture/candidate', 'fixture/baseline']
const runner = `${process.getuid!()}:${process.getgid!()}`

/** Records every call. It lets the install start as far as the model, which it refuses. */
const FAKE = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const own = path.dirname(process.argv[1]), args = process.argv.slice(2), line = args.join(' ')
fs.appendFileSync(path.join(own, 'calls'), JSON.stringify(args) + '\\n')
const { repo, shipped, seeded } = JSON.parse(fs.readFileSync(path.join(own, 'settings.json'), 'utf8'))
const say = (text) => process.stdout.write(text)
const versions = (count) => Array.from({ length: count }, (_, at) => at + 1)
if (line.includes('{{json .Config.Env}}')) say(JSON.stringify(['AIRA_BUILD_SHA=' + 'a'.repeat(40)]))
else if (line.includes('{{json .Config.Labels}}')) say(JSON.stringify({ 'io.tolonglabs.aira.host': '1' }))
else if (line.includes('{{json .Mounts}}')) say('[]')
else if (line.startsWith('compose ') && line.includes(' ps ')) say('core')
else if (line.includes('/app/dist/src/storage/migrations')) {
  const image = args.at(-2)
  say(versions(shipped[image]).map((n) => String(n).padStart(4, '0') + '_x.sql').join('\\n'))
} else if (args[0] === 'cp' && args[1].endsWith(':/app/host/.')) {
  fs.mkdirSync(path.join(args[2], 'deploy'), { recursive: true })
  for (const file of ['config.yml', 'deploy/compose.yml'])
    fs.copyFileSync(path.join(repo, file), path.join(args[2], file))
} else if (args[0] === 'cp' && args[1].endsWith('/node')) fs.symlinkSync(process.execPath, args[2])
else if (line.endsWith(' seed.mjs')) {
  const data = args.find((arg) => arg.endsWith(':/data')).slice(0, -6)
  fs.copyFileSync(path.join(path.dirname(data), 'compose.yml'), path.join(own, 'compose.yml'))
  const db = new (require('node:sqlite').DatabaseSync)(path.join(data, 'aira.db'))
  db.exec('CREATE TABLE schema_migration (version INTEGER)')
  for (const n of versions(seeded ?? shipped[args.at(-2)])) db.exec('INSERT INTO schema_migration VALUES (' + n + ')')
} else if (args[0] === 'run' && line.includes('-model ')) process.exit(1)
`

function rehearse(name: string, settings: { baseline?: boolean; shipped?: number; seeded?: number } = {}) {
  const bin = tmpDir('aira-harness-test-')
  writeFileSync(join(bin, 'docker'), FAKE, { mode: 0o700 })
  const shipped = { [CANDIDATE]: 32, [BASELINE]: settings.shipped ?? 31 }
  writeFileSync(join(bin, 'settings.json'), JSON.stringify({ repo: resolve('.'), shipped, seeded: settings.seeded }))
  const from = settings.baseline === false ? [] : ['--baseline', BASELINE, '--baseline-version', '1.9.0']
  const args = ['tests/install/host-upgrade.ts', '--candidate', CANDIDATE, ...from, '--only', name, '--slot', '0']
  const result = spawnSync('bun', args, {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` }
  })
  const calls = readFileSync(join(bin, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .map((entry) => JSON.parse(entry) as string[])
  const compose = join(bin, 'compose.yml')
  return {
    output: `${result.stdout}${result.stderr}`,
    seed: calls.find((call) => call.at(-1) === 'seed.mjs'),
    model: calls.find((call) => call[0] === 'run' && call.some((arg) => arg.endsWith('-model'))),
    running: calls.find((call) => call[0] === 'image' && call[1] === 'tag')?.[2],
    created: calls.some((call) => call[0] === 'compose' && call.includes('create')),
    compose: existsSync(compose) ? parse(readFileSync(compose, 'utf8')) : undefined
  }
}

describe('the rehearsal install', () => {
  // A hosted runner's user is not the image's, and the fixture folders stay private to it.
  it('runs the seed, the core and the model as the user who owns its folders', () => {
    const run = rehearse('upgrade')
    expect(run.compose?.services.aira.user, run.output).toBe(runner)
    for (const call of [run.seed, run.model]) expect(call?.join(' '), run.output).toContain(`--user ${runner}`)
  })

  it("keeps that user in the installer's rehearsal copy", () => {
    const config = { services: { aira: { user: runner, volumes: [] } } }
    expect(isolate(config, 'p', '/tmp/x', 'sha256:x', 'id').services.aira).toMatchObject({ user: runner })
  })

  it.each(['upgrade', 'dies-after-migration'])('is seeded and started by the published baseline for %s', (name) => {
    const run = rehearse(name)
    expect([run.running, run.seed?.at(-2)], run.output).toEqual([BASELINE, BASELINE])
  })

  it.each<[string, Parameters<typeof rehearse>[1]]>([
    ['killed-switch', {}],
    ['upgrade', { baseline: false }]
  ])('is the candidate for %s with %o', (name, settings) => {
    const run = rehearse(name, settings)
    expect([run.running, run.seed?.at(-2)], run.output).toEqual([CANDIDATE, CANDIDATE])
  })

  it('stops when a candidate with new migrations finds them already applied', () => {
    const run = rehearse('upgrade', { seeded: 32 })
    expect(run.output).toContain('already migrated')
    expect(run.created).toBe(false)
  })

  it('asks for no older ledger when the candidate adds no migration', () => {
    const run = rehearse('upgrade', { shipped: 32 })
    expect(run.created, run.output).toBe(true)
  })
})
