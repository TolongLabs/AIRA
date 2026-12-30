import { plainHash } from './keys.js'

// The route of a managed chat's turns and deliveries (docs/trd/access-requests.md#turns-and-delivery). It is derived
// from the binding, so an unlink or another account ends every claim. Its form is no UUID, so no v2 request names it.

const PREFIX = 'wa-'

export const isManagedRoute = (routeId: string): boolean => routeId.startsWith(PREFIX)

export function managedRouteId(binding: { installationId: string; account: string; generation: number }): string {
  return PREFIX + plainHash([binding.installationId, binding.account, binding.generation]).slice(0, 32)
}
