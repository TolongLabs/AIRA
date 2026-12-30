/* The result of one bulk action over the selected rows. No React, so a test can run it. */

/** Thrown by a row's action when the write may or may not have happened. */
export class Unconfirmed extends Error {}

export interface RowFailure {
  key: string
  message: string
}

function failureMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message) return reason.message
  if (typeof reason === 'string' && reason) return reason
  return 'Unknown error'
}

export async function runRows(keys: string[], run: (key: string) => Promise<void>) {
  const succeeded = new Set<string>()
  const failures: RowFailure[] = []
  const unconfirmed: RowFailure[] = []
  for (const key of keys) {
    try {
      await run(key)
      succeeded.add(key)
    } catch (reason) {
      ;(reason instanceof Unconfirmed ? unconfirmed : failures).push({ key, message: failureMessage(reason) })
    }
  }
  return { succeeded, failures, unconfirmed }
}

export function bulkSummary(label: string, succeeded: number, failed: number, unconfirmed: number) {
  const counts = [`${succeeded} succeeded`]
  if (failed) counts.push(`${failed} failed`)
  if (unconfirmed) counts.push(`${unconfirmed} not confirmed`)
  return `${label}: ${counts.join(', ')}${counts.length > 1 ? ' and kept selected for review.' : '.'}`
}
