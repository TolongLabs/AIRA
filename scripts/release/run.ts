/** Entry of `.github/workflows/promote.yml`: `bun scripts/release/run.ts prepare|publish|finish`. */
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { realOps } from './ops.js'
import { createPromotion, serialize } from './promote.js'

const need = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

try {
  const phase = process.argv[2]
  const deadline = Number(need('DEADLINE')) * 1000
  if (!Number.isFinite(deadline)) throw new Error('DEADLINE is not a time')
  const inputs = { tag: need('TAG'), commit: need('COMMIT'), digest: need('DIGEST') }
  const promotion = createPromotion(realOps(deadline), inputs, deadline)
  const output = (line: string) => appendFileSync(need('GITHUB_OUTPUT'), `${line}\n`)
  const record = (name: string) => join(need('RUNNER_TEMP'), name)

  if (phase === 'prepare') {
    const { candidate, signed } = promotion.prepare()
    writeFileSync(record('candidate.json'), serialize(candidate))
    output(`digest=${candidate.digest}`)
    output(`signed=${signed}`)
  } else if (phase === 'publish') {
    const { ready, signed } = promotion.publish()
    writeFileSync(record('ready.json'), serialize(ready))
    output(`signed=${signed}`)
  } else if (phase === 'finish') {
    promotion.finish()
    console.log(`${inputs.tag} is published and every destination was read back.`)
  } else throw new Error('The phase must be prepare, publish or finish')
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`::error::${message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`)
  process.exit(1)
}
