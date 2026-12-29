# ADR-0234: Separate Agent Questions From Commands

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Run agent commands only at the start of the authored message, after any verified group address. Use the same
generic guide for DM `/dev help` and for conversational explanations in enabled chats.

## Rationale

A question ending in a valid command could change a session. The [command tests](../../tests/contract/agents-commands.test.ts)
cover examples with a current session list. A [read-only guide](../trd/agents.md#commands) lets a group member ask how
sharing works without disclosing a private session or group.

## Consequences

Send management commands on their own in DM. Keep agent quotes on the [private path](../trd/agents.md#gateway).
An ordinary message containing a command example cannot prepare a draft.

## Source

[Agents MCP](https://github.com/TolongLabs/AIRA/issues/563) and [direct command replies](0231-use-fixed-labels-for-direct-commands.md).
