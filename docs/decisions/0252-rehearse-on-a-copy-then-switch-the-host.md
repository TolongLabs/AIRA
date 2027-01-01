# ADR-0252: Rehearse on a Copy, Then Switch the Host

- **Date:** 2026-12-30
- **Status:** Accepted. [ADR-0292](0292-hosts-install-public-releases-by-themselves.md) changes what a deploy targets
- **Group:** [Deployment](README.md#deployment)
- **Supersedes:** the deploy hold of [ADR-0239](0239-hold-merges-and-host-deploys.md)

## Decision

A deploy verifies the new version on a private copy of the data while the running core serves. It then freezes the core,
reads its database for open work, backs it up, and replaces it in one step of at most 12 seconds. The first ready answer
is the commit point. After it, no automatic step kills the new core.

The script acts only on containers that it recorded before their start, and the first ready answer is written down
before anything else. A journal phase marks the kill, so that no later step thaws a core that a kill may still reach. Every start creates
the container, inspects it and then starts that id, so that no unverified core runs. Recovery needs a core that answers
ready. It replaces a target that never did only when its log, read while it is paused, proves that it never opened its
port.

## Rationale

Earlier drafts verified the new version on the live data with the old core stopped, and held connections on its port.
Three reviews found that this made the outage long, put a second core on production data and needed a rollback of a
core that might already have taken work. A copy removes all three, because nothing depends on production until the
switch.

Freezing needs nothing from the version being replaced, so the first upgrade from an older core is protected too. Two
idle readings do not prove that no message arrived between them; reading the frozen database does.

A permanent proxy in front of the core would hide any gap. It was rejected for now: it is another service to keep alive
on every request, and it needs its own safe upgrade.

## Consequences

- A deploy needs disk room for two copies of the database.
- A new version that starts slowly cannot deploy until it is faster.
- A site or host file fault after the switch needs an owner, because the healthy core is not replaced for it.
- If Docker itself stalls during the switch, a message can still fail. The sender sees the gateway's failure line.

## Source

[Issue 598](https://github.com/TolongLabs/AIRA/issues/598).
