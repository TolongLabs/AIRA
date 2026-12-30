import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadBundleRegistry } from '../../../src/whatsapp/protocol.js'
import { treeId } from '../../../src/whatsapp-runtime/files.js'
import { tmpDir } from '../../support/tmp.js'

const FIXTURES = 'tests/fixtures/whatsapp-runtime'

/** A bundle directory around the fake bridge and the fake code encoder, with its registry and tree id. */
export function fakeBundle() {
  const dir = tmpDir('aira-wa-bundle-')
  cpSync(join(FIXTURES, 'fake-bridge.mjs'), join(dir, 'bridge.js'))
  cpSync(join(FIXTURES, 'creds.mjs'), join(dir, 'creds.mjs'))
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
  return { dir, registry, tree: treeId(dir) }
}
