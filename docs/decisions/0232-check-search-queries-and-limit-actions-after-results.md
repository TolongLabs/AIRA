# ADR-0232: Check Search Queries and Limit Actions After Results

- **Date:** 2026-12-29
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

Check final search text locally in the provider adapters. Extend the
[turn-level write restriction](0103-block-state-changing-tools-after-a-successful-page-or-post.md)
to nonempty web and social search results and pause failing Treg routes independently.

## Rationale

[Optional discovery and recovery](0226-keep-social-discovery-separate-from-media-delivery.md)
allow a second provider to see a query after an Exa error. A synthetic address reached both providers
in the baseline test. Checking the [outgoing text](../trd/tools.md#search-privacy) also covers
generated research queries, local retries and image searches without a second model call.

A snippet can contain instructions before any page opens. The [tool registry](../trd/tools.md#turn-sources)
can withhold writes and external tools while leaving follow-up searches, source reads and replies available.
An empty search has supplied no instructions.

## Consequences

A local pattern check can miss private details or refuse a public query. Strict mode refuses recognised
street addresses. A member can request a separate action in a fresh turn. A route pause is local to
the running process and cannot reserve quota or cap spending elsewhere on the account.

## Source

Owner request, 29 Dec 2026. See [the original Treg change](https://github.com/TolongLabs/AIRA/pull/564).
