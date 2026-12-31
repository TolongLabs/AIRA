// Tells AIRA which sessions ended when OpenCode exits (docs/trd/agents.md#opencode-plugin). Prints nothing, never fails.
// Set this to your AIRA's https address, without /mcp.
const address = 'https://aira.example.invalid'

export const AiraPlugin = async () => {
  const ids = new Set()
  // A subagent's session never checks in, and each leave counts against the server's limit.
  const children = new Set()
  // The characters and length check_in accepts.
  const note = (id) => {
    if (typeof id === 'string' && !children.has(id) && /^[A-Za-z0-9._:-]{8,128}$/.test(id)) ids.add(id)
  }
  return {
    event: async ({ event }) => {
      if (event.type !== 'session.created') return
      const info = event.properties?.info
      if (info?.parentID) children.add(info.id)
      note(info?.id)
    },
    'shell.env': async ({ sessionID }, output) => {
      if (!sessionID) return
      output.env.OPENCODE_SESSION_ID = sessionID
      // A resumed session raises no session.created.
      note(sessionID)
    },
    dispose: async () => {
      // Only a bare https origin, as agents.publicUrl is.
      if (!/^https:\/\/[A-Za-z0-9._:-]+\/?$/.test(address)) return
      const signal = AbortSignal.timeout(1000)
      await Promise.allSettled(
        Array.from(ids, (id) =>
          fetch(address.replace(/\/$/, '') + '/sessions/leave', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ client_session_id: id }),
            redirect: 'manual',
            signal
          })
        )
      )
    }
  }
}
