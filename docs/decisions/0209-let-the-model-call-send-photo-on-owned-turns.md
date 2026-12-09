# ADR-0209: Let the Model Call `send_photo` on Owned Turns

- **Date:** 2026-12-09
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Supersedes:** [ADR-0203](0203-execute-grounded-photo-requests-in-code.md),
  [ADR-0205](0205-resolve-photo-requests-with-grounded-semantics.md),
  [ADR-0206](0206-separate-photo-authority-from-identification.md),
  [ADR-0207](0207-anchor-photo-focus-in-authored-exchanges.md),
  [ADR-0208](0208-separate-photo-authority-from-referenced-subject-data.md)

## Decision

A model-free cue owns a photo turn at ingress. Every owned turn starts with one forced
`photo_decision` call on the routed model; a positive decision calls `send_photo` with the model's
subject and count. When the step fails or its output is invalid, the persona step runs with `send_photo`
offered; after a valid "no" it is not offered. Code no longer derives,
grounds or rejects the subject by span rules. Native claim, receipts, fences, guards and code-owned
outcome text stay.

## Rationale

On dev2 from 3 to 9 Dec, 18 of 67 photo requests were delivered (27%). All 18 prepared photos were
confirmed natively; 16 of 18 misses in the current design stopped at the resolver (7 subjects rejected
by code, 6 abstentions, 3 invalid outputs). A spike on 28 real phrasings and 10 must-not-send cases
showed forced tool choice working on Anthropic, ModelScope and OpenRouter routes, with 26 to 28 of 28
correct subjects and 10 of 10 must-not-send cases held. With old denial replies in history, an unforced
model sent a stale subject on 8 of 10 must-not-send cases; the forced step held all 10.
See [issue 361](https://github.com/TolongLabs/AIRA/issues/361),
[Tools](../trd/tools.md#requested-web-photos) and [Models](../trd/models.md#photo-phase-boundary).

An evaluation of 82 invented cases on the fallback route (9 Dec) found every must-not-send failure in the
persona path after a valid "no"; the only persona rescue followed a failed forced step.

## Consequences

A message without a cue cannot send a photo, so cue recall is a release gate. The evaluation set and kept
delivery tests replace the deleted resolver regression tests.

## Source

Issue 361 implementation spec, 9 Dec 2026; approach B chosen by the owner.
