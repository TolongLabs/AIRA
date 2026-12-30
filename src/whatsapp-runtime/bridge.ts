import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ToGate } from '../access/gate-protocol.js'

// The pinned bridge as a child process. Its output names chats, so no part of it is ever written anywhere.

const MAX_LINE = 64 * 1024
/** The bridge gives up on one send after 60 seconds and splits a long reply into several. */
const SEND_TIMEOUT_MS = 180_000
const LOOKUP_TIMEOUT_MS = 10_000

export interface GroupInfo {
  name: string
  /** Participant addresses, by phone or LID as the group addresses its members. */
  members: string[]
}

/** The gate that a `run` bridge is loaded with. A pairing bridge has none. */
export const GATE_PATH = fileURLToPath(new URL('./gate/aira-gate.mjs', import.meta.url))

export type BridgeMode = 'pair' | 'run'
/** `unknown`: the message may have left. It is never sent again. */
export type SendOutcome = 'confirmed' | 'failed' | 'unknown'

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
  /** A message from the gate, unchecked. */
  message?(value: unknown): void
  /** The process ended on its own. `code` is null after a signal. */
  exit(code: number | null): void
}

export async function startBridge(
  options: {
    bridgeDir: string
    sessionDir: string
    mode: BridgeMode
    killMs: number
    mayStart: () => boolean
    gate?: string
  },
  handlers: BridgeHandlers
) {
  const args = [join(options.bridgeDir, 'bridge.js'), '--session', options.sessionDir, '--mode', 'bot', '--pair-json']
  const port = options.mode === 'pair' ? undefined : await freePort()
  if (port === undefined) args.push('--pair-only')
  else args.push('--port', String(port))
  // The gate comes first: without it the process ends before the bridge runs.
  if (port !== undefined) args.unshift('--import', pathToFileURL(options.gate ?? GATE_PATH).href)
  // Asked at the last moment before the child exists.
  if (!options.mayStart()) return undefined
  const env = bridgeEnv()
  const child = spawn(process.execPath, args, {
    cwd: options.bridgeDir,
    env,
    stdio: port === undefined ? ['ignore', 'pipe', 'ignore'] : ['ignore', 'pipe', 'ignore', 'ipc']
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
  child.stdout!.setEncoding('utf8').on('data', read)
  child.on('message', (value) => {
    if (!stopping) handlers.message?.(value)
  })
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code) => {
      resolve()
      if (!stopping) handlers.exit(code)
    })
    // A failed signal is reported here. The listener keeps it from ending the runtime.
    child.on('error', () => {})
  })
  return {
    post(message: ToGate): void {
      // The callback keeps a closed channel from becoming an 'error' event.
      if (child.connected) child.send(message, () => {})
    },
    /** One attempt on the bridge's own `/send`, with this start's private token. */
    async send(chat: string, text: string): Promise<SendOutcome> {
      if (stopping || port === undefined) return 'failed'
      try {
        const response = await fetch(`http://127.0.0.1:${port}/send`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: 'Bearer ' + env['HERMES_WHATSAPP_BRIDGE_TOKEN'],
            'content-type': 'application/json'
          },
          body: JSON.stringify({ chatId: chat, message: text }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
        })
        const answer = (await response.json()) as { success?: unknown }
        if (response.ok && answer.success === true) return 'confirmed'
        // Refused before anything was handed to WhatsApp. Any other answer proves nothing either way.
        return [400, 401, 503].includes(response.status) ? 'failed' : 'unknown'
      } catch {
        return 'unknown'
      }
    },
    /** The bridge's own metadata of a group, or undefined. A failed lookup lists no participant. */
    async group(address: string): Promise<GroupInfo | undefined> {
      if (stopping || port === undefined) return undefined
      try {
        const response = await fetch(`http://127.0.0.1:${port}/chat/${encodeURIComponent(address)}`, {
          redirect: 'error',
          headers: { authorization: 'Bearer ' + env['HERMES_WHATSAPP_BRIDGE_TOKEN'] },
          signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
        })
        const { name, participants } = (await response.json()) as { name?: unknown; participants?: unknown }
        if (!response.ok || !Array.isArray(participants)) return undefined
        const members = participants.filter((each): each is string => typeof each === 'string')
        return { name: typeof name === 'string' ? name : '', members }
      } catch {
        return undefined
      }
    },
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

type Started = NonNullable<Awaited<ReturnType<typeof startBridge>>>
/** A simulated bridge may stand in without the gate's channel and the send route. */
export type Bridge = Pick<Started, 'stop'> & Partial<Pick<Started, 'post' | 'send' | 'group'>>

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
