# ADR-0229: Handle Agent Events Before Hermes

- **Date:** 2026-12-29
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Authenticate the gateway and filter agent events before building a Hermes event or collecting context.

## Rationale

Later filters let quotes reach history, the model and autofetch. Only a native id can identify a card.
See [Agents MCP](../trd/agents.md) and [issue #563](https://github.com/TolongLabs/AIRA/issues/563).

## Consequences

An uncertain send is never retried. A failed classifier can hold a possible agent reply.

## Source

Owner-approved Agents MCP design, 27 December 2026.
