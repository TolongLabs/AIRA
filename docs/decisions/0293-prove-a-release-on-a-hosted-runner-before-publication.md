# ADR-0293: Prove a Release on a Hosted Runner Before Publication

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)
- **Amends:** [ADR-0240](0240-promote-one-named-release-from-signed-records.md)

## Decision

No merge deploys, and no job runs on a host. On a push to `main` a GitHub-hosted job rehearses a host update from the
latest published release to the run's exact index. Promotion requires that rehearsal, and signs the predecessor it
rehearsed from and the operator lines into the release record.

## Rationale

Hosts now install published releases by themselves, so the evidence must exist before publication. The repository is
public, and a hosted runner gives no workflow a way onto a host. A signed predecessor lets a host install releases in
order and hold at a gap.

## Consequences

- No release runs on a real host before it is public, and a fix reaches a host only through a release.
- The rehearsal proves amd64 only, with the model, gateway and `systemctl` simulated.

## Source

[Release Rehearsal](../trd/deployment.md#release-rehearsal) and [Exact Promotion](../trd/deployment.md#exact-promotion).
