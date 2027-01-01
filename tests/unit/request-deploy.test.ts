import { describe, expect, it } from 'vitest'
import { requestDeploy } from '../../scripts/request-deploy.js'

const request = {
  repository: 'owner/private',
  token: 'secret-token',
  commit: 'a'.repeat(40),
  digest: `sha256:${'b'.repeat(64)}`,
  id: '77-1'
}
const MINUTE = 60_000

const title = `deploy ${request.commit} ${request.digest} 77-1`

type State = { run?: string; result?: string | null; job?: string; jobResult?: string | null; unread?: boolean }

/** A private repository whose run follows `at(minutes since the request)`. */
function world(at: (minutes: number) => State | undefined, options: { dispatch?: number; fail?: () => number } = {}) {
  let now = 0
  const calls: string[] = []
  const said: string[] = []
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const answer = (url: string, method: string, body?: string) => {
    const path = url.replace('https://api.github.com/repos/owner/private/actions/', '')
    calls.push(`${method} ${path}${body ? ` ${body}` : ''}`)
    if (path.endsWith('/dispatches')) return new Response(null, { status: options.dispatch ?? 204 })
    const failed = options.fail?.()
    if (failed) return json({}, failed)
    if (path.endsWith('/cancel')) return json({}, 202)
    const state = at(now / MINUTE)
    const run = { id: 5, status: state?.run, conclusion: state?.result ?? null, display_title: title }
    // Green runs that name this request but deployed another commit or image, or belong to another request.
    const others = [`deploy ${'c'.repeat(40)} ${request.digest} 77-1`, 'deploy 77-1', `${title}0`].map((name, at) => ({
      ...{ id: 10 + at, status: 'completed', conclusion: 'success' },
      display_title: name
    }))
    if (path.includes('/runs?')) return json({ workflow_runs: state ? [...others, run] : others })
    if (path === 'runs/5') return json(run)
    const proof = { name: 'verify', status: 'completed', conclusion: 'success' }
    const host = { name: 'deploy', status: state?.job, conclusion: state?.jobResult ?? null }
    return json({ jobs: state?.job ? [proof, host] : state?.unread ? undefined : [proof] })
  }
  const result = requestDeploy(request, {
    fetch: (async (url: string, init: RequestInit) =>
      answer(url, init.method!, init.body as string | undefined)) as unknown as typeof fetch,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
    say: (line) => void said.push(line)
  })
  return { result, calls, said, minutes: () => now / MINUTE }
}

const done: State = { run: 'completed', result: 'success', job: 'completed', jobResult: 'success' }
const waiting: State = { run: 'in_progress', job: 'queued' }
const working: State = { run: 'in_progress', job: 'in_progress' }

describe('request for a deploy', () => {
  it('asks once, follows its own run and reports the success', async () => {
    const w = world((m) => (m < 1 ? undefined : m < 2 ? waiting : m < 5 ? working : done))
    await expect(w.result).resolves.toBe('Deploy run 5 succeeded.')
    const sent = w.calls.filter((call) => call.startsWith('POST'))
    expect(sent).toEqual([
      `POST workflows/deploy.yml/dispatches ${JSON.stringify({
        ref: 'main',
        inputs: { request: '77-1', commit: request.commit, digest: request.digest }
      })}`
    ])
    expect(w.minutes()).toBeGreaterThanOrEqual(5)
  })

  it.each([
    ['failed on the host', { ...done, result: 'failure', jobResult: 'failure' }, /ended as failure, on the host/],
    ['refused by the proof', { ...done, result: 'failure', jobResult: 'skipped' }, /ended as failure, before the host/],
    ['cancelled', { ...done, result: 'cancelled', jobResult: 'cancelled' }, /ended as cancelled/],
    ['cancelled before the host job existed', { run: 'completed', result: 'cancelled' }, /before the host/],
    ['green without a deploy', { ...done, jobResult: 'skipped' }, /before the host/]
  ])('fails when the run was %s', async (_, state, message) => {
    await expect(world(() => state).result).rejects.toThrow(message)
  })

  it('does not take the run of another request for its own', async () => {
    await expect(world(() => undefined).result).rejects.toThrow('No run appeared')
  })

  it.each([401, 403, 404, 422])('fails at once when the request is refused with %i', async (status) => {
    const w = world(() => done, { dispatch: status })
    await expect(w.result).rejects.toThrow(`GitHub answered ${status}`)
    expect(w.calls).toHaveLength(1)
  })

  it('never asks twice after an unclear answer', async () => {
    const w = world(() => done, { dispatch: 502 })
    await expect(w.result).resolves.toContain('succeeded')
    expect(w.calls.filter((call) => call.includes('/dispatches'))).toHaveLength(1)
  })

  it('reads again after answers that failed for now', async () => {
    let reads = 0
    // Three of four reads fail at first, so every kind of read is missed.
    const fail = () => (++reads < 12 && reads % 4 ? 503 : 0)
    await expect(world(() => done, { fail }).result).resolves.toContain('succeeded')
  })

  it('cancels a run that no runner took', async () => {
    const w = world(() => waiting)
    await expect(w.result).rejects.toThrow("The host's runner did not take the deploy")
    expect(w.calls.at(-1)).toContain('POST runs/5/cancel')
    expect(w.minutes()).toBeLessThan(22)
  })

  it('cancels a run whose proof never ended', async () => {
    const w = world(() => ({ run: 'queued' }))
    await expect(w.result).rejects.toThrow("The host's runner did not take the deploy")
    expect(w.minutes()).toBeLessThan(22)
  })

  it('cancels nothing while the jobs cannot be read', async () => {
    const w = world(() => ({ run: 'in_progress', unread: true }))
    await expect(w.result).rejects.toThrow('it was left running')
    expect(w.calls.join()).not.toContain('cancel')
  })

  it('leaves a deploy that runs alone when the time is over', async () => {
    const w = world(() => working)
    await expect(w.result).rejects.toThrow('it was left running')
    expect(w.calls.join()).not.toContain('cancel')
  })

  it('keeps the token and the repository out of every message', async () => {
    const w = world(() => done, { dispatch: 403 })
    const error = await w.result.catch((cause: Error) => cause.message)
    expect(`${error}${w.said.join()}`).not.toMatch(/secret-token|owner\/private/)
  })

  it.each([
    [{ commit: 'main' }, '--commit'],
    [{ digest: 'latest' }, '--digest'],
    [{ token: '' }, 'AIRA_DEPLOY_TOKEN'],
    [{ repository: '../x/y' }, 'AIRA_DEPLOY_REPOSITORY']
  ])('refuses a bad input before any call', async (change, name) => {
    const never = { fetch: fetch, now: () => 0, sleep: async () => {}, say: () => {} }
    await expect(requestDeploy({ ...request, ...change }, never)).rejects.toThrow(name)
  })
})
