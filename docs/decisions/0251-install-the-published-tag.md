# ADR-0251: Install the Published Tag

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)

## Decision

The public quick start clones the tag of the latest published release, never the default branch. Its guide names only
commands that this release has, and lists the others as not in it.

## Rationale

The quick start cloned the default branch and named `aira login`, which release v1.8.0 does not have. A new user got a
launcher and a guide that did not match the published image.

## Consequences

- Each release needs a change to the version in the quick start and the guide.
- The guide inside an existing tag cannot be corrected.

## Source

[Issue 597](https://github.com/TolongLabs/AIRA/issues/597).
