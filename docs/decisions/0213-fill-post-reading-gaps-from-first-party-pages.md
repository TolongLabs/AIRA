# ADR-0213: Fill Post Reading Gaps From First-Party Pages

- **Date:** 2026-12-17
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

X's own syndication endpoint backs up the fxtwitter API. A gated Instagram post is read partially from its page's
author and caption. A Facebook `pfbid` link finds its story through the page's canonical numeric post id and the same
owner. Instagram gets no third reader, and yt-dlp's output cap rises from 2 MiB to 8 MiB.

## Rationale

Issue [#499](https://github.com/TolongLabs/AIRA/issues/499) tracks silent media misses. Records since 9 Dec 2026 show
four of seven failed autofetch lookups were fxtwitter timeouts at 2.5 s, with no second X reader. On 17 Dec the
syndication endpoint answered those posts in under 0.4 s with typed photos, MP4 variants and durations, while
fxtwitter stayed silent past 12 s on two of them.

A `pfbid` page lists its story under a numeric id, so a readable post was reported as missing. The one failing Instagram post
was age-restricted: its embed page was empty and a paid Apify scraper returned `restricted_page`. A paid reader would
cost money on every failure and not fix that case, while the caption is in the page AIRA already fetches.
See [Reader Chains](../trd/media-pipelines.md#reader-chains).

## Source

Issue #499 and live probes of the failing public posts from the deployment host, 17 Dec 2026.
