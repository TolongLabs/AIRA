// The findings of review 1 of the host deploy that live below the transaction.
import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createHostOps } from '../../scripts/updater/host-ops.js'
import { createSpawnRun, execChecked, type RunFn } from '../../scripts/updater/ops.js'
import { isolate } from '../../scripts/updater/rehearsal.js'
import type * as appModule from '../../src/app.js'
import { main } from '../../src/index.js'
import { createFake } from '../support/host-fake.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

const entry = vi.hoisted(() => ({ logged: '', beforeListen: '' }))
vi.mock('../../src/app.js', async (original) => ({
  ...(await original<typeof appModule>()),
  createApp: async () => ({
    listen: async () => {
      entry.beforeListen = entry.logged
      throw new Error('stop here')
    },
    failStartup: () => {},
    close: async () => {}
  })
}))

const IMAGE_ID = `sha256:${'1'.repeat(64)}`
const at = (minutesAgo = 0) => new Date(Date.now() - minutesAgo * 60_000).toISOString()

async function hostOps(run: RunFn) {
  const dir = tmpDir()
  writeFileSync(join(dir, 'compose.yml'), '')
  const ops = await createHostOps({
    image: 'ghcr.io/tolonglabs/aira',
    repository: 'TolongLabs/AIRA',
    installDir: dir,
    env: {},
    hostFiles: createFake().ops.hostFiles,
    run
  })
  return { ops, dir }
}

function database(sql: string) {
  const root = tmpDir()
  const storage = tmpStorage({ dir: root })
  const db = new DatabaseSync(storage.file, { enableForeignKeyConstraints: false })
  db.exec('PRAGMA ignore_check_constraints = ON')
  db.exec(sql)
  db.close()
  return root
}

const count = async (sql: string) => (await hostOps(createSpawnRun())).ops.openWork(database(sql))

const autofetch = (minutesAgo: number, outcome?: string) =>
  `INSERT INTO job_run (kind, chat_id, started_at, ended_at, outcome)
    VALUES ('autofetch', 'c', '${at(minutesAgo)}', ${outcome ? `'${at(minutesAgo)}', '${outcome}'` : 'NULL, NULL'});`
const key = (expiresIn: number) =>
  `INSERT INTO autofetch_delivery_key (job_run_id, digest, expires_at) VALUES (1, 'd', '${at(-expiresIn)}');`
const dispatch = (minutesAgo: number, outcome: string) =>
  `INSERT INTO owner_message (submission_id, chat_id, fingerprint, outcome, created_at, updated_at)
    VALUES ('s', 'c', 'f', '${outcome}', '${at(minutesAgo)}', '${at(minutesAgo)}');`
const checkpoint = (expiresIn: number) =>
  `INSERT INTO web_photo_checkpoint (turn_id, chat_id, inbound_mid, created_at, dispatch_deadline, confirmed_reply,
    unsent_reply, uncertain_reply, close_metadata)
    VALUES ('t', 'c', 'm', '${at()}', '${at(-expiresIn)}', '', '', '', '{}');`
const interrupted = (minutesAgo: number) =>
  `INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at, ended_at)
    VALUES ('t', 'c', 's', 'reply', 'interrupted', 'x', '${at(minutesAgo)}', '${at(minutesAgo)}');
   INSERT INTO inbound_message (chat_id, mid, sender_id, state, received_at, turn_id)
    VALUES ('c', 'm', 's', 'received', '${at(minutesAgo)}', 't');`

describe('open work that a core start would drop', () => {
  it.each([
    ['an unfinished autofetch run', autofetch(0)],
    ['an autofetch run whose notice may follow', autofetch(0, 'nothing')],
    ['a live delivery key', key(5)],
    ['an owner dispatch with no outcome', dispatch(0, 'unknown')],
    ['a photo reply checkpoint', checkpoint(1)],
    ['a message an interrupted turn gave back', interrupted(1)]
  ])('counts %s', async (_name, sql) => {
    expect(await count(sql)).toBeGreaterThan(0)
  })

  it('counts none of them past its limit', async () => {
    const turn = `INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at)
      VALUES ('old', 'c', 's', 'reply', 'running', 'x', '${at(11)}');`
    const sql = [
      turn,
      autofetch(3),
      autofetch(2, 'nothing'),
      autofetch(0, 'ready'),
      key(-1),
      dispatch(2, 'unknown'),
      dispatch(0, 'acknowledged').replace("('s'", "('s2'"),
      checkpoint(-1),
      interrupted(11),
      `INSERT INTO memory_job (job_id, chat_id, state, payload, run_after, lease_owner, lease_expires_at, created_at,
        updated_at) VALUES ('j', 'c', 'leased', '{}', '${at()}', 'w', '${at(1)}', '${at()}', '${at()}');`,
      `INSERT INTO agent_message (message_id, session_id, kind, state, created_at, expires_at, text_expires_at)
        VALUES ('a', 's', 'instruction', 'reserved', '${at()}', '${at(1)}', '${at(1)}');`
    ].join('\n')
    expect(await count(sql)).toBe(0)
  })
})

