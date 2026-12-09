# ADR-0208: Separate Photo Authority From Referenced Subject Data

- **Date:** 2026-12-05
- **Status:** Superseded by [ADR-0209](0209-let-the-model-call-send-photo-on-owned-turns.md)
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0207](0207-anchor-photo-focus-in-authored-exchanges.md)

## Decision

Derive fresh visual authority, quantity and depiction from operative authored
clauses. Reported purchases and prior delivered plans supply subject data only.
When a fresh same-subject request selects a verified prior confirmed photo
exchange, revalidate its exact frozen subject and qualifier. Exclude the
confirmed source image digest when the request asks for different pictures.
Ground direct recent delivery-count follow-ups in confirmed native evidence,
not in persona claims. Keep the v3 single-image contract unchanged.

## Rationale

The owner reported three missed visual requests during DM acceptance testing.
Read-only replay separated the failures from native delivery: one request
bypassed ingress and two stopped at clarification. The earlier confirmed photo
exchange and retained authored context were available; the current request
needed independent authority and the correct source of subject data.

See the [photo tool contract](../trd/tools.md#requested-web-photos) and
[issue 361](https://github.com/TolongLabs/AIRA/issues/361).
