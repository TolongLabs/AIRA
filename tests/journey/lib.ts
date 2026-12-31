// Helpers of the synthetic journey (docs/trd/guided-start.md#synthetic-journey): processes, the pseudo-terminal, one
// disposable installation and its removal.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

export const REPO = resolve(import.meta.dirname, '../..')
export const RUN = randomBytes(4).toString('hex')
export const BASE_IMAGE = 'ghcr.io/tolonglabs/aira:sha-8e3e481'
export const IMAGE = `localhost/aira-journey:${RUN}`

export const KEY = 'journey-invented-key-' + randomBytes(12).toString('hex')
export const SENDER = '12345678901'
export const DECLINED = '1234567890123'
export const ACCOUNT = '123456789012'
export const TEXTS = ['journeyfirstmessage', 'journeysecondmessage', 'journeydeclinedmessage', 'journeylostmessage']
export const NAMES = ['Journey Sender Name', 'Journey Account Name']
/** The model's answer. It starts with a capital, so the reply cleaning leaves it as it is. */
export const REPLY = 'Journeyreplytext'
/** What may appear in no terminal output, operation log or container log. */
export const SECRETS = [KEY, SENDER, DECLINED, ACCOUNT, ...TEXTS, ...NAMES, REPLY, 'journey-pairing-payload']

export const violations: string[] = []
const exec = promisify(execFile)

export async function sh(cmd: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const { stdout } = await exec(cmd, args, { cwd: REPO, maxBuffer: 16 * 1024 * 1024, ...options })
  return stdout.trim()
}
export const docker = (...args: string[]) => sh('docker', args)

/** Before an engine is pinned, nothing was made on one, and no Docker call may go to whichever is configured. */
let pinned = false

/** Sends every later Docker call, the CLI's included, to one local engine that answers. */
export async function pinDaemon() {
  const context = process.env['DOCKER_CONTEXT']
  const host =
    (!context && process.env['DOCKER_HOST']) ||
    (await docker(
      ...['context', 'inspect', '--format', '{{(index .Endpoints "docker").Host}}'],
      ...(context ? ['--', context] : [])
    ))
  check(host.startsWith('unix://'), 'the journey needs a local Docker engine')
  process.env['DOCKER_HOST'] = host
  delete process.env['DOCKER_CONTEXT']
  // A selected builder may run on another machine.
  process.env['BUILDX_BUILDER'] = 'default'
  await docker('info', '--format', '{{.ID}}')
  pinned = true
}

export function check(value: unknown, what: string): asserts value {
  if (!value) throw new Error('not true: ' + what)
}

export async function until<T>(
  what: string,
  probe: () => T | Promise<T>,
  timeoutMs = 30_000
): Promise<Exclude<NonNullable<T>, false>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value as Exclude<NonNullable<T>, false>
    check(Date.now() < deadline, `${what} within ${timeoutMs / 1000} s`)
    await new Promise((done) => setTimeout(done, 100))
  }
}

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer().once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      server.close(() => done(address.port))
    })
  })
}

export const KEYS = { up: '\x1b[A', down: '\x1b[B', enter: '\r', esc: '\x1b' }
const COLORS = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*[A-Za-z]', 'g')
const SIGN_IN = /http:\/\/127\.0\.0\.1:\d+\/app\/#token=[0-9a-f]+/g

export const transcripts: Terminal[] = []

/** One `aira` command on a real pseudo-terminal. */
export class Terminal {
  private raw = ''
  private mark = 0
  private report = ''
  private code: number | null = null
  private child
  constructor(
    readonly label: string,
    argv: string[],
    env: NodeJS.ProcessEnv
  ) {
    this.child = spawn('python3', [join(REPO, 'tests/journey/cli.py'), 'pty', ...argv], { env, cwd: REPO })
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => (this.raw += chunk))
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => (this.report += chunk))
    this.child.on('close', (code) => (this.code = code ?? -1))
    transcripts.push(this)
  }
  get text() {
    return this.raw.replace(COLORS, '').replace(/\r/g, '')
  }
  get links() {
    return this.text.match(SIGN_IN) ?? []
  }
  async expect(words: string, timeoutMs = 60_000) {
    const found = await until(
      `"${words}" in the terminal of ${this.label}`,
      () => {
        const at = this.text.indexOf(words, this.mark)
        check(at >= 0 || this.code === null, `"${words}" before ${this.label} ended`)
        return at >= 0 && { at }
      },
      timeoutMs
    )
    this.mark = found.at + words.length
  }
  async ask(question: string, ...keys: (keyof typeof KEYS)[]) {
    await this.expect(question)
    await this.expect('Up/Down move')
    this.child.stdin.write(keys.map((key) => KEYS[key]).join(''))
  }
  /** Esc while the command waits. `waiting`: the caller has already seen that it does. */
  async pause(waiting = false) {
    if (!waiting) await this.expect('Press Esc to pause.')
    this.child.stdin.write(KEYS.esc)
    await this.expect('Resume with: aira start')
    await this.end(0)
  }
  async end(code: number) {
    await until(`the end of ${this.label}`, () => this.code !== null, 90_000)
    check(this.code === code, `${this.label} exits ${code}, not ${this.code}`)
    const report = JSON.parse(this.report.trim().split('\n').at(-1)!) as { restored: boolean }
    check(report.restored, `${this.label} restores the terminal mode`)
  }
  kill() {
    this.child.kill('SIGTERM')
  }
}

