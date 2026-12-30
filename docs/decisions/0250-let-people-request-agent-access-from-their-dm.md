# ADR-0250: Let People Request Agent Access From Their DM

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0227](0227-reach-existing-agent-sessions-through-mcp.md)

## Decision

Anyone with an active DM can send `/dev` to ask for coding agent access. The owner approves, declines or blocks the
[request](../trd/agents.md#access-requests) in the dashboard. A request grants nothing. Approval is the only way the
dashboard gives access, and it sends the person one DM.

## Rationale

Access started only in the dashboard. A person without it sent `/dev` to the character as ordinary chat, so they
learned nothing and the owner never knew. The dashboard listed every DM contact with an Allow button instead, which
repeated the same action and hid who wanted it.

[Issue 609](https://github.com/TolongLabs/AIRA/issues/609) sends nothing on approval because that person has never
spoken with the bot. Here the person already chats with it and asked, so silence would leave them checking.

## Consequences

- The owner sends `/dev` and approves the request to get their own access.
- The adapter forwards a leading `/dev` from DMs where Agents is off. Fixed answers to a request can leave them too.
- An older adapter ignores the new `requests` list, so `/dev` stays ordinary chat there until the adapter is updated.

## Source

[Issue 626](https://github.com/TolongLabs/AIRA/issues/626).
