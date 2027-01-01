// Rehearses host-managed updates end to end on disposable installs (docs/trd/deployment.md#deploy).
//
//   bun tests/install/host-upgrade.ts --candidate <release image> [--baseline <image> --baseline-version <X.Y.Z>]
//     [--require <case,...>] [--only <case,...>] [--report <file>]
//
// It runs the installer and the updater unpacked from the candidate image against real containers and a real database.
// Only the edges are fake: the model, the owner service, systemctl, loginctl, and the published releases with their
// signature. A synthetic gateway sends messages all the time and retries as the real one does
// (docs/trd/system.md#when-the-core-is-slow-or-down). The cases run in parallel groups, each with its own folders,
// ports, image name and Compose project, which it removes. It never contacts a registry, a model provider or WhatsApp.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import http from 'node:http'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { commandEnv } from '../../scripts/updater/ops.js'

const { values: options } = parseArgs({
  options: {
    candidate: { type: 'string' },
    /** What the host runs before the `upgrade` case. The candidate itself when left out. */
    baseline: { type: 'string' },
    'baseline-version': { type: 'string' },
    /** Cases that must run. An unknown name, or a case that did not run, fails. */
    require: { type: 'string' },
    only: { type: 'string' },
    report: { type: 'string' },
    /** How many groups run at once. A small machine needs fewer: the deploy refuses a core that starts slowly. */
    lanes: { type: 'string' },
    /** Which of the run's port blocks a group's own process uses. Set for a group's own process only. */
    slot: { type: 'string' }
  }
})
if (!options.candidate) {
  process.stderr.write('--candidate is required: the release image under test\n')
  process.exit(2)
}
if (options.lanes !== undefined && !/^[1-9]$/.test(options.lanes)) {
  process.stderr.write('--lanes takes a number from 1 to 9\n')
  process.exit(2)
}

const REPO = resolve(import.meta.dirname, '../..')
/** Every docker command of the harness gets this and no more: an exported AIRA_DATA_DIR, AIRA_VERSION or AIRA_PORT
 * would win over the fixture's .env and start a test core on the host's own data. */
const { AIRA_PORT: _port, ...DOCKER_ENV } = commandEnv(process.env)
/** The fixture folders stay private to their owner, and a hosted runner's user is not the image's. */
const OWNER = `${process.getuid!()}:${process.getgid!()}`
/** Cases that start from the published release when one is given: they prove its data migrates. */
const FROM_BASELINE = ['upgrade', 'dies-after-migration']
/** Cases of one group run one after another on one install. */
const GROUPS = [
  ['busy', 'stale', 'stopped', 'install-drift', 'low-disk', 'bad-candidate', 'slow-start'],
  ['open-work', 'autofetch', 'late-commit', 'failed-unit', 'site-down'],
  ['killed-rehearsal', 'killed-paused', 'killed-pause-in-flight'],
  ['killed-switch', 'fails-after-switch'],
  ['dies-after-migration'],
  ['upgrade'],
  ['inspect-fails', 'late-kill'],
  ['killed-hung'],
  ['hung-start', 'blind-look', 'moved-after-tag'],
  ['epoch', 'foreign-project', 'storage-path', 'runner-env', 'empty-marker'],
  ['thawed', 'intruder', 'port-taken', 'port-late', 'ready-then-restarts'],
  ['lost-start', 'moved-retry', 'late-create', 'restart-fails', 'restart-blocked'],
  ['agents-on'],
  ['dashboard-on'],
  ['updater-tick', 'updater-two-missed', 'updater-holds', 'updater-bad-release', 'updater-backwards'],
  ['updater-offline', 'updater-finish', 'updater-self-test', 'updater-changed-underfoot', 'updater-rollback-failed']
]

interface Row {
  case: string
  result: 'pass' | 'fail'
  observed: string
}

/** The digest a reference names, or the image id of a local tag. */
const digestOfImage = (ref: string) =>
  ref.includes('@')
    ? ref.slice(ref.indexOf('@') + 1)
    : execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', ref], {
        env: DOCKER_ENV,
        encoding: 'utf8'
      }).trim()

