import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRealOps,
  createSpawnRun,
  DOCKER_TIMEOUT_MS,
  execChecked,
  KILL_GRACE_MS,
  type SpawnFn,
  SYNTHETIC_TURN_TIMEOUT_MS
} from '../../scripts/updater/ops.js'
import { tmpDir } from '../support/tmp.js'

describe('createRealOps', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function makeFakeSpawn(ignoreSigterm = false) {
    const killed: (NodeJS.Signals | number | undefined)[] = []
    const spawnFn: SpawnFn = () => {
      const emitter = new EventEmitter()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const proc = Object.assign(emitter, {
        stdout,
        stderr,
        kill(signal?: NodeJS.Signals | number) {
          killed.push(signal)
          if (signal === 'SIGTERM' && ignoreSigterm) {
            return true
          }
          stdout.end()
          stderr.end()
          queueMicrotask(() => emitter.emit('close', null, typeof signal === 'string' ? signal : 'SIGKILL'))
          return true
        }
      })
      return proc as unknown as ReturnType<SpawnFn>
    }
    return { spawnFn, killed }
  }

  function baseOptions(
    overrides: Partial<Parameters<typeof createRealOps>[0]> = {}
  ): Parameters<typeof createRealOps>[0] {
    return {
      image: 'ghcr.io/tolonglabs/aira',
      repository: 'TolongLabs/AIRA',
      composeFile: '/opt/aira/compose.yml',
      service: 'aira',
      coreUrl: 'http://127.0.0.1:9881',
      recordFile: join(tmpDir(), 'deploys.jsonl'),
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      fetch: (async () => new Response('{}', { status: 200 })) as typeof fetch,
      ...overrides
    }
  }

  it('pruneImages keeps current, previous and stable while removing older tags', async () => {
    const ran: { command: string; args: string[] }[] = []
    const ops = createRealOps(
      baseOptions({
        run: async (command, args) => {
          ran.push({ command, args })
          if (args[0] === 'images') {
            return { code: 0, stdout: '1.5.0\n1.4.0\n1.3.0\nstable\n<none>\n', stderr: '' }
          }
          return { code: 0, stdout: '', stderr: '' }
        }
      })
    )

    await ops.pruneImages('1.5.0', '1.4.0')
    expect(ran).toEqual([
      { command: 'docker', args: ['images', 'ghcr.io/tolonglabs/aira', '--format', '{{.Tag}}'] },
      { command: 'docker', args: ['rmi', 'ghcr.io/tolonglabs/aira:1.3.0'] }
    ])
  })

  it('a docker command past its timeout is killed and rejects', async () => {
    vi.useFakeTimers()

    const stubborn = makeFakeSpawn(true)
    const stubbornRun = createSpawnRun(stubborn.spawnFn)
    const stubbornPromise = execChecked(stubbornRun, 'docker', ['compose', 'up', '-d', 'aira'])
    const stubbornRejection = expect(stubbornPromise).rejects.toThrow(/docker compose up timed out after 90s/)

    await vi.advanceTimersByTimeAsync(DOCKER_TIMEOUT_MS)
    expect(stubborn.killed).toEqual(['SIGTERM'])

    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS - 1)
    expect(stubborn.killed).toEqual(['SIGTERM'])

    await vi.advanceTimersByTimeAsync(1)
    expect(stubborn.killed).toEqual(['SIGTERM', 'SIGKILL'])
    await stubbornRejection

    const compliant = makeFakeSpawn(false)
    const compliantRun = createSpawnRun(compliant.spawnFn)
    const pullPromise = execChecked(compliantRun, 'docker', ['inspect', 'aira'])
    const pullRejection = expect(pullPromise).rejects.toThrow(
      /docker timed out after 90s|docker inspect timed out after 90s/
    )

    await vi.advanceTimersByTimeAsync(DOCKER_TIMEOUT_MS - 1)
    expect(compliant.killed).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    expect(compliant.killed).toEqual(['SIGTERM'])
    await pullRejection

    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS)
    expect(compliant.killed).toEqual(['SIGTERM'])
  })

  it('bounds the in-container synthetic turn and rejects a missing receipt', async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: 'auxiliary', stderr: '' }))
    expect(await createRealOps(baseOptions({ run })).syntheticTurn()).toBe(false)
    expect(run.mock.calls[0]).toContainEqual(expect.objectContaining({ timeoutMs: SYNTHETIC_TURN_TIMEOUT_MS }))
  })

  it('checks syntheticTurn status 200 with non-empty content and appends deploy records', async () => {
    const recordFile = join(tmpDir(), 'deploys.jsonl')
    const ops = createRealOps(
      baseOptions({
        recordFile,
        run: async () => ({ code: 0, stdout: 'deploy-turn-ok', stderr: '' }),
        fetch: (async () =>
          new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })) as typeof fetch
      })
    )

    expect(await ops.syntheticTurn()).toBe(true)
    await ops.record({ at: '2026-01-01T00:00:00.000Z', from: '1.0.0', to: '1.1.0', outcome: 'deployed' })
    const saved = readFileSync(recordFile, 'utf8').trim()
    expect(JSON.parse(saved)).toEqual({
      at: '2026-01-01T00:00:00.000Z',
      from: '1.0.0',
      to: '1.1.0',
      outcome: 'deployed'
    })
  })
})
