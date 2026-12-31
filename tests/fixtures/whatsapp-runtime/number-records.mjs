// The key store of a stand-in bridge: the pinned library's files `lid-mapping-<id>.json` in the session directory,
// read as its own store reads them. A missing or broken file is null.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const numberRecords = (session) => ({
  get: async (type, ids) =>
    Object.fromEntries(
      ids.map((id) => {
        try {
          return [id, JSON.parse(readFileSync(join(session, `${type}-${id}.json`), 'utf8'))]
        } catch {
          return [id, null]
        }
      })
    )
})
