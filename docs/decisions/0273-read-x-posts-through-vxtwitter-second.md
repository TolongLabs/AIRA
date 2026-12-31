# ADR-0273: Read X Posts Through vxTwitter Second

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Supersedes:** [ADR-0236](0236-bound-social-reads-by-evidence.md), in part

## Decision

vxTwitter replaces X's syndication endpoint as the second X reader. It gets the same limit as FxTwitter, five seconds
by default. Its post id must match the link before its media counts as the post's own. The owner approved sending X
post ids to it.

## Rationale

[Issue #699](https://github.com/TolongLabs/AIRA/issues/699) found that syndication did not back up a slow FxTwitter
read. On 1 Jan 2027 vxTwitter answered public posts of institutions in under one second, with their text, photos,
videos and quoted posts.

## Consequences

A second third party receives X post ids.

## Source

[Reader Chains](../trd/media-pipelines.md#reader-chains).
