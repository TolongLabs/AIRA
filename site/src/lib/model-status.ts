import type { ModelRoleStatus } from '../../../src/config/dashboard-types'

/* Pure wording for the Models tab status block (docs/trd/site.md#model-status).
 * The text always says the state, so colour in the stylesheet is never the
 * only signal. */

export type ModelCheckState = ModelRoleStatus['check']['state']

const labels: Record<ModelCheckState, string> = {
  ok: 'Working',
  auth_failed: 'Key rejected',
  unreachable: 'Not reachable',
  unsupported: 'Not checked'
}

export function modelStatusLabel(state: ModelCheckState): string {
  return labels[state]
}

export function formatUsd(amount: number): string {
  return 'US$' + amount.toFixed(2)
}

/** A short age such as "just now", "3 min ago" or "2 d ago" for an ISO time. */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return iso
  const seconds = Math.floor((now.getTime() - then) / 1000)
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return Math.floor(seconds / 60) + ' min ago'
  if (seconds < 86400) return Math.floor(seconds / 3600) + ' h ago'
  return Math.floor(seconds / 86400) + ' d ago'
}

export function formatCheckedAt(iso: string, now: Date = new Date()): string {
  return 'Checked ' + relativeTime(iso, now)
}

export function formatLastCall(lastCall: ModelRoleStatus['lastCall'], now: Date = new Date()): string {
  if (!lastCall) return 'No calls yet'
  const outcome = lastCall.ok
    ? 'OK'
    : 'failed' + (lastCall.failureKind ? ` (${failureWords(lastCall.failureKind)})` : '')
  return `Last call ${relativeTime(lastCall.at, now)}: ${outcome}`
}

/** A recorded failure kind in plain words: "auth" is a rejected key, other codes lose their underscores. */
export function failureWords(kind: string): string {
  return kind === 'auth' ? 'key rejected' : kind.replaceAll('_', ' ')
}

export function balanceLines(balance: NonNullable<ModelRoleStatus['balance']>): string[] {
  const lines = balance.remainingUsd === undefined ? [] : ['Balance ' + formatUsd(balance.remainingUsd)]
  if (balance.keyLimitRemainingUsd !== undefined) {
    lines.push(
      'Key limit ' +
        formatUsd(balance.keyLimitRemainingUsd) +
        ' left' +
        (balance.keyLimitReset ? `, resets ${balance.keyLimitReset}` : '')
    )
  }
  return lines
}
