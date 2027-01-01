# ADR-0274: Read the Reddit Archive After a Rate Limit

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

After Reddit answers its feed with 429, a lookup may still read the Arctic Shift archive when the mirror is on, but not
yt-dlp. After a 403 it stops every reader.

## Rationale

The archive is a different service, so Reddit's rate limit does not apply to it. yt-dlp would ask Reddit again. A 403
can mean that the post is private. In a live check on 1 Jan 2027, five of five posts failed on a 429 with no other
reader tried ([issue #701](https://github.com/TolongLabs/AIRA/issues/701)). The owner decided this rule.

## Consequences

The feed stays the first reader, because only Reddit's own answer can show a 403. On 1 Jan 2027 it answered 404 for a
public post in four address forms, from a developer's computer and from dev2. The archive reads the post after a 404.

## Source

[Platform Mirrors And Readers](../trd/media-pipelines.md#platform-mirrors-and-readers).
