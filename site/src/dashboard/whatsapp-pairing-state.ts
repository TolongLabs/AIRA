import type { WhatsAppView } from '../lib/core.js'

// What the WhatsApp Connection pane shows for each runtime state (docs/trd/site.md#whatsapp-connection).

type State = WhatsAppView['state']
export type PairingAction = 'check' | 'show' | 'cancel' | 'confirm' | 'unlink' | 'new'

export const stateViews: Record<State, { heading: string; actions: PairingAction[] }> = {
  absent: { heading: 'Prepare the WhatsApp Runtime', actions: ['check'] },
  prepared: { heading: 'Link a Dedicated Account', actions: ['show'] },
  awaiting_scan: { heading: 'Scan This Code with the Bot Phone', actions: ['cancel'] },
  linked_unapproved: { heading: 'Is This the Bot’s Number?', actions: ['confirm', 'cancel'] },
  ready: { heading: 'Account Linked', actions: ['unlink'] },
  expired: { heading: 'The Code Expired', actions: ['new', 'check'] },
  failed: { heading: 'Linking Failed', actions: ['new', 'check'] },
  cancelled: { heading: 'Linking Was Cancelled', actions: ['new', 'check'] },
  unlinked: { heading: 'Account Unlinked', actions: ['new', 'check'] }
}

const reasonWords: Record<NonNullable<WhatsAppView['reason']>, string> = {
  interrupted: 'The core restarted during linking. Ask for a new code.',
  timeout: 'The code was not scanned in time. Ask for a new code.',
  owner_cancelled: 'You cancelled linking. No account was kept.',
  wrong_account: 'WhatsApp reported a different account. The runtime stopped.',
  logged_out: 'WhatsApp logged this account out. Link it again.',
  passkey_required: 'WhatsApp asked for a passkey. This account could not be linked.',
  runtime_lost: 'The WhatsApp runtime stopped reporting. Check it on the host.',
  bundle_mismatch: 'The runtime does not match this core. Run the prepare command on the host.',
  session_missing: 'The linked session is gone. Link the account again.',
  bridge_exited: 'The WhatsApp bridge stopped. Ask for a new code.'
}

const removeDevice = 'Remove the device under Linked devices on the phone.'

/** The reason in words for a state that ended. */
export function stateLine({ state, reason }: Pick<WhatsAppView, 'state' | 'reason'>): string {
  const words = reason ? reasonWords[reason] : 'The attempt ended. Ask for a new code.'
  if (state !== 'unlinked') return words
  return reason === 'owner_cancelled' ? `You unlinked the account. ${removeDevice}` : `${words} ${removeDevice}`
}

export interface Shown {
  seq: number
  generation: number
}

/** False for an older generation than the one shown, or an answer that a later request has overtaken. */
export function supersedes(shown: Shown | undefined, answer: Shown): boolean {
  return !shown || (answer.seq > shown.seq && answer.generation >= shown.generation)
}

/** A time is an ISO string or a number on the clock that `now` comes from. */
const at = (time: string | number) => (typeof time === 'string' ? Date.parse(time) : time)

export function codeExpired(expiresAt: string | number, now: number): boolean {
  return now >= at(expiresAt)
}

export function secondsLeft(expiresAt: string | number | null, now: number): number {
  return expiresAt === null ? 0 : Math.max(0, Math.ceil((at(expiresAt) - now) / 1000))
}

export function remainingText(seconds: number): string {
  const count = (value: number, unit: string) => `${value} ${unit}${value === 1 ? '' : 's'}`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (!minutes) return count(rest, 'second')
  return rest ? `${count(minutes, 'minute')} ${count(rest, 'second')}` : count(minutes, 'minute')
}

/** What the live region says: at the start, at 30 seconds and at the end. */
export function timeCue(before: number | undefined, seconds: number): string | undefined {
  if (seconds === 0) return before === 0 ? undefined : 'The time to scan has ended.'
  if (before === undefined || (before > 30 && seconds <= 30)) return `${remainingText(seconds)} left to scan.`
  return undefined
}

/** One square for each dark module of a `size` by `size` bit string. */
export function codePath(size: number, modules: string): string {
  if (modules.length !== size * size) return ''
  let path = ''
  for (let at = 0; at < modules.length; at++)
    if (modules[at] === '1') path += `M${at % size} ${Math.floor(at / size)}h1v1h-1z`
  return path
}
