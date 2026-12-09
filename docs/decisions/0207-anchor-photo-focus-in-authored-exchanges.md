# ADR-0207: Anchor Photo Focus In Authored Exchanges

- **Date:** 2026-12-04
- **Status:** Superseded by [ADR-0209](0209-let-the-model-call-send-photo-on-owned-turns.md)
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0206](0206-separate-photo-authority-from-identification.md)

## Decision

Resolve an elliptical visual request against the exact authored topic in a
verified answered exchange. An explicit current target wins; a verified selected
assistant bubble identifies its own exchange before recent dialogue. Descriptions,
facts, caveats and subtypes in the answer do not replace the authored parent.
Genuinely competing authored topics or explicit topic rejection still clarify.

Keep ordinary owner gateway replies on their existing delivery path. Record only
proven successful native text receipts, with the source bubble and native body or
bounded preview verified independently. Receipts do not grant visual authority.
A bare selection can complete the original same-member clarification once, bound
to the selected exchange and frozen origin. Failure does not renew consent.

## Rationale

The owner confirmed identification and product delivery, but a factual caveat
containing an alternative made the appearance follow-up lose the authored topic.
The next selection quoted the same assistant bubble with a shortened body; the
ordinary gateway had never returned native identity to the core. Rewriting more
answer-wide grammar cannot distinguish every descriptive phrase from a subject.
An actual delivered exchange and exact authored subject are stronger evidence.
The owner approved representative images for general topics with several subtypes.

Retain the negotiated v3 single-image cap until recipient confirmation of Stage 1.
See [issue 361](https://github.com/TolongLabs/AIRA/issues/361).
