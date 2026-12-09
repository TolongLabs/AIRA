# ADR-0211: Let the Persona Voice Photo Outcomes

- **Date:** 2026-12-09
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0209](0209-let-the-model-call-send-photo-on-owned-turns.md)

## Decision

The persona voices every photo outcome in its own words from a brief that code injects, and treats showing a photo
as its own ability. No persona-facing text names a tool, code or an attachment mechanism. Code writes no outcome
sentence; a missing not-sent line falls back to the pack's `error` line.

## Rationale

In the owner's test DM on 9 Dec, photos were delivered while the persona said in every turn that pictures could not
leave its bench. A capability line appeared only on some turns, so 22 earlier denials in the history set the
persona's line. Fixed code notices also speak in one voice for every character, which AIRA's per-chat characters
cannot share. Owner decision of 9 Dec. See [Prompt Engine](../trd/prompt-engine.md#requested-photo-outcome) and
[issue 361](https://github.com/TolongLabs/AIRA/issues/361).

## Source

Owner review of the issue 361 recipient test, 9 Dec 2026.
