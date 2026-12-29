# ADR-0215: Chain Group Messages as Untrusted Context

- **Date:** 2026-12-17
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

A group may opt into context chaining. The gateway copies each unaddressed group message to the core, which keeps at most
50 in their own table and shows up to `context.chainMessages` of them to a later turn inside a labelled, untrusted block.
It is off by default.

## Rationale

Issue [#472](https://github.com/TolongLabs/AIRA/issues/472): the gateway drops messages that do not address AIRA, so a
mention in the middle of a conversation reads as an isolated request. The copies stay out of `session_message` because memory
extraction, commands, mood, the URL registry and photo authority all read that table as speech to AIRA. A separate table makes
"context only" true by construction instead of by a filter at each reader. The gateway also marks addressed messages, so the
core can stop the slice exactly at the trigger even when a turn waits in the queue.

Keeping the messages in the gateway's memory was rejected: a restart would lose them, and forget and retention could not reach
them. Interleaving them as ordinary user messages was rejected: the model could take one as the current request.
See [Context Chaining](../trd/prompt-engine.md#context-chaining) and [Group Context](../trd/system.md#group-context).

## Clarification on 30 December 2026

[Issue #578](https://github.com/TolongLabs/AIRA/issues/578) showed that a correct answer could still draw an
unrelated member into the conversation. Use the background silently. Attribute or recap only what the current
speaker asks about. Keep this rule with the block so that disabling chaining leaves the prompt unchanged.

## Consequences

With chaining on, the core stores text from members who did not address AIRA, for at most `records.windowDays`. Standalone Hermes
drops those messages before AIRA's insertion, so the setting does not apply there.

## Source

Issue #472.
