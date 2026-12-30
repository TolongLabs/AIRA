import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { createHostOps, type HostOpsOptions } from '../../scripts/updater/host-ops.js'
import { createSpawnRun, type RunFn } from '../../scripts/updater/ops.js'
import { isolate } from '../../scripts/updater/rehearsal.js'
import { JOB_TABLES, type JobTable } from '../../src/storage/leases.js'
import { COMMIT, createFake, DIGEST } from '../support/host-fake.js'
import { tmpDir, tmpStorage } from '../support/tmp.js'

type Reply = string | Error
const IMAGE_ID = `sha256:${'1'.repeat(64)}`

async function hostOps(reply: (args: string[], command: string) => Reply, options: Partial<HostOpsOptions> = {}) {
  const dir = tmpDir()
  writeFileSync(join(dir, 'compose.yml'), '')
  writeFileSync(join(dir, '.env'), 'AIRA_PORT=9901\n')
  const calls: string[] = []
  const run: RunFn = async (command, args) => {
    calls.push([command, ...args].join(' ').replaceAll(dir, '<install>'))
    const out = reply(args, command)
    return out instanceof Error ? { code: 1, stdout: '', stderr: out.message } : { code: 0, stdout: out, stderr: '' }
  }
  const ops = await createHostOps({
    image: 'ghcr.io/tolonglabs/aira',
    repository: 'TolongLabs/AIRA',
    installDir: dir,
    env: {},
    hostFiles: createFake().ops.hostFiles,
    run,
    ...options
  })
  return { ops, calls, dir }
}

describe('targetCurrent', () => {
  it('matches only the full head commit of main', async () => {
    const { ops, calls } = await hostOps(() => `${COMMIT}\trefs/heads/main\n`)
    expect(await ops.targetCurrent(COMMIT)).toBe(true)
    expect(await ops.targetCurrent('c'.repeat(40))).toBe(false)
    expect(await ops.targetCurrent(COMMIT.slice(0, 7))).toBe(false)
    expect(calls[0]).toBe('git ls-remote https://github.com/TolongLabs/AIRA.git refs/heads/main')
  })

  it('is false when the head cannot be read', async () => {
    const { ops } = await hostOps(() => new Error('offline'))
    expect(await ops.targetCurrent(COMMIT)).toBe(false)
  })
})

describe('the running container and the installed files', () => {
  const inspect = JSON.stringify([
    {
      Id: 'abc',
      Image: IMAGE_ID,
      State: { Status: 'running', StartedAt: 't1' },
      Mounts: [
        { Type: 'bind', Source: '/srv/data', Destination: '/data' },
        { Type: 'volume', Source: '/var/lib/v', Destination: '/cache' },
        { Type: 'bind', Source: '/srv/config.yml', Destination: '/app/config.yml' }
      ],
      HostConfig: { PortBindings: { '9881/tcp': [{ HostIp: '127.0.0.1', HostPort: '9881' }] } }
    }
  ])
  const config = JSON.stringify({
    services: {
      aira: {
        image: 'ghcr.io/tolonglabs/aira:sha-1',
        volumes: [
          { type: 'bind', source: '/srv/config.yml', target: '/app/config.yml', read_only: true },
          { type: 'bind', source: '/srv/data', target: '/data' }
        ],
        ports: [{ host_ip: '127.0.0.1', published: '9881', target: 9881, protocol: 'tcp' }]
      }
    }
  })

  it('reads both in one shape, so that drift shows', async () => {
    const { ops, calls } = await hostOps((args) => {
      if (args[0] === 'ps') return 'abc\n'
      if (args[0] === 'inspect') return inspect
      return args.includes('config') ? config : IMAGE_ID
    })
    const [core] = await ops.containers()
    const installed = await ops.installed()
    expect(core).toMatchObject({ id: 'abc', status: 'running', startedAt: 't1', imageId: IMAGE_ID })
    expect(core!.dataRoot).toBe('/srv/data')
    expect([installed.imageId, installed.mounts, installed.ports]).toEqual([core!.imageId, core!.mounts, core!.ports])
    expect(installed.imageRef).toBe('ghcr.io/tolonglabs/aira:sha-1')
    expect(calls[0]).toContain('--filter label=com.docker.compose.project.working_dir=<install>')
  })

  it('is empty only for a listing that succeeds and is empty', async () => {
    expect(await (await hostOps(() => '')).ops.containers()).toEqual([])
    await expect((await hostOps(() => new Error('daemon down'))).ops.containers()).rejects.toThrow()
  })
})

