# ADR-0297: Alert Only When an Unreadable Page Costs the Member

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

`social_layout` is raised only when the post stays partly filled or unread after every reader. The lookup's attempts
keep the page's `unrecognised_layout` either way.

## Rationale

[ADR-0272](0272-tell-an-unreadable-post-page-from-a-missing-post.md) raised the alert also when yt-dlp then read the
whole post. The member lost nothing, and [reliability](../trd/reliability.md#operator-alerts) describes a post that
AIRA could not read.

## Consequences

A broken page reader that yt-dlp covers shows only in the lookup records, not in `alerts.jsonl`.
yt-dlp cannot say that a mixed post also had photos, so a video that it reads from such a post hides the lost photos.

## Source

[#736](https://github.com/TolongLabs/AIRA/issues/736).
