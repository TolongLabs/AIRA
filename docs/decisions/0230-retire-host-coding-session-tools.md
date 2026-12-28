# ADR-0230: Retire Host Coding Session Tools

- **Date:** 2026-12-29
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Supersedes:** [ADR-0056](0056-port-the-owner-s-market-and-coding-session-tools-into-the.md) for sessions only.

## Decision

Remove the host session reader, notice editor and project mount. Keep market tools and their switch.

## Rationale

A shared host file has no way to establish who owns a session on another computer.
See [Agents MCP](../trd/agents.md) and [issue #563](https://github.com/TolongLabs/AIRA/issues/563).

## Consequences

Legacy bookmarks open Routines. The operator retires the external relay separately.

## Source

Owner-approved Agents MCP design, 27 December 2026.
