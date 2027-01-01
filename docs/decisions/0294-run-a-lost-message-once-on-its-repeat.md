# ADR-0294: Run a Lost Message Once on Its Repeat

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

A managed chat admits a repeated message id again only while its message is unsettled, and marks nothing twice. A turn
never claims a member's command-shaped message other than its own. A direct command is keyed by chat and message id,
so its repeat replays a committed result.

## Rationale

The admission mark is written before the turn, so a crash left the repeat refused and the message lost. A later turn
could claim a crashed `/help`, never run it and mark it answered
([#732](https://github.com/TolongLabs/AIRA/issues/732)). The rules are in
[Repeat Requests](../trd/reliability.md#repeat-requests).

Rejected:

- **Write the mark in the transaction that opens the turn:** admission must write it before anything else.
- **A new column for the state of a mark:** the inbound row already says it, with no migration.

## Consequences

A command-shaped message that a crash left is not answered unless it is repeated. A skill-style command that is
repeated asks the model again.

## Source

[#732](https://github.com/TolongLabs/AIRA/issues/732).
