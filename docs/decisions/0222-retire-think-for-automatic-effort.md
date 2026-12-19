# ADR-0222: Retire /think for Automatic Effort

- **Date:** 2026-12-19
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

The `/think` prefix and its `features.think` switch are removed. `features.autoEffort` is the only effort switch:

1. Off, every turn on the main role and the fallback runs at the role's pinned `effort`, set at onboarding.
2. On, code picks a `light`, `normal` or `deep` route per turn from the message and the turn, on both roles, as
   [Effort Routes](../trd/models.md#effort-routes) describes. The `deep` route uses each role's `deepEffort`.

A message that starts with `/think` is now ordinary text. `/help` no longer names it. Old turn records and photo
ledger rows keep their `think` column; new rows write none.

## Rationale

The owner found `/think` redundant once effort follows the message: nobody used it, and two ways to raise effort
made the switch harder to explain. [ADR-0221](0221-situational-reply-depth-and-effort.md) had planned this removal
for after the rollout; the owner moved it forward.

## Consequences

A member can no longer force a deeper turn by hand. An explicit request for care or the full picture still raises
the route when the chat's automatic effort is on. PRD FR-45 now describes automatic effort.

## Source

Owner request, 19 Dec 2026, during issue #551.
