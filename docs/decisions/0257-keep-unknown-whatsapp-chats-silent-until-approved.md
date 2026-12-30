# ADR-0257: Keep Unknown WhatsApp Chats Silent Until Approved

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0256](0256-run-only-the-pinned-bridge-for-whatsapp-pairing.md)

## Decision

On the managed runtime an unknown sender gets no answer and becomes one private
[access request](../trd/access-requests.md). Only the owner's approval in the dashboard opens the chat, and only for
messages that arrive after it. The bridge stays closed to every chat. A small AIRA gate inside the bridge process, added
in memory and checked by hash, passes approved text to the core. The core checks the approval again before each turn and
each send.

## Rationale

A linked account can be reached by anyone who has its number. A code or a refusal would tell a stranger that a bot
answers there. Text sent before the approval was not meant for AIRA, so it is stored nowhere and never answered. Two
independent checks mean that a fault in one of them loses a message instead of answering a stranger.

## Consequences

- Approval sends nothing. The owner asks the person to write again.
- A message within about two seconds after the approval gets no answer.
- After a restart of the bridge an approval can fail until WhatsApp delivers a new message. The page says so.
- A blocked person stays blocked when the owner links another account.

## Source

[Issue 609](https://github.com/TolongLabs/AIRA/issues/609).
