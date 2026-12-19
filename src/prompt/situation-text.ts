// Situation guidance text (docs/trd/prompt-engine.md#situations). Loaded once per situation and cached, so the
// lookup text in the tool rules stays byte-identical every turn and the prompt cache holds.
import { readFileSync } from 'node:fs'
import type { Situation } from './situation.js'

const cache = new Map<Situation, string>()

export function loadSituationText(situation: Situation): string | undefined {
  if (situation === 'chat') return undefined
  const cached = cache.get(situation)
  if (cached !== undefined) return cached
  const text = readFileSync(`prompts/situations/${situation}.md`, 'utf8').trim()
  cache.set(situation, text)
  return text
}