const turn = (id: string, state: string) =>
  `INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at, ended_at)
    VALUES ('${id}', 'c', 's', 'reply', '${state}', 'x', '${at()}', '${at()}');`
const receipt = (secondsAgo: number) =>
  `INSERT INTO agent_inbound (chat_id, mid, subject_id, created_at) VALUES ('c', 'm', 's', '${at(secondsAgo / 60)}');`
const epoch = (value: number) => `UPDATE agent_state SET epoch = ${value} WHERE id = 1;`

async function openWorkWith(sql: string, file?: string) {
  const root = database(sql)
  if (file !== undefined) {
    mkdirSync(join(root, 'agents'), { recursive: true })
    writeFileSync(join(root, 'agents', 'epoch'), file)
  }
  return (await hostOps(createSpawnRun())).ops.openWork(root)
}

describe('agent work a restart would lose', () => {
  it('counts a fresh receipt, and no old one', async () => {
    expect(await openWorkWith(receipt(5))).toBeGreaterThan(0)
    expect(await openWorkWith(receipt(45))).toBe(0)
  })

  it.each([
    ['ahead of the database', epoch(3), '4'],
    ['behind it', epoch(3), '2'],
    ['that is not a number', epoch(3), 'x'],
    ['that is missing while the database is past the start', epoch(3), undefined]
  ])('counts an epoch file %s', async (_name, sql, file) => {
    expect(await openWorkWith(sql, file)).toBeGreaterThan(0)
  })

  it('counts an epoch file that cannot be read', async () => {
    const root = database('')
    mkdirSync(join(root, 'agents', 'epoch'), { recursive: true })
    expect(await (await hostOps(createSpawnRun())).ops.openWork(root)).toBeGreaterThan(0)
  })

  it('counts nothing when the two agree, or agents never ran', async () => {
    expect(await openWorkWith(epoch(3), '3\n')).toBe(0)
    expect(await openWorkWith('')).toBe(0)
  })
})

describe('a commit that the freeze caught before the index', () => {
  it('is open work, because the next start recovers it from the log', async () => {
    const root = database('')
    const file = join(root, 'aira.db')
    const core = new DatabaseSync(file, { enableForeignKeyConstraints: false })
    core.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
    core.exec(turn('done', 'delivered'))
    // Child processes touch the index: closing it here would drop the connection's locks, and a reader would rebuild it.
    const index = join(tmpDir(), 'index')
    execFileSync('cp', [`${file}-shm`, index])
    core.exec(`INSERT INTO inbound_message (chat_id, mid, sender_id, state, received_at)
      VALUES ('c', 'm', 's', 'received', '${at()}')`)
    // The log holds the commit, and the index is as it was before: what a freeze during the log's fsync leaves.
    execFileSync('dd', [`if=${index}`, `of=${file}-shm`, 'conv=notrunc', 'status=none'])

    const work = await (await hostOps(createSpawnRun())).ops.openWork(root)
    const recovered = tmpDir()
    for (const name of ['aira.db', 'aira.db-wal']) copyFileSync(join(root, name), join(recovered, name))
    core.close()

    const after = new DatabaseSync(join(recovered, 'aira.db'))
    expect(after.prepare("SELECT count(*) AS n FROM inbound_message WHERE mid = 'm'").get()).toEqual({ n: 1 })
    expect(work).toBeGreaterThan(0)
  })

  it('counts nothing for a log that its index covers', async () => {
    const root = database('')
    const core = new DatabaseSync(join(root, 'aira.db'), { enableForeignKeyConstraints: false })
    core.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
    core.exec(turn('done', 'delivered'))
    expect(await (await hostOps(createSpawnRun())).ops.openWork(root)).toBe(0)
    core.close()
  })
})

