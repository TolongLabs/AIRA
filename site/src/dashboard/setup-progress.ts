import type { SetupProgress } from '../lib/core.js'

/** The finished steps in order (docs/trd/site.md#setup-progress). Confirmation is the last one. */
export function setupSteps({ state, completedBy, milestones }: SetupProgress) {
  return [
    { label: 'Reply Model', done: milestones.model, path: 'system/settings', link: 'System Settings' },
    { label: 'WhatsApp Route', done: milestones.whatsapp, path: 'system/health', link: 'Service Health' },
    { label: 'Chat with a Character', done: milestones.chat, path: 'chats', link: 'Chats' },
    { label: 'First Reply', done: milestones.reply !== 'none', path: 'chats', link: 'Chats' },
    // Nobody confirmed anything on an installation that was already replying: the step has no status to claim.
    completedBy === 'existing'
      ? { label: 'Setup Skipped Because AIRA Was Already in Use', done: null, path: null, link: null }
      : { label: 'Reply Received', done: state === 'complete', path: null, link: null }
  ]
}

/** What a failed confirmation may still say. `counts`: its credential is the current one. `latest`: nothing newer was
 *  read since it was sent, so its reason still describes what the page shows. */
export function confirmFailure(
  { counts, latest }: { counts: boolean; latest: boolean },
  completed: boolean,
  reason: string
): string | undefined {
  if (!counts || completed) return undefined
  return latest ? reason : 'That confirmation may not have been recorded. Check the setup steps.'
}

export function setupAction(progress: SetupProgress, noChats = false): string {
  switch (progress.next) {
    case 'model':
      return 'Configure the Main Model'
    case 'whatsapp':
      return 'Attach the Hermes Profile to Connect WhatsApp'
    case 'chat':
      // There is no list to enable from until a first message creates the chat.
      return noChats ? 'Message the Bot First, Then Enable the Chat with a Character' : 'Enable a Chat with a Character'
    case 'reply':
      return 'Send a Message in the Enabled Chat'
    case 'confirm':
      return progress.milestones.reply === 'sent'
        ? 'Check That the Sent Reply Arrived on WhatsApp'
        : 'Check That the Generated Reply Arrived on WhatsApp'
    default:
      return 'Setup Is Complete'
  }
}