describe('stage', () => {
  const built = (args: string[], env: string) => (args[1] !== 'inspect' ? '' : args[3]!.includes('Env') ? env : 'id')

  it('requires the image to be built from the commit, and moves no tag', async () => {
    const right = await hostOps((args) => built(args, `["AIRA_BUILD_SHA=${COMMIT}"]`))
    expect(await right.ops.stage('sha-1', DIGEST, COMMIT)).toBe('id')
    expect(right.calls).toContain(`docker pull ghcr.io/tolonglabs/aira@${DIGEST}`)
    expect(right.calls.some((call) => call.includes('image tag'))).toBe(false)
    for (const env of [`["AIRA_BUILD_SHA=${COMMIT.slice(0, 7)}"]`, 'null', '[]']) {
      const { ops } = await hostOps((args) => built(args, env))
      await expect(ops.stage('sha-1', DIGEST, COMMIT)).rejects.toThrow('commit')
    }
  })

  it('requires a digest for a registry image and pulls no local one', async () => {
    await expect((await hostOps(() => '')).ops.stage('sha-1', undefined, COMMIT)).rejects.toThrow('digest')
    const local = await hostOps((args) => built(args, `["AIRA_BUILD_SHA=${COMMIT}"]`), { image: 'aira-local' })
    await local.ops.stage('sha-1', undefined, COMMIT)
    expect(local.calls.some((call) => call.includes('pull'))).toBe(false)
  })
})

describe('docker lifecycle', () => {
  it('works on the container by id', async () => {
    const { ops, calls } = await hostOps(() => '')
    await ops.pause('abc')
    await ops.unpause('abc')
    await ops.kill('abc')
    await ops.remove('abc')
    await ops.create()
    await ops.start('abc')
    expect(calls).toEqual([
      'docker pause abc',
      'docker unpause abc',
      'docker kill --signal SIGKILL abc',
      'docker rm -f abc',
      'docker compose -f <install>/compose.yml create --pull never --no-recreate aira',
      'docker start abc'
    ])
  })

  it('treats a refused unpause as success only when nothing is paused', async () => {
    const docker = (status: string) => hostOps((args) => (args[0] === 'unpause' ? new Error('no') : status))
    await expect((await docker('running')).ops.unpause('abc')).resolves.toBeUndefined()
    await expect((await docker('paused')).ops.unpause('abc')).rejects.toThrow('failed (exit 1)')
  })

  it.each([
    [{ status: 'ready' }, true],
    [{ status: 'ready', standby: true }, false],
    [{ status: 'starting' }, false]
  ])('reads %o as a core that is ready: %s', async (body, expected) => {
    const { ops } = await hostOps(() => '', { fetch: (async () => Response.json(body)) as typeof fetch })
    expect(await ops.coreReady(1000)).toBe(expected)
  })

  it('says a command and its exit code, never what it printed', async () => {
    const CANARY = 'canary-secret-value'
    const { ops } = await hostOps(() => new Error(CANARY))
    const steps = [
      () => ops.pause('a'),
      () => ops.openWork('/d'),
      () => ops.backup('/d', 100),
      () => ops.create(),
      () => ops.start('a'),
      () => ops.installed()
    ]
    for (const step of steps) {
      const message = await step().then(
        () => 'none',
        (err: Error) => err.message
      )
      expect(message).toContain('failed (exit 1)')
      expect(message).not.toContain(CANARY)
    }
    await expect((await hostOps(() => CANARY)).ops.openWork('/d')).rejects.toThrow(/^Unreadable open work$/)
  })
})