/** Reads the bridge's delivery log. */
export const sentScript = (log = '/tmp/journey/sent.log') => `if [ -e ${log} ]; then cat ${log}; fi`

/** What Docker printed, or nothing at all when it failed: a failed list is never an empty one. */
export function dockerAnswer(args: string[]): string | undefined {
  try {
    return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return undefined
  }
}

let buildTried = false
/** Call right before the image is built: from then on it can be there. */
export function imageBuildTried() {
  buildTried = true
}

/** Removes what this run made on the engine. Returns what is left, or could not be listed. */
export function removeFromDaemon(): string[] {
  if (!pinned) return []
  const left = installations.flatMap((installation) => installation.remove())
  if (!buildTried) return left
  // Fails when the build failed. The list says what is there.
  dockerAnswer(['rmi', IMAGE])
  const image = dockerAnswer(['images', '-q', IMAGE])
  if (image !== '') left.push(`${image === undefined ? 'unlisted ' : ''}image ${IMAGE}`)
  return left
}

export const installations: Installation[] = []
const commands = new Set<ReturnType<typeof execFile>>()
export function stopCommands() {
  for (const command of commands) command.kill('SIGKILL')
}

/** Waits for every branch before it reports the first failure, so that none outlives the cleanup. */
export async function all<T extends unknown[]>(...work: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const results = await Promise.allSettled(work)
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  }) as T
}

