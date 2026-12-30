import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'

// The live case sets (docs/trd/harness.md#live-checks). The runner and the release cut check read them the same way.

export interface LiveCase {
  prompt: string
  expect?: { tools?: string[]; noTools?: boolean }
}

export interface LiveSet {
  name: string
  description: string
  cases: LiveCase[]
}

const nonEmpty = z.string().refine((s) => s.trim().length > 0, 'must be non-empty')

const caseSchema = z.strictObject({
  prompt: nonEmpty,
  expect: z
    .strictObject({
      tools: z.array(nonEmpty).min(1).optional(),
      noTools: z.literal(true).optional()
    })
    .refine((e) => !(e.tools && e.noTools), 'expect takes tools or noTools, not both')
    .optional()
})

/** A changed prompt or expectation is another case. */
export const caseId = ({ prompt, expect }: LiveCase) =>
  createHash('sha256')
    .update(JSON.stringify([prompt, expect?.tools ?? null, expect?.noTools ?? false]))
    .digest('hex')
    .slice(0, 16)

const setSchema = z.strictObject({
  name: z.string().trim().min(1),
  description: z.string(),
  cases: z
    .array(caseSchema)
    .min(1)
    .max(50)
    .refine((cases) => new Set(cases.map(caseId)).size === cases.length, 'two cases are equal')
})

export function parseLiveSet(source: string, path: string): LiveSet {
  let raw: unknown
  try {
    raw = parse(source)
  } catch (cause) {
    throw new Error(`live set ${path} is not valid YAML: ${(cause as Error).message}`)
  }
  const result = setSchema.safeParse(raw)
  if (!result.success) {
    const lines = result.error.issues.map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    throw new Error(`live set ${path} is invalid:\n${lines.join('\n')}`)
  }
  return result.data as LiveSet
}

export function loadLiveSet(path: string): LiveSet {
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (cause) {
    throw new Error(`cannot read live set ${path}: ${(cause as Error).message}`)
  }
  return parseLiveSet(source, path)
}
