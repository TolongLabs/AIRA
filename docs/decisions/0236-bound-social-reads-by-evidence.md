# ADR-0236: Bound Social Reads by Evidence

- **Date:** 2026-12-30
- **Status:** Accepted, partly superseded by [ADR-0273](0273-read-x-posts-through-vxtwitter-second.md)
- **Group:** [Architecture](README.md#architecture)

## Decision

Allow FxTwitter five seconds by default and keep time for syndication. Treat a signed-out Instagram error that
explicitly confirms an age restriction on the requested Reel as a terminal access decision. Report it once.
Retain it under the existing cache limits.

## Rationale

[Issue #580](https://github.com/TolongLabs/AIRA/issues/580) measured successful X reads at 3.71 to 3.89 seconds.
The old 2.5-second limit passed each request to a refusing fallback. [Issue #581](https://github.com/TolongLabs/AIRA/issues/581)
showed that a missing post record can coexist with an explicit restriction. A generic extractor failure loses
that explanation. In both cases, the next step depends on what the reader learned.

## Source

[Reader Chains](../trd/media-pipelines.md#reader-chains) and [Failure Notice](../trd/media-pipelines.md#failure-notice).
