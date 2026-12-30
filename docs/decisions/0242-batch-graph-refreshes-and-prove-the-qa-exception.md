# ADR-0242: Batch Graph Refreshes and Prove the QA Exception

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)
- **Supersedes:** the document scope rule of [ADR-0210](0210-test-native-images-in-parallel-shards-and-auto-merge.md) and
  the manual-only graph refresh of [ADR-0239](0239-hold-merges-and-host-deploys.md)

## Decision

The graph refreshes once a day and by hand. Every pull request runs full native QA, except a graph refresh from the
release App that CI rebuilt from the base commit and found equal byte for byte.

## Rationale

In twelve days, 19 graph pull requests and their pushes used about 968 job minutes. Keeping only the last pair of each
day would have removed about 822 of them. See [issue 601](https://github.com/TolongLabs/AIRA/issues/601). The old scope
rule skipped QA by file name. It accepted any `.md` file, and `prompts/agents.md` ships in the image.

## Consequences

- Document pull requests take as long as code. That is the price of a rule that does not guess.
- The graph aims to be at most a day behind `main`, plus the time its pull request waits for a verdict. Schedules are
  best-effort, so this is a target.
- A pull request that edits `ci.yml` can still change its own gate. Independent review is what catches that.
- The rebuild costs a few minutes on each graph pull request and depends on the Graphify package being available.

## Source

[Issue 601](https://github.com/TolongLabs/AIRA/issues/601).
