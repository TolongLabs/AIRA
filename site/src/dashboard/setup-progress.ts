import type { SetupProgress } from '../lib/core'

/** The finished steps in order (docs/trd/site.md#setup-progress). Confirmation is the last one. */
export function setupSteps({ state, milestones }: SetupProgress) {
  return [
    { label: 'Reply Model', done: milestones.model, path: 'system/settings', link: 'System Settings' },
    { label: 'WhatsApp Route', done: milestones.whatsapp, path: 'system/health', link: 'Service Health' },
    { label: 'Chat with a Character', done: milestones.chat, path: 'chats', link: 'Chats' },
    { label: 'First Reply', done: milestones.reply !== 'none', path: 'chats', link: 'Chats' },
    { label: 'Reply Received', done: state === 'complete', path: null, link: null }
  ]
}

export function setupAction(progress: SetupProgress): string {
  switch (progress.next) {
    case 'model':
      return 'Configure the Main Model'
    case 'whatsapp':
      return 'Attach the Hermes Profile to Connect WhatsApp'
    case 'chat':
      return 'Enable a Chat with a Character'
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