describe('a command at its limit', () => {
  it('ends every process it started before the call returns', async () => {
    const left = join(tmpDir(), 'left')
    const run = createSpawnRun(spawn, { group: true })
    // The shell's child holds the output open, as the Compose plugin does under `docker`.
    const script = `(sleep 1; touch ${left}) & wait`
    await expect(execChecked(run, 'sh', ['-c', script], undefined, 200, 0)).rejects.toThrow('timed out')
    await new Promise((resolve) => setTimeout(resolve, 1300))
    expect(existsSync(left)).toBe(false)
  })
})

const gone = (pid: number) => {
  try {
    // A zombie still answers a signal, so read its state.
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.startsWith('Z')
  } catch {
    return true
  }
}
/** Ignores TERM and holds no pipe, so nothing but a KILL to its group ends it. */
const stubborn = (file: string) => `sh -c 'trap "" TERM; echo $$ > ${file}; sleep 30' </dev/null >/dev/null 2>&1 &`

describe('a command group at its limit', () => {
  it('ends a descendant that ignores TERM after its leader has gone', async () => {
    const file = join(tmpDir(), 'pid')
    const run = createSpawnRun(undefined, { group: true })
    await expect(execChecked(run, 'sh', ['-c', `${stubborn(file)} wait`], undefined, 500, 1000)).rejects.toThrow()
    await vi.waitFor(() => expect(gone(Number(readFileSync(file, 'utf8')))).toBe(true), { timeout: 3000 })
  })

  it('ends at its limit although the process that started it has died', async () => {
    const dir = tmpDir()
    const file = join(dir, 'pid')
    const script = join(dir, 'parent.ts')
    writeFileSync(
      script,
      `import { createSpawnRun, execChecked } from ${JSON.stringify(join(process.cwd(), 'scripts/updater/ops.ts'))}
       void execChecked(createSpawnRun(undefined, { group: true }), 'sh', ['-c', ${JSON.stringify(`${stubborn(file)} wait`)}], undefined, 1500, 0)
       setTimeout(() => process.kill(process.pid, 'SIGKILL'), 700)`
    )
    await new Promise((done) => spawn('bun', [script], { stdio: 'ignore' }).once('close', done))
    await vi.waitFor(() => expect(gone(Number(readFileSync(file, 'utf8')))).toBe(true), { timeout: 4000 })
  })
})

describe('the environment of a docker command', () => {
  it('holds nothing that compose.yml could take from the runner', async () => {
    const dir = tmpDir()
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\nenv > "$HOME/seen"\n', { mode: 0o755 })
    writeFileSync(join(dir, 'compose.yml'), '')
    vi.stubEnv('AIRA_DATA_DIR', '/srv/other')
    vi.stubEnv('PATH', `${dir}:${process.env['PATH']}`)
    vi.stubEnv('HOME', dir)
    const ops = await createHostOps({
      image: 'ghcr.io/tolonglabs/aira',
      repository: 'TolongLabs/AIRA',
      installDir: dir,
      hostFiles: createFake().ops.hostFiles
    })
    await ops.pause('x')
    vi.unstubAllEnvs()
    const seen = readFileSync(join(dir, 'seen'), 'utf8')
    expect(seen).toContain(`HOME=${dir}`)
    expect(seen).not.toContain('AIRA_DATA_DIR')
  })
})

describe('a linked recovery folder', () => {
  it('is refused, and nothing behind the link is touched', async () => {
    const root = database('')
    const other = tmpDir()
    writeFileSync(join(other, 'deploy-backup-keep.partial'), 'x')
    symlinkSync(other, join(root, 'deploy-recovery'))
    await expect((await hostOps(createSpawnRun())).ops.backup(root, 20_000)).rejects.toThrow()
    expect(readdirSync(other)).toEqual(['deploy-backup-keep.partial'])
  })
})

it('backs up through a linked data folder, which the deploy checks for itself', async () => {
  const root = database('')
  const link = join(tmpDir(), 'data')
  symlinkSync(root, link)
  await (await hostOps(createSpawnRun())).ops.backup(link, 20_000)
  expect(readdirSync(join(root, 'deploy-recovery'))).toHaveLength(1)
})

