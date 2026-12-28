# ADR-0227: Reach Existing Agent Sessions Through MCP

- **Date:** 2026-12-29
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Use browser consent, a DM code and a final browser confirmation for a new per-person, machine and app connection.

## Rationale

A project name cannot prove ownership. A person keeps native permissions and chooses each group share.
See [Agents MCP](../trd/agents.md) and [issue #563](https://github.com/TolongLabs/AIRA/issues/563).

## Consequences

Sessions can only receive messages on a call. The server cannot wake an idle client.

## Source

Owner-approved Agents MCP design, 27 December 2026.
