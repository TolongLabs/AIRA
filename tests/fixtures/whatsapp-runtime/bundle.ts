import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadBundleRegistry } from '../../../src/whatsapp/protocol.js'
import { treeId } from '../../../src/whatsapp-runtime/files.js'
import { tmpDir } from '../../support/tmp.js'

const FIXTURES = 'tests/fixtures/whatsapp-runtime'

const ANCHOR = '      if (!msg.message) continue;\n'
const LINE = '      globalThis.airaGate(type, msg, sock.user, sock.authState);\n'

/** A copy of the real gate whose registry reviews the stand-in bridge instead of the pinned one. */
export function fakeGate(source: string) {
  const dir = tmpDir('aira-wa-gate-')
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  cpSync('src/whatsapp-runtime/gate/aira-gate.mjs', join(dir, 'aira-gate.mjs'))
  writeFileSync(
    join(dir, 'registry.json'),
    JSON.stringify({
      schemaVersion: 1,
      source: sha(source),
      result: sha(source.replace(ANCHOR, LINE + ANCHOR)),
      module: sha(readFileSync(join(dir, 'aira-gate.mjs'), 'utf8'))
    })
  )
  return join(dir, 'aira-gate.mjs')
}

/** A bundle directory around the fake bridge and the fake code encoder, with its registry and tree id. */
export function fakeBundle() {
  const dir = tmpDir('aira-wa-bundle-')
  cpSync(join(FIXTURES, 'fake-bridge.mjs'), join(dir, 'bridge.js'))
  cpSync(join(FIXTURES, 'creds.mjs'), join(dir, 'creds.mjs'))
  cpSync(join(FIXTURES, 'number-records.mjs'), join(dir, 'number-records.mjs'))
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n')
  const qrcode = join(dir, 'node_modules', 'qrcode-terminal', 'vendor', 'QRCode')
  mkdirSync(qrcode, { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'qrcode-terminal', 'package.json'), '{}\n')
  cpSync(join(FIXTURES, 'fake-qrcode.cjs'), join(qrcode, 'index.js'))
  writeFileSync(join(qrcode, 'QRErrorCorrectLevel.js'), 'module.exports = { L: 1 }\n')
  const hash = (name: string) =>
    createHash('sha256')
      .update(readFileSync(join(dir, name)))
      .digest('hex')
  const registry = {
    id: loadBundleRegistry().id,
    files: { 'bridge.js': hash('bridge.js'), 'package.json': hash('package.json') }
  }
  return { dir, registry, tree: treeId(dir), gate: fakeGate(readFileSync(join(dir, 'bridge.js'), 'utf8')) }
}
