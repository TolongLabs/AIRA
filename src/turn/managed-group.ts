import { isManagedRoute } from '../access/route-id.js'
import type { Chat } from '../settings/chats.js'
import type { Resolved } from '../settings/settings.js'

// What a turn of a managed group never does, whatever its chat's settings say
// (docs/trd/access-requests.md#turns-and-delivery). The managed route already offers no reminder, autofetch,
// reaction or group context. Media is switched off here, because a shared link would otherwise download it.

export const isManagedGroup = (chat: Pick<Chat, 'type'>, routeId: string | undefined): boolean =>
  chat.type === 'group' && routeId !== undefined && isManagedRoute(routeId)

export function managedSettings(
  settings: Record<string, Resolved>,
  chat: Pick<Chat, 'type'>,
  routeId: string | undefined
): Record<string, Resolved> {
  if (!isManagedGroup(chat, routeId)) return settings
  return { ...settings, 'features.media': { ...settings['features.media']!, value: false } }
}
