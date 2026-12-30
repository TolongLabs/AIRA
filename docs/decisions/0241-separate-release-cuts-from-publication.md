# ADR-0241: Separate Release Cuts From Publication

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)
- **Extends:** [ADR-0176](0176-run-live-checks-before-a-release.md),
  [ADR-0178](0178-open-release-pull-requests-with-a-github-app-token.md) and
  [ADR-0240](0240-promote-one-named-release-from-signed-records.md)

## Decision

release-please runs weekly or by hand, not on every push, and only maintains one release pull request. Hand-written
release notes land before the cut. A checker reports whether the exact candidate has a matching version, complete notes,
an independent review, live evidence and an owner decision. Publication is a separate, manual step.

## Rationale

The release pull request was refreshed on every push: 20 runs and about 669 job minutes in twelve days, for a candidate
nobody was deciding on. See [issue 600](https://github.com/TolongLabs/AIRA/issues/600). Generated notes list commits, but
an operator needs impact, migration and recovery. release-please rewrites its own branch, so notes kept there would be lost.

## Consequences

- The release pull request can be up to a week behind `main`. Run the workflow by hand before deciding.
- Every release needs a notes file, including a patch.

## Source

[Issue 600](https://github.com/TolongLabs/AIRA/issues/600).