describe('the data folder', () => {
  it('counts the photo route as on when its marker exists or cannot be read, unless the owner accepts', async () => {
    const { ops, dir } = await hostOps(() => '')
    const dataRoot = tmpDir()
    expect(await ops.photoRouteActive(dataRoot)).toBe(false)
    mkdirSync(join(dataRoot, 'legacy-photo'))
    writeFileSync(join(dataRoot, 'legacy-photo', 'route.json'), '{}')
    expect(await ops.photoRouteActive(dataRoot)).toBe(true)
    const file = join(tmpDir(), 'not-a-folder')
    writeFileSync(file, '')
    expect(await ops.photoRouteActive(file)).toBe(true)
    writeFileSync(join(dir, '.env'), 'AIRA_DEPLOY_ACCEPT_PHOTO_LOSS=1\n')
    expect(await ops.photoRouteActive(dataRoot)).toBe(false)
  })

  it('lets the photo route through only while a corrected helper keeps refreshing its evidence', async () => {
    const { ops } = await hostOps(() => '')
    const dataRoot = tmpDir()
    const folder = join(dataRoot, 'legacy-photo')
    mkdirSync(folder)
    const route = join(folder, 'route.json')
    const beat = join(folder, 'gateway-helper.json')
    const id = '12345678-1234-4123-8123-123456789abc'
    const write = (routeId: unknown, ageSeconds = 0, schemaVersion = 1, profile: unknown = 'default') => {
      writeFileSync(beat, JSON.stringify({ schemaVersion, routeId, profile }))
      const at = new Date(Date.now() - ageSeconds * 1000)
      utimesSync(beat, at, at)
    }
    writeFileSync(route, JSON.stringify({ routeId: id, profile: 'default' }))
    write(id)
    expect(await ops.photoRouteActive(dataRoot)).toBe(false)
    for (const [routeId, age, version] of [
      [id, 30, 1],
      [id, -60, 1],
      ['12345678-1234-4123-8123-123456789abd', 0, 1],
      [id, 0, 2],
      [undefined, 0, 1]
    ] as const) {
      write(routeId, age, version)
      expect(await ops.photoRouteActive(dataRoot)).toBe(true)
    }
    for (const profile of ['other', null]) {
      write(id, 0, 1, profile)
      expect(await ops.photoRouteActive(dataRoot)).toBe(true)
    }
    writeFileSync(beat, 'not json')
    expect(await ops.photoRouteActive(dataRoot)).toBe(true)
    write(undefined)
    writeFileSync(route, '{}')
    expect(await ops.photoRouteActive(dataRoot)).toBe(true)
  })

  it('counts the photo route as on when the settings cannot be read', async () => {
    const { ops, dir } = await hostOps(() => '')
    rmSync(join(dir, '.env'))
    mkdirSync(join(dir, '.env'))
    expect(await ops.photoRouteActive(tmpDir())).toBe(true)
  })

  it('sizes the database with its log', async () => {
    const { ops } = await hostOps(() => '')
    const dataRoot = tmpDir()
    expect(await ops.databaseBytes(dataRoot)).toBe(0)
    writeFileSync(join(dataRoot, 'aira.db'), '1234')
    writeFileSync(join(dataRoot, 'aira.db-wal'), '12')
    expect(await ops.databaseBytes(dataRoot)).toBe(6)
  })

  it('backs a live database up into the data folder, privately and verified', async () => {
    const { ops } = await hostOps(() => '', { run: createSpawnRun() })
    const dataRoot = database(turn('t1', 'delivered'))
    await ops.backup(dataRoot, 20_000)
    const [name] = readdirSync(join(dataRoot, 'deploy-recovery'))
    const copy = join(dataRoot, 'deploy-recovery', name!)
    expect(statSync(copy).mode & 0o777).toBe(0o600)
    expect(new DatabaseSync(copy).prepare('SELECT count(*) AS n FROM turn').get()).toEqual({ n: 1 })
  })
})

const at = (minutesAgo = 0) => new Date(Date.now() - minutesAgo * 60_000).toISOString()

/** A database built from the repository migrations, with the given rows. */
function database(sql: string) {
  const root = tmpDir()
  const storage = tmpStorage({ dir: root })
  const db = new DatabaseSync(storage.file, { enableForeignKeyConstraints: false })
  db.exec('PRAGMA ignore_check_constraints = ON')
  db.exec(sql)
  db.close()
  return root
}

async function openWork(root: string): Promise<number> {
  return (await hostOps(() => '', { run: createSpawnRun() })).ops.openWork(root)
}

const turn = (id: string, state: string) =>
  `INSERT INTO turn (turn_id, chat_id, sender_id, kind, state, stage, received_at, ended_at)
     VALUES ('${id}', 'c', 's', 'reply', '${state}', 'start', '${at()}', ${state === 'running' ? 'NULL' : `'${at()}'`});`

const message = (mid: string, state: string, age: number, turnId?: string) =>
  `INSERT INTO inbound_message (chat_id, mid, sender_id, state, received_at, turn_id)
     VALUES ('c', '${mid}', 's', '${state}', '${at(age)}', ${turnId ? `'${turnId}'` : 'NULL'});`

