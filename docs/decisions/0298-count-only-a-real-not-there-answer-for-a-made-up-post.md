# ADR-0298: Count Only a Real Not-There Answer for a Made-Up Post

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

An `unavailable` case of the [social link check](../trd/harness.md#social-link-check) passes only when a reader
answered that the post is not there. A refusal, a bot check, a redirect or a broken extractor is `inconclusive`.

## Rationale

The case passed on any failure that was not a timeout, so a refused or broken reader passed it.

## Consequences

A platform that never answers a made-up post with a clear "not there" stays `inconclusive`.

## Source

[#741](https://github.com/TolongLabs/AIRA/issues/741).
