import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../support/tmp.js'

// The gate patches bridge.js in memory while Node loads it (docs/trd/access-requests.md#bridge-gate).

const GATE_DIR = 'src/whatsapp-runtime/gate'
const ANCHOR = '      if (!msg.message) continue;\n'
const LINE = '      globalThis.airaGate(type, msg, sock.user, sock.authState);\n'
const sha = (value: string) => createHash('sha256').update(value).digest('hex')

/** A stand-in entry with the one anchor. It prints whether the inserted line ran. */
const entry = (anchors = 1) =>
  `import './helper.mjs'
let called = false
globalThis.airaGate = () => (called = true)
const sock = {}
const type = 'notify'
for (const msg of [{ message: 1 }]) {
      if (!msg.message) continue;
}
${'for (const msg of []) {\n      if (!msg.message) continue;\n}\n'.repeat(anchors - 1)}console.log('ran', called)
`

function run(source: string, registry?: { source: string; result: string }) {
  const dir = tmpDir('aira-gate-load-')
  cpSync(join(GATE_DIR, 'aira-gate.mjs'), join(dir, 'aira-gate.mjs'))
  if (registry) writeFileSync(join(dir, 'registry.json'), JSON.stringify({ schemaVersion: 1, ...registry }))
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n')
  // An imported file with the same anchor is left alone: only the entry is patched.
  writeFileSync(join(dir, 'helper.mjs'), 'for (const msg of []) {\n      if (!msg.message) continue;\n}\n')
  writeFileSync(join(dir, 'bridge.js'), source)
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(join(dir, 'aira-gate.mjs')).href, join(dir, 'bridge.js')],
    { encoding: 'utf8' }
  )
  return { status: result.status, stdout: result.stdout, dir }
}

const patched = (source: string) => source.replace(ANCHOR, LINE + ANCHOR)
const right = { source: sha(entry()), result: sha(patched(entry())) }

describe('gate loading', () => {
  it('inserts the line in memory and leaves the file as it was', () => {
    const result = run(entry(), right)
    expect(result.stdout).toBe('ran true\n')
    expect(result.status).toBe(0)
    expect(readFileSync(join(result.dir, 'bridge.js'), 'utf8')).toBe(entry())
  })

  it.each([
    ['other source bytes', entry() + '\n', right],
    ['another result', entry(), { ...right, result: 'a'.repeat(64) }],
    ['two anchors', entry(2), { source: sha(entry(2)), result: sha(patched(entry(2))) }],
    ['no anchor', "console.log('ran')\n", { source: sha("console.log('ran')\n"), result: right.result }],
    ['no registry', entry(), undefined]
  ])('ends before the entry runs with %s', (_name, source, registry) => {
    const result = run(source, registry)
    expect(result.stdout).toBe('')
    expect(result.status).not.toBe(0)
  })

  it('ends before the entry runs without the module', () => {
    const dir = tmpDir('aira-gate-load-')
    writeFileSync(join(dir, 'bridge.js'), "console.log('ran')\n")
    rmSync(join(dir, 'aira-gate.mjs'), { force: true })
    const result = spawnSync(process.execPath, [
      '--import',
      pathToFileURL(join(dir, 'aira-gate.mjs')).href,
      join(dir, 'bridge.js')
    ])
    expect(result.status).not.toBe(0)
    expect(String(result.stdout)).toBe('')
  })

  it('pins the reviewed bridge of the bundle registry', () => {
    const gate = JSON.parse(readFileSync(join(GATE_DIR, 'registry.json'), 'utf8'))
    const bundle = JSON.parse(readFileSync('src/whatsapp-runtime/bundle.json', 'utf8'))
    expect(gate.source).toBe(bundle.files.find((file: { path: string }) => file.path === 'bridge.js').sha256)
    expect(gate.result).toBe('5a2f1411062094946dd102172a4d561b3a51102128b57bd9af73173b665a4fdd')
    expect(gate.module).toBe(sha(readFileSync(join(GATE_DIR, 'aira-gate.mjs'), 'utf8')))
  })
})