function job(table: JobTable, id: string, state: string) {
  const [columns, values] = table === 'research_job' ? ['requester_id, topic, ', "'r', 't', "] : ['', '']
  const leased = state === 'running' || state === 'leased'
  const until = at(-5)
  return `INSERT INTO ${table} (job_id, chat_id, ${columns}state, payload, run_after,
      lease_owner, lease_expires_at, created_at, updated_at)
    VALUES ('${id}', 'c-${id}', ${values}'${state}', '{}', '${at()}',
      ${leased ? `'w', '${until}'` : 'NULL, NULL'}, '${at()}', '${at()}');`
}

const delivery = (id: string, state: string, age: number) =>
  `INSERT INTO standalone_delivery (delivery_id, route_id, chat_id, inbound_mid, turn_id, position, kind, state,
      created_at, claimed_at, expires_at)
    VALUES ('${id}', 'r', 'c', '${id}', 't-${id}', 0, 'text', '${state}', '${at(age)}', '${at(age)}', '${at(-5)}');`

const card = (id: string, state: string, age: number) =>
  `INSERT INTO agent_outbox (delivery_id, class, chat_id, moment, for_subject_id, state, created_at, not_before,
      text_expires_at, claimed_at)
    VALUES ('${id}', 'reply', 'c', 'slash', 'p', '${state}', '${at()}', '${at()}', '${at(-5)}', '${at(age)}');`

const upload = (id: string, state: string, expiresIn: number) =>
  `INSERT INTO agent_file (file_id, message_id, connection_id, target_chat_id, state, upload_hash,
      upload_expires_at, expires_at)
    VALUES ('${id}', 'm-${id}', 'n', 'c', '${state}', NULL, '${at(-expiresIn)}', '${at(-60)}');`

const agentMessage = (id: string, state: string) =>
  `INSERT INTO agent_message (message_id, session_id, kind, state, created_at, expires_at, text_expires_at)
    VALUES ('${id}', 's', 'instruction', '${state}', '${at()}', '${at(-5)}', '${at(-5)}');`

const HELD: Record<JobTable, string> = { memory_job: 'leased', research_job: 'running' }

describe('open work of a frozen core', () => {
  it.each([
    ['a running turn', turn('t', 'running')],
    ['a message waiting for its batch', message('m', 'received', 0)],
    ['a message of a running turn', turn('t', 'running') + message('m', 'received', 0, 't')],
    ['a claimed photo delivery', delivery('d', 'claimed', 9)],
    ['a claimed agent card', card('d', 'claimed', 1)],
    ['an upload in progress', upload('f', 'uploading', 5)],
    ['a reserved agent message', agentMessage('a', 'reserved')],
    ...JOB_TABLES.map((table): [string, string] => [`a lease in ${table}`, job(table, 'j', HELD[table])])
  ])('counts %s', async (_name, sql) => {
    expect(await openWork(database(sql))).toBeGreaterThan(0)
  })

  it('counts nothing that is finished, abandoned or past its claim time', async () => {
    const sql = [
      turn('t', 'delivered'),
      message('m1', 'answered', 0, 't'),
      // Left by a turn and left by nobody, both too old to be sent again.
      message('m2', 'received', 11, 't'),
      message('m3', 'received', 11),
      delivery('d1', 'confirmed', 0),
      delivery('d2', 'claimed', 11),
      card('d3', 'claimed', 3),
      card('d4', 'pending', 0),
      upload('f1', 'uploading', -1),
      upload('f2', 'stored', 5),
      agentMessage('a', 'waiting'),
      ...JOB_TABLES.flatMap((table) => ['queued', 'done', 'failed'].map((state) => job(table, state, state)))
    ].join('\n')
    expect(await openWork(database(sql))).toBe(0)
  })

  it('counts a table an older core lacks as no work, and fails on anything else', async () => {
    const older = database(`${turn('t', 'running')} DROP TABLE agent_outbox; DROP TABLE research_job;`)
    expect(await openWork(older)).toBe(1)
    const broken = database('DROP TABLE memory_job; CREATE TABLE memory_job (id TEXT);')
    await expect(openWork(broken)).rejects.toThrow('python3 failed (exit 1)')
    const garbage = tmpDir()
    writeFileSync(join(garbage, 'aira.db'), 'not a database')
    await expect(openWork(garbage)).rejects.toThrow()
    await expect(openWork(tmpDir())).rejects.toThrow()
  })
})

