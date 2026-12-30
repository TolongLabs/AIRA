# ADR-0258: Answer Approved Groups Only When Mentioned

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0257](0257-keep-unknown-whatsapp-chats-silent-until-approved.md)

## Decision

Being added to a group creates an [access request](../trd/access-requests.md#group-requests) and says nothing there. In
an approved group AIRA answers only a message that really mentions its account. The approval ends when AIRA leaves the
group or its membership cannot be proven. Approving a group approves nobody's private chat.

## Rationale

A group holds people who never agreed to talk to a bot. The mention list of a message shows that somebody asked for
AIRA; the text alone does not. Everything else is dropped before it is read or stored.

## Consequences

- AIRA has no context from the group's other messages.
- Being added again needs a new approval.

## Source

[Issue 610](https://github.com/TolongLabs/AIRA/issues/610).
