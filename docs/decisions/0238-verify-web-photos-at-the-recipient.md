# ADR-0238: Verify Web Photos at the Recipient

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0209](0209-let-the-model-call-send-photo-on-owned-turns.md)
  and [ADR-0211](0211-let-the-persona-voice-photo-outcomes.md)

## Decision

Verify [web photo acceptance](../trd/harness.md#web-photo-acceptance) at an isolated recipient using fixed
requests and controlled search results. Check what arrived and what the character said about it separately.

## Rationale

In [issue 361](https://github.com/TolongLabs/AIRA/issues/361), a preparation receipt left the subject,
destination and delivery uncertain. The first isolated run delivered all ten requested images but also
showed a combined search for an ambiguous subject and misleading replies when photos were unavailable.
An earlier evaluation shared a production search allowance, so optional discovery now requires separate
test credentials.

## Consequences

Keep [subject selection](../trd/tools.md#requested-web-photos) with the model. Ask which subject the
member means if several fit. The [character's reply](../trd/prompt-engine.md#requested-photo-outcome)
can acknowledge an image without describing it. Keep a true explanation when photos are off. On a miss,
keep the facts and explain the miss without claiming a replacement image.

The recipient check exercises delivery and replay with synthetic data. It does not measure the current
contents of external search indexes or connectivity to WhatsApp.

## Source

[Updated worker acceptance criteria](https://github.com/TolongLabs/AIRA/issues/361#issuecomment-8195144933).
