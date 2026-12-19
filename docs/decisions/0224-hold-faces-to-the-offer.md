# ADR-0224: Hold Faces to the Offer

- **Date:** 2026-12-20
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Faces used in the chat's last three assistant replies leave the next reply's face offer. The cleaning chain replaces a
face the turn did not offer with an offered one, or removes it when none is left.

## Rationale

In the issue #551 acceptance test, Taiga used one face in 11 of 22 replies, mostly in turns whose mood never offered
it. The prompt already said "use no other face", but the model copied the face from its own recent replies in the
window, and nothing in code held it to the offer. Roka v4 solved the same habit by keeping recent faces out of the
offer.

## Consequences

A reply can no longer carry a face from outside its mood. Bracketed text that is not a face (`(e.g.)`, `(2026)`,
`(a)`) and bracketed words in any script (`(东京)`) are left alone, because a non-pack face must hold a symbol outside
ASCII.

## Source

Owner report on the test DM, 20 Dec 2026.
