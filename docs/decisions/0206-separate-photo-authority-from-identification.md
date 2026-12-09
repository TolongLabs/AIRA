# ADR-0206: Separate Photo Authority From Identification

- **Date:** 2026-12-04
- **Status:** Superseded by [ADR-0209](0209-let-the-model-call-send-photo-on-owned-turns.md)
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0205](0205-resolve-photo-requests-with-grounded-semantics.md)

## Decision

Keep current authored visual authority distinct from subject identification.
Prefer an exact current named subject, then a verified selected quote and its
bounded chain, then eligible recent dialogue. Bind confirmed native text bubbles
to message identities and exact sent text, not to guessed historical prose.

When the current visual request describes a public entity without naming it,
allow one bounded factual lookup and at most one further tool-less adjudication stage.
Code may directly select an exact independently corroborated unique attribution.
Require a uniquely supported named entity with typed source attribution. Persist
the validated evidence before the existing policy-owned preparation slot; replay
it rather than repeating identification. An unsupported or genuinely ambiguous
descriptor receives clarification, not a guessed photo.

Preserve current route, member, deadline and forget fences, the factual and native
dispatch reserves, and the v3 single-image cap. Code owns the final delivery
notice, independently of character speech.

## Rationale

Only two of eight owner-operated visual requests reached image delivery after
ADR-0205. The other six stopped at intent, exact-name validation or subject
resolution. Native delivery succeeded whenever preparation was reached. Flat
recent history competed with selected quotes, and named-entity resolution could
not use factual evidence produced later in the turn.

The synthetic acceptance suite did not represent these long multi-topic
exchanges. Lock multi-turn regressions, provider evidence and native receipt
tests; require recipient confirmation before negotiating multiple-image
delivery. See [issue 361](https://github.com/TolongLabs/AIRA/issues/361).
