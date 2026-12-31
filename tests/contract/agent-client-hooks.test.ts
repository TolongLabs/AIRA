import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const plugin = join(fileURLToPath(new URL('../../', import.meta.url)), 'plugins/aira')
const sample = 'https://aira.example.invalid'
const read = (path: string) => readFileSync(join(plugin, path), 'utf8')
const has = (command: string) => spawnSync(command, ['--version']).status === 0
const posix = process.platform !== 'win32'

it('gives Codex the two Claude Code hooks, with the same script for the end', () => {
  const claude = JSON.parse(read('hooks/hooks.json')).hooks
  const codex = JSON.parse(read('codex/hooks.json')).hooks
  expect(Object.keys(codex)).toEqual(['SessionStart', 'SessionEnd'])
  expect(codex.SessionStart).toEqual(claude.SessionStart)
  expect(codex.SessionEnd[0].hooks[0].command).toContain(sample)
  expect(codex.SessionEnd[0].hooks[0].command).toContain('/aira/session-end.sh')
})

describe.skipIf(!posix || !has('curl') || spawnSync('openssl', ['version']).status !== 0)('against a stand-in', () => {
  let dir: string
  let server: Server
  let seen: { url: string | undefined; body: string }[]
  let answer: boolean
  let redirect: boolean
  let origin: string

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aira-hooks-'))
    execFileSync(
      'openssl',
      'req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=loopback -addext subjectAltName=IP:127.0.0.1 -keyout key.pem -out cert.pem'.split(
        ' '
      ),
      { cwd: dir, stdio: 'ignore' }
    )
    server = createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) })
    server.on('request', (req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        seen.push({ url: req.url, body })
        if (redirect && req.url === '/sessions/leave') res.writeHead(307, { Location: '/elsewhere' }).end()
        else if (answer) res.writeHead(204).end()
      })
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(() => {
    server.closeAllConnections()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    seen = []
    answer = true
    redirect = false
  })

  async function run(command: string, args: string[], env: Record<string, string>, input = '') {
    const child = spawn(command, args, { env: { PATH: process.env.PATH ?? '', HOME: dir, ...env }, cwd: dir })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.stdin.end(input)
    const status = await new Promise<number | null>((done) => child.on('close', done))
    return { status, output }
  }

  const leaves = (...ids: string[]) =>
    ids.map((id) => ({ url: '/sessions/leave', body: `{"client_session_id":"${id}"}` }))

  it.each([true, false])('sends the Codex session id from its folder (CODEX_HOME set: %s)', async (set) => {
    const home = join(dir, set ? 'codex-home' : '.codex')
    mkdirSync(join(home, 'aira'), { recursive: true })
    copyFileSync(join(plugin, 'scripts/session-end.sh'), join(home, 'aira/session-end.sh'))
    const command = JSON.parse(read('codex/hooks.json').replace(sample, origin)).hooks.SessionEnd[0].hooks[0].command
    const input = JSON.stringify({ session_id: 'codex-thread-1', hook_event_name: 'SessionEnd' })
    // Codex runs a hook with `$SHELL -lc`.
    const env = { CURL_CA_BUNDLE: join(dir, 'cert.pem'), ...(set ? { CODEX_HOME: home } : {}) }
    expect(await run('sh', ['-lc', command], env, input)).toEqual({ status: 0, output: '' })
    expect(seen).toEqual(leaves('codex-thread-1'))
  })

  /** Loads the plugin as OpenCode does, in its own process so that it trusts the stand-in's certificate. */
  async function opencode(address: string, steps: string) {
    writeFileSync(join(dir, 'aira.mjs'), read('opencode/aira.js').replace(sample, address))
    writeFileSync(
      join(dir, 'drive.mjs'),
      `import * as module from './aira.mjs'
      const [load, ...others] = Object.values(module)
      if (others.length) throw new Error('OpenCode runs every export')
      const hooks = await load({})
      const created = (id, parentID) =>
        hooks.event({ event: { type: 'session.created', properties: { info: { id, parentID } } } })
      const shell = async (sessionID) => { const out = { env: {} }; await hooks['shell.env']({ cwd: '.', sessionID }, out); return out.env }
      ${steps}
      const started = performance.now()
      await hooks.dispose()
      process.stdout.write('took ' + Math.round(performance.now() - started))`
    )
    const { status, output } = await run('node', ['drive.mjs'], { NODE_EXTRA_CA_CERTS: join(dir, 'cert.pem') })
    expect({ status, output }).toEqual({ status: 0, output: expect.stringMatching(/^took \d+$/) })
    return Number(output.slice(5))
  }

  const sorted = () => [...seen].sort((a, b) => a.body.localeCompare(b.body))

  it('sends every OpenCode session once when it exits, and names it in the shell', async () => {
    await opencode(
      origin + '/',
      `await created('ses_first0001'); await created('ses_second002')
      await created('ses_subagent5', 'ses_first0001'); await shell('ses_subagent5')
      await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'ses_idle00003' } } })
      const env = await shell('ses_resumed04'); await shell('ses_first0001'); await shell(undefined)
      if (env.OPENCODE_SESSION_ID !== 'ses_resumed04') throw new Error('no id in the shell')`
    )
    expect(sorted()).toEqual(leaves('ses_first0001', 'ses_resumed04', 'ses_second002'))
  })

  it('waits one second at most for all of them together', async () => {
    answer = false
    const took = await opencode(origin, `for (const n of [1, 2, 3, 4, 5]) await created('ses_waiting0' + n)`)
    expect(seen).toHaveLength(5)
    expect(took).toBeGreaterThan(900)
    expect(took).toBeLessThan(1900)
  })

  it('follows no redirect and never fails', async () => {
    redirect = true
    await opencode(origin, `await created('ses_redirect1')`)
    expect(seen).toEqual(leaves('ses_redirect1'))
    await opencode('https://127.0.0.1:1', `await created('ses_nobody001')`)
  })

  it('sends nothing for another address or an id AIRA cannot hold', async () => {
    for (const address of [origin.replace('https', 'http'), origin + '/mcp', origin.replace('//', '//user@')])
      await opencode(address, `await created('ses_address01')`)
    await opencode(origin, `await created('short'); await created('has space here'); await created(undefined)`)
    expect(seen).toEqual([])
  })
})
