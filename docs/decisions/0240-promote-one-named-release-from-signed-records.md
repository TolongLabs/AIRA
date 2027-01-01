# ADR-0240: Promote One Named Release From Signed Records

- **Date:** 2026-12-30
- **Status:** Accepted. [ADR-0293](0293-prove-a-release-on-a-hosted-runner-before-publication.md) changes what it
  verifies and records
- **Group:** [Deployment](README.md#deployment)
- **Extends:** [ADR-0190](0190-promote-the-published-release-commit.md) and
  [ADR-0192](0192-publish-only-natively-verified-image-manifests.md)

## Decision

A person starts promotion and names the version, the commit and the image digest. The job verifies them against the
exact CI run and signed provenance, stages the versioned image, then publishes the release, then moves the minor tag and
`stable` last. Every step compares before it writes and reads back after, so running it again finishes an interrupted
publication. A signed record of the candidate comes first, and a signed ready record comes last.

## Rationale

The old workflow published the GitHub release first and looked for its image afterwards, so a failure left a release
that nobody could install. Its two waits could take 80 minutes in a 70-minute job. A retry took "the latest release", and
its evidence was a workflow artifact that expires in one or seven days. See
[issue 599](https://github.com/TolongLabs/AIRA/issues/599).

The exact tag commit and the untouched native images of the two earlier decisions stay. GitHub attestations are signed,
do not expire with the run, and need no new key.

## Consequences

- Merging a release pull request no longer publishes. Someone must start promotion.
- Releases up to v1.8.0 have no provenance and cannot be promoted again by the job.
- Writers of this repository's packages and refs are trusted: promotion detects some interference and prevents none.

## Source

[Issue 599](https://github.com/TolongLabs/AIRA/issues/599).
