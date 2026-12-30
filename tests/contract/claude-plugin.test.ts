import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer as createPlain } from 'node:http'
import { createServer } from 'node:https'
import type { AddressInfo, Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../', import.meta.url))
const plugin = join(root, 'plugins/aira')

type Hook = { type: string; command: string }
function hook(event: 'SessionStart' | 'SessionEnd'): Hook {
  const file = JSON.parse(readFileSync(join(plugin, 'hooks/hooks.json'), 'utf8'))
  expect(file.hooks[event]).toHaveLength(1)
  expect(file.hooks[event][0].hooks).toHaveLength(1)
  return file.hooks[event][0].hooks[0]
}

const has = (command: string) => spawnSync(command, ['--version']).status === 0
const posix = process.platform !== 'win32'

it('asks for a first check-in only when the tools exist, without a network call', () => {
  const { type, command } = hook('SessionStart')
  expect(type).toBe('command')
  expect(command).toBe("echo 'If the AIRA tools are available, call the AIRA check_in tool on your first turn.'")
  if (posix)
    expect(execFileSync('sh', ['-c', command], { encoding: 'utf8', env: {} })).toBe(
      'If the AIRA tools are available, call the AIRA check_in tool on your first turn.\n'
    )
})

describe.skipIf(!posix || !has('curl') || spawnSync('openssl', ['version']).status !== 0)('the end hook', () => {
  interface Seen {
    method?: string | undefined
    url?: string | undefined
    type?: string | undefined
    body: string
  }
  let dir: string
  let secure: Server
  let other: Server
  let plain: Server
  let seen: Seen[]
  let elsewhere: number
  let answer: (res: ServerResponse) => void

  const origin = (server: Server, scheme = 'https') => `${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}`
  const listen = (server: Server) => new Promise<void>((done) => server.listen(0, '127.0.0.1', done))

  function record(req: IncomingMessage, res: ServerResponse) {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, type: req.headers['content-type'], body })
      answer(res)
    })
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aira-plugin-'))
    // The test seam is curl's own trust setting, so the script itself stays https-only.
    execFileSync(
      'openssl',
      'req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=loopback -addext subjectAltName=IP:127.0.0.1 -keyout key.pem -out cert.pem'.split(
        ' '
      ),
      { cwd: dir, stdio: 'ignore' }
    )
    const tls = { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
    secure = createServer(tls, record)
    other = createServer(tls, (_req, res) => {
      elsewhere++
      res.writeHead(204).end()
    })
    plain = createPlain((_req, res) => {
      elsewhere++
      res.writeHead(204).end()
    })
    await Promise.all([listen(secure), listen(other), listen(plain)])
  })

  afterAll(() => {
    for (const server of [secure, other, plain]) server?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    seen = []
    elsewhere = 0
    answer = (res) => res.writeHead(204).end()
    rmSync(join(dir, '.curlrc'), { force: true })
  })

  async function end(input: string, url: string | undefined, extra: Record<string, string> = {}) {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: dir,
      CURL_CA_BUNDLE: join(dir, 'cert.pem'),
      CLAUDE_PLUGIN_ROOT: plugin,
      ...(url === undefined ? {} : { CLAUDE_PLUGIN_OPTION_PUBLIC_URL: url }),
      ...extra
    }
    const started = performance.now()
    const child = spawn('sh', ['-c', hook('SessionEnd').command], { env, cwd: dir })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    const status = await new Promise<number | null>((done) => child.on('close', done))
    expect({ status, output }).toEqual({ status: 0, output: '' })
    return performance.now() - started
  }

  const id = '0b6a1c2e-1111-4222-8333-944445555666'
  const input = JSON.stringify({
    session_id: id,
    transcript_path: '/sample/transcript.jsonl',
    cwd: '/sample/"session_id": "decoy-decoy"',
    hook_event_name: 'SessionEnd',
    reason: 'prompt_input_exit'
  })
  const sent = { method: 'POST', url: '/sessions/leave', type: 'application/json' }

  it('posts only the session id to the leave route', async () => {
    await end(input, origin(secure))
    await end(JSON.stringify(JSON.parse(input), null, 2), origin(secure) + '/')
    const expected = { ...sent, body: `{"client_session_id":"${id}"}` }
    expect(seen).toEqual([expected, expected])
  })

  it('takes the first session id, not a nested one', async () => {
    await end(`{"session_id":"${id}","agent":{"session_id":"nested-session"}}`, origin(secure))
    expect(seen).toEqual([{ ...sent, body: `{"client_session_id":"${id}"}` }])
  })

  it('ignores a curl configuration file that would follow redirects', async () => {
    writeFileSync(join(dir, '.curlrc'), 'location\nverbose\n')
    answer = (res) => res.writeHead(307, { Location: origin(other) + '/sessions/leave' }).end()
    await end(input, origin(secure))
    expect(seen).toHaveLength(1)
    expect(elsewhere).toBe(0)
  })

  it.each(['', '{', 'not json', '[]', '{"reason":"other"}', `{"session_id":"${id}"`, '{"session_id":42}'])(
    'sends nothing for the input %j',
    async (bad) => {
      await end(bad, origin(secure))
      expect(seen).toEqual([])
    }
  )

  it.each([
    'abc"defghij',
    'abcdefgh\nijkl',
    'abcdefgh ijkl',
    "abcdefgh'; touch injected; '",
    '$(touch injected)',
    'short',
    'a'.repeat(129)
  ])('sends nothing for an id AIRA cannot hold: %j', async (bad) => {
    await end(JSON.stringify({ session_id: bad }), origin(secure))
    expect(seen).toEqual([])
    expect(existsSync(join(dir, 'injected'))).toBe(false)
  })

  it('sends nothing without a setting', async () => {
    await end(input, undefined)
    await end(input, '')
    expect(seen).toEqual([])
  })

  it('sends only to a bare https origin', async () => {
    const at = origin(secure).slice('https://'.length)
    const refused = [
      origin(plain, 'http'),
      origin(plain, 'http').slice('http://'.length),
      at,
      'HTTP://' + at,
      `https://user@${at}`,
      origin(secure) + '/mcp',
      origin(secure) + '?x=1',
      origin(secure) + '#x',
      `${origin(secure)} ${origin(other)}`,
      `${origin(secure)}\n${origin(other)}`,
      'https://',
      'https://{127.0.0.1}',
      '-K/dev/null'
    ]
    for (const url of refused) await end(input, url)
    expect(seen).toEqual([])
    expect(elsewhere).toBe(0)
  })

  it('stays silent and quick on a dead port', async () => {
    const gone = createPlain()
    await listen(gone)
    const url = origin(gone)
    gone.close()
    expect(await end(input, url)).toBeLessThan(1500)
  })

  it('gives up inside the exit budget when AIRA never answers', async () => {
    answer = () => {}
    const took = await end(input, origin(secure))
    console.log(`end hook against a silent server: ${Math.round(took)} ms`)
    expect(seen).toHaveLength(1)
    expect(took).toBeLessThan(1500)
  })

  it('stays silent without curl', async () => {
    const sh = execFileSync('sh', ['-c', 'command -v sh'], { encoding: 'utf8' }).trim()
    const bin = mkdtempSync(join(dir, 'bin-'))
    for (const tool of ['sh', 'cat', 'tr', 'sed'])
      execFileSync('ln', [
        '-s',
        tool === 'sh' ? sh : execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(),
        join(bin, tool)
      ])
    await end(input, origin(secure), { PATH: bin })
    expect(seen).toEqual([])
  })
})

describe.skipIf(!has('claude'))('the manifests', () => {
  it.each(['.', 'plugins/aira'])('pass claude plugin validate: %s', (path) => {
    const config = mkdtempSync(join(tmpdir(), 'aira-claude-'))
    try {
      const run = spawnSync('claude', ['plugin', 'validate', join(root, path)], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HOME: config, CLAUDE_CONFIG_DIR: config }
      })
      expect(run.stdout + run.stderr).toContain('Validation passed')
      expect(run.status).toBe(0)
    } finally {
      rmSync(config, { recursive: true, force: true })
    }
  })
})
