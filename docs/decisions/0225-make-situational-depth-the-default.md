# ADR-0225: Make Situational Depth the Default

- **Date:** 2026-12-20
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

`judge.situational` defaults to `on`, the `replyLength` chat setting to `auto`, and `features.autoEffort` to `true`.
The dashboard keeps the reply length selector (`auto`, `short`, `default`, `long`) and the Automatic effort switch, so
a chat can still pin a fixed length or a fixed effort.

## Rationale

The scripted acceptance test of issue #551 passed on the owner's review. The owner dropped the monitored rollout:
any later review reads the turn records. A fixed length stays available for people who want a more verbose or a
terser reply. This changes Phase E of [ADR-0221](0221-situational-reply-depth-and-effort.md): the selector and the
switch stay.

## Consequences

Every chat without its own `replyLength` or `features.autoEffort` row gets situational depth and automatic effort on
its next turn. A chat with an explicit row keeps it. Rollback: set the three values back at the global level or in
`config.yml`.

## Source

Owner decision, 20 Dec 2026, after Gate C of issue #551.
