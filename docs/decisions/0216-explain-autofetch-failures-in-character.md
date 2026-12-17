# ADR-0216: Explain Autofetch Failures in Character

- **Date:** 2026-12-17
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

When autofetch sends nothing for a shared post, the chat learns why in the character's own voice. A group message
that did not address AIRA gets a short notice turn in the autofetch answer; a DM or an addressed message gets the cause
in its normal reply, and a notice only for causes that reply cannot see (a download or empty-post reason, or a later
link). Code supplies a plain cause; the character never sees tool, reader or code names.

## Rationale

After [ADR-0213](0213-fill-post-reading-gaps-from-first-party-pages.md), the remaining misses are platform walls: an
age-restricted Instagram reel and a private Facebook group gave no media to any logged-out reader. Silence told the
member nothing. The owner chose on 17 Dec 2026 that every such failure is explained, even for a link nobody addressed
to AIRA. As in [ADR-0211](0211-let-the-persona-voice-photo-outcomes.md), the persona voices an outcome from a brief that
code writes. A notice goes through the reply pipeline, so the voice, records and spend cap match a reply, and it is the
answer to the gateway's own request, so [ADR-0013](0013-send-no-late-reply-from-the-core.md) holds. Repeats, link
limits and text-only posts stay silent, and one notice per chat per 2 minutes bounds the noise. See
[Failure Notice](../trd/media-pipelines.md#failure-notice).

## Consequences

AIRA can speak in a group without being addressed. Each notice costs one short model call.

## Source

Owner request, 17 Dec 2026, after issue #499.