async function orchestrate(): Promise<void> {
  const started = Date.now()
  const rows: Row[] = []
  const required = options.require?.split(',') ?? []
  const chosen = [...required, ...(options.only?.split(',') ?? [])]
  const known = GROUPS.flat()
  for (const name of chosen.filter((item) => !known.includes(item)))
    rows.push({ case: name, result: 'fail', observed: 'unknown case' })
  const add = (row: Row) => {
    rows.push(row)
    process.stdout.write(`${row.result} ${row.case}: ${row.observed}\n`)
  }
  try {
    const groups = GROUPS.map((names) => names.filter((name) => !chosen.length || chosen.includes(name))).filter(
      (names) => names.length
    )
    // No more at once than the machine can start quickly: a slow start changes what a case sees.
    let next = 0
    const lanes = Math.min(groups.length, Number(options.lanes ?? Math.max(2, Math.floor(availableParallelism()))))
    const one = async (names: string[], index: number) => {
      const pass = ['--candidate', options.candidate!, '--only', names.join(), '--slot', String(index)]
      if (options.baseline) pass.push('--baseline', options.baseline)
      if (options['baseline-version']) pass.push('--baseline-version', options['baseline-version'])
      const child = spawn('bun', ['tests/install/host-upgrade.ts', ...pass], {
        cwd: REPO,
        stdio: ['ignore', 'pipe', 'inherit']
      })
      let text = ''
      child.stdout.on('data', (chunk: Buffer) => {
        text += chunk
        const lines = text.split('\n')
        text = lines.pop()!
        for (const line of lines.filter((item) => item.startsWith('{"case"'))) add(JSON.parse(line) as Row)
      })
      await new Promise((done) => child.on('close', done))
      for (const name of names)
        if (!rows.some((row) => row.case === name)) add({ case: name, result: 'fail', observed: 'not run' })
    }
    await Promise.all(
      Array.from({ length: lanes }, async (_, lane) => {
        // Apart, so that the first starts do not all coincide.
        await sleep(lane * 2000)
        while (next < groups.length) {
          const index = next++
          await one(groups[index]!, index)
        }
      })
    )
  } finally {
    // Also when a case failed.
    if (options.report) {
      const report = {
        schemaVersion: 2,
        candidate: digestOfImage(options.candidate!),
        baseline: digestOfImage(options.baseline ?? options.candidate!),
        rows
      }
      writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`)
    }
  }
  const failed = rows.filter((row) => row.result === 'fail').map((row) => row.case)
  process.stdout.write(
    `${rows.length - failed.length}/${rows.length} passed in ${Math.round((Date.now() - started) / 1000)} s` +
      `${failed.length ? `; failed: ${failed.join(', ')}` : ''}\n`
  )
  process.exit(rows.length > 0 && failed.length === 0 ? 0 : 1)
}

async function group(names: string[]): Promise<void> {
  const updating = names.some((name) => name.startsWith('updater-'))
  const built = JSON.parse(
    execFileSync('docker', ['image', 'inspect', '--format', '{{json .Config.Env}}', options.candidate!], {
      env: DOCKER_ENV,
      encoding: 'utf8'
    })
  ) as string[]
  /** The commit the candidate was built from. */
  const HEAD = built.find((entry) => /^AIRA_BUILD_SHA=[a-f0-9]{40}$/.test(entry))?.slice(15) ?? 'a'.repeat(40)
  /** What the install runs at the start. */
  const published = names.some((name) => FROM_BASELINE.includes(name))
  const running0 = published ? (options.baseline ?? options.candidate!) : options.candidate!
  const root = mkdtempSync(join(tmpdir(), 'aira-rh-'))
  const install = join(root, 'aira')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const project = `airarh${process.pid}`
  // A private name, because a deploy prunes every other tag of its image.
  const IMAGE = `localhost/${project}`
  // Versions carry the process id, so two rehearsals on one machine never share an image tag.
  const id = process.pid.toString(16).padStart(6, '0')
  const patch = process.pid % 100_000
  // The updater reads the installed version from a release tag.
  const [OLD, NEW] = updating ? [`v1.0.${patch}`, `v1.100.${patch}`] : [`sha-0${id}`, `sha-1${id}`]
  /** The host tree of the candidate image, with its own node. */
  const tree = join(root, 'tree')
  // The groups of one run never share a port, whatever their process ids are.
  const port = 20_000 + ((process.ppid % 200) * 16 + Number(options.slot)) * 4
  const [core, site, agents, model] = [port, port + 1, port + 2, port + 3]
  const realDocker = execFileSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim()
  const rehearsalProject = `aira-rehearsal-${createHash('sha256').update(install).digest('hex').slice(0, 10)}`

  const docker = (...args: string[]) =>
    execFileSync(realDocker, args, { env: DOCKER_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const compose = (...args: string[]) => docker('compose', '-p', project, '-f', join(install, 'compose.yml'), ...args)
  const containerId = () => compose('ps', '-a', '-q', '--no-trunc', 'aira')
  const inspect = (format: string) => docker('inspect', '--format', format, containerId())
  const python = (code: string, ...args: string[]) =>
    execFileSync('python3', ['-I', '-c', code, ...args], { encoding: 'utf8' })
  const database = join(install, 'data', 'aira.db')
  const query = (sql: string): unknown[][] =>
    JSON.parse(
      python(
        'import json,sqlite3,sys\nd=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True,timeout=10)\nprint(json.dumps(d.execute(sys.argv[2]).fetchall()))',
        database,
        sql
      )
    )
  const execute = (sql: string) =>
    python(
      'import sqlite3,sys\nd=sqlite3.connect(sys.argv[1],timeout=10)\nd.executescript(sys.argv[2])\nd.close()',
      database,
      sql
    )

  /** The newest migration an image ships. */
  const newestMigration = (image: string) => {
    const args = ['run', '--rm', '--network', 'none', '--label', `rehearsal=${project}`, '--entrypoint', 'ls']
    const shipped = docker(...args, image, '/app/dist/src/storage/migrations')
    return Math.max(...shipped.split('\n').flatMap((name) => (name.endsWith('.sql') ? [Number(name.slice(0, 4))] : [])))
  }
  const applied = () => Number(query('SELECT max(version) FROM schema_migration')[0]![0])

  function script(name: string, text: string) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${text}`)
    chmodSync(join(bin, name), 0o755)
  }

  /** Answers 503 on one route, in every core but a rehearsal's, which has AIRA_STANDBY in its environment. */
  const refuse = (route: string) => `
const http = require('node:http')
if (process.env.AIRA_STANDBY !== '1') {
  const emit = http.Server.prototype.emit
  http.Server.prototype.emit = function (name, request, response) {
    if (name !== 'request' || request.url !== '${route}') return emit.apply(this, arguments)
    response.writeHead(503).end('{}')
    return true
  }
}
`
  /** A public core that migrates and then dies as it opens its port. */
  const DIES_ON_LISTEN = `
const net = require('node:net')
if (process.env.AIRA_STANDBY !== '1' && process.argv[1]?.endsWith('index.js'))
  net.Server.prototype.listen = function () { process.exit(1) }
`
  /** A public core that hangs before it listens: never ready, and it never answers anyone. */
  const HANG = `if (process.env.AIRA_STANDBY !== '1' && process.argv[1]?.endsWith('index.js'))
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)`
  /** A public core that opens its port after the switch window. */
  const LATE = `if (process.env.AIRA_STANDBY !== '1' && process.argv[1]?.endsWith('index.js'))
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6500)`
  const SLOW = `if (process.argv[1]?.endsWith('index.js'))
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7000)`

  /** A public core that exits once, shortly after it first answered ready. Docker then restarts it. The mark is on the
   * data volume: /tmp is empty again after a restart. */
  const DIES = `
const fs = require('node:fs'), http = require('node:http')
if (process.env.AIRA_STANDBY !== '1' && process.argv[1]?.endsWith('index.js') && !fs.existsSync('/data/died-once')) {
  const emit = http.Server.prototype.emit
  let armed = false
  http.Server.prototype.emit = function (name, request, response) {
    if (name === 'request' && request.url === '/health' && !armed) {
      armed = true
      setTimeout(() => { fs.writeFileSync('/data/died-once', ''); process.exit(1) }, 1500)
    }
    return emit.apply(this, arguments)
  }
}
`

  const candidates = new Map<string, { version: string; image: string }>()

  /** A candidate made from the candidate image, with a fault where one is asked. */
  function candidate(
    tag: string,
    probe?: string,
    preload?: string,
    files: Record<string, string> = {}
  ): { version: string; image: string } {
    const known = candidates.get(tag)
    if (known) return known
    const name = `${project}-${tag}`
    docker('create', '--name', name, '--label', `rehearsal=${project}`, options.candidate!)
    if (probe !== undefined) {
      writeFileSync(join(root, 'probe.js'), probe)
      docker('cp', join(root, 'probe.js'), `${name}:/app/dist/scripts/deploy-turn-probe.js`)
    }
    const changes = ['--change', `ENV AIRA_BUILD_SHA=${HEAD}`]
    if (preload !== undefined) {
      writeFileSync(join(root, 'preload.cjs'), preload)
      docker('cp', join(root, 'preload.cjs'), `${name}:/app/preload.cjs`)
      changes.push('--change', 'ENV NODE_OPTIONS=--require=/app/preload.cjs')
    }
    // Every case but the plain ones gets a version of its own, so that each has something to switch to.
    const version = tag === 'good' ? NEW : `sha-${candidates.size + 2}${id}`
    for (const [path, text] of Object.entries(files)) {
      writeFileSync(join(root, 'file'), text, { mode: 0o644 })
      docker('cp', join(root, 'file'), `${name}:${path}`)
    }
    changes.push('--change', `LABEL rehearsal.candidate=${tag}`)
    docker('commit', ...changes, name, `${IMAGE}:${project}-${tag}`)
    docker('rm', name)
    const made = { version, image: docker('image', 'inspect', '--format', '{{.Id}}', `${IMAGE}:${project}-${tag}`) }
    candidates.set(tag, made)
    return made
  }

  function prepare() {
    for (const dir of [install, join(install, 'data'), join(install, 'dir'), join(install, 'unset'), home, bin])
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    mkdirSync(join(home, '.hermes', 'brain'), { recursive: true })
    writeFileSync(join(home, '.hermes', 'brain', '.site-token'), 'synthetic-token')
    unpack()
    const install_ = installFiles()
    let config = install_.config
    const swap = (from: RegExp, to: string) => {
      if (!from.test(config)) throw new Error(`config.yml changed: ${from}`)
      config = config.replace(from, to)
    }
    swap(/provider: 'anthropic'/, "provider: 'openai-compatible'")
    swap(/model: 'claude-[\w-]+'/, "model: 'fixture'")
    swap(/baseUrl: 'https:\/\/api\.anthropic\.com'/, "baseUrl: 'http://fixture-model:18555/v1'")
    swap(/baseUrl: 'https:\/\/api-inference[^']+'/, "baseUrl: 'http://fixture-model:18555/v1'")
    swap(/model: 'jev-latest'/, "model: ''")
    swap(/provider: 'exa'/, "provider: 'off'")
    swap(/hostDataDir: ''/, `hostDataDir: '${install}/data'`)
    swap(/batchMs: 1500/, 'batchMs: 50')
    writeFileSync(join(install, 'config.yml'), config)
    // The installer keeps a key that the installed file adds, and the rehearsal copies it.
    const service = /^ {2}aira:\n/m
    if (!service.test(install_.compose)) throw new Error('compose.yml changed: services.aira')
    writeFileSync(join(install, 'compose.yml'), install_.compose.replace(service, `$&    user: '${OWNER}'\n`))
    docker('image', 'tag', running0, `${IMAGE}:${OLD}`)
    const env = {
      COMPOSE_PROJECT_NAME: project,
      LLM_API_KEY: 'synthetic',
      LLM_FALLBACK_API_KEY: 'synthetic',
      AIRA_PORT: core,
      AIRA_SITE_PORT: site,
      AIRA_AGENTS_PORT: agents,
      AIRA_DATA_DIR: `${install}/data`,
      AIRA_DIRECTORY_DIR: `${install}/dir`,
      AIRA_IMAGE: IMAGE,
      AIRA_VERSION: OLD
    }
    const text = Object.entries(env).map(([key, value]) => `${key}=${value}\n`)
    writeFileSync(join(install, '.env'), text.join(''), { mode: 0o600 })

    // The candidates exist only on this machine, so a digest reference resolves to the local image. A pause can be
    // made to wait, so that the deploy can die, or work can arrive, while it is outstanding.
    script(
      'docker',
      `args=()
for a in "$@"; do case "$a" in ${IMAGE}@sha256:*) args+=("\${a#*@}") ;; *) args+=("$a") ;; esac; done
if [ "\${args[0]}" = pull ]; then
  echo "\${args[1]}" >>${root}/pulls
  # Something changes while the updater pulls.
  if [ -e ${root}/delete-at-pull ]; then rm ${root}/delete-at-pull; cp ${root}/releases.before ${root}/releases.json; fi
  if [ -e ${root}/swap-at-pull ]; then
    tag=$(cat ${root}/swap-at-pull); rm ${root}/swap-at-pull
    sed -i "s|^AIRA_VERSION=.*|AIRA_VERSION=$tag|" ${install}/.env
    ${realDocker} compose -p ${project} -f ${install}/compose.yml up -d aira >/dev/null 2>&1
  fi
  exec ${realDocker} image inspect --format pulled "\${args[1]}"
fi
# A local image has no repository digest: here its id is its digest.
if [ "\${args[0]} \${args[1]} \${args[2]}" = "image inspect --format" ] && [[ "\${args[3]}" == *RepoDigests* ]]; then
  id=$(${realDocker} image inspect --format '{{.Id}}' "\${args[4]}")
  want='{{json .RepoDigests}}'
  exec ${realDocker} image inspect --format "\${args[3]/"$want"/[\\"${IMAGE}@$id\\"]}" "\${args[4]}"
fi
# A kill that lands late: only the first one. The command hangs, and what stands for the daemon lives on apart.
if [ "\${args[0]}" = kill ] && [ -e ${root}/late-kill ]; then
  delay=$(cat ${root}/late-kill); rm ${root}/late-kill
  setsid bash -c "sleep $delay; ${realDocker} kill --signal SIGKILL \${args[3]}; touch ${root}/landed" >/dev/null 2>&1 &
  exec sleep 60
fi
# A rehearsal starts its own core. The faults below are for the switch.
if [ "\${args[0]}" = start ] && [ -n "$(${realDocker} inspect --format '{{index .Config.Labels "aira.rehearsal.run"}}' "\${args[1]}")" ]; then
  exec ${realDocker} "\${args[@]}"
fi
# The daemon starts the core, the answer is lost and the next listing fails.
if [ "\${args[0]}" = start ] && [ -e ${root}/lost-start ]; then
  rm ${root}/lost-start; printf '%s' "\${args[1]}" >${root}/started-id; touch ${root}/blind-once
  ${realDocker} "\${args[@]}" >/dev/null; exit 1
fi
if [ "\${args[0]}" = ps ] && [ -e ${root}/blind-once ]; then rm ${root}/blind-once; exit 1; fi
# The first start never answers.
if [ "\${args[0]}" = start ] && [ -e ${root}/hang-start ]; then rm ${root}/hang-start; exec sleep 60; fi
# After the new core was started, nothing about containers can be read.
if [ -e ${root}/blind ]; then
  case "\${args[0]}" in
    start) touch ${root}/started ;;
    ps | inspect) [ -e ${root}/started ] && { touch ${root}/broke; exit 1; } ;;
  esac
fi
# Main moves as soon as the version is tagged.
if [ "\${args[0]} \${args[1]}" = "image tag" ] && [ "\${args[3]}" = "$(cat ${root}/move-at 2>/dev/null)" ]; then
  printf '%s' bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb >${root}/head
fi
if [ "\${args[0]}" = pause ] && [ -e ${root}/slow-pause ]; then
  delay=$(cat ${root}/slow-pause); rm ${root}/slow-pause; touch ${root}/pausing; sleep "$delay"
  ${realDocker} "\${args[@]}" >/dev/null && touch ${root}/paused; exit 0
fi
# Something else appears just as the way is free for the new core.
case " \${args[*]} " in *" ${install}/compose.yml create "*)
  # Compose read the new files and has not acted yet: the same command lands after the deploy has died.
  if [ -e ${root}/late-create ]; then
    rm ${root}/late-create; mkdir -p ${root}/loaded
    cp ${install}/compose.yml ${install}/config.yml ${install}/.env ${root}/loaded/
    setsid bash -c "sleep 6; ${realDocker} compose --project-directory ${install} --env-file ${root}/loaded/.env \\
      -f ${root}/loaded/compose.yml \${args[*]:3} >${root}/landed-create 2>&1; echo \\$? >${root}/landed" >/dev/null 2>&1 &
    touch ${root}/creating; exec sleep 60
  fi
  if [ -e ${root}/move-at-create ]; then rm ${root}/move-at-create; touch ${root}/move-on-failed-start; fi
  if [ -e ${root}/intrude ]; then
    rm ${root}/intrude
    ${realDocker} run -d --name ${project}-intruder --network none --no-healthcheck --label rehearsal=${project} \\
      --label com.docker.compose.service=aira --label com.docker.compose.oneoff=False \\
      --label com.docker.compose.project.working_dir=${install} --entrypoint sleep ${options.candidate!} 600 >/dev/null
  fi
  if [ -e ${root}/squat ] || [ -e ${root}/squat-brief ]; then
    brief=; [ -e ${root}/squat-brief ] && brief=1
    rm -f ${root}/squat ${root}/squat-brief
    ${realDocker} run -d --name ${project}-squat --no-healthcheck --label rehearsal=${project} \\
      -p 127.0.0.1:${core}:9881 --entrypoint node ${options.candidate!} \\
      -e 'require("http").createServer((q,r)=>r.end(JSON.stringify({status:"ready"}))).listen(9881)' >/dev/null
    # Docker releases the port late.
    if [ -n "$brief" ]; then setsid bash -c "sleep 1; ${realDocker} rm -f ${project}-squat" >/dev/null 2>&1 & fi
  fi ;;
esac
if [ "\${args[0]}" = start ] && [ -e ${root}/move-on-failed-start ]; then
  ${realDocker} "\${args[@]}" && exit 0
  rm ${root}/move-on-failed-start; printf '%s' bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb >${root}/head; exit 1
fi
exec ${realDocker} "\${args[@]}"
`
    )
    script(
      'systemctl',
      `s=${root}/units; mkdir -p $s; shift; verb=$1; shift
[ "$1" = --now ] && { now=1; shift; }
# The updater's own unit: run it as systemd would, through the harness's runner.
if [ "$1" = --no-block ]; then
  case "$2" in aira-update-*) python3 ${root}/updater.py --home ${install} update run >>${root}/unit.log 2>&1 ;; esac
  exit 0
fi
if [ "$verb" = daemon-reload ] && [ -e ${root}/hang-units ]; then touch ${root}/hanging; exec sleep 60; fi
case "$verb" in
  is-enabled) [ -e $s/$1.enabled ] && echo enabled || { echo disabled; exit 1; } ;;
  is-active) [ -e $s/$1.active ] && echo active || { echo inactive; exit 3; } ;;
  enable) for u in "$@"; do [ -e ${root}/fail-units ] && exit 1; touch $s/$u.enabled; [ -n "$now" ] && touch $s/$u.active; done ;;
  disable) rm -f $s/$1.enabled ;; stop) rm -f $s/$1.active ;; start | restart) touch $s/$1.active ;;
esac
exit 0
`
    )
    script('loginctl', 'echo Linger=yes\n')
    writeFileSync(join(root, 'head'), HEAD)
    // The overrides of the installer are function arguments, never variables.
    writeFileSync(
      join(root, 'run.mjs'),
      `const [tree, overrides, ...argv] = process.argv.slice(2)
const { main, parseArgs } = await import(tree + '/scripts/deploy-host.js')
await main(parseArgs(argv), JSON.parse(overrides))
`
    )
    const overrides = JSON.stringify({
      image: IMAGE,
      waitForIdleMs: 30_000,
      healthTimeoutMs: 20_000,
      guardWindowMs: 8000
    })
    // The release check of the checkout, with the local releases and no real signature.
    writeFileSync(
      join(root, 'find.ts'),
      `import { main } from '${join(REPO, 'scripts', 'updater', 'find.js')}'
const verify = async (bundle) => {
  if (bundle.bad) throw new Error('bad signature')
  return { predicate: bundle.predicate, digest: bundle.digest }
}
await main(['find'], { api: process.argv[2], fetch, verifier: async () => verify })
`
    )
    writeFileSync(
      join(root, 'updater.py'),
      `import json, subprocess, sys
from pathlib import Path
home = Path(sys.argv[sys.argv.index('--home') + 1])
tree = Path('${tree}') if 'bootstrap' in sys.argv else home / 'updater' / 'current'
sys.path.insert(0, str(tree / 'deploy'))
from cli import auto, main
auto.IMAGE = '${IMAGE}'
def find(image_id, request):
    done = subprocess.run(['${process.execPath}', '${root}/find.ts', open('${root}/api').read()],
                          input=json.dumps(request), capture_output=True, text=True, timeout=60, cwd='${REPO}')
    return json.loads(done.stdout.strip().split('\\n')[-1])
auto.find = find
auto.installer_command = lambda tree: [str(tree / 'node'), '${root}/run.mjs', str(tree), '${overrides}']
sys.exit(main.main(sys.argv[1:]))
`
    )
  }

  function unpack() {
    const name = `${project}-tree`
    docker('create', '--name', name, '--label', `rehearsal=${project}`, options.candidate!)
    docker('cp', `${name}:/app/host/.`, tree)
    docker('cp', `${name}:/usr/local/bin/node`, join(tree, 'node'))
    docker('rm', name)
  }

  /** The install files of what runs first: from its image, or from its git tag when the image carries no tree. */
  function installFiles(): { config: string; compose: string } {
    const own = { config: join(tree, 'config.yml'), compose: join(tree, 'deploy', 'compose.yml') }
    const read = (paths: typeof own) => ({
      config: readFileSync(paths.config, 'utf8'),
      compose: readFileSync(paths.compose, 'utf8')
    })
    if (running0 === options.candidate) return read(own)
    const labels = docker('image', 'inspect', '--format', '{{json .Config.Labels}}', running0)
    if ((JSON.parse(labels) as Record<string, string> | null)?.['io.tolonglabs.aira.host'] === '1') {
      const name = `${project}-baseline`
      docker('create', '--name', name, '--label', `rehearsal=${project}`, running0)
      docker('cp', `${name}:/app/host/.`, join(root, 'baseline'))
      docker('rm', name)
      return read({
        config: join(root, 'baseline', 'config.yml'),
        compose: join(root, 'baseline', 'deploy', 'compose.yml')
      })
    }
    if (!options['baseline-version']) throw new Error('--baseline-version is required for this baseline')
    const show = (path: string) =>
      execFileSync('git', ['show', `v${options['baseline-version']}:${path}`], { cwd: REPO, encoding: 'utf8' })
    return { config: show('config.yml'), compose: show('deploy/compose.yml') }
  }

  /** The published releases and their records, on a local port. `head` other than HEAD takes every record away. */
  const RELEASES = `
import http from 'node:http'; import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const [root, head, docker, project] = process.argv.slice(2)
const docker_ = (...args) => execFileSync(docker, args, { encoding: 'utf8' }).trim()
/** Someone unpauses the core during the second read of the frozen core: the last one. */
function thaw() {
  if (!existsSync(root + '/thaw')) return
  const frozen = docker_('ps', '-q', '--filter', 'status=paused', '--filter', 'label=com.docker.compose.project=' + project)
  if (!frozen) return
  if (existsSync(root + '/thaw-seen')) { rmSync(root + '/thaw'); rmSync(root + '/thaw-seen'); docker_('unpause', frozen) }
  else writeFileSync(root + '/thaw-seen', '')
}
const list = () => existsSync(root + '/releases.json') ? JSON.parse(readFileSync(root + '/releases.json', 'utf8')) : []
const server = http.createServer((q, r) => {
  const url = new URL(q.url, 'http://x')
  const send = (status, body) => r.writeHead(status, { 'content-type': 'application/json' }).end(body)
  if (existsSync(root + '/gone')) return send(500, '{}')
  const base = 'http://' + q.headers.host
  const record = (tag) => readFileSync(root + '/records/' + tag, 'utf8')
  if (url.pathname.startsWith('/record/')) {
    thaw()
    const tag = url.pathname.slice(8)
    if (readFileSync(root + '/head', 'utf8') !== head) return send(404, '{}')
    return existsSync(root + '/records/' + tag) ? send(200, record(tag)) : send(404, '{}')
  }
  if (url.pathname.endsWith('/releases'))
    return send(200, JSON.stringify(list().map((item) => ({ tag_name: item.tag, draft: false, prerelease: false,
      body: item.body, assets: [{ name: 'release-record.json',
      browser_download_url: base + '/record/' + item.tag }] }))))
  const wanted = decodeURIComponent(url.pathname.split('/').at(-1))
  const item = list().find((entry) => entry.digest === wanted)
  if (!item) return send(404, '{}')
  const predicate = JSON.parse(record(item.tag))
  send(200, JSON.stringify({ attestations: [{ bundle: { predicate, digest: item.digest, bad: item.bad } }] }))
})
server.listen(0, '127.0.0.1', () => console.log(server.address().port))
`
  let releasesUrl = ''
  let releaseServer: ReturnType<typeof spawn> | undefined

  async function serveReleases() {
    mkdirSync(join(root, 'records'))
    writeFileSync(join(root, 'releases.mjs'), RELEASES)
    const args = [join(root, 'releases.mjs'), root, HEAD, realDocker, project]
    releaseServer = spawn(join(tree, 'node'), args, { env: DOCKER_ENV, stdio: ['ignore', 'pipe', 'inherit'] })
    const port = await new Promise<string>((done) => releaseServer!.stdout!.once('data', (d) => done(String(d).trim())))
    releasesUrl = `http://127.0.0.1:${port}`
  }

  const MODEL = `
import http from 'node:http'; import { rmSync } from 'node:fs'
const calls = {}, traces = []; let delay = 30
const text = 'Synthetic reply.'
http.createServer((q, r) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
  r.setHeader('content-type', 'application/json')
  if (q.url.startsWith('/set/')) { delay = Number(q.url.slice(5)); return r.end('{}') }
  if (q.url === '/calls') return r.end(JSON.stringify(calls))
  if (q.url === '/traces') return r.end(JSON.stringify(traces))
  const tokens = (b.match(/token (m[0-9]+)/g) ?? ['?']).map((t) => t.slice(6))
  const mid = tokens.at(-1); calls[mid] = (calls[mid] ?? 0) + 1
  traces.push({ at: Date.now(), last: tokens.slice(-4) })
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  const base = { id: 'x', model: 'fixture' }
  setTimeout(() => {
    if (!JSON.parse(b).stream) return r.end(JSON.stringify({ ...base, object: 'chat.completion', usage,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }] }))
    r.setHeader('content-type', 'text/event-stream')
    const part = (delta, finish_reason, more = {}) => r.write('data: ' + JSON.stringify({ ...base,
      object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], ...more }) + '\\n\\n')
    part({ role: 'assistant', content: text }, null); part({}, 'stop', { usage }); r.end('data: [DONE]\\n\\n')
  }, delay) }) }).listen(18555, '0.0.0.0')
rmSync('/owner/owner-api.sock', { force: true })
http.createServer((q, r) => { r.setHeader('content-type', 'application/json')
  if (q.headers['x-tolongai-token'] !== 'synthetic-token') return r.writeHead(401).end('{}')
  r.end(JSON.stringify({ markets: {}, services: {}, recent: [] })) }).listen('/owner/owner-api.sock')
`

  /** Stands in for the agents proxy: it asks for the health route all the time, and keeps one client waiting. */
  const PROXY = `
import http from 'node:http'; import net from 'node:net'; import dns from 'node:dns/promises'
const log = (kind, value) => console.log(JSON.stringify({ ms: Date.now(), kind, value: String(value) }))
setInterval(async () => {
  const found = await dns.lookup('aira', { all: true }).catch(() => [])
  log('names', found.length)
  const request = http.get({ host: 'aira', port: 9884, path: '/healthz', agent: false, timeout: 1000,
    headers: { host: 'agents.invalid', 'x-aira-client-ip': '192.0.2.1' } },
    (response) => { response.resume(); log('probe', response.statusCode) })
  request.on('timeout', () => request.destroy()); request.on('error', (error) => log('probe', error.code))
}, 100)
const wait = () => {
  const socket = net.connect(9884, 'aira', () => { log('wait', 'open')
    socket.write('GET /mcp HTTP/1.1\\r\\nHost: agents.invalid\\r\\n') })
  socket.resume() // or a close behind unread data is never seen
  socket.on('error', () => {}); socket.on('close', () => { log('wait', 'closed'); setTimeout(wait, 500) })
}
wait()
`

  const SEED = `
import { createApp } from '/app/dist/src/app.js'
import { loadConfig } from '/app/dist/src/config/loader.js'
import { ensureChat, setChatStatus } from '/app/dist/src/settings/chats.js'
import { setSetting } from '/app/dist/src/settings/settings.js'
const app = await createApp({ config: loadConfig('config.yml'), env: { LLM_API_KEY: 'x', LLM_FALLBACK_API_KEY: 'x' } })
for (let i = 0; i < 8; i++) {
  const chat = ensureChat(app.storage, { waId: 'fixture-' + i, type: 'dm' })
  setSetting(app.storage, { level: 'chat', scope: chat.chatId, key: 'character', value: 'example', actor: 'fixture' })
  setChatStatus(app.storage, { chatId: chat.chatId, status: 'active', actor: 'fixture' })
}
await app.close()
`

  const modelCall = async (path: string) => (await fetch(`http://127.0.0.1:${model}${path}`)).json()
  const coreReady = () => until('core ready', async () => (await fetch(`http://127.0.0.1:${core}/health`)).ok, 30_000)

  async function until(what: string, test: () => Promise<boolean> | boolean, ms = 30_000) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      try {
        if (await test()) return
      } catch {}
      await sleep(100)
    }
    throw new Error(`timed out: ${what}`)
  }

  async function startInstall() {
    writeFileSync(join(root, 'seed.mjs'), SEED)
    writeFileSync(join(root, 'model.mjs'), MODEL)
    const mounts = ['-v', `${install}/data:/data`, '-v', `${install}/config.yml:/app/config.yml:ro`]
    // By the core that runs first: a seed by the candidate would leave its migrations nothing to do.
    const seed = ['-v', `${root}/seed.mjs:/app/seed.mjs:ro`, '--entrypoint', 'node', running0, 'seed.mjs']
    const as = ['--user', OWNER, '--label', `rehearsal=${project}`]
    docker('run', '--rm', '--network', 'none', ...as, ...mounts, ...seed)
    if (running0 !== options.candidate) {
      const next = newestMigration(options.candidate!)
      if (next > newestMigration(running0)) expect(applied() < next, 'the seeded database is already migrated')
    }
    compose('create', '--no-recreate', 'aira')
    // What Docker resolved, before anything starts: every host folder is one of this run's.
    for (const mount of JSON.parse(inspect('{{json .Mounts}}')) as { Type: string; Source: string }[])
      expect(mount.Type !== 'bind' || mount.Source.startsWith(`${root}/`), `a mount outside the run: ${mount.Source}`)
    compose('start', 'aira')
    docker(
      ...['run', '-d', '--name', `${project}-model`, '--network', `${project}_default`, '--user', OWNER],
      ...['--network-alias', 'fixture-model', '-p', `127.0.0.1:${model}:18555`, '-v', `${root}/model.mjs:/m.mjs:ro`],
      ...['-v', `${install}/dir:/owner`, '--no-healthcheck', '--entrypoint', 'node', options.candidate!, '/m.mjs']
    )
    await coreReady()
    await until('model ready', async () => Boolean(await modelCall('/calls')))
  }

  /** The text of an answer. A stream that ends without its last line was cut off, which is a failure. */
  function answerText(body: string, stream: boolean): string {
    if (!stream) return JSON.parse(body).choices[0].message.content
    const events = body.split('\n').filter((line) => line.startsWith('data: '))
    if (events.at(-1) !== 'data: [DONE]') throw new Error(`cut off: ${body.slice(-200)}`)
    return events
      .slice(0, -1)
      .map((line) => JSON.parse(line.slice(6)).choices[0]?.delta?.content ?? '')
      .join('')
  }

  /** The gateway's key, once a case enforces it. */
  let token = ''

  function post(mid: string, chat: number, stream: boolean): Promise<{ status: number; body: string }> {
    const scope = `[HERMES-SCOPE v1 platform=whatsapp kind=dm chat=fixture-${chat} sender=fixture-${chat} mid=${mid}]`
    const body = JSON.stringify({
      messages: [{ role: 'user', content: `${scope}\nPlease explain token ${mid} in one line.` }],
      tools: [{ type: 'function', function: { name: 'x', description: 'x' } }],
      stream
    })
    return new Promise((ok, no) => {
      const headers = {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        ...(token ? { authorization: `Bearer ${token}` } : {})
      }
      const target = { host: '127.0.0.1', port: core, path: '/v1/chat/completions', method: 'POST', headers }
      const request = http.request({ ...target, agent: false }, (response) => {
        let text = ''
        response.on('data', (chunk) => {
          text += chunk
        })
        response.on('end', () => ok({ status: response.statusCode ?? 0, body: text }))
        response.on('error', no)
      })
      request.on('error', no)
      request.end(body)
    })
  }

  interface Sent {
    mid: string
    attempts: number
    refused503: number
    replied: boolean
    /** The core answered NO_REPLY: another message of the same batch carries the answer. */
    merged: boolean
    trail: string[]
  }
  let nextMid = 0

  /** One message, with the retries of the real gateway: at 0, 1, 3, 8, 10 and 14 s, or 3 on an error status. */
  async function send(chat: number): Promise<Sent> {
    const mid = `m${++nextMid}`
    // The gateway streams a chat and does not stream its scheduled requests.
    const stream = nextMid % 2 === 1
    const started = Date.now()
    const sent: Sent = { mid, attempts: 0, refused503: 0, replied: false, merged: false, trail: [] }
    const waits = [1000, 2000, 5000, 2000, 4000]
    while (sent.attempts < 6 && sent.refused503 < 3) {
      sent.attempts++
      try {
        const answer = await post(mid, chat, stream)
        sent.trail.push(`${Date.now() - started}ms ${answer.status} ${answer.body.slice(0, 700)}`)
        if (answer.status === 200) {
          const text = answerText(answer.body, stream)
          sent.replied = text.includes('Synthetic reply')
          sent.merged = text === 'NO_REPLY'
          break
        }
        sent.refused503++
      } catch (error) {
        sent.trail.push(`${Date.now() - started}ms ${(error as { code?: string }).code ?? (error as Error).message}`)
      }
      await sleep(waits[sent.attempts - 1] ?? 0)
    }
    return sent
  }

  /** Watches the public port: the longest time without an answer, and how much of it refused the connection. */
  function watch() {
    let on = true
    let downSince = 0
    let refused = 0
    const longest = { silent: 0, refused: 0 }
    const ask = () =>
      new Promise<'ok' | 'refused' | 'silent'>((done) => {
        const request = http.get(
          { host: '127.0.0.1', port: core, path: '/health', agent: false, timeout: 100 },
          (r) => {
            r.resume()
            done(r.statusCode === 200 ? 'ok' : 'silent')
          }
        )
        request.on('timeout', () => {
          done('silent')
          request.destroy()
        })
        request.on('error', () => done('refused'))
      })
    const loop = (async () => {
      let before = Date.now()
      while (on) {
        const at = Date.now()
        const answer = await ask()
        if (answer === 'ok') {
          if (downSince) {
            longest.silent = Math.max(longest.silent, at - downSince)
            longest.refused = Math.max(longest.refused, refused)
          }
          downSince = 0
          refused = 0
        } else {
          downSince ||= at
          if (answer === 'refused') refused += Date.now() - before
        }
        before = Date.now()
        await sleep(25)
      }
    })()
    return async () => {
      on = false
      await loop
      return longest
    }
  }

  /** Sends one message about every 400 ms, each to the next chat, and watches the port, until stopped. */
  function traffic() {
    const all: Promise<Sent>[] = []
    let on = true
    const stopWatching = watch()
    const loop = (async () => {
      while (on) {
        all.push(send(all.length % 8))
        await sleep(400 * (0.5 + Math.random()))
      }
    })()
    /** Sends for a while longer, then asserts that nothing was lost, repeated or answered twice. `also` joins the count. */
    return async (more = 1000, also: Promise<Sent>[] = []) => {
      await sleep(more)
      on = false
      await loop
      const sent = await Promise.all([...all, ...also])
      const closed = await stopWatching()
      const summary = `${await lossless(sent)}; port unanswered ${closed.silent} ms, of it refused ${closed.refused} ms`
      return { summary, ...closed }
    }
  }

  interface Outcome {
    code: number | null
    action: string
    reason?: string
    out: string
    seconds: number
  }

  /** Publishes the record of a version for this image: the exact bytes the installer compares with. */
  function record(version: string, image: string, extra: object = {}): string {
    const text = JSON.stringify({ version: version.slice(1), tag: version, commit: HEAD, digest: image, ...extra })
    writeFileSync(join(root, 'records', version), text)
    const file = join(root, `release-${version}.json`)
    writeFileSync(file, text)
    return file
  }

  const deployEnv = () => ({ HOME: home, PATH: `${bin}:${process.env['PATH']}`, TMPDIR: root })

  /** Runs the packaged installer. `on` is called once for each text when it is first printed. */
  function deploy(
    version: string,
    image: string,
    settings: {
      idleMs?: number
      on?: Record<string, () => void>
      killAt?: string
      killWhen?: () => boolean
      env?: Record<string, string>
      guardWindowMs?: number
    } = {}
  ) {
    const env = { ...deployEnv(), ...settings.env }
    const overrides = {
      image: IMAGE,
      waitForIdleMs: settings.idleMs ?? 30_000,
      healthTimeoutMs: 20_000,
      // Two minutes on a host.
      guardWindowMs: settings.guardWindowMs ?? 8000
    }
    const args = [join(root, 'run.mjs'), tree, JSON.stringify(overrides)]
    args.push('--release', record(version, image), '--record-url', `${releasesUrl}/record/${version}`)
    // Without a container there is nothing to compare with.
    args.push('--image-id', image, '--from', containerId() ? inspect('{{.Image}}') : image, '--install', install)
    return new Promise<Outcome>((ok) => {
      const started = Date.now()
      const child = spawn(join(tree, 'node'), args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      const pending = new Map(Object.entries(settings.on ?? {}))
      const poll = settings.killWhen && setInterval(() => settings.killWhen!() && child.kill('SIGKILL'), 50)
      const read = (chunk: Buffer) => {
        out += chunk
        for (const [text, act] of pending)
          if (out.includes(text)) {
            pending.delete(text)
            act()
          }
        if (settings.killAt && out.includes(settings.killAt)) child.kill('SIGKILL')
      }
      child.stdout.on('data', read)
      child.stderr.on('data', read)
      child.on('exit', (code) => {
        clearInterval(poll)
        const last = out
          .trim()
          .split('\n')
          .findLast((line) => line.startsWith('{"action"'))
        const result = last ? (JSON.parse(last) as { action: string; reason?: string }) : { action: 'killed' }
        ok({ code, out, seconds: (Date.now() - started) / 1000, ...result })
      })
    })
  }

  // --- The updater, as its unit or its owner runs it --------------------------------------------------------------

  interface Report {
    outcome: string
    updater: {
      result?: { result: string; reason: string | null; version: string | null }
      hold: { reason: string; version: string } | null
      rejected: Record<string, string>
      paused: boolean
    }
  }

  interface Published {
    tag: string
    digest: string
    body: string
    bad?: boolean
  }

  const releases: Published[] = []
  let minor = 0
  const publishList = () => writeFileSync(join(root, 'releases.json'), JSON.stringify(releases))

  /** A release whose predecessor is the newest one published, as `promote` signs it. */
  function publish(
    image: string,
    extra: { manual?: string[]; body?: string; bad?: boolean; predecessor?: object } = {}
  ): string {
    const tag = `v1.${++minor}.${patch}`
    const before = releases.at(-1)
    record(tag, image, {
      predecessor: extra.predecessor ?? (before && { version: before.tag.slice(1), digest: before.digest }),
      operator: { manual: extra.manual ?? [], afterwards: [] }
    })
    releases.push({ tag, digest: image, body: extra.body ?? '', ...(extra.bad ? { bad: true } : {}) })
    publishList()
    return tag
  }

  /** Takes the newest release back, as if it had never been published. */
  function unpublish() {
    releases.pop()
    publishList()
  }

  /** A release image. A second name in another repository stands for the registry: a deploy prunes the install's. */
  const release = (name: string, probe?: string, preload?: string, files?: Record<string, string>) => {
    const { image } = candidate(`release-${name}`, probe, preload, files)
    docker('image', 'tag', image, `${IMAGE}-registry:${project}-${name}`)
    return image
  }

  /** One `aira update` command. `killWhen` ends it and the installer it started, as a power cut would. */
  function update(args: string[], killWhen?: () => boolean): Promise<Report | undefined> {
    return new Promise((done) => {
      const argv = [join(root, 'updater.py'), '--home', install, '--json', 'update', ...args]
      const child = spawn('python3', argv, { cwd: root, env: deployEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk) => {
        out += chunk
      })
      child.stderr.on('data', (chunk) => {
        err += chunk
      })
      const poll =
        killWhen &&
        setInterval(() => {
          if (!killWhen()) return
          clearInterval(poll)
          // The whole group, as a power cut would: the limit and the command in flight too.
          for (const group of installers()) process.kill(-group, 'SIGKILL')
          child.kill('SIGKILL')
        }, 10)
      child.on('close', () => {
        clearInterval(poll)
        try {
          done(JSON.parse(out.trim().split('\n').at(-1)!) as Report)
        } catch {
          expect(killWhen, `no report from update ${args.join(' ')}: ${err.slice(-2000)}`)
          done(undefined)
        }
      })
    })
  }

  /** The process groups of this install's installers. The guard has a session of its own. */
  const installers = () => [
    ...new Set(
      readdirSync('/proc')
        .filter((name) => /^\d+$/.test(name))
        .flatMap((name) => {
          try {
            const argv = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0')
            if (argv[1] !== join(root, 'run.mjs')) return []
            // `pid (comm) state ppid pgrp ...`
            const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
            return [Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2])]
          } catch {
            return []
          }
        })
    )
  ]

  const tick = async (result: string, reason: string | null = null) => {
    const report = (await update(['run']))!
    const got = report.updater?.result
    const log = () => (existsSync(join(install, 'updater', 'installer.log')) ? installerLog() : '')
    expect(
      got?.result === result && got.reason === reason,
      `expected ${result} ${reason}, got ${JSON.stringify(report)} ${log()}`
    )
    return report
  }
  const installerLog = () => readFileSync(join(install, 'updater', 'installer.log'), 'utf8').slice(-2000)
  const autoState = () => JSON.parse(readFileSync(join(install, 'updater', 'auto.json'), 'utf8'))
  /** Ends the hour that a deferred run waits. */
  const noDelay = () =>
    writeFileSync(join(install, 'updater', 'auto.json'), JSON.stringify({ ...autoState(), notBefore: null }), {
      mode: 0o600
    })
  const runsImage = (image: string) =>
    expect(inspect('{{.Image}} {{.State.Status}}') === `${image} running`, `running: ${running()}`)
  const pulls = () => (existsSync(join(root, 'pulls')) ? readFileSync(join(root, 'pulls'), 'utf8').length : 0)
  let enrolled = false

  /** Enrols the install by its bootstrap, once, and turns the timer on. */
  async function enrol() {
    if (enrolled) return
    writeFileSync(join(root, 'api'), releasesUrl)
    const image = release('first')
    const tag = publish(image, { predecessor: { version: '0.0.1', digest: `sha256:${'0'.repeat(64)}` } })
    const stop = traffic()
    const report = (await update(['bootstrap', tag, '--digest', image]))!
    const sent = await stop()
    expect(report.outcome === 'ok', `bootstrap: ${JSON.stringify(report)} ${installerLog()}`)
    runsImage(image)
    expect(existsSync(join(install, 'updater', 'auto.off')), 'bootstrap did not pause the timer')
    expect((await update(['on']))!.updater.paused === false, 'on did not resume')
    expect(sent.silent <= 12_000, `the port was unanswered for ${sent.silent} ms`)
    current = tag
    enrolled = true
  }

  /** The newest published release is the one that runs. */
  const settled = () => inspect('{{.Image}}') === releases.at(-1)!.digest

  const running = () => inspect('{{.Config.Image}} {{.State.Status}}')
  const life = () => `${containerId()} ${inspect('{{.State.StartedAt}}')}`
  const digestOf = (path: string) =>
    existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'absent'
  const HOST_FILES = [
    '.local/lib/aira/sync-directory.py',
    '.local/bin/aira',
    '.config/systemd/user/aira-settings.service'
  ]
  const installState = () => ['.env', 'config.yml', 'compose.yml'].map((name) => digestOf(join(install, name))).join()
  const state = () => [life(), installState(), ...HOST_FILES.map((path) => digestOf(join(home, path)))].join()
  /** Containers and networks of this install's rehearsals. Each run has a project name of its own. */
  const rehearsals = (kind: 'ps' | 'network') => {
    const project = '{{.Label "com.docker.compose.project"}}'
    const args = kind === 'ps' ? ['ps', '-a'] : ['network', 'ls']
    return docker(...args, '--filter', 'label=aira.rehearsal.run', '--format', `{{.ID}} ${project}`)
      .split('\n')
      .filter((line) => line.split(' ')[1]?.startsWith(`${rehearsalProject}-`))
      .map((line) => line.split(' ')[0]!)
  }
  const leftovers = () => rehearsals('ps').join('\n')
  const journal = () => existsSync(join(install, 'deploy-journal.json'))

  function expect(condition: unknown, message: string) {
    if (!condition) throw new Error(message)
  }
  const outcome = (result: Outcome, action: string, reason?: string) =>
    expect(
      result.action === action && result.reason === reason && result.code === (action === 'deployed' ? 0 : 1),
      `expected ${action} ${reason ?? ''}, got ${result.code} ${result.out.slice(-2500)}`
    )

  /** Every message reached one delivered turn, that turn's reply arrived once, and nothing is left open. */
  async function lossless(sent: Sent[]): Promise<string> {
    const turns = new Map(query('SELECT mid, turn_id FROM inbound_message') as [string, string][])
    const answered = new Map<string, number>()
    for (const entry of sent.filter((item) => item.replied)) {
      const turn = turns.get(entry.mid)!
      answered.set(turn, (answered.get(turn) ?? 0) + 1)
    }
    const repeated = [...answered.values()].filter((count) => count > 1).length
    expect(repeated === 0, `${repeated} turns answered twice`)
    // Messages of one chat that waited together form one turn, and only one of them gets the text.
    const lost = sent.filter((entry) => !entry.replied && !(entry.merged && answered.get(turns.get(entry.mid)!) === 1))
    expect(
      lost.length === 0,
      `not answered: ${lost.map((entry) => `${entry.mid} [${entry.trail.join(' | ')}]`).join(' ')}`
    )
    const ids = sent.map((entry) => `'${entry.mid}'`).join()
    const states = new Map(
      query(`SELECT state, count(*) FROM inbound_message WHERE mid IN (${ids}) GROUP BY state`) as [string, number][]
    )
    const merged = sent.filter((entry) => entry.merged).length
    // The core closes the older messages of a merged batch as dropped, linked to the same turn.
    expect(
      states.get('answered') === sent.length - merged &&
        (states.get('dropped') ?? 0) === merged &&
        !states.has('received'),
      `rows ${JSON.stringify([...states])}, merged ${merged}`
    )
    const delivered = query(
      `SELECT count(*) FROM inbound_message i JOIN turn t ON t.turn_id = i.turn_id
       WHERE i.mid IN (${ids}) AND t.state = 'delivered'`
    )
    expect(delivered[0]![0] === sent.length, `delivered ${JSON.stringify(delivered)}`)
    // The fixture counts HTTP requests by the last token, so the core's own rows decide: a second attempt after a
    // failed one is a retry. Two turns, or two successful calls, for one message are not.
    const doubled = sent.flatMap((entry) => {
      const of = `SELECT turn_id FROM inbound_message WHERE mid = '${entry.mid}'
        UNION SELECT turn_id FROM session_message WHERE mid = '${entry.mid}' AND role = 'user'`
      const held = query(`SELECT turn_id FROM (${of}) WHERE turn_id IS NOT NULL`)
      const rows = query(
        `SELECT turn_id, role, attempt, failure_kind, started_at FROM model_call
         WHERE role <> 'judge' AND turn_id IN (${of}) ORDER BY id`
      )
      const succeeded = rows.filter((row) => row[3] === null).length
      return held.length > 1 || succeeded > 1 ? [{ mid: entry.mid, trail: entry.trail, turns: held, rows }] : []
    })
    if (doubled.length) {
      const traces = (await modelCall('/traces')) as { at: number; last: string[] }[]
      const seen = doubled.map((entry) => {
        const chat = `(SELECT chat_id FROM inbound_message WHERE mid = '${entry.mid}')`
        const near = `SELECT turn_id FROM inbound_message WHERE mid = '${entry.mid}'
          UNION SELECT turn_id FROM session_message WHERE mid = '${entry.mid}'`
        return {
          ...entry,
          requests: traces.filter((trace) => trace.last.includes(entry.mid)),
          window: query(
            `SELECT id, mid, role, substr(turn_id, 1, 4), created_at FROM session_message
             WHERE chat_id = ${chat} AND turn_id IN (${near}) ORDER BY id`
          ),
          inbound: query(
            `SELECT mid, state, substr(turn_id, 1, 4), received_at, closed_at FROM inbound_message
             WHERE turn_id IN (${near}) ORDER BY received_at`
          ),
          held: query(
            `SELECT substr(turn_id, 1, 4), state, stage, received_at, ended_at FROM turn WHERE turn_id IN (${near})`
          )
        }
      })
      expect(false, `answered by two turns or two calls: ${JSON.stringify(seen)}`)
    }
    const retried = sent.filter((entry) => entry.attempts > 1).length
    return `${sent.length} messages (${retried} retried), none lost, repeated or answered twice`
  }

  let current = OLD
  const runsCurrent = () => running() === `${IMAGE}:${current} running`

  /** A deploy that must change nothing, under traffic. */
  async function refused(tag: string, action: string, reason: string, probe?: string, preload?: string) {
    const made = candidate(tag, probe, preload)
    const before = state()
    const stop = traffic()
    const result = await deploy(made.version, made.image)
    const sent = await stop()
    outcome(result, action, reason)
    expect(state() === before, 'something changed')
    expect(!journal() && leftovers() === '', 'a journal or a rehearsal container is left')
    expect(sent.silent < 500, `the port was unanswered for ${sent.silent} ms`)
    return `${action} ${reason}; production untouched; ${sent.summary}`
  }

  /** The next deploy after a killed one: it only recovers, and leaves the previous version and its files. */
  async function recovers(before: string) {
    const good = candidate('good')
    const next = await deploy(good.version, good.image)
    outcome(next, 'recovered')
    expect(runsCurrent() && installState() === before && !journal(), `after recovery: ${running()}`)
  }

  /** A new core that the guard committed, then stopped, with another listener on its port. */
  async function stoppedBehindSquatter(tag: string) {
    const made = candidate(tag)
    const result = await deploy(made.version, made.image, {
      killWhen: () => {
        try {
          return inspect('{{.Image}} {{.State.Status}}') === `${made.image} running`
        } catch {
          return false
        }
      }
    })
    expect(result.action === 'killed', result.out)
    current = made.version
    const committed = () => JSON.parse(readFileSync(join(install, 'deploy-journal.json'), 'utf8')).live
    await until('the guard commits the new core', () => Boolean(committed()), 20_000)
    await sleep(10_000)
    const id = containerId()
    compose('stop', 'aira')
    const squat = `${project}-squat`
    docker(
      ...['run', '-d', '--name', squat, '--no-healthcheck', '--label', `rehearsal=${project}`],
      ...['-p', `127.0.0.1:${core}:9881`, '--entrypoint', 'sleep', options.candidate!, '120']
    )
    return { made, id, squat }
  }

  /** The same image in another container, which holds its port. */
  async function revived(made: { image: string }, id: string) {
    expect(containerId() !== id && inspect('{{.Image}}') === made.image && !journal(), 'the same container was used')
    expect(docker('port', containerId(), '9881/tcp') !== '', 'the core holds no port')
    await coreReady()
  }

  const updaterCases: Record<string, () => Promise<string>> = {
    async 'updater-tick'() {
      await enrol()
      const image = release('tick')
      current = publish(image)
      const stop = traffic()
      await tick('deployed')
      const sent = await stop()
      runsImage(image)
      const before = life()
      await tick('up_to_date')
      expect(life() === before, 'the next tick touched the core')
      expect(autoState().verifier.imageId === image, 'the verifier did not move')
      return `bootstrapped, then one tick installed the next release and the next did nothing; ${sent.summary}`
    },
    async 'updater-two-missed'() {
      await enrol()
      const [first, second] = [release('missed-1'), release('missed-2')]
      publish(first)
      current = publish(second)
      const stop = traffic()
      await tick('deployed')
      runsImage(first)
      await tick('deployed')
      runsImage(second)
      const sent = await stop()
      await tick('up_to_date')
      return `two missed releases arrived in order; ${sent.summary}`
    },
    async 'updater-holds'() {
      await enrol()
      const before = life()
      const hold = async (reason: string) => {
        await tick('hold', reason)
        expect(life() === before, `${reason}: the core was touched`)
      }
      publish(release('manual'), { manual: ['move a file'] })
      await hold('manual')
      const approved = releases.at(-1)!
      unpublish()
      publish(release('text'), { body: 'Notes\nManual: withdrawn, do not use' })
      await hold('manual')
      releases.at(-1)!.body = 'Notes'
      publishList()
      await hold('manual')
      unpublish()
      publish(release('gap'), { predecessor: { version: '0.0.2', digest: `sha256:${'0'.repeat(64)}` } })
      await hold('gap')
      unpublish()
      publish(release('signature'), { bad: true })
      await hold('signature')
      unpublish()
      const bare = candidate('release-label').image
      const name = `${project}-nolabel`
      docker('create', '--name', name, '--label', `rehearsal=${project}`, bare)
      docker('commit', '--change', 'LABEL io.tolonglabs.aira.host=', name, `${IMAGE}:${project}-nolabel`)
      docker('rm', name)
      publish(docker('image', 'inspect', '--format', '{{.Id}}', `${IMAGE}:${project}-nolabel`))
      await hold('label')
      unpublish()
      releases.push(approved)
      publishList()
      const report = (await update(['apply', approved.tag]))!
      expect(report.outcome === 'ok', `apply: ${JSON.stringify(report)}`)
      runsImage(approved.digest)
      current = approved.tag
      return 'Manual signed and in the text only, a gap, a bad signature and no label hold; apply passes the first'
    },
    async 'updater-bad-release'() {
      await enrol()
      expect(settled(), running())
      const bad = release('hang', undefined, HANG)
      publish(bad)
      const kept = current
      let seen = false
      const stop = traffic()
      // A power cut right after the journal is removed, if the poll catches it; the outcome is on disk either way.
      await update(['run'], () => {
        seen ||= journal()
        return seen && !journal()
      })
      for (let i = 0; i < 3; i++)
        await tick(i ? 'hold' : 'rolled_back', i ? 'rejected' : 'unhealthy').catch(async () => {
          await tick('hold', 'rejected')
        })
      const sent = await stop()
      expect(current === kept && runsCurrent(), running())
      expect(Object.values(autoState().tries).join() === '1', `tries ${JSON.stringify(autoState().tries)}`)
      unpublish()
      return `one rollback, then three ticks without a second try; ${sent.summary}`
    },
    async 'updater-backwards'() {
      await enrol()
      const back = releases.find((item) => item.tag === current)!
      const ahead = release('ahead')
      const tag = publish(ahead)
      current = tag
      await tick('deployed')
      const stop = traffic()
      const report = (await update(['apply', back.tag, '--accept-gap']))!
      const sent = await stop()
      expect(report.outcome === 'ok', `apply: ${JSON.stringify(report)}`)
      runsImage(back.digest)
      current = back.tag
      await tick('hold', 'rejected')
      runsImage(back.digest)
      unpublish()
      return `apply went back over the gap and the next tick did not undo it; ${sent.summary}`
    },
    async 'updater-offline'() {
      await enrol()
      writeFileSync(join(root, 'gone'), '')
      await tick('unavailable', 'offline')
      rmSync(join(root, 'gone'))
      const image = release('offline')
      const tag = publish(image)
      const before = installState()
      const stop = traffic()
      let cut = false
      rmSync(join(install, 'updater', 'installer.log'), { force: true })
      // Killed with the core frozen or already dead, and GitHub goes away at once.
      await update(['run'], () => {
        cut ||= existsSync(join(install, 'updater', 'installer.log')) && installerLog().includes('kill sent')
        return cut
      })
      writeFileSync(join(root, 'gone'), '')
      expect((await update(['off']))!.updater.paused, 'off did not pause')
      await until('the guard starts a core', runsCurrent, 20_000)
      const report = (await update(['run']))!
      const sent = await stop(2000)
      expect(!journal() && runsCurrent() && installState() === before, `${running()} ${JSON.stringify(report)}`)
      expect(autoState().attempt === null, 'the attempt is open')
      await tick('interrupted', 'interrupted').catch(() => {})
      await update(['on'])
      rmSync(join(root, 'gone'))
      expect(autoState().rejected[tag] === 'interrupted', JSON.stringify(autoState().rejected))
      unpublish()
      return `the check failed quietly; a killed switch was recovered offline while paused; ${sent.summary}`
    },
    async 'updater-finish'() {
      await enrol()
      const image = release('finish')
      current = publish(image)
      writeFileSync(join(root, 'hang-units'), '')
      const stop = traffic()
      await update(['run'], () => existsSync(join(root, 'hanging')))
      rmSync(join(root, 'hang-units'))
      runsImage(image)
      const before = life()
      const pulled = pulls()
      await tick('committed', 'host_work_incomplete')
      await tick('deployed')
      const sent = await stop()
      expect(life() === before && pulls() === pulled, 'the finish pulled or switched')
      expect(autoState().finish === null && autoState().verifier.imageId === image, 'not finished')
      return `killed after the commit; --finish completed it without a pull or a second switch; ${sent.summary}`
    },
    async 'updater-self-test'() {
      await enrol()
      const verifier = autoState().verifier.imageId
      const pointer = readlinkSync(join(install, 'updater', 'current'))
      const broken = release('broken', undefined, undefined, {
        '/app/dist/scripts/updater/find.js': 'process.exit(1)\n'
      })
      current = publish(broken)
      await tick('deployed')
      runsImage(broken)
      expect(
        autoState().verifier.imageId === verifier && readlinkSync(join(install, 'updater', 'current')) === pointer,
        'the broken updater or verifier was taken'
      )
      const next = release('after-broken')
      current = publish(next)
      await tick('deployed')
      runsImage(next)
      expect(autoState().verifier.imageId === next, 'the verifier did not move again')
      return 'a release that fails its self-test left the old updater and verifier, which installed the next one'
    },
    async 'updater-changed-underfoot'() {
      await enrol()
      expect(settled(), running())
      const other = candidate('other')
      docker('image', 'tag', other.image, `${IMAGE}:v0.9.${patch}`)
      const kept = releases.at(-1)!
      publish(release('deleted'))
      writeFileSync(join(root, 'releases.before'), JSON.stringify(releases.slice(0, -1)))
      writeFileSync(join(root, 'delete-at-pull'), '')
      const before = life()
      await tick('deferred', 'release_changed')
      expect(life() === before, 'something of the deleted release ran')
      releases.pop()
      publish(release('swapped'))
      writeFileSync(join(root, 'swap-at-pull'), `v0.9.${patch}`)
      noDelay()
      await tick('deferred', 'image_changed')
      runsImage(other.image)
      const env = readFileSync(join(install, '.env'), 'utf8')
      writeFileSync(join(install, '.env'), env.replace(/^AIRA_VERSION=.*/m, `AIRA_VERSION=${kept.tag}`))
      compose('up', '-d', 'aira')
      await coreReady()
      unpublish()
      noDelay()
      return 'a release deleted during the pull ran nothing; another image installed during it made the installer defer'
    },
    async 'updater-rollback-failed'() {
      await enrol()
      const before = installState()
      const tag = publish(release('squatted'))
      writeFileSync(join(root, 'squat'), '')
      await tick('open', 'journal_open').catch(async () => {
        expect(journal(), 'no journal')
      })
      expect(journal(), 'no journal')
      docker('rm', '-f', `${project}-squat`)
      compose('stop', 'aira')
      await tick('interrupted', null).catch(() => {})
      await coreReady()
      expect(!journal() && runsCurrent() && installState() === before, running())
      expect(Boolean(autoState().rejected[tag]), 'the release was not rejected')
      unpublish()
      return 'rollback_failed kept the journal; after the owner stopped the core, one run brought the previous back'
    }
  }

  const cases: Record<string, () => Promise<string>> = {
    ...updaterCases,
    async busy() {
      const good = candidate('good')
      await modelCall('/set/12000')
      const slow = send(0)
      await sleep(1000)
      const before = state()
      const result = await deploy(good.version, good.image, { idleMs: 2000 })
      outcome(result, 'deferred', 'busy')
      expect(state() === before && !journal(), 'something changed')
      await modelCall('/set/30')
      return `deferred busy; untouched; ${await lossless([await slow])}`
    },
    async stale() {
      const good = candidate('good')
      const before = state()
      writeFileSync(join(root, 'head'), 'b'.repeat(40))
      const result = await deploy(good.version, good.image)
      writeFileSync(join(root, 'head'), HEAD)
      outcome(result, 'deferred', 'superseded')
      expect(state() === before, 'something changed')
      return 'deferred superseded; untouched'
    },
    async stopped() {
      const good = candidate('good')
      compose('stop', 'aira')
      const result = await deploy(good.version, good.image)
      const left = running()
      compose('start', 'aira')
      await coreReady()
      outcome(result, 'deferred', 'service_not_running')
      expect(left.endsWith('exited'), left)
      return 'deferred service_not_running; the stopped core stayed stopped'
    },
    async 'install-drift'() {
      const file = join(install, '.env')
      const text = readFileSync(file, 'utf8')
      writeFileSync(file, text.replace(`AIRA_SITE_PORT=${site}`, `AIRA_SITE_PORT=${model + 2000}`))
      try {
        return await refused('good', 'deferred', 'install_drift')
      } finally {
        writeFileSync(file, text)
      }
    },
    async 'low-disk'() {
      const file = join(install, 'config.yml')
      const text = readFileSync(file, 'utf8')
      // The running core has read its own already. The deploy reads the installed one.
      writeFileSync(
        file,
        text
          .replace(/criticalFreeMb: \d+/, 'criticalFreeMb: 100000000')
          .replace(/minFreeMb: \d+/, 'minFreeMb: 200000000')
      )
      try {
        return await refused('good', 'deferred', 'low_disk')
      } finally {
        writeFileSync(file, text)
      }
    },
    'bad-candidate': () => refused('bad', 'failed', 'rehearsal_failed', 'process.exit(1)\n'),
    'slow-start': () => refused('slow', 'deferred', 'slow_start', undefined, SLOW),
    async 'open-work'() {
      const good = candidate('good')
      writeFileSync(join(root, 'slow-pause'), '1.5')
      const stop = traffic()
      let slow: Promise<Sent> | undefined
      const arrive = setInterval(() => {
        if (slow || !existsSync(join(root, 'pausing'))) return
        // Between the idle reading and the pause.
        slow = modelCall('/set/4000').then(async () => {
          const sent = send(7)
          await sleep(500)
          await modelCall('/set/30')
          return sent
        })
      }, 50)
      const result = await deploy(good.version, good.image)
      clearInterval(arrive)
      current = good.version
      // Traffic uses chat 7 too. The core may answer both messages in one turn, so they are counted together.
      const sent = await stop(1000, slow ? [slow] : [])
      outcome(result, 'deployed')
      const pauses = result.out.split('deploy: pause done').length - 1
      expect(slow && pauses > 1, `the core was paused ${pauses} times`)
      expect(runsCurrent(), running())
      return `paused ${pauses} times: thawed for the late turn, then deployed; ${sent.summary}`
    },
    async 'late-commit'() {
      const made = candidate('late')
      const before = state()
      let note = ''
      for (const at of ['deploy: rehearsal done', 'deploy: pause done']) {
        const stop = traffic()
        const move = () => writeFileSync(join(root, 'head'), 'b'.repeat(40))
        const result = await deploy(made.version, made.image, { on: { [at]: move } })
        writeFileSync(join(root, 'head'), HEAD)
        const sent = await stop()
        outcome(result, 'deferred', 'superseded')
        expect(state() === before && !journal(), 'something changed')
        note = sent.summary
      }
      return `head moved after rehearsal and while frozen: superseded both times, untouched; ${note}`
    },
    async 'failed-unit'() {
      const made = candidate('unit')
      const before = HOST_FILES.map((path) => digestOf(join(home, path))).join()
      writeFileSync(join(root, 'fail-units'), '')
      const stop = traffic()
      const result = await deploy(made.version, made.image)
      rmSync(join(root, 'fail-units'))
      current = made.version
      const sent = await stop()
      outcome(result, 'deployed_host_files_failed')
      expect(runsCurrent(), running())
      expect(HOST_FILES.map((path) => digestOf(join(home, path))).join() === before, 'host files not restored')
      return `new core stays, host files restored; ${sent.summary}`
    },
    async 'site-down'() {
      const made = candidate('site', undefined, refuse('/api/health'))
      const stop = traffic()
      const result = await deploy(made.version, made.image)
      current = made.version
      const sent = await stop()
      outcome(result, 'deployed_site_failed')
      expect(runsCurrent() && !journal(), running())
      return `alert only, no rollback; ${sent.summary}`
    },
    async 'killed-rehearsal'() {
      const good = candidate('good')
      const before = state()
      const stop = traffic()
      const result = await deploy(good.version, good.image, { killWhen: () => leftovers() !== '' })
      const sent = await stop()
      expect(result.action === 'killed', result.out)
      expect(state() === before && !journal(), 'production changed')
      expect(sent.silent < 500, `the port was unanswered for ${sent.silent} ms`)
      // The next run removes what the dead one left, then deploys.
      const next = await deploy(good.version, good.image)
      outcome(next, 'deployed')
      current = good.version
      expect(leftovers() === '' && !existsSync(join(install, 'deploy-rehearsal')), 'the rehearsal is still there')
      return `production untouched, the next run cleared the leftovers and deployed; ${sent.summary}`
    },
    async 'killed-paused'() {
      const made = candidate('paused')
      const before = installState()
      const stop = traffic()
      const result = await deploy(made.version, made.image, { killAt: 'deploy: pause done' })
      expect(result.action === 'killed', result.out)
      await until('the guard thaws the core', runsCurrent, 10_000)
      const sent = await stop()
      await recovers(before)
      return `the guard thawed the core, the next run recovered; ${sent.summary}`
    },
    async 'killed-pause-in-flight'() {
      const made = candidate('inflight')
      const before = installState()
      rmSync(join(root, 'paused'), { force: true })
      writeFileSync(join(root, 'slow-pause'), '2')
      const stop = traffic()
      const result = await deploy(made.version, made.image, { killWhen: () => existsSync(join(root, 'pausing')) })
      rmSync(join(root, 'pausing'), { force: true })
      expect(result.action === 'killed' && runsCurrent(), result.out)
      await until('the outstanding pause lands', () => existsSync(join(root, 'paused')), 10_000)
      await until('the guard thaws the core', runsCurrent, 5000)
      const sent = await stop()
      await recovers(before)
      return `the pause landed after the deploy died, the core ended running; ${sent.summary}`
    },
    async 'killed-switch'() {
      const made = candidate('switch')
      const before = installState()
      const stop = traffic()
      const result = await deploy(made.version, made.image, { killAt: 'deploy: kill sent' })
      expect(result.action === 'killed', result.out)
      await until('the guard starts the previous core', runsCurrent, 15_000)
      const sent = await stop(3000)
      expect(sent.silent <= 12_000, `the port was unanswered for ${sent.silent} ms`)
      await recovers(before)
      return `the guard restored the files and started the previous core; ${sent.summary}`
    },
    async 'fails-after-switch'() {
      const made = candidate('dead', undefined, HANG)
      const before = installState()
      const stop = traffic()
      const result = await deploy(made.version, made.image)
      const sent = await stop()
      outcome(result, 'rolled_back', 'unhealthy')
      expect(runsCurrent() && installState() === before && !journal(), running())
      expect(sent.silent <= 12_000, `the port was unanswered for ${sent.silent} ms`)
      return `rehearsal passed, never ready in public, previous image back; ${sent.summary}`
    },
    async autofetch() {
      // A version of its own: the case before this one deployed the good one.
      const good = candidate('auto')
      const now = new Date().toISOString()
      const later = new Date(Date.now() + 600_000).toISOString()
      // An unfinished run, then a key the gateway has not completed, as the core's own tables hold them.
      execute(`INSERT INTO job_run (id, kind, started_at) VALUES (900001, 'autofetch', '${now}')`)
      const before = state()
      outcome(await deploy(good.version, good.image, { idleMs: 2000 }), 'deferred', 'busy')
      execute(`UPDATE job_run SET ended_at = '${now}', outcome = 'ready' WHERE id = 900001;
        INSERT INTO autofetch_delivery (job_run_id, started_at, slots) VALUES (900001, '${now}', '["image"]');
        INSERT INTO autofetch_delivery_key (job_run_id, digest, expires_at) VALUES (900001, 'fixture', '${later}')`)
      outcome(await deploy(good.version, good.image, { idleMs: 2000 }), 'deferred', 'busy')
      expect(state() === before && !journal(), 'a busy core was touched')
      execute('DELETE FROM autofetch_delivery_key WHERE job_run_id = 900001')
      return 'an autofetch run and then its delivery key each defer; untouched'
    },
    async 'inspect-fails'() {
      const made = candidate('blind')
      writeFileSync(join(root, 'blind'), '')
      const stop = traffic()
      const result = await deploy(made.version, made.image)
      for (const name of ['blind', 'started']) rmSync(join(root, name), { force: true })
      const sent = await stop()
      outcome(result, 'deployed')
      current = made.version
      expect(runsCurrent() && inspect('{{.Image}}') === made.image && !journal(), running())
      expect(sent.silent <= 12_000, `the port was unanswered for ${sent.silent} ms`)
      return `nothing could be inspected after the start, the verified core was committed; ${sent.summary}`
    },
    async 'hung-start'() {
      const made = candidate('hangstart')
      const before = installState()
      writeFileSync(join(root, 'hang-start'), '')
      const stop = traffic()
      const result = await deploy(made.version, made.image)
      const sent = await stop()
      outcome(result, 'rolled_back', 'unhealthy')
      expect(runsCurrent() && installState() === before && !journal(), running())
      expect(!existsSync(join(root, 'hang-start')), 'no start hung')
      expect(sent.silent <= 12_000, `the port was unanswered for ${sent.silent} ms`)
      return `the start command was ended at its limit, the previous version came back; ${sent.summary}`
    },
    async 'blind-look'() {
      const made = candidate('lateready', undefined, LATE)
      writeFileSync(join(root, 'blind'), '')
      rmSync(join(root, 'broke'), { force: true })
      const stop = traffic()
      const result = await deploy(made.version, made.image)
      for (const name of ['blind', 'started']) rmSync(join(root, name), { force: true })
      const kept = life()
      outcome(result, 'rollback_failed', 'unhealthy')
      expect(existsSync(join(root, 'broke')) && journal(), 'the last look did not fail, or the journal is gone')
      await coreReady()
      const sent = await stop()
      expect(life() === kept && inspect('{{.Image}}') === made.image, `the new core was touched: ${running()}`)
      current = made.version
      // The guard saw the late core answer and committed it, so the next run only closes the journal.
      const next = await deploy(made.version, made.image)
      outcome(next, 'deployed')
      expect(life() === kept && !journal(), 'recovery touched the core')
      return `the last look failed, nothing was killed and the late core served; ${sent.summary}`
    },
    async 'moved-after-tag'() {
      const made = candidate('moved')
      const before = state()
      writeFileSync(join(root, 'move-at'), `${IMAGE}:${made.version}`)
      const stop = traffic()
      const result = await deploy(made.version, made.image)
      rmSync(join(root, 'move-at'))
      writeFileSync(join(root, 'head'), HEAD)
      const sent = await stop()
      outcome(result, 'deferred', 'superseded')
      expect(result.out.includes('deploy: files done') && !result.out.includes('kill sent'), result.out)
      expect(state() === before && !journal(), 'something changed')
      return `head moved at the tag step: superseded before the kill, untouched; ${sent.summary}`
    },
    async epoch() {
      const made = candidate('epoch')
      const file = join(install, 'data', 'agents', 'epoch')
      const held = existsSync(file) ? readFileSync(file) : undefined
      mkdirSync(join(install, 'data', 'agents'), { recursive: true })
      writeFileSync(file, '7')
      const before = state()
      const stop = traffic()
      const result = await deploy(made.version, made.image, { idleMs: 2000 })
      const sent = await stop()
      if (held) writeFileSync(file, held)
      else rmSync(file)
      outcome(result, 'deferred', 'busy')
      expect(state() === before && !journal(), 'something changed')
      return `an epoch file ahead of the database is open work; ${sent.summary}`
    },
    async 'foreign-project'() {
      // Projects that only look like a rehearsal of this install, with no ownership label.
      const mine = `label=rehearsal=${project}`
      const names = [rehearsalProject, `${rehearsalProject}-deadbeef`]
      for (const [index, name] of names.entries())
        docker(
          ...['create', '--name', `${project}-foreign${index}`, '--label', `rehearsal=${project}`],
          ...['--label', `com.docker.compose.project=${name}`, '--entrypoint', 'node', options.candidate!, '-v']
        )
      docker('network', 'create', '--label', `com.docker.compose.project=${rehearsalProject}`, `${project}-foreign`)
      const note = await refused('foreign', 'failed', 'rehearsal_failed', 'process.exit(1)\n')
      const left = docker('ps', '-a', '-q', '--filter', mine, '--filter', 'label=com.docker.compose.project')
      expect(left.split('\n').length === names.length, 'a foreign container was removed')
      expect(docker('network', 'ls', '-q', '--filter', `name=${project}-foreign`) !== '', 'a foreign network is gone')
      return `the foreign containers and network survived; ${note}`
    },
    async 'late-kill'() {
      const made = candidate('latekill')
      const before = installState()
      writeFileSync(join(root, 'late-kill'), '9')
      const stop = traffic()
      const result = await deploy(made.version, made.image)
      const restarted = life()
      await until('the first kill lands', () => existsSync(join(root, 'landed')), 15_000)
      const sent = await stop(2000)
      outcome(result, 'rolled_back', 'kill_failed')
      expect(runsCurrent() && life() === restarted, `the late kill reached the previous core: ${running()}`)
      expect(installState() === before && !journal(), 'the files are not back')
      expect(sent.silent <= 12_000, `the port was unanswered for ${sent.silent} ms`)
      return `the kill was sent again, the previous version outlived the late one; ${sent.summary}`
    },
    async 'killed-hung'() {
      const made = candidate('hung', undefined, HANG)
      const before = installState()
      const stop = traffic()
      // The deploy dies once the candidate runs on the public port.
      const hangs = () => {
        try {
          return inspect('{{.Image}} {{.State.Status}}') === `${made.image} running`
        } catch {
          return false
        }
      }
      const result = await deploy(made.version, made.image, { killWhen: hangs, guardWindowMs: 5000 })
      expect(result.action === 'killed', result.out)
      await until('the guard replaces the hung candidate', runsCurrent, 30_000)
      await coreReady()
      const sent = await stop(3000)
      await recovers(before)
      return `the guard replaced a candidate that never opened its port; ${sent.summary}`
    },
    'storage-path': async () => {
      const file = join(install, 'config.yml')
      const text = readFileSync(file, 'utf8')
      // The running core has read its own already. The deploy reads the installed one.
      writeFileSync(file, text.replace("path: '/data'", "path: '/data/current'"))
      try {
        return await refused('good', 'failed', 'unsafe_install')
      } finally {
        writeFileSync(file, text)
      }
    },
    async 'runner-env'() {
      const made = candidate('env')
      const canary = join(root, 'canary')
      const env = { AIRA_DATA_DIR: canary, AIRA_VERSION: 'sha-9999999', COMPOSE_PROJECT_NAME: 'other' }
      const result = await deploy(made.version, made.image, { env })
      current = made.version
      outcome(result, 'deployed')
      const data = inspect('{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}')
      expect(runsCurrent() && data === join(install, 'data') && !existsSync(canary), `data is ${data}`)
      return 'variables of the runner changed nothing the containers were made from'
    },
    async 'empty-marker'() {
      const made = candidate('marker')
      mkdirSync(join(install, 'deploy-rehearsal'), { mode: 0o700 })
      writeFileSync(join(install, 'deploy-rehearsal', '.aira-rehearsal'), '')
      const result = await deploy(made.version, made.image)
      current = made.version
      outcome(result, 'deployed')
      expect(!existsSync(join(install, 'deploy-rehearsal')), 'the folder is still there')
      return 'the folder of a run that died while marking it was removed, then deployed'
    },
    async thawed() {
      const made = candidate('thaw')
      const before = state()
      const stop = traffic()
      writeFileSync(join(root, 'thaw'), '')
      const result = await deploy(made.version, made.image)
      const sent = await stop()
      outcome(result, 'deferred', 'container_changed')
      expect(!existsSync(join(root, 'thaw')), 'the core was never thawed')
      expect(state() === before && !journal(), 'something changed')
      return `thawed during the last head read: deferred, the same core serves; ${sent.summary}`
    },
    async intruder() {
      const made = candidate('intruder')
      const before = installState()
      writeFileSync(join(root, 'intrude'), '')
      const result = await deploy(made.version, made.image)
      outcome(result, 'rollback_failed', 'unhealthy')
      expect(docker('inspect', '--format', '{{.State.Status}}', `${project}-intruder`) === 'running', 'it was touched')
      expect(journal(), 'no journal')
      docker('rm', '-f', `${project}-intruder`)
      await recovers(before)
      return 'an unknown container was neither success nor removed; the next run recovered'
    },
    async 'port-taken'() {
      const made = candidate('squat')
      const before = installState()
      writeFileSync(join(root, 'squat'), '')
      const result = await deploy(made.version, made.image)
      const seen = docker(
        'ps',
        '-a',
        '--filter',
        `label=rehearsal=${project}`,
        '--format',
        '{{.Names}} {{.Status}} {{.Ports}}'
      )
      expect(result.action === 'rollback_failed' && journal(), `${seen}\n${result.out.slice(-2000)}`)
      docker('rm', '-f', `${project}-squat`)
      await recovers(before)
      return `a ready answer from another listener was no success (${result.reason}); the next run recovered`
    },
    async 'port-late'() {
      const made = candidate('portlate')
      writeFileSync(join(root, 'squat-brief'), '')
      const result = await deploy(made.version, made.image)
      current = made.version
      outcome(result, 'deployed')
      expect(runsCurrent() && docker('port', containerId(), '9881/tcp') !== '', 'the new core holds no port')
      return 'the port was held at the first start; a fresh container came up with its port'
    },
    async 'lost-start'() {
      const made = candidate('loststart')
      writeFileSync(join(root, 'lost-start'), '')
      const result = await deploy(made.version, made.image)
      current = made.version
      outcome(result, 'deployed')
      const started = readFileSync(join(root, 'started-id'), 'utf8')
      expect(containerId() === started && runsCurrent(), 'the started container was replaced')
      return 'a start with a lost answer and a failed listing: the same container was kept and committed'
    },
    async 'moved-retry'() {
      const made = candidate('movedretry')
      const before = installState()
      writeFileSync(join(root, 'squat-brief'), '')
      writeFileSync(join(root, 'move-at-create'), '')
      const result = await deploy(made.version, made.image)
      writeFileSync(join(root, 'head'), HEAD)
      outcome(result, 'rolled_back', 'superseded')
      expect(runsCurrent() && installState() === before && !journal(), running())
      await coreReady()
      return 'main moved between two starts of the first switch: the previous version came back'
    },
    async 'late-create'() {
      const made = candidate('latecreate')
      const before = installState()
      writeFileSync(join(root, 'late-create'), '')
      const result = await deploy(made.version, made.image, {
        killWhen: () => existsSync(join(root, 'creating'))
      })
      expect(result.action === 'killed', result.out)
      await until('the guard starts the previous core', runsCurrent, 5500)
      const id = containerId()
      expect(!existsSync(join(root, 'landed')), 'the delayed command landed before the recovery')
      await until('the delayed create lands', () => existsSync(join(root, 'landed')), 20_000)
      const said = readFileSync(join(root, 'landed-create'), 'utf8')
      await until('its exit status', () => readFileSync(join(root, 'landed'), 'utf8').endsWith('\n'), 5000)
      expect(readFileSync(join(root, 'landed'), 'utf8') === '0\n', `compose failed: ${said}`)
      expect(containerId() === id && runsCurrent(), `the previous core was replaced: ${said}`)
      await coreReady()
      await recovers(before)
      return 'a create that landed after the recovery left the running previous core alone'
    },
    async 'restart-fails'() {
      const { made, id, squat } = await stoppedBehindSquatter('restartfails')
      const free = spawn('sh', ['-c', `sleep 6; ${realDocker} rm -f ${squat}`], { env: DOCKER_ENV, stdio: 'ignore' })
      const next = await deploy(made.version, made.image)
      await new Promise((done) => (free.exitCode === null ? free.on('close', done) : done(undefined)))
      outcome(next, 'recovered')
      await revived(made, id)
      return 'a restart that found the port taken: a fresh container of the same image, with its port'
    },
    async 'restart-blocked'() {
      const { made, id, squat } = await stoppedBehindSquatter('restartblocked')
      const blocked = await deploy(made.version, made.image)
      outcome(blocked, 'rollback_failed', 'recovery_failed')
      expect(journal(), 'no journal')
      docker('rm', '-f', squat)
      const next = await deploy(made.version, made.image)
      outcome(next, 'recovered')
      await revived(made, id)
      return 'the port stayed taken through a whole revival: no failed container was started again'
    },
    async 'ready-then-restarts'() {
      const made = candidate('dies', undefined, DIES)
      const isNew = () => inspect('{{.Image}} {{.State.Status}}') === `${made.image} running`
      const result = await deploy(made.version, made.image, {
        killWhen: () => {
          try {
            return isNew()
          } catch {
            return false
          }
        }
      })
      expect(result.action === 'killed', result.out)
      const id = containerId()
      await until('the core exits and is restarted', () => inspect('{{.RestartCount}}') === '1' && isNew(), 30_000)
      // Past the guard's window.
      await sleep(12_000)
      expect(containerId() === id && isNew(), `replaced: ${running()}`)
      const phase = JSON.parse(readFileSync(join(install, 'deploy-journal.json'), 'utf8')).phase
      expect(phase === 'committed', `the journal says ${phase}`)
      const next = await deploy(made.version, made.image)
      current = made.version
      outcome(next, 'deployed')
      expect(containerId() === id && !journal(), 'replaced by the next run')
      expect(inspect('{{.RestartCount}}') === '1', `the core did not exit just once: ${inspect('{{.RestartCount}}')}`)
      return 'a core that answered once and then restarted was kept by the guard and the next run'
    },
    async upgrade() {
      const image = docker('image', 'inspect', '--format', '{{.Id}}', options.candidate!)
      const version = NEW
      const stop = traffic()
      await sleep(1000)
      const result = await deploy(version, image)
      const sent = await stop()
      outcome(result, 'deployed')
      current = version
      expect(runsCurrent() && inspect('{{.Image}}') === image, running())
      expect(readFileSync(join(install, '.env'), 'utf8').includes(`AIRA_VERSION=${current}`), '.env not updated')
      expect(existsSync(join(home, '.local', 'bin', 'aira')), 'the host CLI is missing')
      expect(!journal() && leftovers() === '', 'a journal or a rehearsal container is left')
      expect(applied() === newestMigration(options.candidate!), `migrated only to ${applied()}`)
      expect(sent.silent <= 12_000, `the port was unanswered for ${sent.silent} ms`)
      const before = [life(), installState()].join()
      outcome(await deploy(version, image), 'deployed')
      expect([life(), installState()].join() === before, 'a second run changed the core or its files')
      return `${options.baseline ? 'from the baseline' : 'from itself'} in ${result.seconds} s; ${sent.summary}`
    },
    async 'dies-after-migration'() {
      const next = String(newestMigration(options.candidate!) + 1)
      const made = candidate('migrating', undefined, DIES_ON_LISTEN, {
        [`/app/dist/src/storage/migrations/${next.padStart(4, '0')}_rehearsal.sql`]:
          'CREATE TABLE rehearsal_marker (id INTEGER);\n'
      })
      const before = installState()
      const stop = traffic()
      const result = await deploy(made.version, made.image)
      const sent = await stop()
      outcome(result, 'rolled_back', 'unhealthy')
      expect(runsCurrent() && installState() === before && !journal(), running())
      expect(query("SELECT count(*) FROM sqlite_master WHERE name = 'rehearsal_marker'")[0]![0] === 1, 'not migrated')
      expect(sent.silent <= 12_000, `the port was unanswered for ${sent.silent} ms`)
      return `migrated, died on its port, and the previous version serves the migrated database; ${sent.summary}`
    },
    async 'dashboard-on'() {
      // As an owner's host runs it: the core asks the owner service about the token of every site request.
      const file = join(install, '.env')
      writeFileSync(file, `${readFileSync(file, 'utf8')}AIRA_DASHBOARD_ENTRY=dashboard\n`)
      compose('up', '-d', 'aira')
      await coreReady()
      const health = async (headers: Record<string, string> = {}) =>
        (await fetch(`http://127.0.0.1:${site}/api/health`, { headers, signal: AbortSignal.timeout(5000) })).status
      const statuses = async () =>
        [
          await health(),
          await health({ 'x-tolongai-token': 'wrong' }),
          await health({ 'x-tolongai-token': 'synthetic-token' })
        ].join()
      const before = await statuses()
      expect(before === '401,401,200', `the old core answers ${before}`)
      const good = candidate('good')
      const stop = traffic()
      await sleep(1000)
      const result = await deploy(good.version, good.image)
      const sent = await stop()
      outcome(result, 'deployed')
      current = good.version
      expect(runsCurrent() && !journal() && leftovers() === '', 'the new core does not run alone')
      const after = await statuses()
      expect(after === '401,401,200', `the new core answers ${after}`)
      return `rehearsed and deployed with the dashboard entry and owner sign-in; ${sent.summary}`
    },
    async 'agents-on'() {
      const good = candidate('good')
      const block =
        "agents:\n  enabled: 'on'\n  publicUrl: 'https://agents.invalid'\n  clientIpHeader: 'x-aira-client-ip'\n"
      const file = join(install, 'config.yml')
      const config = readFileSync(file, 'utf8')
      writeFileSync(file, `${config.replace(/^gateway:\n/m, "gateway:\n  requireToken: 'on'\n")}\n${block}`)
      token = docker('exec', containerId(), 'cat', '/data/agents/gateway.token')
      expect(/^[0-9a-f]{64}$/.test(token), 'no gateway token')
      compose('restart', 'aira')
      await coreReady()
      // A separate project on the core's network, as the agents tunnel is. The deploy must never touch it.
      writeFileSync(join(root, 'proxy.mjs'), PROXY)
      const proxy = `${project}-proxy`
      docker(
        ...['run', '-d', '--name', proxy, '--network', `${project}_default`, '--no-healthcheck'],
        ...['-v', `${root}/proxy.mjs:/p.mjs:ro`, '--entrypoint', 'node', options.candidate!, '/p.mjs']
      )
      const log = () =>
        docker('logs', proxy)
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { ms: number; kind: string; value: string })
      await until('proxy reaches agents', () => log().some((entry) => entry.value === '204'))
      const before = docker('inspect', '--format', '{{.Id}} {{.State.StartedAt}}', proxy)

      // A claimed card and an upload in progress, as the core's own tables hold them.
      const now = new Date().toISOString()
      const later = new Date(Date.now() + 600_000).toISOString()
      execute(`
        INSERT INTO agent_person (subject_id, state, changed_by, changed_at)
          VALUES ('person', 'allowed', 'fixture', '${now}');
        INSERT INTO agent_client (client_id, source, app, redirect_uris, created_at, last_used_at)
          VALUES ('client', 'document', 'fixture', '[]', '${now}', '${now}');
        INSERT INTO agent_connection (connection_id, subject_id, client_id, machine, app, resource, state, created_at,
          last_used_at)
          VALUES ('connection', 'person', 'client', 'm', 'a', 'r', 'active', '${now}', '${now}');
        INSERT INTO agent_session (session_id, connection_id, client_key, name, project, state, state_at, created_at,
          last_seen_at)
          VALUES ('session', 'connection', '${'a'.repeat(64)}', 'n', 'p', 'working', '${now}', '${now}', '${now}');
        INSERT INTO agent_message (message_id, session_id, kind, state, created_at, expires_at, text_expires_at)
          VALUES ('message', 'session', 'finished', 'noted', '${now}', '${later}', '${later}');
        INSERT INTO agent_outbox (delivery_id, class, chat_id, moment, for_subject_id, state, created_at, not_before,
          text_expires_at, claimed_at, attempts)
          VALUES ('claimed-card', 'reply', 'none', 'slash', 'person', 'claimed', '${now}', '${now}', '${later}', '${now}', 1);
        INSERT INTO agent_file (file_id, message_id, connection_id, target_chat_id, state, upload_hash,
          upload_expires_at, expires_at)
          VALUES ('upload', 'message', 'connection', 'none', 'uploading', '${'f'.repeat(64)}', '${later}', '${later}');`)
      const untouched = state()
      const held = await deploy(good.version, good.image, { idleMs: 2000 })
      outcome(held, 'deferred', 'busy')
      expect(state() === untouched, 'a busy core was touched')
      execute("UPDATE agent_outbox SET state = 'confirmed' WHERE delivery_id = 'claimed-card'")
      outcome(await deploy(good.version, good.image, { idleMs: 2000 }), 'deferred', 'busy')
      execute("DELETE FROM agent_file WHERE file_id = 'upload'")

      const stop = traffic()
      await sleep(1000)
      const names = log().length
      const switching = Date.now()
      const result = await deploy(good.version, good.image)
      const sent = await stop(2500)
      outcome(result, 'deployed')
      current = good.version
      const after = log().slice(names)
      expect(
        after.every((entry) => entry.kind !== 'names' || Number(entry.value) <= 1),
        'the proxy saw a second core under the name'
      )
      expect(
        after.at(-1) &&
          log()
            .slice(-20)
            .some((entry) => entry.value === '204'),
        'agents did not come back'
      )
      const waits = log().filter((entry) => entry.kind === 'wait')
      expect(
        waits.some((entry) => entry.value === 'closed' && entry.ms > switching) && waits.at(-1)!.value === 'open',
        JSON.stringify(waits.slice(-6))
      )
      expect(docker('inspect', '--format', '{{.Id}} {{.State.StartedAt}}', proxy) === before, 'the proxy was touched')
      return `claimed card and upload each defer; then deployed, proxy untouched and reconnected; ${sent.summary}`
    }
  }

  let passed = true
  try {
    prepare()
    await serveReleases()
    await startInstall()
    for (const name of names) {
      let row: Row
      try {
        row = { case: name, result: 'pass', observed: await cases[name]!() }
      } catch (error) {
        row = { case: name, result: 'fail', observed: (error as Error).message.slice(-3000) }
        passed = false
      }
      process.stdout.write(`${JSON.stringify(row)}\n`)
      // A failed case can leave the install anywhere.
      if (row.result === 'fail') break
    }
  } finally {
    const quiet = (fn: () => unknown) => {
      try {
        fn()
      } catch {}
    }
    const ids = (...filter: string[]) =>
      docker('ps', '-a', '-q', ...filter)
        .split('\n')
        .filter(Boolean)
    releaseServer?.kill()
    // Only what this run made: by its own names, project and label.
    quiet(() => docker('rm', '-f', '-v', `${project}-model`))
    quiet(() => docker('rm', '-f', '-v', `${project}-proxy`))
    quiet(() => docker('rm', '-f', '-v', ...ids('--filter', `label=rehearsal=${project}`)))
    quiet(() => docker('rm', '-f', '-v', ...rehearsals('ps')))
    quiet(() => docker('network', 'rm', ...rehearsals('network')))
    quiet(() => docker('network', 'rm', `${project}-foreign`))
    quiet(() => compose('down', '-v'))
    quiet(() => docker('rmi', `aira-updater:verifier-${autoState().installId}`))
    const registry = () => docker('images', '--format', '{{.Repository}}:{{.Tag}}', `${IMAGE}-registry`)
    quiet(() => docker('rmi', ...registry().split('\n')))
    // Every tag, because a deploy adds its own rollback tag.
    quiet(() => docker('rmi', ...docker('images', '--format', '{{.Repository}}:{{.Tag}}', IMAGE).split('\n')))
    quiet(() => rmSync(root, { recursive: true, force: true }))
  }
  // A failed case can leave its synthetic traffic running, which would keep this process alive.
  process.exit(passed ? 0 : 1)
}

if (options.slot) await group(options.only!.split(','))
else await orchestrate()
