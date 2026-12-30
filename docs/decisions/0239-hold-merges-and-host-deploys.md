# ADR-0239: Hold Merges and Host Deploys

- **Date:** 2026-12-30
- **Status:** Accepted. The deploy hold ended with [ADR-0252](0252-rehearse-on-a-copy-then-switch-the-host.md)
- **Group:** [Deployment](README.md#deployment)
- **Supersedes:** the auto-merge rule of [ADR-0210](0210-test-native-images-in-parallel-shards-and-auto-merge.md)

## Decision

No workflow or bot merges a pull request, and nobody turns on auto-merge. Every pull request needs an independent
verdict on its exact head and base. The graph workflow runs by hand and only opens a pull request. Jobs that run on a pull
request have read permissions only; package writes move to jobs that run only on a push to `main` or, for a release, by hand. Actions are pinned to
full commits.

No workflow deploys to the maintained host until a deploy that cannot replace a busy or unknown core has passed review.
Until then the `deploy` job fails on purpose, without reaching the host.

## Rationale

All 39 pull requests sampled in [issue 595](https://github.com/TolongLabs/AIRA/issues/595) merged with no review on
GitHub, and the graph workflow merged its own. A merge deployed, so an unreviewed merge reached the host.

The present deploy goes on when the turn count is unknown or its wait runs out, and changes host files before it. A
replacement exists and was rejected in three reviews, because a kill or a slow command at the wrong moment can still
lose a message. Merging the workflow limits with that code would hold every other change back behind it. Merging them
with the old deploy would run the old deploy. Holding deploys separates the two.

A green job that skips the deploy was rejected: `promote` trusts a green run as proof that the commit was deployed.

## Consequences

- The maintained host gets no update, fixes included, until the hold ends.
- CI on `main` is red on every commit, only in `deploy`. A failure in another job is easier to miss.
- No new release can be promoted while the hold lasts.
- The verdict is a rule that GitHub does not enforce until a separate trusted check exists.

## Source

[Issue 595](https://github.com/TolongLabs/AIRA/issues/595), [issue 596](https://github.com/TolongLabs/AIRA/issues/596)
and [issue 598](https://github.com/TolongLabs/AIRA/issues/598).
