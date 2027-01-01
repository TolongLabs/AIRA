# ADR-0300: Standalone Installs Update Themselves

- **Date:** 2027-01-02
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)
- **Amends:** [ADR-0265](0265-offer-update-notices-that-only-the-cli-shows.md) and
  [ADR-0292](0292-hosts-install-public-releases-by-themselves.md)

## Decision

A standalone install installs public releases by itself, with the updater that host-managed installs use. Its installer
is the new release's own `aira update` transaction. It is on for a new setup and off for an existing installation until
its owner turns it on. Messages that arrive during the switch are not tracked. The contract is in
[Standalone Automatic Updates](../trd/deployment.md#standalone-automatic-updates).

ADR-0265 made manual updates the default. They are now the default only for existing installations. ADR-0292 covered
host-managed installs only.

## Rationale

The owner's choice. One updater keeps one copy of the signed check, the order and the holds. The release brings its own
update code, and the host still needs no Node.

## Consequences

- A message sent during an update may stay unanswered.
- Standalone has no rehearsal on a copy, so a bad migration is found in production and undone by the rollback.
- Nobody is told when an installation waits or fails.

## Source

The owner's decisions of 1 January 2027.