describe('partial backups', () => {
  it('are removed after a backup that was killed, and by the next backup', async () => {
    const root = database('')
    const folder = join(root, 'deploy-recovery')
    mkdirSync(folder)
    const leave = () => {
      for (const name of ['deploy-backup-a.partial', 'deploy-backup-a.partial-journal', 'other.partial'])
        writeFileSync(join(folder, name), 'x')
    }
    leave()
    // The backup dies and leaves its file. The removal of it is the real script.
    const real = createSpawnRun()
    const killed = await hostOps(async (command, args) =>
      args.includes('--sweep') ? real(command, args) : { code: 1, stdout: '', stderr: '' }
    )
    await expect(killed.ops.backup(root, 100)).rejects.toThrow()
    expect(readdirSync(folder)).toEqual(['other.partial'])

    leave()
    await (await hostOps(createSpawnRun())).ops.backup(root, 20_000)
    const left = readdirSync(folder)
    expect(left.filter((name) => name.endsWith('.db'))).toHaveLength(1)
    expect(left.filter((name) => name.startsWith('deploy-backup-'))).toEqual([])
  })
})

/** A rehearsal whose new version never becomes ready, over a scripted docker. */
async function rehearse(
  source: (install: string) => string,
  prepare: (folder: string) => void = () => {},
  mounted = (install: string) => join(install, 'deploy-rehearsal', 'data')
) {
  const dataRoot = database('')
  const made: string[] = []
  const projects = new Set<string>()
  const real = createSpawnRun()
  let install = ''
  let seen: { scratch: string; labels: unknown; marker: string } | undefined
  const run: RunFn = async (command, args, env, options) => {
    if (command === 'python3') return real(command, args, env, options)
    made.push(args.join(' '))
    if (env?.['COMPOSE_PROJECT_NAME']) projects.add(env['COMPOSE_PROJECT_NAME'])
    const out = (stdout: string) => ({ code: 0, stdout, stderr: '' })
    if (args.includes('config'))
      return out(
        JSON.stringify({
          services: { aira: { volumes: [{ type: 'bind', source: source(install), target: '/owner/config' }] } }
        })
      )
    if (args.includes('create')) {
      const folder = join(install, 'deploy-rehearsal')
      const file = JSON.parse(readFileSync(join(folder, 'compose.json'), 'utf8'))
      seen = {
        scratch: args[args.indexOf('-f') + 1]!,
        labels: [file.services.aira.labels, file.networks?.default?.labels],
        marker: readFileSync(join(folder, '.aira-rehearsal'), 'utf8')
      }
    }
    // What the run's own label finds. A filter by project name alone would also find a foreign project.
    if (args[0] === 'ps' && args.some((arg) => arg.startsWith('label=aira.rehearsal.run='))) return out('own\n')
    if (args[0] === 'ps' && args.some((arg) => arg.startsWith('label=com.docker.compose.project='))) return out('x\n')
    if (args[0] === 'port') return out('127.0.0.1:1\n')
    if (args[0] === 'inspect' && args.includes('{{json .Mounts}}'))
      return out(JSON.stringify([{ Type: 'bind', Source: mounted(install), Destination: '/data' }]))
    if (args[0] === 'inspect') return out('exited\n')
    return out('')
  }
  const { ops, dir } = await hostOps(run)
  install = dir
  const folder = join(dir, 'deploy-rehearsal')
  prepare(folder)
  const files = { 'compose.yml': '', 'config.yml': '', '.env': 'SECRET=canary\n' }
  const message = await ops.rehearse({ installDir: dir, dataRoot, imageId: IMAGE_ID, files }).then(
    () => 'passed',
    (err: Error) => err.message
  )
  return { message, made, folder, projects, seen, ops, dir }
}

const marked = (path: string, run: string) => {
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, '.aira-rehearsal'), `${run}\n`)
}

