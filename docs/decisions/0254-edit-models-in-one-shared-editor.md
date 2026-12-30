# ADR-0254: Edit Models in One Shared Editor

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Site](README.md#site)

## Decision

Both installation modes edit reply models on one page, Host Settings, Models, with
[shared components](../trd/dashboard-state.md#shared-model-editor) and one adapter for each mode. The standalone page
sends each model write once. It shows Active only after a readback proves it, and otherwise says Unknown.

## Rationale

Two separate model pages gave the same task two sets of names, controls and states. A save or an activation whose
answer is lost can have happened or not, so the page must not guess. A typed key must never reach a provider or
endpoint that the owner did not type it for.

## Consequences

- A standalone model write refused by sign-in is not sent again. The owner signs in and repeats it.
- The host-managed page keeps its own request transport, which sends a write again after sign-in.
- When two sessions change the same role, the older draft can only be discarded.

## Source

[Issue 606](https://github.com/TolongLabs/AIRA/issues/606).
