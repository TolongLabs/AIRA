/**
 * Asks the private deploy repository for one deploy and waits for its result
 * (docs/trd/deployment.md#deploy-repository): `bun scripts/request-deploy.ts --commit <sha> --digest <digest>`.
 * It only asks. The deploy repository proves the commit, its checks and the image itself.
 */
import { pathToFileURL } from 'node:url'

const API = 'https://api.github.com'
const WORKFLOW = 'deploy.yml'
/** An accepted request shows up as a run within this time. */
const APPEAR_MS = 3 * 60_000
/** The host job starts within this time, its proof job included. Later, the host's runner counts as offline. */
const START_MS = 20 * 60_000
/** The proof, the start and the 60 minutes of the host job. */
const TOTAL_MS = 85 * 60_000
const POLL_MS = 10_000
const CALL_MS = 20_000

export interface Request {
  repository: string
  token: string
  commit: string
  digest: string
  /** Tells this request from another one for the same commit. */
  id: string
}

export interface Deps {
  fetch: typeof fetch
  now: () => number
  sleep: (ms: number) => Promise<void>
  say: (line: string) => void
}

interface Run {
  id: number
  status: string
  conclusion: string | null
  display_title: string
}

interface HostJob {
  name: string
  status: string
  conclusion: string | null
}

/** An answer that no retry changes. */
class Refused extends Error {}

export async function requestDeploy(request: Request, deps: Deps): Promise<string> {
  const { repository, token, commit, digest, id } = request
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('AIRA_DEPLOY_REPOSITORY must be <owner>/<name>')
  if (!token) throw new Error('AIRA_DEPLOY_TOKEN is missing')
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('--commit must be a full commit')
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error('--digest must be sha256:<64 hex>')

  const call = async (path: string, body?: unknown) => {
    const response = await deps.fetch(`${API}/repos/${repository}/actions/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28'
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(CALL_MS)
    })
    if (response.ok) return response
    const message = `GitHub answered ${response.status} for ${path.split('?')[0]}`
    const passing = response.status >= 500 || response.status === 429
    throw passing ? new Error(message) : new Refused(message)
  }
  /** A read that failed for now is `undefined`; the caller's deadline bounds the repeats. */
  const read = async <T>(path: string): Promise<T | undefined> => {
    try {
      return (await (await call(path)).json()) as T
    } catch (error) {
      if (error instanceof Refused) throw error
      return undefined
    }
  }

  const began = deps.now()
  // The deploy repository builds the title from what it deploys, so no other deploy can pass for this one.
  const title = `deploy ${commit} ${digest} ${id}`
  try {
    await call(`workflows/${WORKFLOW}/dispatches`, { ref: 'main', inputs: { request: id, commit, digest } })
  } catch (error) {
    if (error instanceof Refused) throw error
    // The request may have arrived. Sending it again could start a second deploy, so only look for it.
    deps.say('The request got no clear answer; looking for its run.')
  }

  let run: Run | undefined
  while (!run) {
    if (deps.now() - began > APPEAR_MS) throw new Error('No run appeared for this request')
    await deps.sleep(POLL_MS)
    const listed = await read<{ workflow_runs: Run[] }>(
      `workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=50`
    )
    run = listed?.workflow_runs.find((entry) => entry.display_title === title)
  }
  const runId = run.id
  deps.say(`Deploy run ${runId} exists.`)

  let started = false
  for (;;) {
    const current = await read<Run>(`runs/${runId}`)
    const jobs = (await read<{ jobs?: HostJob[] }>(`runs/${runId}/jobs`))?.jobs
    const host = jobs?.find((job) => job.name === 'deploy')
    if (current?.status === 'completed') {
      // A green run counts only when its host job ran, so an unread job list is read again.
      if (!host && current.conclusion === 'success') {
        if (deps.now() - began > TOTAL_MS) throw new Error(`The result of deploy run ${runId} could not be read`)
        await deps.sleep(POLL_MS)
        continue
      }
      if (current.conclusion === 'success' && host?.conclusion === 'success') return `Deploy run ${runId} succeeded.`
      const where = host && host.conclusion !== 'skipped' ? 'on the host' : 'before the host'
      throw new Error(`Deploy run ${runId} ended as ${current.conclusion}, ${where}`)
    }
    if (!started && host && ['in_progress', 'completed'].includes(host.status)) {
      started = true
      deps.say('The host started the deploy.')
    }
    const waited = deps.now() - began
    if (jobs && !started && waited > START_MS) {
      // The host job was still waiting a moment ago. Should it start right now, its guard recovers the host.
      await call(`runs/${runId}/cancel`, {}).catch(() => deps.say('The waiting run could not be cancelled.'))
      throw new Error("The host's runner did not take the deploy")
    }
    if (waited > TOTAL_MS) throw new Error(`Deploy run ${runId} did not end in time; it was left running`)
    await deps.sleep(POLL_MS)
  }
}

async function main() {
  const value = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1] ?? ''
  const env = process.env
  const line = await requestDeploy(
    {
      repository: env['AIRA_DEPLOY_REPOSITORY'] ?? '',
      token: env['AIRA_DEPLOY_TOKEN'] ?? '',
      commit: value('commit'),
      digest: value('digest'),
      id: `${env['GITHUB_RUN_ID'] ?? 'manual'}-${env['GITHUB_RUN_ATTEMPT'] ?? Date.now()}`
    },
    { fetch, now: Date.now, sleep: (ms) => new Promise((done) => setTimeout(done, ms)), say: console.log }
  )
  console.log(line)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(`::error::${error instanceof Error ? error.message : 'The deploy request failed'}`)
    process.exitCode = 1
  })
}