describe('rehearsal ownership', () => {
  it('uses a new project name each run, labels what it makes, and keeps its scratch inside the folder', async () => {
    const first = await rehearse(() => '/srv/owner')
    const second = await rehearse(() => '/srv/owner')
    const name = [...first.projects][0]!
    expect(name).toMatch(/^aira-rehearsal-[a-f0-9]{10}-[a-f0-9]{8}$/)
    expect([...second.projects][0]).not.toBe(name)
    const run = first.seen!.marker.trim()
    expect(first.seen!.labels).toEqual([{ 'aira.rehearsal.run': run }, { 'aira.rehearsal.run': run }])
    expect(first.seen!.scratch.startsWith(first.folder)).toBe(true)
    expect(first.made.filter((call) => call.includes('next.env') && !call.includes(first.folder))).toEqual([])
    expect(first.made.some((call) => call.startsWith('rm -f -v x'))).toBe(false)
    expect(first.made).toContain('rm -f -v own')
    expect(existsSync(first.folder)).toBe(false)
  })

  it('removes what a dead run left, by its label and marker, scratch files included', async () => {
    const { ops, dir, folder, made } = await rehearse(() => '/srv/owner')
    marked(folder, 'deadbeef')
    writeFileSync(join(folder, 'next.env'), 'SECRET=canary')
    made.length = 0
    await ops.sweepRehearsal(dir, ['/srv/data'])
    expect(made).toContain('ps -a -q --filter label=aira.rehearsal.run=deadbeef')
    expect(made).toContain('rm -f -v own')
    expect(existsSync(folder)).toBe(false)
  })

  it('removes nothing without a marked folder', async () => {
    const { ops, dir, made } = await rehearse(() => '/srv/owner')
    made.length = 0
    await ops.sweepRehearsal(dir, ['/srv/data'])
    expect(made).toEqual([])
  })

  it.each([
    ['is inside it', (folder: string) => join(folder, 'data')],
    ['holds it', (folder: string) => join(folder, '..')]
  ])('refuses a host path that %s', async (_name, path) => {
    const { ops, dir, folder } = await rehearse(() => '/srv/owner')
    marked(folder, 'deadbeef')
    writeFileSync(join(folder, 'keep'), 'x')
    await expect(ops.sweepRehearsal(dir, [path(folder)])).rejects.toThrow('overlaps')
    expect(existsSync(join(folder, 'keep'))).toBe(true)
  })

  it('refuses a planned mount inside it', async () => {
    const { message, made } = await rehearse((install) => join(install, 'deploy-rehearsal', 'data'))
    expect(message).toContain('overlaps')
    expect(made.filter((call) => call.includes(' create '))).toEqual([])
  })

  it('starts no container that would mount a folder of the host', async () => {
    const { message, made } = await rehearse(
      () => '/srv/owner',
      () => {},
      () => '/srv/data'
    )
    expect(message).toContain('mounts a folder of the host')
    expect(made.filter((call) => call.startsWith('start '))).toEqual([])
  })

  it.each([
    ['an empty marker', (path: string) => writeFileSync(join(path, '.aira-rehearsal'), '')],
    ['a half-written one', (path: string) => writeFileSync(join(path, '.aira-rehearsal'), 'dead')]
  ])('removes the folder of a run that died at %s', async (_name, leave) => {
    const { ops, dir, folder } = await rehearse(() => '/srv/owner')
    mkdirSync(folder)
    leave(folder)
    await ops.sweepRehearsal(dir, ['/srv/data'])
    expect(existsSync(folder)).toBe(false)
  })

  it('reads no marker through a linked folder', async () => {
    const { ops, dir, folder, made } = await rehearse(() => '/srv/owner')
    const elsewhere = join(tmpDir(), 'other')
    marked(elsewhere, 'deadbeef')
    symlinkSync(elsewhere, folder)
    made.length = 0
    await expect(ops.sweepRehearsal(dir, ['/srv/data'])).rejects.toThrow('not one of a rehearsal')
    expect(made).toEqual([])
    expect(existsSync(elsewhere)).toBe(true)
  })

  it('removes no folder that lacks its marker', async () => {
    const { message, folder } = await rehearse(
      () => '/srv/owner',
      (path) => {
        mkdirSync(path, { recursive: true })
        writeFileSync(join(path, 'keep'), 'x')
      }
    )
    expect(message).toContain('not one of a rehearsal')
    expect(readFileSync(join(folder, 'keep'), 'utf8')).toBe('x')
  })
})

describe('standby reach', () => {
  it('mounts an empty folder for every host path but its copies, and no owner service', () => {
    const service = {
      environment: { AIRA_OWNER_API_SOCKET: '/gateway/directory/owner-api.sock', AIRA_OWNER_API_ORIGIN: 'http://o' },
      devices: ['/dev/x'],
      network_mode: 'host',
      volumes: [
        { type: 'bind', source: '/srv/data', target: '/data' },
        { type: 'bind', source: '/srv/config.yml', target: '/app/config.yml', read_only: true },
        { type: 'bind', source: '/srv/directory', target: '/gateway/directory', read_only: true },
        { type: 'bind', source: '/srv/cache', target: '/gateway/cache', read_only: true }
      ]
    }
    const { services } = isolate({ services: { aira: service } }, 'p', '/private', IMAGE_ID, 'r')
    const made = services.aira as Record<string, unknown>
    const volumes = made['volumes'] as { source: string }[]
    expect(volumes.map((volume) => volume.source)).toEqual([
      '/private/data',
      '/private/config.yml',
      '/private/empty',
      '/private/empty'
    ])
    expect(made['environment']).toEqual({ AIRA_STANDBY: '1', AIRA_OWNER_API_SOCKET: '/tmp/owner-stub.sock' })
    expect(made).not.toHaveProperty('devices')
    expect(made).not.toHaveProperty('network_mode')
  })
})