describe('the rehearsal', () => {
  const resolved = {
    name: 'aira',
    networks: { default: { name: 'aira_default' } },
    services: {
      aira: {
        image: 'ghcr.io/tolonglabs/aira:sha-2',
        container_name: 'aira',
        environment: { LLM_API_KEY: 'x' },
        ports: [{ target: 9881, published: '9881' }],
        volumes: [
          { type: 'bind', source: '/srv/data', target: '/data' },
          { type: 'bind', source: '/srv/config.yml', target: '/app/config.yml' },
          { type: 'bind', source: '/srv/directory', target: '/gateway/directory', read_only: true },
          { type: 'bind', source: '/srv/owner', target: '/owner/config' }
        ]
      }
    }
  }

  it('can write no production folder and joins no production network', () => {
    const isolated = isolate(structuredClone(resolved), 'p', '/private', IMAGE_ID, 'r')
    const service = isolated.services.aira as Record<string, unknown>
    expect(isolated.networks).toEqual({ default: { labels: { 'aira.rehearsal.run': 'r' } } })
    expect(service).not.toHaveProperty('container_name')
    expect(service['image']).toBe(IMAGE_ID)
    expect(service['environment']).toEqual({
      LLM_API_KEY: 'x',
      AIRA_STANDBY: '1',
      AIRA_OWNER_API_SOCKET: '/tmp/owner-stub.sock'
    })
    expect(service['ports']).toEqual([
      { target: 9881, host_ip: '127.0.0.1', protocol: 'tcp' },
      { target: 9890, host_ip: '127.0.0.1', protocol: 'tcp' }
    ])
    for (const volume of service['volumes'] as { source: string; read_only?: boolean }[])
      expect(volume.read_only || volume.source.startsWith('/private/')).toBe(true)
  })

  it('removes all it made when the new version never becomes ready', async () => {
    const dataRoot = database(turn('t', 'delivered'))
    mkdirSync(join(dataRoot, 'characters', 'x'), { recursive: true })
    mkdirSync(join(dataRoot, 'agents'))
    writeFileSync(join(dataRoot, 'agents', 'gateway.token'), 'fixture', { mode: 0o600 })
    const real = createSpawnRun()
    let seen: { database: boolean; characters: boolean; token: number; secrets: number } | undefined
    const made: string[] = []
    const projects = new Set<string | undefined>()
    let installed = ''
    const { ops, calls, dir } = await hostOps(() => '', {
      rehearsalTimeoutMs: 0,
      fetch: (async () => Response.json({ status: 'starting' })) as typeof fetch,
      run: async (command, args, env, options) => {
        if (command === 'python3') return real(command, args, env, options)
        made.push(args.join(' '))
        projects.add(env?.['COMPOSE_PROJECT_NAME'])
        const out = (stdout: string) => ({ code: 0, stdout, stderr: '' })
        if (args.includes('config')) return out(JSON.stringify(resolved))
        if (args.includes('create')) {
          const folder = join(installed, 'deploy-rehearsal')
          // Compose loads the .env beside the file: it must name no project.
          expect(readFileSync(join(folder, '.env'), 'utf8')).toBe('AIRA_DASHBOARD_ENTRY=dashboard\n')
          seen = {
            database: existsSync(join(folder, 'data', 'aira.db')),
            characters: existsSync(join(folder, 'data', 'characters', 'x')),
            token: statSync(join(folder, 'data', 'agents', 'gateway.token')).mode & 0o777,
            secrets: statSync(join(folder, 'compose.json')).mode & 0o777
          }
          expect(readFileSync(join(folder, 'compose.json'), 'utf8')).toContain('AIRA_STANDBY')
        }
        if (args[0] === 'port') return out('127.0.0.1:41000\n')
        if (args[0] === 'ps' && seen) return out('abc\n')
        if (args[0] === 'inspect') return out(args.includes('{{json .Mounts}}') ? '[]' : 'created\n')
        return out('')
      }
    })
    installed = dir
    const files = {
      'compose.yml': 'services: {}',
      'config.yml': 'a: 1',
      '.env': 'COMPOSE_PROJECT_NAME=aira\nAIRA_DASHBOARD_ENTRY=dashboard\n'
    }

    await expect(ops.rehearse({ installDir: dir, dataRoot, imageId: IMAGE_ID, files })).rejects.toThrow('ready')

    expect(seen).toEqual({ database: true, characters: true, token: 0o600, secrets: 0o600 })
    expect(existsSync(join(dir, 'deploy-rehearsal'))).toBe(false)
    // The install's own project name must never reach a rehearsal command.
    expect([...projects]).toEqual([expect.stringMatching(/^aira-rehearsal-[a-f0-9]{10}-[a-f0-9]{8}$/)])
    expect(made.some((call) => call.startsWith('rm -f -v abc'))).toBe(true)
    expect(made.some((call) => call.startsWith('pause') || call.startsWith('kill'))).toBe(false)
    expect(calls).toEqual([])
  })

  /** The new version in a rehearsal. As the real core, it asks the owner service about every token. */
  async function rehearsed(entry: 'dashboard' | 'classic', broken: { site?: true; turn?: true; asks?: true } = {}) {
    const dashboard = entry === 'dashboard'
    const token = join(tmpDir(), '.site-token')
    writeFileSync(token, 'fixture-token\n')
    const real = createSpawnRun()
    let standIn = -1 // How many more requests fail before the stand-in listens; negative while it was not started.
    const seen: string[] = []
    const { ops, dir } = await hostOps(() => '', {
      siteTokenFile: token,
      run: async (command, args, env, options) => {
        if (command === 'python3') return real(command, args, env, options)
        const out = (stdout: string) => ({ code: 0, stdout, stderr: '' })
        if (args.includes('config')) return out(JSON.stringify(resolved))
        if (args[0] === 'port') return out(args[2] === '9881/tcp' ? '127.0.0.1:41000\n' : '127.0.0.1:41001\n')
        if (args[0] === 'inspect') return out(args.includes('{{json .Mounts}}') ? '[]' : 'running\n')
        if (args[0] === 'exec') standIn = 2
        if (args.includes('dist/scripts/deploy-turn-probe.js')) {
          seen.push('turn')
          return out(broken.turn ? 'failed\n' : 'deploy-turn-ok\n')
        }
        return out('')
      },
      fetch: (async (input, init) => {
        const { port, pathname } = new URL(String(input))
        if (port === '41000') return Response.json({ status: 'ready', standby: true })
        if (pathname === '/app/' && dashboard)
          return new Response(null, { status: 302, headers: { location: '/overview' } })
        if (pathname === '/app/' || pathname === '/overview')
          return new Response('<script src="/app/assets/index.js"></script>')
        if (pathname.startsWith('/app/assets/'))
          return new Response('void 0', { headers: { 'content-type': 'application/javascript' } })
        const given = new Headers(init?.headers).get('x-tolongai-token')
        if (dashboard || broken.asks || pathname.startsWith('/owner-api/')) {
          if (given !== 'fixture-token') return Response.json({ error: 'owner_token_required' }, { status: 401 })
          if (standIn !== 0) {
            if (standIn > 0) standIn -= 1
            return Response.json({ error: 'owner_service_unavailable' }, { status: 502 })
          }
        }
        if (pathname === '/api/health') {
          seen.push('health')
          return Response.json({ status: broken.site ? 'starting' : 'ready' })
        }
        if (pathname === (dashboard ? '/owner-api/core/chats' : '/api/chats')) return Response.json({ chats: [] })
        if (pathname === '/owner-api/dashboard') return Response.json({ markets: {}, services: {}, recent: [] })
        throw new Error('Unexpected request')
      }) as typeof fetch
    })
    const files = {
      'compose.yml': 'services: {}',
      'config.yml': 'a: 1',
      '.env': dashboard ? 'AIRA_DASHBOARD_ENTRY=dashboard\n' : ''
    }
    const input = { installDir: dir, dataRoot: database(turn('t', 'delivered')), imageId: IMAGE_ID, files }
    return { result: ops.rehearse(input), seen }
  }

  it.each(['dashboard', 'classic'] as const)('passes the %s entry once its owner stand-in listens', async (entry) => {
    const { result, seen } = await rehearsed(entry)
    expect(await result).toBeGreaterThanOrEqual(0)
    expect(seen).toEqual(['health', 'turn'])
  })

  it('fails a classic version that asks the owner service about a request that needs no token', async () => {
    await expect((await rehearsed('classic', { asks: true })).result).rejects.toThrow('The new site is not healthy')
  })

  it('still fails a new version whose site is not ready, or whose synthetic turn fails', async () => {
    const site = await rehearsed('dashboard', { site: true })
    await expect(site.result).rejects.toThrow('The new site is not healthy')
    expect(site.seen).toEqual(['health'])
    await expect((await rehearsed('dashboard', { turn: true })).result).rejects.toThrow('The new synthetic turn failed')
  })
})
