# ADR-0233: Bind Natural Replies to Agent Drafts

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Show two conversational choices and accept clear, case-insensitive decisions about a delivered draft.
Use the quoted card in groups and whenever the DM has competing prompts.

## Rationale

Copying a code for each draft makes a simple decision harder. The [Agents MCP contract](../trd/agents.md#commands)
already identifies the speaker, chat and card. The [isolated replay](../../tests/replay/agents-approvals.test.ts)
checks that an ambiguous reply sends nothing and two copies of a quoted approval deliver one instruction.

## Consequences

The [gateway](../trd/agents.md#gateway) offers short replies in a DM with a pending draft to the core before normal
chat. An explicit edit creates a replacement draft. Login still needs the four-character code.

## Source

[Agents MCP](https://github.com/TolongLabs/AIRA/issues/563) and
[natural draft replies](https://github.com/TolongLabs/AIRA/pull/576).
