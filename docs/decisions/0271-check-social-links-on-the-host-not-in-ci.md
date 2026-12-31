# ADR-0271: Check Social Links on the Host, Not in CI

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)

## Decision

A list of real public posts is read by the production readers on demand and, when an installation turns it on, once a
week inside the core. CI and releases do not run it. The check never uses a paid reader.

## Rationale

Parsers tested only on pages that we wrote failed on real pages. Platforms treat addresses differently, so only a run
on the serving host says what members get.

Rejected:

- **A GitHub Actions job:** its address is not the host's, and a platform outage would block every merge.
- **On by default:** another installation would send requests that its owner did not ask for.

## Source

The check of 1 Jan 2027 ([#703](https://github.com/TolongLabs/AIRA/issues/703)).
