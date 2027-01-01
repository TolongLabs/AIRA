// Assembles the tree that the release image carries in /app/host/ (docs/trd/deployment.md#release-image-payload).
// It runs in the image build after `bun run build`. A missing file fails the build.
//
//   node scripts/host-tree.mjs <output folder>
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const out = process.argv[2]
if (!out) throw new Error('usage: node scripts/host-tree.mjs <output folder>')

function copy(from, to = from) {
  mkdirSync(dirname(join(out, to)), { recursive: true })
  cpSync(from, join(out, to), { recursive: true })
}

// The compiled installer, guard and helpers. The release check (find.js) stays in the image, with its packages.
copy('dist/scripts/deploy-host.js', 'scripts/deploy-host.js')
for (const name of readdirSync('scripts/updater')) {
  if (name === 'find.ts' || name === 'self-test.json') continue
  const built = name.replace(/\.ts$/, '.js')
  copy(`dist/scripts/updater/${built}`, `scripts/updater/${built}`)
}
for (const name of ['yaml', 'zod']) copy(`node_modules/${name}`)
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
writeFileSync(join(out, 'package.json'), `${JSON.stringify({ type: 'module', version })}\n`)

// The host CLI, and what its launcher installs (deploy/cli/launcher.py).
copy('aira')
copy('config.yml')
for (const name of ['compose.yml', 'standalone.compose.yml', 'whatsapp.compose.yml', 'host', 'agents'])
  copy(`deploy/${name}`)
for (const name of readdirSync('deploy/cli')) if (name.endsWith('.py')) copy(`deploy/cli/${name}`)
const GATEWAY = [
  'aira_agents',
  'legacy_photo',
  'patches',
  'standalone_adapter',
  'standalone_agents_adapter',
  'standalone_agents_patch',
  'standalone_document_adapter',
  'standalone_media_adapter',
  'standalone_patch',
  'standalone_photo_adapter',
  'standalone_photo_patch',
  'standalone_scheduler_adapter',
  'standalone_scheduler_patch',
  'standalone_typed_adapter'
]
for (const name of GATEWAY) copy(`deploy/gateway/${name}.py`)

execFileSync('bun', [
  'build',
  'scripts/dashboard-settings-host.ts',
  '--target=node',
  '--format=esm',
  `--outfile=${join(out, 'dashboard-settings.mjs')}`
])
