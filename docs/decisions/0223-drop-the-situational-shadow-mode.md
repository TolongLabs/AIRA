# ADR-0223: Drop the Situational Shadow Mode

- **Date:** 2026-12-19
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

`judge.situational` takes `off` or `on`; the `shadow` value is removed. With `on`, the judge questions are asked on
every turn and every decision is recorded, and the per-chat settings `replyLength: auto` and `features.autoEffort`
decide where the decision is applied. The rollout goes from the offline evaluation straight to a scripted acceptance
test in one test chat.

## Rationale

The owner found a deployment-wide shadow mode unnecessary: `on` already records the decision in every chat and
applies it only where a chat opts in, so a chat that has not opted in is a shadow by itself. One fewer mode keeps the
decision code and its tests smaller. This changes item 5 of
[ADR-0221](0221-situational-reply-depth-and-effort.md).

## Consequences

The 5-to-7-day shadow gate (Phase B of issue #551) is dropped. With `on`, the mood question shares its request with
the two new questions in every chat, so a mood can differ from `off`.

## Source

Owner decision, 19 Dec 2026, after Gate A of issue #551.
