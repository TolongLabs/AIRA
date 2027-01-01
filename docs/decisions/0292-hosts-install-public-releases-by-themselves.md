# ADR-0292: Hosts Install Public Releases by Themselves

- **Date:** 2027-01-01
- **Status:** Amended by [ADR-0300](0300-standalone-installs-update-themselves.md)
- **Group:** [Deployment](README.md#deployment)
- **Supersedes:** [ADR-0164](0164-deploy-every-merge-to-main-through-a-self-hosted-runner.md) and
  [ADR-0171](0171-deploy-every-merge-to-main-through-a-self-hosted-runner.md)
- **Amends:** [ADR-0252](0252-rehearse-on-a-copy-then-switch-the-host.md)

## Decision

A host-managed install takes public releases only, and installs them by itself. A user timer reads the published
releases, follows the signed predecessor of each release down to what runs, verifies the signature of the next one and
runs the installer that its image carries. The transaction of ADR-0252 is unchanged; its target is the verified release
record in place of the head of `main`. A gap, a `Manual:` line, a withdrawal or a bad signature waits for the owner.
Nothing is sent to anyone. The contract is in [Deploy](../trd/deployment.md#deploy).

## Rationale

The owner's choice. A runner on the host lets the public repository's workflows reach it, and every merge went straight
to the host. A release has evidence that a merge does not, and the host can check it without a credential.

The installer ships inside the image it installs, so the two cannot drift apart, and the host needs no Node or checkout.

## Consequences

- A change reaches a host only through a release. An urgent fix needs one.
- Nobody is told when a host waits or fails. It is seen in `aira update status` and `aira status`.
- After a rolled back release, its successor names it as predecessor, so it also waits for the owner.
- No release runs on a real host before it is public.

## Source

The owner's decisions of 1 January 2027.
