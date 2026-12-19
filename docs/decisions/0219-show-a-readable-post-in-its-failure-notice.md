# ADR-0219: Show a Readable Post in Its Failure Notice

- **Date:** 2026-12-19
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

When a link counted by a [failure notice](../trd/media-pipelines.md#failure-notice) was read but sent no file, the
notice brief also carries that post's line: its author and text, as the reply's media block shows them, inside a
labelled untrusted block. The character may say in a few words what the post is about. The notice keeps its short
shape and still names no tool or reader.

## Rationale

A gated Instagram post often shows its author and caption to a logged-out reader, while its media stays behind the
wall. On 18 Dec 2026 a notice for such a reel said only that the post was locked, though the caption was in hand. A
normal reply to the same link already sees the partial post, so only the notice lost it. Passing the line the reply
would see keeps one rendering for post text and keeps that text labelled as untrusted. Signing in to read gated media
was rejected: it needs accounts per platform and breaks the no-cookies rule.

## Consequences

A notice for a read post costs a few more input tokens. The member learns what the post says even when its media
cannot be sent.

## Source

Owner request, 19 Dec 2026, issue #541. Amends [ADR-0216](0216-explain-autofetch-failures-in-character.md).
