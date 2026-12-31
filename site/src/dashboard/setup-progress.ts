import type { CoreChat, SetupProgress, StandaloneConfiguration } from '../lib/core.js'

/** The finished steps in order (docs/trd/site.md#setup-progress). Confirmation is the last one. */
export function setupSteps({ state, completedBy, milestones }: SetupProgress) {
  return [
    { label: 'Reply Model', done: milestones.model, path: 'system/settings', link: 'Host Settings' },
    { label: 'WhatsApp Route', done: milestones.whatsapp, path: 'system/health', link: 'Service Health' },
    { label: 'Chat with a Character', done: milestones.chat, path: 'chats', link: 'Chats' },
    { label: 'First Reply', done: milestones.reply !== 'none', path: 'chats', link: 'Chats' },
    // Nobody confirmed anything on an installation that was already replying: the step has no status to claim.
    completedBy === 'existing'
      ? { label: 'Setup Skipped Because AIRA Was Already in Use', done: null, path: null, link: null }
      : { label: 'Reply Received', done: state === 'complete', path: null, link: null }
  ]
}

/** What the health and chat reads add to the milestones, where they have answered. */
export interface SetupFacts {
  chats?: CoreChat[]
  configuration?: StandaloneConfiguration
}

/** Enabled chats of which every one has an empty sender list. */
function admitsNobody(chats: CoreChat[] = []): boolean {
  const enabled = chats.filter((chat) => chat.status === 'active')
  const nobody = (senders: unknown) => Array.isArray(senders) && senders.length === 0
  return enabled.length > 0 && enabled.every((chat) => nobody(chat.settings?.['allowedSenders']?.value))
}

export function setupAction(progress: SetupProgress, noChats = false, facts: SetupFacts = {}): string {
  switch (progress.next) {
    case 'model':
      if (facts.configuration === 'pending_activation') return 'Apply the Saved Model Setup'
      // Stored and complete, yet nothing runs: the files were repaired after the start.
      if (facts.configuration === 'configured') return 'Restart AIRA to Load the Repaired Model Setup'
      return 'Configure the Main Model'
    case 'whatsapp':
      return 'Connect WhatsApp'
    case 'chat':
      // There is no list to enable from until a first message creates the chat.
      return noChats ? 'Message the Bot First, Then Enable the Chat with a Character' : 'Enable a Chat with a Character'
    case 'reply':
      return admitsNobody(facts.chats) ? 'Allow a Sender in an Enabled Chat' : 'Send a Message in the Enabled Chat'
    case 'confirm':
      return progress.milestones.reply === 'sent'
        ? 'Check That the Sent Reply Arrived on WhatsApp'
        : 'Check That the Generated Reply Arrived on WhatsApp'
    default:
      return 'Setup Is Complete'
  }
}
