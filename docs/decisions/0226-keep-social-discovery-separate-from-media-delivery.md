# ADR-0226: Keep Social Discovery Separate From Media Delivery

- **Date:** 2026-12-29
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Use Treg as an optional source of public post links. A member chooses a post by pasting its link into
a chat that has autofetch enabled.

## Rationale

[Web search](../trd/tools.md#search-provider) already covers general queries. The existing
[autofetch path](../trd/media-pipelines.md#autofetch) checks post identity, attachment ownership,
reader permissions and delivery receipts. Keeping discovery read-only preserves those checks and avoids
spending media bandwidth on every search result.

## Consequences

A free search can run out of capacity. A result can be readable yet have no deliverable media.
Search does not trigger a paid retry or change which mirrors a chat uses.

## Source

Owner request, 29 Dec 2026. See [Social Discovery](../trd/tools.md#social-discovery).
