import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The pinned bridge as a child process. Its output names chats, so no part of it is ever written anywhere.

const MAX_LINE = 64 * 1024

export type BridgeMode = 'pair' | 'run'

/** Built from nothing: no inherited variable reaches the bridge. */
export function bridgeEnv(): Record<string, string> {
  return {
    HOME: tmpdir(),
    WHATSAPP_MODE: 'bot',
    WHATSAPP_DM_POLICY: 'allowlist',
    WHATSAPP_ALLOWED_USERS: '',
    WHATSAPP_GROUP_POLICY: 'disabled',
    WHATSAPP_GROUP_ALLOWED_USERS: '',
    WHATSAPP_FORWARD_OWNER_MESSAGES: 'false',
    WHATSAPP_SEND_READ_RECEIPTS: 'false',
    WHATSAPP_DEBUG: 'false',
    HERMES_WHATSAPP_BRIDGE_TOKEN: randomBytes(32).toString('hex')
  }
}

/** A free loopback port for one start. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port'))))
    })
  })
}

/** Calls `onLine` for each complete line. A longer line than the bound is dropped whole. */
export function lineReader(onLine: (line: string) => void, limit = MAX_LINE): (chunk: string) => void {
  let buffer = ''
  let skipping = false
  return (chunk) => {
    const parts = chunk.split('\n')
    for (const [index, part] of parts.entries()) {
      if (!skipping) buffer += part
      if (buffer.length > limit) {
        buffer = ''
        skipping = true
      }
      if (index === parts.length - 1) return
      if (!skipping) onLine(buffer)
      buffer = ''
      skipping = false
    }
  }
}

export interface BridgeHandlers {
  event(event: Record<string, unknown>): void
  /** The process ended on its own. `code` is null after a signal. */
  exit(code: number | null): void
}

export async function startBridge(
  options: { bridgeDir: string; sessionDir: string; mode: BridgeMode; killMs: number; mayStart: () => boolean },
  handlers: BridgeHandlers
) {
  const args = [join(options.bridgeDir, 'bridge.js'), '--session', options.sessionDir, '--mode', 'bot', '--pair-json']
  if (options.mode === 'pair') args.push('--pair-only')
  else args.push('--port', String(await freePort()))
  // Asked at the last moment before the child exists.
  if (!options.mayStart()) return undefined
  const child = spawn(process.execPath, args, {
    cwd: options.bridgeDir,
    env: bridgeEnv(),
    stdio: ['ignore', 'pipe', 'ignore']
  })
  // No process was created, as with EAGAIN or ENOMEM. That is no exit: it is thrown, like any failure before it.
  if (child.pid === undefined) {
    child.on('error', () => {})
    throw new Error('the bridge process was not created')
  }
  let stopping = false
  const read = lineReader((line) => {
    if (stopping) return
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      return
    }
    if (value && typeof value === 'object') handlers.event(value as Record<string, unknown>)
  })
  child.stdout.setEncoding('utf8').on('data', read)
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code) => {
      resolve()
      if (!stopping) handlers.exit(code)
    })
    // A failed signal is reported here. The listener keeps it from ending the runtime.
    child.on('error', () => {})
  })
  return {
    /** Asks the child to end, and forces it after `forceAfterMs`, or at once when nothing is left of that. */
    async stop(forceAfterMs = options.killMs): Promise<void> {
      stopping = true
      child.kill(forceAfterMs > 0 ? 'SIGTERM' : 'SIGKILL')
      const forced = setTimeout(() => child.kill('SIGKILL'), forceAfterMs)
      await closed
      clearTimeout(forced)
    }
  }
}

export type Bridge = NonNullable<Awaited<ReturnType<typeof startBridge>>>

export interface DrawnCode {
  size: number
  modules: string
}

/** Draws a pairing payload with the bundle's own MIT-licensed encoder, so the payload never leaves the runtime. */
export function drawCode(bridgeDir: string, payload: string): DrawnCode {
  const load = createRequire(join(bridgeDir, 'bridge.js'))
  const QRCode = load('qrcode-terminal/vendor/QRCode')
  const level = load('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel')
  const code = new QRCode(-1, level.L)
  code.addData(payload)
  code.make()
  const size: number = code.getModuleCount()
  let modules = ''
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) modules += code.isDark(row, col) ? '1' : '0'
  return { size, modules }
}
