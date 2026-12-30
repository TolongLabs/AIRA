import { isAbsolute } from 'node:path'
import { readPrivateText } from '../config/private-store.js'
import { loadBundleRegistry } from '../whatsapp/protocol.js'
import { createLinkClient } from './client.js'
import { createRuntime } from './runtime.js'

// The managed WhatsApp runtime's entry point (docs/trd/whatsapp-runtime.md). It takes no arguments.

function log(event: string, reason?: string): void {
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), event, ...(reason ? { reason } : {}) }) + '\n')
}

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error('missing ' + name)
  return value
}

function directory(name: string): string {
  const value = required(name)
  if (!isAbsolute(value)) throw new Error('relative ' + name)
  return value
}

try {
  // The bridge inherits this, so its session files are private.
  process.umask(0o077)
  const stored = readPrivateText(required('AIRA_LINK_TOKEN_FILE'), 65)
  if (!stored || !/^[0-9a-f]{64}\n$/.test(stored)) throw new Error('invalid link credential')
  const token = stored.slice(0, 64)
  const treeId = required('AIRA_TREE_ID')
  if (!/^[0-9a-f]{64}$/.test(treeId)) throw new Error('invalid tree id')
  const runtime = createRuntime({
    client: createLinkClient(required('AIRA_LINK_URL'), token),
    bridgeDir: directory('AIRA_BRIDGE_DIR'),
    sessionDir: directory('AIRA_SESSION_DIR'),
    bundleId: required('AIRA_BUNDLE_ID'),
    buildSha: process.env['AIRA_BUILD_SHA'] ?? 'unknown',
    registry: loadBundleRegistry(),
    treeId,
    log
  })
  for (const signal of ['SIGTERM', 'SIGINT'] as const)
    process.once(signal, () => void runtime.stop().then(() => process.exit(0)))
  runtime.start()
  log('runtime.started')
} catch {
  // A message can quote a path or a value, so none is written.
  log('runtime.configuration_invalid')
  process.exitCode = 1
}