describe('the start log', () => {
  it('says that it accepts before the port opens', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      entry.logged += String(chunk)
      return true
    })
    const config = join(tmpDir(), 'config.yml')
    writeFileSync(config, readFileSync('config.yml', 'utf8').replace("hostDataDir: ''", "hostDataDir: '/srv/data'"))
    vi.stubEnv('AIRA_CONFIG', config)
    await main()
    process.exitCode = 0
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    expect(entry.beforeListen).toContain('core.accepting')
  })
})

describe('a running container without its port', () => {
  it.each([
    ['says so', {}, true],
    ['is whole', { '9881/tcp': [{ HostIp: '127.0.0.1', HostPort: '9881' }] }, undefined]
  ])('%s', async (_name, published, unbound) => {
    const inspected = {
      Id: 'a',
      Image: IMAGE_ID,
      State: { Status: 'running', StartedAt: 't' },
      Mounts: [],
      HostConfig: { PortBindings: { '9881/tcp': [{ HostIp: '127.0.0.1', HostPort: '9881' }] } },
      NetworkSettings: { Ports: published }
    }
    const { ops } = await hostOps(async (_command, args) => ({
      code: 0,
      stdout: args[0] === 'ps' ? 'a\n' : JSON.stringify([inspected]),
      stderr: ''
    }))
    expect((await ops.containers())[0]!.unbound).toBe(unbound)
  })
})

describe('the create of the service', () => {
  it('never recreates a container that is there, in production and in the rehearsal', async () => {
    const made: string[][] = []
    const { ops } = await hostOps(async (_command, args) => {
      made.push(args)
      return { code: 0, stdout: '', stderr: '' }
    })
    await ops.create()
    const rehearsal = await rehearse(() => '/srv/owner')
    for (const call of [made[0]!.join(' '), rehearsal.made.find((item) => item.includes(' create '))!])
      expect(call).toContain('create --pull never --no-recreate aira')
  })
})

describe('a leader that exits before its group', () => {
  it('leaves no descendant past the limit', async () => {
    const file = join(tmpDir(), 'pid')
    const run = createSpawnRun(undefined, { group: true })
    await execChecked(run, 'sh', ['-c', stubborn(file)], undefined, 1000).catch(() => {})
    await vi.waitFor(() => expect(gone(Number(readFileSync(file, 'utf8')))).toBe(true), { timeout: 2000 })
  })
})

describe('an interrupted cleanup of the rehearsal folder', () => {
  it('keeps the marker while anything else is left', async () => {
    const { ops, dir, folder } = await rehearse(() => '/srv/owner')
    marked(folder, 'deadbeef')
    const stuck: string[] = []
    for (const name of ['a', 'data', 'empty', 'next.env', 'z']) {
      mkdirSync(join(folder, name))
      writeFileSync(join(folder, name, 'file'), 'x')
      // Its file cannot be removed, so the removal fails part way.
      chmodSync(join(folder, name), 0o500)
      stuck.push(join(folder, name))
    }
    await expect(ops.sweepRehearsal(dir, ['/srv/data'])).rejects.toThrow()
    const marker = existsSync(join(folder, '.aira-rehearsal'))
    for (const path of stuck) if (existsSync(path)) chmodSync(path, 0o700)
    expect(marker).toBe(true)
  })

  it('reads no marker through a link', async () => {
    const { ops, dir, folder, made } = await rehearse(() => '/srv/owner')
    mkdirSync(folder)
    const elsewhere = join(tmpDir(), 'marker')
    writeFileSync(elsewhere, 'deadbeef\n')
    symlinkSync(elsewhere, join(folder, '.aira-rehearsal'))
    made.length = 0
    await expect(ops.sweepRehearsal(dir, ['/srv/data'])).rejects.toThrow('not one of a rehearsal')
    expect(made).toEqual([])
  })
})
