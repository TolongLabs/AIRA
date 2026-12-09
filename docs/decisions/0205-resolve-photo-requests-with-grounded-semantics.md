# ADR-0205: Resolve Photo Requests With Grounded Semantics

- **Date:** 2026-12-04
- **Status:** Superseded by [ADR-0209](0209-let-the-model-call-send-photo-on-owned-turns.md)
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0204](0204-use-dedicated-image-search-for-photo-delivery.md)

## Decision

Use a provisional visual candidate gate and one bounded, tool-less semantic resolver
for unresolved conversational photo requests. Code validates verbatim current intent
and eligible subject/qualifier spans, persists one frozen decision, and executes the
existing registry slot as policy. Exact current subjects remain a code fast path.
Use a deadline-aware dedicated/Exa hedge and separate preparation/factual time
allowances. Keep v3 single-image delivery and desired count in the plan.

## Rationale

Three of four repeated live requests delivered images, but novel affirmative
follow-ups did not reach preparation; a cold provider query timed out. Expanding
whole-clause regex grammar cannot generalize. The independent Neon review also
identified transport, budget, persistence, composition and rollback blockers.
Separate the resolver from persona speech and from native claims. Stage 2 negotiates
batch delivery only after Stage 1 live verification. See [issue 361](https://github.com/TolongLabs/AIRA/issues/361).
