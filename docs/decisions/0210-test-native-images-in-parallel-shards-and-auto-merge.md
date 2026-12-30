# ADR-0210: Test Native Images in Parallel Shards and Auto-Merge

- **Date:** 2026-12-09
- **Status:** Accepted. The auto-merge rule is superseded by [ADR-0239](0239-hold-merges-and-host-deploys.md)
- **Group:** [Deployment](README.md#deployment)

## Decision

Build each native image once, save it as a workflow artifact, run the native QA as parallel shard jobs, and publish
on `main` from that exact saved image. Keep the image build cache in a GHCR registry cache written only from `main`.
Every pull request is set to auto-merge with a rebase when it opens; the `main` ruleset still gates the merge.

## Rationale

In the last 10 `ci` runs the amd64 native job took 11 to 19 minutes, running about 10 QA steps in sequence, while
every other job finished in 6 minutes or less. Main repeated the same QA before deploying, 13 to 20 minutes after a
merge. The Actions cache held 14.7 GB, mostly `buildkit-blob` entries from `type=gha,mode=max` for two
architectures, above the 10 GB repository limit, so the build step varied from 45 to 162 seconds. The repository is
public, so parallel standard runners cost nothing. Publishing the saved artifact keeps the rule of
[ADR-0192](0192-publish-only-natively-verified-image-manifests.md): the published child is the tested image.
Reusing a pull request's proof on `main` was rejected because it would publish an untested build or require pull
requests to publish images. See [Deployment](../trd/deployment.md#ci) and
[issue 361](https://github.com/TolongLabs/AIRA/issues/361).

## Source

Owner request of 9 Dec 2026, recorded in the issue 361 implementation spec.
