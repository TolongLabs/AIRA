# ADR-0255: Activate a Chat With the Character Previewed

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Site](README.md#site)

## Decision

A standalone installation offers the bundled example pack as "Example · starter", last in every character list. The
owner previews a character and activates a pending chat with it in
[one write](../trd/site.md#activation-with-a-character). The core refuses the whole write when the pack or the chat
changed after the preview, and never uses another pack instead.

## Rationale

A new installation has only the example pack, and the pickers hid it, so an owner could not finish setup. Two separate
writes could turn replies on with a character that the owner had not seen, or leave a character without replies.

## Consequences

- An owner whose preview is stale reloads and chooses again.
- A host-managed installation keeps its pickers and its status route as they are.
- Assign Persona followed by bulk Activate in the Chat Directory stays two separate owner actions.

## Source

[Issue 607](https://github.com/TolongLabs/AIRA/issues/607).
