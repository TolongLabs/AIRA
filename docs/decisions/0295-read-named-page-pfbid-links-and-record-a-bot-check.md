# ADR-0295: Read Named-Page Pfbid Links and Record a Bot Check

- **Date:** 2027-01-01
- **Status:** Accepted, partly superseded by [ADR-0301](0301-stop-reading-lemon8-posts.md)
- **Group:** [Architecture](README.md#architecture)

## Decision

A `pfbid` link of a named Facebook page is accepted when the page name in the page's canonical address equals the one in
the link, and the canonical post id selects the post. Its page gets up to 8 seconds. A `b23.tv` share gets 5,000 ms to
resolve. A Lemon8 bot check is recorded as a refusal, and AIRA does not try to get past it.

## Rationale

[Issue #719](https://github.com/TolongLabs/AIRA/issues/719). A named page's link carries no numeric owner id, so the old
rule rejected every one. The test page was 12.9 million characters and took 4.9 seconds to read, above the 2.5-second
limit and too close to 5 seconds. Five cold `b23.tv` requests from one host took 0.10 to 3.91 seconds, mostly in the name lookup. Lemon8 answered
the reader's request with a 1,155-character bot check, with and without the region parameter, while one plain `curl`
request got the article.

## Consequences

A Lemon8 post can stay unreadable while the host checks for bots.

## Source

[Reader Chains](../trd/media-pipelines.md#reader-chains).
