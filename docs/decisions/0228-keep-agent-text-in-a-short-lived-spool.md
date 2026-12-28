# ADR-0228: Keep Agent Text in a Short-Lived Spool

- **Date:** 2026-12-29
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Keep ids and states in SQLite and put text in a separate directory with a deadline below 24 hours.

## Rationale

Snapshots retain SQLite for days. A file outside their scope can expire sooner.
See [Agents MCP](../trd/agents.md) and [issue #563](https://github.com/TolongLabs/AIRA/issues/563).

## Consequences

Unlink does not erase disk blocks. Recovery can lose a text. WhatsApp keeps its own copy.

## Source

Owner-approved Agents MCP design, 27 December 2026.