/** A private home with everything one installation writes. */
export class Installation {
  readonly home: string
  readonly env: NodeJS.ProcessEnv
  private projectName = ''
  private provider = ''
  constructor(
    readonly name: string,
    root: string,
    /** The image that `aira start` installs. A neighbor names its own with `--image`. */
    image?: string
  ) {
    const user = join(root, name)
    this.home = join(user, 'aira')
    mkdirSync(user, { mode: 0o700 })
    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'],
      LANG: 'C.UTF-8',
      TERM: 'xterm',
      AIRA_PLAIN: '1', // The words of the plain form. tests/cli/test_start_styled.py covers the styled one.
      DOCKER_HOST: process.env['DOCKER_HOST'],
      HOME: user,
      XDG_DATA_HOME: join(user, 'data'),
      XDG_CONFIG_HOME: join(user, 'config'),
      XDG_STATE_HOME: join(user, 'state'),
      TMPDIR: process.env['TMPDIR'],
      PYTHONDONTWRITEBYTECODE: '1',
      AIRA_BRIDGE_FIXTURE: process.env['AIRA_BRIDGE_FIXTURE'],
      AIRA_JOURNEY_VIOLATIONS: join(root, 'violations.log'),
      AIRA_JOURNEY_CLOCK: join(user, 'clock'),
      ...(image ? { AIRA_JOURNEY_IMAGE: image } : {})
    }
    this.env = env
    installations.push(this)
  }
  start(label: string) {
    return new Terminal(`${this.name}: ${label}`, ['start', '--home', this.home, '--no-open'], this.env)
  }
  /** A command without a terminal. Returns its JSON result and exit code. */
  async cli(args: string[], env: NodeJS.ProcessEnv = {}) {
    const argv = [join(REPO, 'tests/journey/cli.py'), 'child', ...args, '--home', this.home, '--json']
    const running = exec('python3', argv, { env: { ...this.env, ...env }, cwd: REPO })
    commands.add(running.child)
    const out = await running.catch((error: { stdout: string; code: number }) => error)
    commands.delete(running.child)
    const result = JSON.parse(out.stdout.trim().split('\n').at(-1)!) as {
      outcome: string
      error?: { code: string }
    }
    return { result, exit: 'code' in out ? out.code : 0 }
  }
  /** Ahead of the CLI child's clock only. */
  advanceClock(seconds: number) {
    writeFileSync(join(this.env['HOME']!, 'clock'), String(seconds))
  }
  get project(): string {
    const manifest = join(this.home, 'install.json')
    if (!this.projectName && existsSync(manifest))
      this.projectName = (JSON.parse(readFileSync(manifest, 'utf8')) as { project: string }).project
    return this.projectName
  }
  get core() {
    return this.project + '-aira-1'
  }
  get runtime() {
    return this.project + '-whatsapp-whatsapp-1'
  }
  file(...parts: string[]) {
    return readFileSync(join(this.home, 'data', 'standalone', ...parts), 'utf8')
  }
  path(...parts: string[]) {
    return join(this.home, 'data', 'standalone', ...parts)
  }

  async startProvider() {
    this.provider = `aira-journey-model-${RUN}-${this.name}`
    await docker(
      ...['run', '-d', '--name', this.provider, '--network', this.project + '_default'],
      ...['--network-alias', 'model.journey', '--read-only', '--tmpfs', '/data', '--cap-drop', 'ALL'],
      ...['--env', 'JOURNEY_KEY=' + KEY, '-v', join(REPO, 'tests/journey/provider.mjs') + ':/provider.mjs:ro'],
      ...['--no-healthcheck', IMAGE, 'node', '/provider.mjs']
    )
    await until('the model provider', async () => (await docker('logs', this.provider)).includes('listening'))
  }
  async calls() {
    const lines = (await docker('logs', this.provider)).split('\n').map((line) => JSON.parse(line) as Call)
    const calls = lines.filter((line) => line.call !== undefined)
    check(
      calls.every((line) => line.call && line.auth),
      'every provider request is the invented one'
    )
    return calls.length
  }

  /** The second after which the approved chat's messages count (docs/trd/access-requests.md). */
  async cutoff() {
    const script = `const { DatabaseSync } = require('node:sqlite')
      const db = new DatabaseSync('/data/aira.db', { readOnly: true })
      console.log(db.prepare("SELECT cutoff FROM access_scope WHERE state = 'active'").get().cutoff)`
    const cutoff = Number(await docker('exec', this.core, 'node', '-e', script))
    check(Number.isInteger(cutoff) && cutoff > 0, 'the approval has a cutoff')
    return cutoff
  }

  /** Every chat that AIRA may answer, by the core's own record. */
  async activeChats() {
    const script = `const { DatabaseSync } = require('node:sqlite')
      const db = new DatabaseSync('/data/aira.db', { readOnly: true })
      console.log(JSON.stringify(db.prepare("SELECT wa_id, type FROM chat WHERE status = 'active'").all()))`
    return JSON.parse(await docker('exec', this.core, 'node', '-e', script)) as { wa_id: string; type: string }[]
  }

  // The simulated phone and transport.
  private inRuntime(script: string, input = '') {
    return new Promise<string>((done, fail) => {
      const child = execFile('docker', ['exec', '-i', this.runtime, 'sh', '-c', script], (error, stdout) =>
        error ? fail(error) : done(stdout)
      )
      child.stdin!.end(input)
    })
  }
  scan() {
    return this.inRuntime('touch /tmp/journey/scan')
  }
  async online() {
    await until('the run bridge', () =>
      this.inRuntime('test -f /tmp/journey/ready && echo y').then(
        (out) => out,
        () => ''
      )
    )
  }
  failSends(on: boolean) {
    return this.inRuntime(on ? 'touch /tmp/journey/fail-send' : 'rm -f /tmp/journey/fail-send')
  }
  async sent() {
    const out = await this.inRuntime(sentScript())
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { chatId: string; message: string; failed: boolean })
  }
  message(text: string, from = SENDER, id = randomBytes(8).toString('hex')) {
    return {
      key: { remoteJid: from + '@s.whatsapp.net', fromMe: false, id },
      message: { conversation: text },
      messageTimestamp: Math.floor(Date.now() / 1000),
      pushName: NAMES[0]
    }
  }
  async deliver(message: unknown) {
    await this.inRuntime(
      'cat > /tmp/journey/inbox.tmp && mv /tmp/journey/inbox.tmp /tmp/journey/inbox.json',
      JSON.stringify([message])
    )
    await until('the bridge to read the message', () => this.inRuntime('test -f /tmp/journey/inbox.json || echo read'))
  }

  /** Every log of this installation, and the operation log of its CLI runs. A log that must exist and cannot be read
   *  fails: its secrets are not known to be absent. */
  async logs() {
    const names = [
      existsSync(join(this.home, 'compose.yml')) && this.core,
      existsSync(join(this.home, 'whatsapp', 'compose.yml')) && this.runtime,
      this.provider
    ].filter((name): name is string => !!name)
    const texts = await Promise.all(
      names.map(async (name) => {
        const out = await exec('docker', ['logs', name], { maxBuffer: 16 * 1024 * 1024 }).catch(() => {
          throw new Error('the log of ' + name + ' could not be read')
        })
        return { name, text: out.stdout + out.stderr }
      })
    )
    const operations = join(this.env['XDG_STATE_HOME']!, 'aira', 'operations.jsonl')
    if (existsSync(operations)) texts.push({ name: 'operation log', text: readFileSync(operations, 'utf8') })
    return texts
  }
  tokens() {
    const dir = join(this.home, 'data', 'standalone')
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => name.endsWith('.token'))
      .map((name) => readFileSync(join(dir, name), 'utf8').trim())
  }

  /** Removes what this installation made, by its own names only. Returns what is left, or could not be listed. */
  remove(): string[] {
    const quiet = dockerAnswer
    if (this.provider) quiet(['rm', '-f', '-v', this.provider])
    const left: string[] = []
    if (!this.project) return left
    for (const project of [this.project + '-whatsapp', this.project]) {
      const label = 'label=com.docker.compose.project=' + project
      const list = () => ({
        containers: quiet(['ps', '-aq', '--filter', label]),
        networks: quiet(['network', 'ls', '-q', '--filter', label]),
        volumes: quiet(['volume', 'ls', '-q', '--filter', label])
      })
      quiet(['compose', '-p', project, 'down', '-v', '-t', '5'])
      const found = list()
      for (const id of found.containers?.split('\n').filter(Boolean) ?? []) quiet(['rm', '-f', '-v', id])
      for (const id of found.networks?.split('\n').filter(Boolean) ?? []) quiet(['network', 'rm', id])
      for (const [kind, ids] of Object.entries(list()))
        if (ids !== '') left.push(`${ids === undefined ? 'unlisted ' : ''}${kind} of project ${project}`)
    }
    if (this.provider && quiet(['ps', '-aq', '--filter', `name=^${this.provider}$`]) !== '') left.push(this.provider)
    return left
  }
}
interface Call {
  call?: boolean
  auth?: boolean
}

