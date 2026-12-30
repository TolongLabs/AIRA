import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Pack } from './loader.js'

/** The opaque revision an activation previews: the pack's source and every byte the loader reads for it
 *  (docs/trd/site.md#activation-with-a-character). Undefined when any of them cannot be read. */
export function activationRevision(pack: Pack): string | undefined {
  const stickers = [...new Set([...pack.moods.values()].flatMap((mood) => mood.stickers))].sort()
  const files = ['card.yml', 'moods.yml', 'lines.yml', ...stickers.map((file) => join('stickers', file))]
  const hash = createHash('sha256').update(JSON.stringify([pack.source, pack.id]))
  try {
    for (const file of files) {
      const bytes = readFileSync(join(pack.dir, file))
      hash.update(JSON.stringify([file, bytes.length])).update(bytes)
    }
  } catch {
    return undefined
  }
  return hash.digest('hex')
}
