// Copies the files the compiler does not emit into dist/, so the built service finds them beside its code.
// Another output folder may be named: the upgrade rehearsal builds outside the checkout.
import { cpSync } from 'node:fs'

const out = process.argv[2] ?? 'dist'
cpSync('src/storage/migrations', `${out}/src/storage/migrations`, { recursive: true })
cpSync('site/public/dashboard/fonts', `${out}/site/public/dashboard/fonts`, { recursive: true })
// The host tree's helpers run beside the compiled installer (scripts/updater/host-ops.ts and ops.ts).
for (const name of ['offline-snapshot.py', 'open-work.py', 'limit.py', 'self-test.json'])
  cpSync(`scripts/updater/${name}`, `${out}/scripts/updater/${name}`)
cpSync('src/whatsapp-runtime/bundle.json', `${out}/src/whatsapp-runtime/bundle.json`)
cpSync('src/whatsapp-runtime/gate', `${out}/src/whatsapp-runtime/gate`, { recursive: true })