/** Connections of a container to anything that is not this host or a private network. Sampled, so not exhaustive. */
export function watchEgress(current: () => Installation[]) {
  const local = (hex: string) => {
    // /proc/net/tcp writes each 32-bit word of an address in host order.
    const words = hex.match(/.{8}/g)!.map((word) => word.match(/../g)!.reverse().join(''))
    let address = words.join('')
    if (address.length === 32) {
      if (/^0{31}[01]$|^0{32}$/.test(address) || /^F[CDE]/.test(address)) return true
      if (!address.startsWith('00000000000000000000FFFF')) return false
      address = address.slice(24)
    }
    const [a, b] = [parseInt(address.slice(0, 2), 16), parseInt(address.slice(2, 4), 16)]
    return a === 0 || a === 127 || a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168)
  }
  let samples = 0
  let stopped = false
  const loop = (async () => {
    while (!stopped) {
      for (const installation of current()) {
        if (!installation.project) continue
        for (const name of [installation.core, installation.runtime]) {
          const out = await docker('exec', name, 'cat', '/proc/net/tcp', '/proc/net/tcp6').catch(() => '')
          if (out) samples++
          for (const line of out.split('\n')) {
            const remote = line.trim().split(/\s+/)[2]?.split(':')[0]
            if (remote && /^[0-9A-F]+$/.test(remote) && !local(remote))
              violations.push(`outside connection from a container of ${installation.name}`)
          }
        }
      }
      await new Promise((done) => setTimeout(done, 1000))
    }
  })()
  return async () => {
    stopped = true
    await loop
    return samples
  }
}

export function sha256(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function removeTree(path: string) {
  rmSync(path, { recursive: true, force: true })
}
