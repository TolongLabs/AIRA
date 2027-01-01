# ADR-0292: Deploy the Host from a Private Repository

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)

## Decision

The host's runner can belong to a [private deploy repository](../trd/deployment.md#deploy-repository) that only the
host's owner can change. The `deploy` job of this repository asks it for a deploy and waits. The deploy repository
proves the commit, its checks and the image's provenance itself. One repository variable selects the path.

## Rationale

A workflow condition limits one job, not the runner. A separate runner group needs a paid plan. A polling timer on the
host would also work, but its result would no longer make a commit red.

## Consequences

- The `deploy` job keeps its name and its digest, so [exact promotion](../trd/deployment.md#exact-promotion) still
  works.
- A stolen request token can ask for the proved head of `main` or stop deploys. It cannot choose what is deployed.
- The token expires, and a changed workflow must be copied by hand.
- The direct path stays until the new one has deployed.

## Source

[Issue 596](https://github.com/TolongLabs/AIRA/issues/596).
