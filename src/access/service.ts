import { createActivation } from './activation.js'
import { createAdmission } from './admission.js'
import { type AccessOptions, createContext } from './context.js'
import { createDecisions } from './decisions.js'
import { createRequestStore } from './store.js'

export type { AccessBinding, AccessOptions, AccessRuntime, LoadAnswer, PreparedGrant } from './context.js'

/** The core's authority over managed WhatsApp chats (docs/trd/access-requests.md). */
export function createAccess(options: AccessOptions) {
  const context = createContext(options)
  const activation = createActivation(context)
  activation.recover()
  return {
    ...createRequestStore(context),
    ...createDecisions(context),
    ...createAdmission(context),
    approve: activation.approve,
    /** False while the key or the tables cannot be read: every managed chat is closed then. */
    available: () => context.key() !== undefined
  }
}

export type Access = ReturnType<typeof createAccess>
