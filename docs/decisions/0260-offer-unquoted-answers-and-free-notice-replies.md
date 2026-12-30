# ADR-0260: Offer Unquoted Answers and Free Replies to Notices

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0227](0227-reach-existing-agent-sessions-through-mcp.md)

## Decision

A short unquoted DM can answer a coding agent's question, but only after the owner confirms it. AIRA offers this
[once per question](../trd/agents.md#commands), and only when one question is waiting. A reply to a command answer or a
notice is [ordinary chat](../trd/agents.md#gateway), without the quoted text.

## Rationale

In the first live test, the owner typed an answer without WhatsApp Reply. The character answered it and the agent kept
waiting. Sending the text straight to the agent would leak ordinary chat, so a confirmation stays between them.

A reply to a command answer got a preset refusal. There is no session behind such a message, so the refusal helped
nobody. The quoted text stays out because a list can name private sessions and machines.

## Consequences

- One casual message per question can get a confirmation instead of a reply from the character.
- The character does not see which notice a person replied to.
- The host needs the new gateway file for replies to notices. Unquoted answers work with the old one.

## Source

- [Issue 643](https://github.com/TolongLabs/AIRA/issues/643)
- [Issue 644](https://github.com/TolongLabs/AIRA/issues/644)
