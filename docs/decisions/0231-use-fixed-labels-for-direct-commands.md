# ADR-0231: Use Fixed Labels for Direct Commands

- **Date:** 2026-12-29
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Supersedes:** [ADR-0092](0092-make-report-the-direct-feedback-link-command.md) for the introductory line only.

## Decision

Use Title Case labels for direct command results. A direct `/report` shows **Report A Problem** above the private link.
Keep the reference, expiry and access rules.

## Rationale

A member who typed a command should be able to scan the result and see which actions completed.

## Consequences

Existing packs still load. A plain reply to a PDF offer keeps its character line. A mixed turn preserves the direct
answer even if its model call fails.

## Source

[Direct command answers](../trd/tools.md#direct-command-answers) and [issue 563](https://github.com/TolongLabs/AIRA/issues/563).
