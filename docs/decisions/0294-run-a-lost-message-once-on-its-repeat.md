# ADR-0294: Run a Lost Message Once on Its Repeat

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

A managed chat admits a repeated message id again only while its message is unsettled, and marks nothing twice. For ten
minutes from its arrival, a command-shaped message left open is neither claimed nor read by another turn. A repeat
whose lost turn had committed a change, by a direct command, a skill-style command or an implicit call, is answered by
code from the receipts, with no model call.

## Rationale

The admission mark is written before the turn, so a crash left the repeat refused and the message lost. A later turn
could claim a crashed `/help`, never run it and mark it answered
([#732](https://github.com/TolongLabs/AIRA/issues/732)). Once that message could be repeated, a model asked again could
set a second reminder. The receipt is written in the transaction of the change, so it is the proof of what happened.
The rules are in [Repeat Requests](../trd/reliability.md#repeat-requests).

Rejected:

- **Write the mark in the transaction that opens the turn:** admission must write it before anything else.
- **A new column for the state of a mark, or a link from a receipt to its message:** each needs a migration. The
  inbound row and the turn already say it.
- **Replay each command's stored call:** a model picks new arguments and call ids, so only direct commands match.

## Consequences

- A repeat says what was done and does not finish the rest of the request. The member asks again.
- A command-shaped message that a crash left is not answered unless it is repeated. After ten minutes a newer turn
  reads it, as any stored message.
- The managed runtime asks for a turn once. A lost managed message is answered only if WhatsApp or the bridge delivers
  it again.

## Source

[#732](https://github.com/TolongLabs/AIRA/issues/732).
