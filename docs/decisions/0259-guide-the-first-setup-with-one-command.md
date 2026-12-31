# ADR-0259: Guide the First Setup With One Command

- **Date:** 2026-12-30
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)
- **Extends:** [ADR-0253](0253-share-one-overview-and-prove-setup-by-state.md)

## Decision

`aira start` leads a new owner from a supported checkout to a confirmed WhatsApp reply. It keeps no state of its own:
each run reads the real state and continues at the first unfinished step. It shows a plan before each step that changes
the computer. Keys, codes and numbers stay in the dashboard. See [Guided Start](../trd/guided-start.md).

## Rationale

The setup needed several commands and pages in the right order, and an owner who stopped halfway had to know where to
continue. A saved wizard state could disagree with the installation. The real state cannot.

## Consequences

- It adds no second way to install, configure or approve anything.
- Only the owner's own answer finishes the setup.
- A guide that names the command before a release contains it marks it as `Not in vX.Y.Z`. Until 31 Dec 2026 this line
  allowed no mention at all, which left a new owner without instructions.

## Source

[Issue 611](https://github.com/TolongLabs/AIRA/issues/611).
